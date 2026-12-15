"""Local clip proposal and scoring. Network access is confined to --download-models."""
import argparse
import hashlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
import numpy as np
from PIL import Image, ImageOps

REV = "6b7c523703ae26e39be4b03774966f8571c7f523"
BASE = "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/" + REV
MODELS = Path(os.environ.get("CINATRA_MODELS", Path.home() / ".cache" / "cinatra" / "models"))
WEIGHTS = {
    "tokenizer.json": "f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd",
    "onnx/vision_model_quantized.onnx": "583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299",
    "onnx/text_model_quantized.onnx": "73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a",
}
# The model compares only these hypotheses. No generated captions or identity inference.
LABELS = {
    "Пейзаж": "mountains and valleys", "Город": "a street in the city",
    "Море": "waves in the ocean", "Лес": "trees in a forest",
    "Диалог": "two people talking", "Крупный план": "a close up of a face",
    "Интерьер": "a room with furniture", "Спорт": "a sporting event",
    "Сцена": "a live concert", "Животные": "an animal",
    "Транспорт": "vehicles on a road", "Анимация": "an animated cartoon",
    "Графика": "a colorful abstract graphic", "Текст": "text on a screen",
    "Облака": "white clouds over earth seen from space",
    "Горизонт": "sunrise over the curved horizon of earth from orbit",
    "Ночная Земля": "city lights on the surface of earth at night from space",
    "Сияние": "green aurora from the international space station",
    "Шторм": "a hurricane viewed from orbit", "Молния": "lightning in a dark sky",
    "Космос": "the stars in outer space", "Луна": "the moon over the horizon",
    "Станция": "solar panels of the international space station",
}
SCENES = {
    "Горный пейзаж": "mountains and valleys", "Скалы": "jagged rock formations",
    "Улица": "a street with buildings", "Городские крыши": "rooftops and towers of an old city",
    "Небоскрёбы": "skyscrapers", "Рынок": "a merchant and stalls at a street market",
    "Закат": "orange sunset over the horizon", "Море": "waves on the ocean",
    "Лес": "trees in a forest", "Ручей": "a stream in the woods",
    "Пустыня": "sand dunes in the desert", "Поле": "a grassy field",
    "Снег": "a snowy mountain landscape", "Водопад": "a waterfall",
    "Дождь": "rain falling", "Огонь": "a blazing fire",
    "Бег": "people running together outdoors", "Диалог": "two people talking to each other",
    "Крупный план лица": "a close-up of a human face",
    "Толпа": "people gathered in a crowd",
    "Люди в костюмах": "a group of actors in old fashioned costumes",
    "Танец": "a couple dancing at a party", "Концерт": "a live concert",
    "Соревнование": "a sporting event", "Футбол": "a soccer match",
    "Зрители": "an audience in the stands",
    "Кошка": "a cat", "Собака": "a dog", "Лошади": "horses",
    "Птицы": "birds", "Крылатое существо": "a small fantasy creature with wings",
    "Подъём по лестнице": "a person climbing up a ladder or stairs", "Мебель": "chairs and furniture in a room",
    "Багаж": "a suitcase with luggage", "Комод": "a wooden cabinet with open drawers",
    "Кухня": "a kitchen", "Спальня": "a bedroom", "Офис": "an office",
    "Библиотека": "bookshelves in a library", "Еда": "a meal on a table",
    "Автомобили": "cars on the road", "Велосипед": "a bicycle",
    "Поезд": "a train on railway tracks", "Самолёт": "a passenger airplane in flight",
    "Корабль": "a ship at sea", "Космический корабль": "a spaceship",
    "Лунный пейзаж": "the rocky surface of the moon",
    "Планета в небе": "a planet in the night sky",
    "Титры": "a text title on a plain solid background", "Дорожный знак": "a road sign with text on it",
    "Карта": "a map of the world", "Диаграмма": "a graph with data and numbers",
    "Экран компьютера": "a desktop computer monitor on a desk", "Абстракция": "abstract shapes and patterns",
}

# Keep the original batch intact. Dynamic int8 quantization depends on its neighbours.
# For objects and actions, vary the capture style without changing the subject.
STYLES = ("a photo of {}", "a scene from a film featuring {}",
          "a still from a black and white movie showing {}", "a scene from an animated movie featuring {}")
