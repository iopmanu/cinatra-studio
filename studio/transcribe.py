"""Local Russian speech detection on the studio's original clip timeline."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

MODEL = "vosk-model-small-ru-0.22"
URL = f"https://alphacephei.com/vosk/models/{MODEL}.zip"
ARCHIVE_SHA256 = "961d5ff98a17f4aa6de69864d0aa71fa5bac682301d2b5d17a3f24c5c99a46d4"
ARCHIVE_BYTES = 46_236_750
# Only these files can be installed. Verify again on inference, including read-only mounts.
MODEL_FILES = {
    "README": "b662517cacda14945e159538d6dd8faff23bd706e024c4fb338b6013c9939b9e",
    "am/final.mdl": "36d67b53dc90d96ea48097f9e17e7c5937689ad76cb8bed25091317bbaf25919",
    "conf/mfcc.conf": "1e2228006d01d805ad1c267fee9f79709ca87ac51bd82b0e3f5c69ba543f0fc4",
    "conf/model.conf": "dd7178da0e99fdbe489816c1e9702c3daa28e02accacc2993e0becb7af33b80c",
    "graph/Gr.fst": "189b4f67c69eb34b9d8b47b12f184665e5445667ca5264579b61c6b9eb2cef1e",
    "graph/HCLr.fst": "0b096f4676f306aa3e60d2244ef1e24c5c699b8794acf3c3946b59bcc9dca831",
    "graph/disambig_tid.int": "c3af3dbc5eb301c4b282480d785c04b1642a8db83210a12332e9790e50146fd2",
    "graph/phones/word_boundary.int": "23081404fe1cc7338c013a4beec133637147d60472c06ab64ff88ee3d028a7b5",
    "ivector/final.dubm": "7dffe22bd992d7274fba925632bded4756d82dfd9b962d3c703110251fdf35b8",
    "ivector/final.ie": "94f2558d00fe199ac01409281352eb16707ec075baaf9cc0d7b53011583cfa0e",
    "ivector/final.mat": "956577d396b636fe359b4321f10df5ed6a76bdfdec366b4a2b7d3242e524f04f",
    "ivector/global_cmvn.stats": "c600cbf4acfbfac99d587040d48dc31129cd635b112ff15bfa2e9d3b0cece1f8",
    "ivector/online_cmvn.conf": "a2f3571754b64297cb7efb2e7ca3df61995c5a45fcbb97188f90613552bb2dfe",
    "ivector/splice.conf": "9f0c5f7c82d18eaf25d8bce470efa9f7741f88411fe428774bc0a9bb69a24756",
}
RATE = 16_000
BYTES_PER_MS = 2 * RATE // 1000


def check_model(path):
    if not path.is_dir() or path.is_symlink():
        return False
    for item in path.rglob("*"):
        if item.is_symlink() or (not item.is_dir() and item.relative_to(path).as_posix() not in MODEL_FILES):
            return False
    for name, expected in MODEL_FILES.items():
        file = path / name
        if not file.is_file():
            return False
        with file.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                return False
    return True


def model_path():
    root = os.environ.get("CINATRA_SPEECH")
    if not root:
        raise ValueError("Задайте CINATRA_SPEECH с путём к каталогу моделей.")
    return Path(root) / MODEL


def prepare_model(archive=None):
    destination = model_path()
    if destination.is_symlink() or destination.exists():
        if check_model(destination):
            return destination
        raise ValueError("Каталог модели изменён. Для установки выберите пустой каталог.")
    root = destination.parent
    if not root.exists():
        root.mkdir(parents=True)
        root.chmod(0o755)
    with TemporaryDirectory(dir=root) as work:
        if archive is None:
            archive = Path(work) / "download.zip"
            with urlopen(URL, timeout=60) as response, archive.open("xb") as target:
                if not response.url.startswith("https://"):
                    raise ValueError("Загрузите архив по HTTPS.")
                written = 0
                while chunk := response.read(1024 * 1024):
                    written += len(chunk)
                    if written > ARCHIVE_BYTES:
                        raise ValueError("Неожиданный размер архива Vosk.")
                    target.write(chunk)
        with archive.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != ARCHIVE_SHA256:
                raise ValueError("Неверная контрольная сумма архива Vosk.")
            with ZipFile(file) as zip_file:
                staging = Path(work) / MODEL
                # Never use archive paths as output filenames.
                for name in MODEL_FILES:
                    output = staging / name
                    output.parent.mkdir(parents=True, exist_ok=True)
                    with zip_file.open(f"{MODEL}/{name}") as src, output.open("xb") as dst:
                        shutil.copyfileobj(src, dst)
                    output.chmod(0o644)
        if not check_model(staging):
            raise ValueError("Файлы модели не прошли проверку.")
        staging.chmod(0o755)
        for item in staging.rglob("*"):
            if item.is_dir():
                item.chmod(0o755)
        staging.rename(destination)
    return destination


def milliseconds(value):
    if type(value) not in (float, int) or not math.isfinite(value) or not 0 <= value <= 7200:
        raise ValueError("Некорректная длительность видео.")
    return round(value * 1000)


def timeline(folder):
    manifest = folder / "analysis.json"
    if manifest.is_symlink() or manifest.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("Недоступен анализ видео.")
    data = json.loads(manifest.read_text(encoding="utf-8"))
    duration = milliseconds(data["duration"])
    clips = data["clips"]
    if not isinstance(clips, list) or not 1 <= len(clips) <= 24:
        raise ValueError("Нет списка сцен.")
    spans = []
    seen = set()
    for clip in clips:
        cid = clip["id"]
        if not isinstance(cid, str) or not re.fullmatch(r"c[0-9]{2}", cid) or cid in seen:
            raise ValueError("Неверный номер сцены.")
        seen.add(cid)
        file = folder / f"{cid}.mp4"
        if file.is_symlink() or not file.is_file():
            raise ValueError("Нет файла сцены.")
        start, end = milliseconds(clip["start"]), milliseconds(clip["end"])
        if not start < end <= duration or end - start > 180_000:
            raise ValueError("Неверные границы сцены.")
        spans.append((start, end, file))
    if sum(end-start for start, end, _ in spans) > 300_000:
        raise ValueError("Для распознавания выберите не более пяти минут сцен.")
    spans.sort()
    if any(a[1] > b[0] for a, b in zip(spans, spans[1:])):
        raise ValueError("Сцены перекрываются.")
    return duration, spans


def decode(file, length_ms):
    local_mp4 = ["-v", "error", "-protocol_whitelist", "file", "-f", "mov"]
    audio_track = subprocess.run(
        ["ffprobe", *local_mp4, "-select_streams", "a:0", "-show_entries", "stream=index",
         "-of", "csv=p=0", str(file)],
        check=True, capture_output=True, timeout=5,
    )
    if not audio_track.stdout.strip():
        return None
    audio = subprocess.run(
        ["ffmpeg", "-nostdin", *local_mp4, "-threads", "1", "-filter_threads", "1", "-i", str(file),
         "-map", "0:a:0", "-t", f"{length_ms / 1000:.3f}", "-af", f"aresample={RATE}:first_pts=0",
         "-ac", "1", "-ar", str(RATE), "-f", "s16le", "pipe:1"],
        check=True, capture_output=True, timeout=10,
    )
    return audio.stdout[:length_ms * BYTES_PER_MS]


def join_audio(duration, spans):
    # Absolute placement prevents drift from AAC padding, short tracks and missing audio.
    pcm = bytearray(duration * BYTES_PER_MS)
    any_track = False
    for start, end, file in spans:
        chunk = decode(file, end - start)
        if chunk is not None:
            any_track = True
            offset = start * BYTES_PER_MS
            pcm[offset:offset + len(chunk)] = chunk
    return bytes(pcm) if any_track else None


def load_model(path):
    from vosk import Model, SetLogLevel

    SetLogLevel(-1)
    # Vosk's automatic language lookup can download models. Always give the checked local path.
    return Model(model_path=str(path))


def recognize(pcm, path, model=None):
    from vosk import KaldiRecognizer

    recognizer = KaldiRecognizer(model if model is not None else load_model(path), RATE)
    recognizer.SetWords(True)
    step = 250 * BYTES_PER_MS
    for pos in range(0, len(pcm), step):
        if recognizer.AcceptWaveform(pcm[pos:pos + step]):
            yield from json.loads(recognizer.Result()).get("result", [])
    yield from json.loads(recognizer.FinalResult()).get("result", [])


def captions(words, duration):
    cues = []
    for word in words:
        text = " ".join(word["word"].split())
        start = max(0, round(word["start"] * 1000))
        end = min(duration, round(word["end"] * 1000))
        if not text or text in ("[unk]", "<unk>") or len(text) > 300 or start >= end:
            continue
        if cues:
            last = cues[-1]
            if (start - last["endMs"] < 500 and end - last["startMs"] <= 5500
                    and len(last["text"]) + 1 + len(text) <= 68):
                last["text"] += " " + text
                last["endMs"] = max(last["endMs"], end)
                continue
            start = max(start, last["endMs"])
        if start < end and len(cues) < 500:
            cues.append({"startMs": start, "endMs": end, "text": text})
    return cues


def sparse_captions(spans, path):
    # Analyze only retained media. A new recognizer per window prevents speech
    # from being joined over a gap. Reuse one model for the whole film.
    model, cues, any_track = None, [], False
    for start, end, file in spans:
        pcm = decode(file, end-start)
        if pcm is None:
            continue
        any_track = True
        if pcm.count(0) == len(pcm):
            continue
        if model is None:
            model = load_model(path)
        for cue in captions(recognize(pcm, path, model), end-start):
            cues.append(dict(cue, startMs=start+cue["startMs"], endMs=start+cue["endMs"]))
            if len(cues) == 500:
                return cues, ""
    if not any_track:
        return [], "В сценах нет звуковой дорожки."
    return cues, "В сценах тишина." if model is None else ""


def warning(reason):
    return {"cues": [], "warning": reason + " Можно загрузить SRT вручную."}


def transcribe(folder):
    try:
        if not os.environ.get("CINATRA_SPEECH") or not check_model(model_path()):
            return warning("Русская модель распознавания не подключена.")
        duration, spans = timeline(folder)
        if duration > 180_000:
            cues, reason = sparse_captions(spans, model_path())
            if reason:
                return warning(reason)
        else:
            pcm = join_audio(duration, spans)
            if pcm is None:
                return warning("В сценах нет звуковой дорожки.")
            if pcm.count(0) == len(pcm):
                return warning("В сценах тишина.")
            cues = captions(recognize(pcm, model_path()), duration)
        # The music-only demo can elicit a lone conjunction ("и") even at high confidence.
        if not cues or (len(cues) == 1 and len(cues[0]["text"]) == 1):
            return warning("Не удалось распознать русскую речь.")
        return {"cues": cues, "warning": ""}
    except ImportError:
        return warning("Распознавание речи недоступно на сервере.")
    except Exception as error:
        # Native model and FFmpeg errors may contain local paths. Do not expose them or speech text.
        print("Speech recognition failed:", type(error).__name__, file=sys.stderr)
        return warning("Не удалось обработать звук.")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    action = cli.add_mutually_exclusive_group(required=True)
    action.add_argument("--download-model", action="store_true")
    action.add_argument("folder", nargs="?", type=Path)
    cli.add_argument("--archive", type=Path, help="Use a previously downloaded ZIP during installation")
    args = cli.parse_args()
    if args.download_model:
        print(prepare_model(args.archive))
    elif args.archive:
        cli.error("--archive requires --download-model")
    else:
        print(json.dumps(transcribe(args.folder), ensure_ascii=False))


if __name__ == "__main__":
    main()
