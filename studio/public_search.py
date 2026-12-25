"""Build an immutable public text index or answer private text queries on stdin.

Only the explicit --download mode uses the network. The index contains public
metadata, text-search vectors and scene context vectors, never user data.
"""

import argparse
import base64
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

import numpy as np

import semantic

E5 = "intfloat/multilingual-e5-small"
REV = "614241f622f53c4eeff9890bdc4f31cfecc418b3"
FILES = {
    "tokenizer.json": (17082730, "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"),
    "onnx/model_qint8_avx512_vnni.onnx": (
        118346824,
        "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88",
    ),
}
INPUTS = (
    "official-scenes.json",
    "official/titles-ru.json",
    "official/labels-ru.json",
    "official/descriptions.json",
    "official/contexts.json",
)
WIDTH = 512 + 384
METHOD = "clip-e5-symmetric-v1"


def e5_files(folder, download=False):
    semantic.models(folder, download, repository=E5, revision=REV, files=FILES)


class Encoders:
    def __init__(self, clip, text):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        e5_files(text)
        self.clip = semantic.Encoder(clip)
        self.tokens = Tokenizer.from_file(str(text / "tokenizer.json"))
        self.tokens.enable_truncation(max_length=96)
        options = ort.SessionOptions()
        options.inter_op_num_threads = 1
        options.intra_op_num_threads = 1
        self.model = ort.InferenceSession(
            str(text / "onnx/model_qint8_avx512_vnni.onnx"), options, providers=["CPUExecutionProvider"]
        )

    def raw(self, value):
        if not isinstance(value, str) or not value.strip() or len(value) > 512:
            raise ValueError("Invalid document text")
        value = value.strip()
        photo = semantic.normalize(self.clip.raw(value) - 0.5 * self.clip.center)
        # Symmetric similarity uses query: on both sides, per the E5 model card.
        ids = self.tokens.encode("query: " + value)
        words = np.array([ids.ids], np.int64)
        mask = np.array([ids.attention_mask], np.int64)
        states = self.model.run(
            ["last_hidden_state"],
            {"input_ids": words, "attention_mask": mask, "token_type_ids": np.zeros_like(words)},
        )[0][0]
        sentence = semantic.normalize(states[mask[0].astype(bool)].mean(axis=0))
        return np.concatenate((photo, sentence))


def representation(raw, center):
    # Equal energy for the two spaces. One cosine in the serving graph gives
    # their average up to the final signed 8-bit quantisation.
    diff = raw - center
    return np.concatenate((semantic.normalize(diff[:512]), semantic.normalize(diff[512:])))


def project(raw, center):
    return semantic.pack(representation(raw, center), WIDTH)


def mean(cache, values):
    # Count each occurrence; identical captions are embedded only once.
    center = np.mean([cache[t] for t in values], axis=0, dtype=np.float64).astype(np.float32)
    center[:512] *= 1.25
    return center


def add_contexts(rows, contexts, model, cache, center):
    # Center each view separately. Otherwise short queries attract short
    # documents regardless of what happens in the scene. Keep the free-text
    # query index unchanged; it still needs names for precise lookups.
    centers = []
    for col in (0, 1):
        values = [v[col] for v in contexts.values() if v[col]]
        for text in dict.fromkeys(values):
            if text not in cache:
                cache[text] = model.raw(text)
        centers.append(mean(cache, values) if values else None)
    for row in rows:
        brief, story = contexts[row["id"]]
        if not (brief or story):
            continue
        caption = row["fields"]["caption"]
        combined = np.zeros(WIDTH, np.float32)
        for value, origin, weight in (
            (brief, centers[0], 0.31),
            (story, centers[1], 0.56),
            (caption, center, 0.13),
        ):
            if value:
                combined += weight * representation(cache[value], origin)
        row["related"] = semantic.pack(combined, WIDTH)


def source(library):
    payload = [(library / name).read_bytes() for name in INPUTS]
    revision = hashlib.sha256(b"".join(hashlib.sha256(b).digest() for b in payload)).hexdigest()
    rows, titles, labels, descriptions, contexts = map(json.loads, payload)
    unique = set()
    entries = []
    for item in rows:
        key = item["videoId"]
        group = item["movieId"]
        if key in unique:
            raise ValueError("Duplicate public ID")
        unique.add(key)
        fields = {
            "name": titles[group],
            "label": labels.get(key, ""),
            "caption": descriptions["entries"][key][1],
            "heading": item["title"],
        }
        entries.append({"id": key, "group": group, "fields": fields})
    if not entries or len(entries) > 16384:
        raise ValueError("Invalid table size")
    if (
        not isinstance(contexts, dict)
        or set(contexts) != unique
        or any(
            not isinstance(pair, list)
            or len(pair) != 2
            or any(
                not isinstance(value, str) or len(value) > 512 or (value and not value.strip())
                for value in pair
            )
            for pair in contexts.values()
        )
    ):
        raise ValueError("Invalid public contexts")
    return revision, entries, contexts


def encoders():
    return Encoders(Path(os.environ["CINATRA_QUERY_MODEL"]), Path(os.environ["CINATRA_TEXT_MODEL"]))