TOPIC_REVISION = 2
TITLE_ONLY = "Титры"
TOPIC_CACHE = "clip-topics-v1.bin"
VECTOR_SIZE = 512
BROAD = {"Животные", "Транспорт", "Анимация", "Графика", "Интерьер", "Текст"}
FAMILIES = {
    "Животные": {"Кошка", "Собака", "Лошади", "Птицы", "Крылатое существо"},
    "Транспорт": {"Автомобили", "Велосипед", "Поезд", "Самолёт", "Корабль"},
}
# Cosine thresholds are uncalibrated safeguards for this model, not probabilities.
NEAR_TIE = .002
MIN_SIMILARITY = .22


def scene_bank(text):
    variants = np.stack([text([style.format(cue) for cue in SCENES.values()]) for style in STYLES])
    result = unit(variants.mean(0))
    # Film-style prompts often predict title cards on any archival film.
    index = list(SCENES).index(TITLE_ONLY)
    result[index] = variants[0, index]
    return result


def topic_vectors(text):
    """Only fixed hypotheses belong here. User descriptions are always encoded per video."""
    return text([STYLES[0].format(cue) for cue in LABELS.values()]), scene_bank(text)


def topic_digest(payload):
    # Preserve key order inside the actual batches, including dynamic int8 neighbours.
    metadata = dict(model=REV, weights=WEIGHTS, revision=TOPIC_REVISION, width=VECTOR_SIZE,
                    labels=list(LABELS.items()), scenes=list(SCENES.items()), styles=STYLES,
                    title_only=TITLE_ONLY, numpy=np.__version__, runtime=version("onnxruntime"),
                    tokenizer=version("tokenizers"))
    checksum = hashlib.sha256(json.dumps(metadata, sort_keys=True).encode("utf-8"))
    checksum.update(payload)
    return checksum.digest()


def prepare_topic_cache(text):
    # A fixed-length digest followed by two contiguous little-endian float32 matrices.
    # No object deserialization, and no arbitrary shapes or offsets from the file.
    matrix = np.concatenate(topic_vectors(text)).astype("<f4", copy=False)
    if matrix.shape != (len(LABELS) + len(SCENES), VECTOR_SIZE) or not np.isfinite(matrix).all():
        raise ValueError("Проверьте размерность и значения векторов CLIP.")
    payload = matrix.tobytes()
    with tempfile.TemporaryDirectory(dir=MODELS) as tmp:
        local = Path(tmp) / TOPIC_CACHE
        local.write_bytes(topic_digest(payload) + payload)
        local.chmod(0o644)
        local.replace(MODELS / TOPIC_CACHE)


def cached_topics():
    """Treat a missing, stale or damaged cache as a miss. Never write during analysis."""
    size = (len(LABELS) + len(SCENES)) * VECTOR_SIZE * 4
    try:
        path = MODELS / TOPIC_CACHE
        if not path.is_file():
            return None
        with path.open("rb") as stream:
            digest = stream.read(32)
            payload = stream.read(size + 1)
    except OSError:
        return None
    if len(payload) != size or digest != topic_digest(payload):
        return None
    matrix = np.frombuffer(payload, dtype="<f4").reshape(-1, VECTOR_SIZE)
    if not np.isfinite(matrix).all():
        return None
    return matrix[:len(LABELS)], matrix[len(LABELS):]


def topic(video, center, base, scenes, contrast):
    """Compare visual vectors only. Metadata is added to the text embedding downstream."""
    coarse = base @ video
    detail = scenes @ video
    first, second = np.argsort(-detail)[:2]
    best = int(coarse.argmax())
    broad = list(LABELS)[best]
    label, runner = list(SCENES)[first], list(SCENES)[second]
    high = max(coarse[best], detail[first])
    unknown = ("Тема не определена", high, "an unidentified scene", "uncertain")
    if contrast < .01:
        return "Низкий контраст", high, "a low contrast frame", "contrast"
    if high < MIN_SIMILARITY:
        return unknown
    # An existing concrete label wins a tie. Refine generic style/genre matches.
    if broad not in BROAD and coarse[best] >= detail[first] - NEAR_TIE:
        return broad, coarse[best], LABELS[broad], "base"
    if detail[first] < MIN_SIMILARITY:
        return unknown
    if detail[first] - detail[second] < NEAR_TIE:
        for name, members in FAMILIES.items():
            if label in members and runner in members:
                score = coarse[list(LABELS).index(name)]
                if score >= MIN_SIMILARITY:
                    return name, score, LABELS[name], "family"
                return unknown
        if int((scenes @ center).argmax()) not in (first, second):
            return unknown
    return label, detail[first], SCENES[label], "scene"


