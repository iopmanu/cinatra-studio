"""Compare complete responses before and after compiling the linear projection.

Supply two isolated local Java services with identical catalogs and policies.
Only the order of floating-point operations for the score may differ.
"""

import argparse
import csv
import json
import math
import random
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path

from columns import ask
from shelf_load import cases_for


def cases(catalog, directory):
    _, pools, inventory, sample = cases_for(catalog, directory)
    pools["sample"] = sample
    pools["long"] = cases_for(catalog, directory, 20)[3]
    with (catalog / "movies.csv").open(encoding="utf-8-sig", newline="") as f:
        films = [r["movieId"] for r in csv.DictReader(f) if r["movieId"] in inventory]

    rng = random.Random(32041013)
    linked = sorted(inventory, key=int)
    pools["fractional"] = []
    for i in range(512):
        n = (2, 3, 5, 15, 20, 40)[i % 6]
        subset = rng.sample(films[:680] if i % 2 else films, n)
        votes = [{"id": x, "weight": rng.choice([1, 1, 1, .72, .35, -.4, -.6, -1])} for x in subset]
        query = dict(signals=votes, limit=(9, 24, 60)[i % 3], offset=0 if i % 3 else 514)
        if i % 4 < 2:
            query["eligibleIds"] = linked
        pools["fractional"].append(("/v2/movies", json.dumps(query, separators=(",", ":"))))
    return pools


def batch(port, rows):
    conn = HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        return [ask(conn, row)[1] for row in rows]
    finally:
        conn.close()


def check(pages, alternatives):
    changed = scores = 0
    maximum = 0.
    for page, other in zip(pages, alternatives, strict=True):
        if page == other:
            continue
        changed += 1
        for a, b in zip(page["items"], other["items"], strict=True):
            if a.get("score") == b.get("score"):
                continue
            scores += 1
            delta = abs(a["score"] - b["score"])
            if not math.isfinite(delta) or delta >= 1e-13:
                raise ValueError(("Score difference", a["id"], delta))
            maximum = max(maximum, delta)
            b["score"] = a["score"]
        if page != other:
            raise ValueError("The compiled model changed ordering, metadata, explanations or coverage")
    return dict(requests=len(pages), pagesWithRounding=changed, scoresWithRounding=scores, maxDifference=maximum)


def probe(catalog, directory, ports):
    diagnostics = {}
    with ThreadPoolExecutor(2) as executor:
        for name, rows in cases(catalog, directory).items():
            jobs = [executor.submit(batch, p, rows) for p in ports]
            diagnostics[name] = check(*(j.result() for j in jobs))
    return diagnostics


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("ports", nargs=2, type=int)
    parser.add_argument("--directory", type=Path,
                        default=Path(__file__).resolve().parents[1] / "library/official-scenes.json")
    args = parser.parse_args()
    if len(set(args.ports)) < 2 or any(not 3000 < p <= 65535 for p in args.ports):
        parser.error("Choose two different local test ports")
    print(json.dumps(probe(args.catalog, args.directory, args.ports), indent=2))