def seal(folder):
    h = hashlib.sha256()
    for name in ("centers.json", "entries.json"):
        p = folder / name
        if p.is_symlink() or not p.is_file():
            raise ValueError("Missing index")
        h.update(name.encode() + b"\0")
        with p.open("rb") as f:
            h.update(hashlib.file_digest(f, "sha256").digest())
    return h.hexdigest()


# The service accepts the two sealed files up to this combined size.
MAX_INDEX_BYTES = 48 << 20


def candidate_table(rows, width, *, per_row=512, budget=2_000_000):
    """Conservative, complete range joins on the same signed bytes as serving.

    Compute in blocks, in original row order. Oversized lists fall back to an
    exact scan at query time. Never write the first k hits of an incomplete row.
    """
    positions = [i for i, row in enumerate(rows) if "related" in row]
    if not positions:
        return None
    coords = np.asarray(positions)
    values = np.empty((len(positions), width), np.float64)
    for i, pos in enumerate(positions):
        raw = base64.b64decode(rows[pos]["related"], validate=True)
        if len(raw) != width:
            raise ValueError("Wrong vector size")
        values[i] = np.frombuffer(raw, np.int8)
    norms = np.linalg.norm(values, axis=1)
    if np.any(norms == 0):
        raise ValueError("Empty context vector")
    values /= norms[:, None]
    floor = 0.30
    table = {}
    for start in range(0, len(values), 192):
        # The margin covers differences from the serving cosine kernel.
        hits = values[start : start + 192] @ values.T >= floor - 0.001
        for i, match in enumerate(hits, start):
            count = int(np.count_nonzero(match))
            if count <= min(per_row, budget):
                table[rows[positions[i]]["id"]] = coords[match].tolist()
                budget -= count
        if budget == 0:
            break
    return {"floor": floor, "rows": table} if table else None


def encode_index(manifest, query):
    def serialize(obj):
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()

    meta, index = serialize(query), serialize(manifest)
    if len(meta) + len(index) > MAX_INDEX_BYTES and "neighbors" in manifest:
        del manifest["neighbors"]
        index = serialize(manifest)
    if len(meta) + len(index) > MAX_INDEX_BYTES:
        raise ValueError("Public index exceeds serving size limit")
    return {"entries.json": index, "centers.json": meta}


def build(library, folder, model):
    if folder.exists():
        raise FileExistsError(folder)
    revision, rows, contexts = source(library)
    center = None
    if model:
        # Estimate both means from English catalogue labels only. Human
        # translations are searchable fields, never dense training examples.
        values = [r["fields"]["caption"] for r in rows if r["fields"]["caption"]]
        if not values:
            raise ValueError("No descriptions")
        cache = {t: model.raw(t) for t in dict.fromkeys(values)}
        center = mean(cache, values)
        for row in rows:
            caption = row["fields"]["caption"]
            if caption:
                row["vector"] = project(cache[caption], center)
        add_contexts(rows, contexts, model, cache, center)
    summary = {"revision": revision, "width": WIDTH if model else 0}
    manifest = {**summary, "version": 1, "rows": rows}
    neighbors = candidate_table(rows, summary["width"])
    if neighbors:
        manifest["neighbors"] = neighbors
    query = {**summary, "method": METHOD if model else None, "center": center.tolist() if model else []}
    with tempfile.TemporaryDirectory(dir=folder.parent) as stage:
        target = Path(stage) / "public"
        target.mkdir()
        for file, content in encode_index(manifest, query).items():
            (target / file).write_bytes(content)
        (target / "sha256").write_text(seal(target), encoding="ascii")
        target.rename(folder)
    return {
        **summary,
        "size": len(rows),
        "vectors": sum("vector" in r for r in rows),
        "references": sum("related" in r for r in rows),
        "indexedReferences": len(manifest.get("neighbors", {}).get("rows", {})),
    }


def serve(folder):
    if seal(folder) != (folder / "sha256").read_text(encoding="ascii"):
        raise ValueError("Index mismatch")
    manifest = json.loads((folder / "centers.json").read_bytes())
    center = np.asarray(manifest["center"], dtype=np.float32)
    if manifest["method"] != METHOD or center.shape != (WIDTH,) or not np.isfinite(center).all():
        raise ValueError("Wrong encoder revision")
    encoder = encoders()
    print(json.dumps({"ready": True, "revision": manifest["revision"]}), flush=True)
    for line in sys.stdin:
        try:
            response = {"vector": project(encoder.raw(json.loads(line)), center)}
        except Exception:  # noqa: BLE001 - keep the worker alive and never echo a private query
            response = {"error": True}
        print(json.dumps(response), flush=True)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    action = cli.add_mutually_exclusive_group(required=True)
    action.add_argument("--download", action="store_true")
    action.add_argument("--build", action="store_true")
    action.add_argument("--lexical", action="store_true")
    action.add_argument("--serve", action="store_true")
    cli.add_argument("--models", type=Path, required=True)
    cli.add_argument("--library", type=Path, default=Path(__file__).resolve().parent / "library")
    args = cli.parse_args()
    if args.download:
        e5_files(args.models, True)
        print(E5, REV)
    elif args.serve:
        serve(args.models)
    else:
        print(json.dumps(build(args.library, args.models, encoders() if args.build else None)))


if __name__ == "__main__":
    main()