FPS = 2
AUDIO_RATE = 8000
FF_INPUT = ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist",
            "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm"]
FF = ["ffmpeg", "-nostdin", "-y", "-filter_threads", "1", "-threads", "2", *FF_INPUT]


def models(download=False):
    for name, expected in WEIGHTS.items():
        path = MODELS / Path(name).name
        if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == expected:
            continue
        if not download:
            raise ValueError(f"Нет проверенной модели {path.name}. Запустите analyze.py --download-models")
        MODELS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=MODELS) as tmp:
            local = Path(tmp) / path.name
            with urllib.request.urlopen(f"{BASE}/{name}", timeout=120) as response, local.open("wb") as f:
                shutil.copyfileobj(response, f)
            if hashlib.sha256(local.read_bytes()).hexdigest() != expected:
                raise ValueError(f"SHA-256 не совпал для {name}")
            local.replace(path)


def run(*args):
    return subprocess.run(args, timeout=90, check=True, capture_output=True).stdout


def probe(path):
    if not path.is_file() or path.stat().st_size > 250 * 1024 ** 2:
        raise ValueError("Ожидается локальное видео до 250 МиБ")
    data = json.loads(run("ffprobe", *FF_INPUT, "-show_entries",
                          "stream=codec_type,width,height,duration:stream_disposition=attached_pic:"
                          "stream_side_data=rotation:format=duration",
                          "-of", "json", str(path)))
    streams = data.get("streams", [])
    video = next((s for s in streams if s["codec_type"] == "video"), None)
    if not video or video.get("disposition", {}).get("attached_pic"):
        raise ValueError("В файле нет видеодорожки")
    seconds = video.get("duration")
    if seconds is None or seconds == "N/A":
        seconds = data.get("format", {}).get("duration", 0)
    duration = float(seconds)
    if not 6 <= duration <= 180:
        raise ValueError("Длительность видео должна быть от 6 до 180 секунд")
    width, height = video["width"], video["height"]
    if min(width, height) < 16 or max(width, height) > 4096 or width * height > 4096 * 2160:
        raise ValueError("Поддерживается разрешение до 4K")
    if any(abs(m.get("rotation", 0)) % 180 == 90 for m in video.get("side_data_list", [])):
        width, height = height, width
    scale = 320 / max(width, height)
    size = max(16, round(width * scale)), max(16, round(height * scale))
    return duration, any(s["codec_type"] == "audio" for s in streams), size


def decode(path, duration, has_audio, size):
    # Do not pad with black bars: these bias exposure, motion and cut scores.
    width, height = size
    data = run(*FF, "-i", str(path), "-map", "0:v:0", "-t", str(duration),
               "-vf", f"fps={FPS},scale={width}:{height}",
               "-frames:v", str(int(duration * FPS) + 1), "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
    frames = np.frombuffer(data, dtype=np.uint8).reshape(-1, height, width, 3)
    if len(frames) < int(duration * FPS) - 1:
        raise ValueError("Видео повреждено или неполно")
    audio = None
    if has_audio:
        pcm = run(*FF, "-i", str(path), "-map", "0:a:0", "-t", str(duration),
                  "-ac", "1", "-ar", str(AUDIO_RATE), "-f", "s16le", "-")
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    return frames, audio


def segments(frames, duration):
    """Pick a visual cut near each regular boundary, otherwise keep the time grid."""
    pixels = frames[:, ::5, ::5, :].astype(np.float32) / 255
    diffs = np.abs(np.diff(pixels, axis=0)).mean(axis=(1, 2, 3))
    count = min(12, max(3, round(duration / 5)))
    step = duration / count
    threshold = max(0.045, float(np.median(diffs)) * 2.5)
    edges = [0.0]
    for i in range(1, count):
        target = i * step
        indices = np.where(np.abs((np.arange(len(diffs)) + 1) / FPS - target) <= step * .25)[0]
        if len(indices):
            best = indices[np.argmax(diffs[indices])]
            if diffs[best] >= threshold:
                target = (best + 1) / FPS
        edges.append(round(target, 3))
    edges.append(round(duration, 3))
    return list(zip(edges, edges[1:]))


def unit(x):
    return x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1e-8)


