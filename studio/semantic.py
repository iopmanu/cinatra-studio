"""Offline multilingual queries in the existing CLIP ViT-B/32 space. No network during inference."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.request import urlopen

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
import numpy as np

MODEL = "sentence-transformers/clip-ViT-B-32-multilingual-v1"
REV = "58edf8cada9e398793dca955574a48cbb7f18be2"
FILES = {
    "tokenizer.json": (1961847, "5b4e1a8171c81dfd666ae40265b9530c6e0b3d53923fe8ac493dcc84229adf81"),
    "2_Dense/model.safetensors": (1572984, "d12568dc7300970a4d3dbb49068ad16cd89b99840b74b026f8e48071e9414f74"),
    "onnx/model_quint8_avx2.onnx": (135377779, "fbc8fbeaa5237d96bd1bf430057c70d34de8334a463e933a5faa305f6caeed9c"),
}


def verify(path, length, digest):
    if path.is_symlink() or not path.is_file() or path.stat().st_size != length:
        raise ValueError("Missing or incomplete model file")
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != digest:
            raise ValueError("Unexpected model checksum")


def models(folder, download=False, *, repository=MODEL, revision=REV, files=FILES):
    for name, (length, digest) in files.items():
        path = folder/name
        if download and not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=path.parent) as stage:
                tmp = Path(stage)/"artifact"
                with urlopen(f"https://huggingface.co/{repository}/resolve/{revision}/{name}", timeout=180) as r, tmp.open("xb") as f:
                    if not r.url.startswith("https://"):
                        raise ValueError("Expected HTTPS")
                    while piece := r.read(1024*1024):
                        if f.tell()+len(piece) > length:
                            raise ValueError("Unexpected model size")
                        f.write(piece)
                verify(tmp, length, digest)
                tmp.chmod(0o644)
                tmp.replace(path)
        verify(path, length, digest)


def projection(data):
    # The pinned checkpoint contains a single bias-free linear layer.
    offset = 8+int.from_bytes(data[:8], "little")
    field = json.loads(data[8:offset])["linear.weight"]
    if field != {"shape":[512, 768], "dtype":"F32", "data_offsets":[0, 512*768*4]}:
        raise ValueError("Invalid projection layout")
    return np.frombuffer(data, offset=offset, dtype="<f4").reshape(512, 768)


def normalize(vector):
    norm = np.linalg.norm(vector, axis=-1, keepdims=True)
    if not np.isfinite(norm).all() or np.any(norm < 1e-8):
        raise ValueError("Invalid query")
    return vector/norm


def pack(vector, width=512):
    if vector.shape != (width,) or not np.isfinite(vector).all() or not vector.any():
        raise ValueError("Invalid query vector")
    # Match Math.round on both sides of zero in ranker.mjs.
    values = np.floor(.5+127*vector.astype(np.float64)/np.abs(vector).max()).astype(np.int8)
    return base64.b64encode(values.tobytes()).decode("ascii")


class Encoder:
    def __init__(self, folder):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        from analyze import SCENES, LABELS

        models(folder)
        ort.disable_telemetry_events()
        cfg = ort.SessionOptions()
        cfg.intra_op_num_threads = 1
        cfg.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(folder/"onnx/model_quint8_avx2.onnx"), cfg,
                                            providers=["CPUExecutionProvider"])
        self.tokenizer = Tokenizer.from_file(str(folder/"tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=128)
        self.weights = projection((folder/"2_Dense/model.safetensors").read_bytes())
        # Fixed generic topics, independent of the catalog and users. Remove
        # part of the common direction to reduce frequently recurring hits.
        topics = sorted(set(SCENES) | set(LABELS))
        self.center = np.stack([self.raw(t) for t in topics]).mean(axis=0)

    def raw(self, text):
        tokens = self.tokenizer.encode(text)
        if not any(tokens.attention_mask):
            raise ValueError("Missing tokens")
        mask = np.array([tokens.attention_mask], np.int64)
        state = self.session.run(["last_hidden_state"], {
            "input_ids":np.array([tokens.ids], np.int64), "attention_mask":mask})[0][0]
        # Encode individually to keep dynamic int8 quantization independent
        # of the other people who happen to be using the server.
        mean = state[mask[0].astype(bool)].mean(axis=0)
        return normalize(mean @ self.weights.T)

    def encode(self, text, correction=.5):
        if not isinstance(text, str) or not text.strip() or len(text) > 512:
            raise ValueError("Invalid search text")
        return pack(normalize(self.raw(text.strip())-correction*self.center))


def serve(folder):
    encoder = Encoder(folder)
    print(json.dumps({"ready": True, "revision": REV}), flush=True)
    # Only the local Node parent is allowed to write here. Never log text or tokens.
    for line in sys.stdin:
        try:
            response = {"vector":encoder.encode(json.loads(line))}
        except Exception:
            response = {"error":True}
        print(json.dumps(response), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=os.environ.get("CINATRA_QUERY_MODEL"))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true")
    mode.add_argument("--validate", action="store_true")
    mode.add_argument("--serve", action="store_true")
    args = parser.parse_args()
    if not args.models:
        parser.error("Set CINATRA_QUERY_MODEL or provide --models")
    if args.serve:
        serve(args.models)
    else:
        models(args.models, download=args.download)
        print(MODEL, REV)
