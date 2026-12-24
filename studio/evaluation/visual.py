"""Read-only comparison on public fixtures. No catalog text is added to candidate features."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")

import numpy as np
from PIL import Image, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import analyze
import semantic


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def unit(x):
    return x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1e-8)


def quantize(x):
    return unit(np.floor(.5 + x.astype(np.float64)*127/np.abs(x).max(axis=1, keepdims=True)).astype(np.float32))


def count(positions):
    ranks = np.asarray(positions)
    return dict(n=len(ranks), hit1=int(sum(ranks <= 1)), hit3=int(sum(ranks <= 3)),
                hit10=int(sum(ranks <= 10)), mrr=round(float(np.mean(1/ranks)), 4))


def text_search(similarity, labels, target):
    # One class per file. Keep the unlabeled demo as a distractor.
    scores = np.stack([np.sort(similarity[:, labels == j], axis=1)[:, -3:].mean(1)
                       for j in range(labels.max()+1)], axis=1)
    # Stable ordering for ties.
    order = np.argsort(-scores, kind="stable")
    return count(np.argmax(order == target[:, None], axis=1)+1)


def same_work(x, labels, groups):
    # Exclude every scene of the query file. A different episode of the film
    # can share cast, lighting or style. This is not a viewer rating.
    related = (groups[:, None] == groups[None, :]) & (labels[:, None] != labels[None, :])
    eligible = related.any(1)
    scores = np.where(labels[:, None] == labels[None, :], -np.inf, x @ x.T)
    order = np.argsort(-scores[eligible], kind="stable")
    return count(1+np.argmax(np.take_along_axis(related[eligible], order, 1), axis=1))


def chunks(values, size=6):
    for pos in range(0, len(values), size):
        yield values[pos:pos+size]


def experimental(path, files, queries):
    """Compare CPU int8 checkpoints on the central JPEG. The revision pins are in SEMANTIC.md."""
    import onnxruntime as ort
    from tokenizers import Tokenizer
    sig = path/"siglip2-base-patch16-224-ONNX"
    dino = path/"dinov2-with-registers-small"

    def verified(file, checksum):
        with file.open("rb") as f:
            if hashlib.file_digest(f,"sha256").hexdigest()!=checksum:
                raise ValueError("Unexpected model digest")
        return str(file)

    def session(file, checksum):
        ort.disable_telemetry_events()
        config = ort.SessionOptions()
        config.intra_op_num_threads = 2
        config.inter_op_num_threads = 1
        return ort.InferenceSession(verified(file,checksum), config,providers=["CPUExecutionProvider"])

    model = session(sig/"onnx/text_model_quantized.onnx","3a0603d3a00c05a80a6ded4743c16aaac7b1e62cdcc7e362e7ce418659b96400")
    tok = Tokenizer.from_file(verified(sig/"tokenizer.json",
                              "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322"))
    tok.enable_truncation(max_length=64)
    tok.enable_padding(length=64,pad_id=0,pad_token="<pad>")
    vectors = []
    for batch in chunks(queries):
        ids = np.array([t.ids for t in tok.encode_batch([s.lower().strip() for s in batch])],np.int64)
        vectors.append(model.run(["pooler_output"],{"input_ids":ids})[0])

    def images(dinov2):
        if dinov2:
            model = session(dino/"onnx/model_quantized.onnx",
                            "d7d5064eb17fd64cc6d1823198939180dd0ee7d274f78a12b9d6463037afacf9")
        else:
            model = session(sig/"onnx/vision_model_quantized.onnx",
                            "5f2b401c1a4fc095702a5d45348e17ad46c4f87064085365b43c6e8eaa5c0070")
        rows = []
        for part in chunks(files):
            batch = []
            for file in part:
                with Image.open(file) as image:
                    img = image.convert('RGB')
                    if dinov2:
                        img = ImageOps.fit(img,(256,256),method=Image.Resampling.BICUBIC).crop((16,16,240,240))
                        arr = np.array(img,np.float32)/255
                        arr = (arr-np.array([.485,.456,.406],np.float32))/np.array([.229,.224,.225],np.float32)
                    else:
                        arr = np.array(img.resize((224,224),Image.Resampling.BILINEAR),np.float32)/127.5-1
                batch.append(arr)
            values = model.run(None,{'pixel_values':np.stack(batch).transpose(0,3,1,2)})
            rows.append(values[0][:,0] if dinov2 else values[1])
        return unit(np.concatenate(rows))
    return unit(np.concatenate(vectors)), images(False), images(True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", required=True, type=Path, help="Public showcase folder")
    parser.add_argument("--demo", required=True, type=Path)
    parser.add_argument("--models", default=os.environ.get("CINATRA_QUERY_MODEL"), type=Path)
    parser.add_argument("--experimental", type=Path, help="Optional local SigLIP 2 and DINOv2 folders")
    args = parser.parse_args()
    if not args.models:
        parser.error("Set CINATRA_QUERY_MODEL or provide --models")
    manifest = read(args.library/"manifest.json")
    jobs = [{"id":"demo"}]+[j for j in manifest if not j.get("studioOnly")]
    labels, groups, files, images, clips = [], [], [], [], []
    for i, job in enumerate(jobs):
        directory = args.demo if i==0 else args.library/job["id"]
        for row in read(directory/"analysis.json")["clips"]:
            labels.append(i)
            groups.append(str(job.get("sourceId") or job.get("groupId") or job["id"]))
            files.append(directory/(row["id"]+".jpg"))
            images.append(row["imageEmbedding"])
            clips.append(row["videoEmbedding"])
    queries = [j.get("description","")[:240] for j in jobs]
    target = np.array([i for i, text in enumerate(queries) if text],dtype=int)
    if not len(target) or len(set(groups))==len(jobs):
        parser.error("This survey needs public descriptions and multi-episode films")
    labels, groups = np.asarray(labels), np.asarray(groups)
    images, clips = (unit(np.asarray(x,np.float32)) for x in (images,clips))
    _, base = analyze.clip_model()
    direct = np.concatenate([base(batch) for batch in chunks(queries)])[target]
    model = semantic.Encoder(args.models)
    multi = np.stack([model.raw(queries[i]) for i in target])
    intent = quantize(unit(multi-.5*model.center))
    pairs = {"clipCenter":direct @ images.T,"clipPool":direct @ clips.T,
             "multiCenter":multi @ images.T,"multiPool":multi @ clips.T,
             "deployed":intent @ (.5*quantize(images)+.5*quantize(clips)).T}
    recall = {"clipCenter":images, "clipPool":clips}
    if args.experimental:
        text, visual, dino = experimental(args.experimental,files,queries)
        pairs["siglip2"] = text[target] @ visual.T
        recall.update(siglip2=visual, dinov2=dino)
    print(json.dumps({"scenes":len(labels), "works":len(set(groups)), "sources":len(jobs),
                      "episodes":{k:text_search(x,labels,target) for k,x in pairs.items()},
                      "otherEpisode":{k:same_work(x,labels,groups) for k,x in recall.items()}}, indent=2))


if __name__ == "__main__":
    main()