def clip_model():
    import onnxruntime as ort
    from tokenizers import Tokenizer
    ort.disable_telemetry_events()
    cfg = ort.SessionOptions()
    cfg.intra_op_num_threads = 2
    cfg.inter_op_num_threads = 1

    def session(kind):
        return ort.InferenceSession(str(MODELS / (kind + "_model_quantized.onnx")), cfg,
                                    providers=["CPUExecutionProvider"])

    vision, language = session("vision"), session("text")
    tokenizer = Tokenizer.from_file(str(MODELS / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=77)
    tokenizer.enable_padding(pad_id=49407, pad_token="<|endoftext|>")

    def text(strings):
        ids = np.array([t.ids for t in tokenizer.encode_batch(strings)], dtype=np.int64)
        return unit(language.run(["text_embeds"], {"input_ids": ids})[0])

    def image(rgb):
        frames = np.array([np.asarray(ImageOps.fit(Image.fromarray(f), (224, 224),
                                     method=Image.Resampling.BICUBIC)) for f in rgb], dtype=np.float32)
        x = (frames / 255 - np.array([.48145466, .4578275, .40821073], dtype=np.float32))
        x /= np.array([.26862954, .26130258, .27577711], dtype=np.float32)
        return unit(vision.run(["image_embeds"], {"pixel_values": x.transpose(0, 3, 1, 2)})[0])

    return image, text


def frame_features(frames, audio, a, b):
    luma = frames[:, ::3, ::3].astype(np.float32) @ np.array([.299, .587, .114], np.float32) / 255
    motion = float(np.mean(np.abs(np.diff(luma, axis=0)))) if len(luma) > 1 else 0
    brightness = float(luma.mean())
    contrast = float(np.mean(np.std(luma, axis=(1, 2))))
    sharpness = float(np.mean(np.abs(np.diff(luma, axis=2))))
    quality = (.35 * (1 - abs(2 * brightness - 1)) + .35 * min(1, contrast / .2)
               + .30 * min(1, sharpness / .045))
    db = peak = None
    if audio is not None:
        x = audio[round(a * AUDIO_RATE):round(b * AUDIO_RATE)]
        if len(x):
            db = round(float(20 * np.log10(max(1e-5, np.sqrt(np.mean(x ** 2))))), 2)
            peak = round(float(20 * np.log10(max(1e-5, np.max(np.abs(x))))), 2)
    return quality, dict(motion=round(motion, 5), brightness=round(brightness, 5),
                         contrast=round(contrast, 5), sharpness=round(sharpness, 5),
                         audioDb=db, peakDb=peak, hasAudio=db is not None)


def vector(embedding):
    return np.round(embedding.astype(float), 6).tolist()


def export(path, target, start, end):
    seconds = f"{end-start:.3f}"
    scale = "scale=w='min(960,iw)':h='min(960,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
    run(*FF, "-ss", str(start), "-i", str(path), "-t", seconds, "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", scale, "-r", "24", "-map_metadata", "-1", "-map_chapters", "-1", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-threads", "2", "-preset", "veryfast", "-crf", "23",
        "-c:a", "aac", "-ac", "2", "-b:a", "96k", "-movflags", "+faststart", str(target.with_suffix(".mp4")))
    run(*FF, "-ss", f"{(end-start)/2:.3f}", "-i", str(target.with_suffix(".mp4")),
        "-map", "0:v:0", "-frames:v", "1", "-q:v", "3", str(target.with_suffix(".jpg")))
    if not target.with_suffix(".jpg").exists():
        raise ValueError("Не удалось извлечь кадр")


def analyze(path, out, title="", description=""):
    started = time.monotonic()
    duration, has_audio, size = probe(path)
    models()
    out.mkdir(parents=True, exist_ok=True)
    frames, audio = decode(path, duration, has_audio, size)
    regions = segments(frames, duration)
    image, text = clip_model()
    taxonomy, scenes = cached_topics() or topic_vectors(text)
    meta = (title[:160] + " " + description[:512]).strip()
    cues = []
    clips = []
    for i, (a, b) in enumerate(regions, 1):
        selected = frames[round(a * FPS):round(b * FPS)]
        quality, features = frame_features(selected, audio, a, b)
        indices = np.rint(np.linspace(0, len(selected)-1, 3)).astype(int)
        vectors = image(selected[indices])
        pooled = unit(vectors.mean(axis=0))
        label, similarity, cue, policy = topic(pooled, vectors[1], taxonomy, scenes, features["contrast"])
        cues.append("a photo of " + cue)
        change = float(np.clip(1 - vectors[0] @ vectors[-1], 0, 1))
        features.update(label=label, labelPolicy=policy, clipSimilarity=round(float(similarity), 5),
                        semanticChange=round(change, 5), frameCount=len(selected))
        # Transparent prioritisation heuristic, not a probability of engagement.
        movement = min(1, features["motion"] / .09)
        sound = .5 if features["audioDb"] is None else float(np.clip((features["audioDb"] + 55) / 35, 0, 1))
        semantic = float(np.clip((similarity - .15) / .16, 0, 1))
        if policy in ("uncertain", "contrast"):
            semantic = 0
        appeal = .35 * quality + .2 * movement + .15 * min(1, change / .25) + .2 * semantic + .1 * sound
        reason = "Динамичный фрагмент" if movement >= .55 else "Спокойный фрагмент"
        if policy == "uncertain":
            reason += ". Тему стоит уточнить при просмотре."
        elif policy == "contrast":
            reason += ". Контраст слишком низкий для выбора темы."
        else:
            reason += f". Тема по оценке CLIP — «{label}»."
        cid = f"c{i:02d}"
        export(path, out / cid, a, b)
        clips.append(dict(id=cid, start=a, end=b, title=f"{i:02d} · {label}", reason=reason,
                          appeal=round(float(appeal), 5), quality=round(float(quality), 5),
                          imageEmbedding=vector(vectors[1]), videoEmbedding=vector(pooled),
                          features=features))
    # Encode only selected cues with metadata. This limits memory for long descriptions.
    context = text([p + ". " + meta for p in cues] if meta else cues)
    for clip, embedding in zip(clips, context):
        clip["textEmbedding"] = vector(embedding)
    return dict(duration=duration, engine="CLIP ViT-B/32 · ONNX int8 · CPU", modelRevision=REV, topicRevision=TOPIC_REVISION,
                elapsedSec=round(time.monotonic() - started, 3), clips=clips)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--download-models", action="store_true")
    p.add_argument("--prepare-topic-cache", action="store_true",
                   help="Precompute fixed CLIP prompt vectors in CINATRA_MODELS for read-only use")
    p.add_argument("input", type=Path, nargs="?")
    p.add_argument("out", type=Path, nargs="?")
    p.add_argument("--title", default="")
    p.add_argument("--description", default="")
    args = p.parse_args()
    if args.download_models or args.prepare_topic_cache:
        models(download=args.download_models)
        if args.prepare_topic_cache:
            _, text = clip_model()
            prepare_topic_cache(text)
            print(json.dumps({"cache": TOPIC_CACHE, "rows": len(LABELS) + len(SCENES)}))
        return
    if args.input is None or args.out is None:
        p.error("INPUT_FILE OUTPUT_DIR required")
    data = analyze(args.input.resolve(), args.out.resolve(), args.title, args.description)
    tmp = args.out / "analysis.json.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    tmp.replace(args.out / "analysis.json")
    print(json.dumps({"clips": len(data["clips"]), "elapsedSec": data["elapsedSec"]}))


if __name__ == "__main__":
    try:
        main()
    except subprocess.SubprocessError:
        sys.exit("Не удалось обработать файл. Поддерживается MP4, MOV и WebM.")
    except (OSError, ValueError) as error:
        sys.exit(str(error))
