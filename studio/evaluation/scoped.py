"""Check a constrained single-reference graph on two isolated, frozen Java rankers.

The current release directory is used strictly as a common candidate set.
Outputs are aggregates. No private samples or individual recommendations are exported.
"""

from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
import json
from pathlib import Path
import threading

import numpy as np

from compare_catalog import request


def outcomes(folder, year, members):
    with (folder / f"first-{year}-1.jsonl").open(encoding="utf8") as f:
        for line in f:
            record = json.loads(line)
            i = record["votes"][0]["id"]
            if i in members:
                continue
            good, low = (set(record[k]) & members for k in ("positive", "lower"))
            if good or low:
                yield i, good, low


def measures(order, positive, lower):
    chosen = order[:3]
    n = sum(i in positive for i in chosen)
    weights = [1.0, 1 / np.log2(3), 0.5]
    ideal = sum(weights[: len(positive)])
    dcg = sum(w for i, w in zip(chosen, weights) if i in positive)
    return (n > 0, n, sum(i in lower for i in chosen), dcg / ideal if ideal else 0, len(chosen) == 3)


def evaluate(samples, ranks):
    fields = ("hit3", "high3", "low3", "ndcg3", "filled3")
    counts = Counter(i for order in ranks.values() for i in order[:3])
    vectors = np.array([measures(ranks[i], g, n) for i, g, n in samples])
    aggregate = {k: round(float(v), 6) for k, v in zip(fields, vectors.mean(0))}
    return {**aggregate, "unique": len(counts), "mostCommon": max(counts.values(), default=0)}, vectors


def paired(samples, delta):
    # Multiple people can start with the very same movie. Resample whole title clusters.
    clusters, slots = np.unique([i for i, g, n in samples], return_inverse=True)
    sums = np.zeros((len(clusters), delta.shape[1]))
    np.add.at(sums, slots, delta)
    count = np.bincount(slots)
    rng = np.random.default_rng(2341)
    replicates = []
    for _ in range(40):
        batch = rng.integers(0, len(clusters), (100, len(clusters)))
        replicates.append(sums[batch].sum(1) / count[batch].sum(1, keepdims=True))
    ci = np.percentile(np.vstack(replicates), [2.5, 97.5], axis=0)
    return {
        k: np.round(v, 6).tolist() for k, v in zip(("hit3", "high3", "low3", "ndcg3", "filled3"), ci.T)
    }


def check(folder, ports, year, directory=None):
    if len(set(ports)) != 2 or not all(3000 < p <= 65535 for p in ports):
        raise ValueError("Choose two different private test ports")
    directory = directory or Path(__file__).resolve().parents[1] / "library" / "official-scenes.json"
    members = {r["movieId"] for r in json.loads(directory.read_text())}
    eligible = sorted(members, key=int)
    samples = list(outcomes(folder, year, members))
    seeds = sorted({i for i, g, n in samples}, key=int)
    if not seeds:
        raise ValueError("No eligible held-out profiles")
    local = threading.local()

    def rank(i):
        if not hasattr(local, "clients"):
            local.clients = [HTTPConnection("127.0.0.1", p, timeout=30) for p in ports]
        a, b = local.clients
        genres = set(request(a, dict(lookup=[i]))["items"][0]["genres"]) - {"IMAX", "(no genres listed)"}
        similar = request(a, dict(similarTo=i, limit=10))["items"]
        body = dict(signals=[dict(id=i, weight=1)], eligibleIds=eligible, blockedIds=[i], limit=10)
        rows = [[m["id"] for m in similar if m["id"] in members]]
        for conn in (a, b):
            page = request(conn, body)
            items = page["items"]
            if (
                page["catalogSize"] != 75091
                or len(items) != 10
                or len({m["id"] for m in items}) != 10
                or any(m["id"] not in members for m in items)
            ):
                raise ValueError("Expected a full restricted list from the 2022 snapshot")
            rows.append(
                [
                    m["id"]
                    for m in items
                    if m.get("reasonMovieId") == i or genres.intersection(m["genres"])
                ]
            )
        return rows

    result = dict(
        year=year,
        anchors=len(seeds),
        profiles=len(samples),
        positiveProfiles=sum(bool(g) for _, g, _ in samples),
        lowerProfiles=sum(bool(n) for _, _, n in samples),
        members=len(members),
    )
    with ThreadPoolExecutor(3) as workers:
        found = dict(zip(seeds, workers.map(rank, seeds)))
    for idx, label in enumerate(("filterTen", "scopedBase", "scopedGraph")):
        order = {i: rows[idx] for i, rows in found.items()}
        result[label], values = evaluate(samples, order)
        if idx == 1:
            base = values
            before = order
        elif idx == 2:
            result["changedTriples"] = sum(v[:3] != before[i][:3] for i, v in order.items())
            result["delta95"] = paired(samples, values - base)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("ports", nargs=2, type=int)
    parser.add_argument("--directory", type=Path, help="Release JSON used when building the graph")
    args = parser.parse_args()
    print(json.dumps([check(args.folder, args.ports, year, args.directory) for year in (2022, 2023)], indent=2))
