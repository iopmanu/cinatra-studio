"""Offline replay against a disposable, loopback Java ranker with a frozen public index.

The 232 translations must be absent from the index. Model files are local only.
An exact video identifier is the sole accepted match, even when other scenes fit.
"""

import argparse
import base64
import hashlib
import json
import sys
from pathlib import Path
from time import perf_counter
from urllib.request import Request, urlopen

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import public_search as directory  # noqa: E402


def read(path):
    return json.loads(path.read_bytes())


def metrics(ranks, groups):
    hits = {str(n): int((ranks <= n).sum()) for n in (1, 3, 5, 10)}
    macro = np.mean([(ranks[groups == g] <= 3).mean() for g in sorted(set(groups))])
    return {
        "hits": hits,
        "macro_by_movie_hit_3": round(float(macro), 5),
        "mrr_10": round(float(np.mean(np.where(ranks <= 10, 1.0 / ranks, 0))), 5),
    }


def comparison(a, b, groups):
    """Paired bootstrap, keeping all queries for each movie in one cluster."""
    ga, gb = a <= 3, b <= 3
    delta = gb.astype(int) - ga.astype(int)
    by_movie = [delta[groups == g] for g in sorted(set(groups))]
    cluster_deltas = np.array([d.sum() for d in by_movie])
    cluster_sizes = np.array([len(d) for d in by_movie])
    idx = np.random.default_rng(440).integers(len(by_movie), size=(10000, len(by_movie)))
    sample = cluster_deltas[idx].sum(1) / cluster_sizes[idx].sum(1)
    return {
        "wins": int((delta > 0).sum()),
        "losses": int((delta < 0).sum()),
        "hit_3_delta": round(float(delta.mean()), 5),
        "ci95": np.quantile(sample, [0.025, 0.975]).round(5).tolist(),
    }


def vectors(packed):
    rows = np.array([np.frombuffer(base64.b64decode(v), np.int8) for v in packed], np.float32)
    return rows / np.linalg.norm(rows, axis=1, keepdims=True)


def dense_ranks(rows, names, values):
    scored = vectors(values) @ vectors([r["vector"] for r in rows]).T
    ids = [r["id"] for r in rows]
    # Resolve equal scores in input order, just as the serving sort does.
    return np.array(
        [
            1 + list(np.argsort(-s, kind="stable")).index(ids.index(k))
            for k, s in zip(names, scored, strict=True)
        ]
    )


def run(index, labels, port, baseline):
    url = f"http://127.0.0.1:{port}"
    manifest = read(index / "entries.json")
    center = np.array(read(index / "centers.json")["center"], np.float32)
    rev = manifest["revision"]
    with urlopen(url + "/health", timeout=10) as response:
        details = json.load(response)["documents"]
    if details["revision"] != rev or details["width"] != directory.WIDTH:
        raise ValueError("Java is not serving the frozen index")
    cases = read(labels)
    rows = [r for r in manifest["rows"] if r.get("vector")]
    lookup = {r["id"]: r for r in rows}
    if not cases or any(k not in lookup or lookup[k]["fields"]["label"] for k in cases):
        raise ValueError("Test cases must be independent of the dictionary")
    groups = np.array([lookup[k]["group"] for k in cases])
    model = directory.encoders()
    result = {
        "revision": rev,
        "index_sha256": directory.seal(index),
        "cases_sha256": hashlib.sha256(labels.read_bytes()).hexdigest(),
        "queries": len(cases),
        "movies": len(set(groups)),
        "rows": len(manifest["rows"]),
        "vectors": len(rows),
    }
    times, ranks = {}, {}
    embeddings = [directory.project(model.raw(q), center) for q in cases.values()]
    ranks["projected"] = dense_ranks(rows, cases, embeddings)
    if baseline:
        cache = {q: model.clip.encode(q) for q in dict.fromkeys(r["fields"]["caption"] for r in rows)}
        ranks["clip"] = dense_ranks(
            [dict(r, vector=cache[r["fields"]["caption"]]) for r in rows],
            cases,
            [model.clip.encode(t) for t in cases.values()],
        )
    for name, use in [("lexical", False), ("hybrid", True)]:
        observed = []
        elapsed = []
        for (target, text), vector in zip(cases.items(), embeddings, strict=True):
            payload = dict(revision=rev, text=text, distinct=False, blocked=[], offset=0, limit=10)
            if use:
                payload["vector"] = vector
            req = Request(
                url + "/v2/documents",
                data=json.dumps(payload).encode(),
                headers={"Content-Type": "application/json"},
            )
            start = perf_counter()
            with urlopen(req, timeout=15) as response:
                data = json.load(response)
            elapsed.append((perf_counter() - start) * 1000)
            if data["dense"] != use or data["revision"] != rev:
                raise ValueError("Invalid execution path")
            keys = [r["id"] for r in data["items"]]
            observed.append(keys.index(target) + 1 if target in keys else 11)
        ranks[name] = np.array(observed)
        times[name] = np.percentile(elapsed, [50, 95, 99]).round(1).tolist()
    result["loopback_ms_p50_p95_p99"] = times
    result["metrics"] = {name: metrics(values, groups) for name, values in ranks.items()}
    result["hybrid_vs"] = {
        k: comparison(v, ranks["hybrid"], groups) for k, v in ranks.items() if k != "hybrid"
    }
    return result


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--index", type=Path, required=True)
    cli.add_argument("--labels", type=Path, required=True)
    cli.add_argument("--port", type=int, default=8787)
    cli.add_argument("--baseline", action="store_true")
    opt = cli.parse_args()
    print(json.dumps(run(opt.index, opt.labels, opt.port, opt.baseline), indent=2))
