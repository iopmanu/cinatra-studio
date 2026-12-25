"""Read-only validation for an isolated loopback ranker and its document snapshot."""

import argparse
import hashlib
import json
import random
import threading
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from time import perf_counter

from columns import ask
from inventory_perf import load_batch, statistics


def run(index, port, mode):
    snapshot = json.loads((index / "entries.json").read_bytes())
    rows = snapshot["rows"]
    groups = {r["id"]: r["group"] for r in rows if "related" in r}
    if not groups or not 1024 <= port <= 65535:
        raise ValueError("Expected an isolated ranker with context vectors")
    seeds = list(groups)
    random.Random(7112026).shuffle(seeds)
    local = threading.local()
    opened = []

    def query(seed, blocked=(), offset=0, limit=8):
        if not hasattr(local, "connection"):
            local.connection = HTTPConnection("127.0.0.1", port, timeout=15)
            opened.append(local.connection)
        body = dict(
            revision=snapshot["revision"],
            reference=seed,
            distinct=True,
            blocked=blocked,
            offset=offset,
            limit=limit,
        )
        case = ("/v2/documents", json.dumps(body).encode("utf8"))
        latency, response = ask(local.connection, case)
        ids = [r["id"] for r in response["items"]]
        parents = [groups[k] for k in ids]
        total = response["total"]
        if (
            not response["dense"]
            or response["engine"] != "documents-v1"
            or response["revision"] != snapshot["revision"]
            or not 0 <= total <= 24
            or len(ids) != max(0, min(total - offset, limit))
            or response["more"] != (total > offset + len(ids))
            or groups[seed] in parents
            or set(parents).intersection(blocked)
            or len(parents) != len(set(parents))
            or any(r["literal"] or not 0 < r["score"] <= 1.00001 for r in response["items"])
        ):
            raise ValueError(f"Invalid result for {seed}")
        if any(a["score"] < b["score"] for a, b in zip(response["items"], response["items"][1:])):
            raise ValueError(f"Non-monotone scores for {seed}")
        return latency, ids, parents, total, case, response

    def sweep(task):
        i, seed = task
        latency, items, parents, n, _, reply = query(seed, limit=24)
        if i % 10 == 0:
            combined = []
            for offset in range(0, max(n, 1), 8):
                _, page, _, total, *_ = query(seed, offset=offset)
                if n != total:
                    raise ValueError("Unstable total")
                combined.extend(page)
            if combined != items:
                raise ValueError("Unstable pages")
            if parents:
                denied = parents[:3]
                remaining = query(seed, blocked=denied, limit=24)[1]
                if remaining[: len(items) - len(denied)] != items[len(denied) :]:
                    raise ValueError("Unstable exclusion")
        fingerprint = hashlib.sha256(
            json.dumps([seed, reply], sort_keys=True, separators=(",", ":")).encode()
        ).digest()
        return latency, n, parents[:8], fingerprint

    try:
        print(
            json.dumps(
                dict(
                    revision=snapshot["revision"],
                    documents=len(rows),
                    contexts=len(seeds),
                    sources=len(set(groups.values())),
                )
            ),
            flush=True,
        )
        if mode == "sweep":
            start = perf_counter()
            with ThreadPoolExecutor(6) as pool:
                results = list(pool.map(sweep, enumerate(seeds)))
            exposure = Counter(v for _, _, hits, _ in results for v in hits)
            print(
                json.dumps(
                    dict(
                        fullPass=len(results),
                        replies=hashlib.sha256(b"".join(r[-1] for r in results)).hexdigest(),
                        spotChecks=(len(results) + 9) // 10,
                        seconds=round(perf_counter() - start, 1),
                        exposedSources=len(exposure),
                        atLeast={k: sum(n >= k for _, n, _, _ in results) for k in (1, 3, 8, 16, 24)},
                        latency=statistics([t for t, _, _, _ in results]),
                    )
                ),
                flush=True,
            )
            return
        cases = []
        known = []
        for i, seed in enumerate(seeds[:256]):
            prior = query(seed)[2]
            _, _, _, _, case, response = query(
                seed, blocked=prior[: i % 4], offset=8 if i % 5 == 1 else 0
            )
            cases.append(case)
            known.append(response)
        load_batch(port, cases, known, 6, 768)
        for concurrency in [4, 24, 12, 24, 4]:
            result = load_batch(port, cases, known, concurrency, 1536)
            print(json.dumps(result), flush=True)
            if result["accepted"] != result["requests"]:
                raise ValueError("Rejected or lost requests")
    finally:
        for conn in opened:
            conn.close()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("index", type=Path)
    cli.add_argument("--port", type=int, required=True)
    cli.add_argument("--mode", choices=["sweep", "load"], default="sweep")
    run(**vars(cli.parse_args()))
