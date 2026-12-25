"""Compare ranking with different eligibility scopes on isolated Java processes."""

import argparse
import csv
import json
import random
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPException
from math import ceil
from pathlib import Path
from time import perf_counter

from columns import ask


def statistics(values):
    ordered = sorted(values)
    return (
        {f"p{q}": round(ordered[ceil(q * len(ordered) / 100) - 1], 2) for q in (50, 95, 99)}
        if ordered
        else {}
    )


def load_batch(port, cases, expected, clients, size):
    def worker(start):
        client = HTTPConnection("127.0.0.1", port, timeout=15)
        timing = []
        try:
            for j in range(start, size, clients):
                i = j % len(cases)
                path, body = cases[i]
                t = perf_counter()
                try:
                    client.request("POST", path, body, {"Content-Type": "application/json"})
                    response = client.getresponse()
                    data = response.read()
                except (OSError, HTTPException):
                    timing.append((0, 1000 * (perf_counter() - t), {}))
                    client.close()
                    continue
                latency = 1000 * (perf_counter() - t)
                phases = {
                    key: float(value)
                    for key, value in re.findall(
                        r"([a-z_]+);dur=([.0-9]+)", response.getheader("Server-Timing", "")
                    )
                }
                if response.status == 503 and response.getheader("Retry-After") == "1":
                    if "queue" not in phases:
                        raise ValueError("Missing rejection timing")
                    client.close()
                elif response.status != 200:
                    raise ValueError((port, i, response.status))
                elif json.loads(data) != expected[i]:
                    raise ValueError(("Output changed under load", port, i))
                elif not {"queue", "read", "decode_rank", "encode"} <= phases.keys():
                    raise ValueError("Missing server timing")
                timing.append((response.status, latency, phases))
        finally:
            client.close()
        return timing

    with ThreadPoolExecutor(clients) as pool:
        start = perf_counter()
        results = [r for batch in pool.map(worker, range(clients)) for r in batch]
        elapsed = perf_counter() - start
    accepted = [r for r in results if r[0] == 200]
    rejected = [r for r in results if r[0] == 503]
    if len(results) != size or not accepted:
        raise ValueError("Incomplete batch")
    return dict(
        clients=clients,
        requests=size,
        accepted=len(accepted),
        busy=len(rejected),
        transport=sum(r[0] == 0 for r in results),
        rps=round(len(accepted) / elapsed, 1),
        **statistics([r[1] for r in accepted]),
        phases={
            k: statistics([r[2][k] for r in accepted if k in r[2]])
            for k in ("dispatch", "queue", "decode_rank", "read", "encode")
        },
        rejectedQueue=statistics([r[2]["queue"] for r in rejected]),
    )


def exercise(ports, rows, repeats, *, batch_size, concurrency):
    # Full JSON equality, including ranks, evidence, scores and counters. Compare
    # every successful request again while timing, outside its latency interval.
    clients = [HTTPConnection("127.0.0.1", port, timeout=15) for port in ports]
    saved, verified = {}, {}
    try:
        for name, cases in rows.items():
            baseline = []
            for case in cases:
                left, right = (ask(client, case)[1] for client in clients)
                if left != right:
                    raise ValueError(("Different results", name, len(baseline)))
                baseline.append(left)
            verified[name] = dict(requests=len(baseline), items=sum(len(p["items"]) for p in baseline))
            saved[name] = baseline
    finally:
        for client in clients:
            client.close()
    if repeats:
        for port in ports:
            for kind, cases in rows.items():
                if load_batch(port, cases, saved[kind], 6, len(cases))["accepted"] != len(cases):
                    raise ValueError("Warmup failed")
    series = []
    for i in range(repeats):
        for j, (name, cases) in enumerate(rows.items()):
            first = (i + j) % 2
            for n in concurrency:
                for v in (first, 1 - first):
                    row = load_batch(ports[v], cases, saved[name], n, batch_size)
                    result = dict(round=i + 1, case=name, variant=("previous", "candidate")[v], **row)
                    series.append(result)
                    print(json.dumps(result), file=sys.stderr, flush=True)
    return dict(verified=verified, series=series)


def make_cases(catalog, releases, seed):
    def ids(name):
        with (catalog / name).open(encoding="utf-8-sig", newline="") as fp:
            return [r["movieId"] for r in csv.DictReader(fp)]

    primary = ids("movies.csv")
    extra = ids("extras.csv")
    full = primary + extra
    inventory = list(
        dict.fromkeys(e["movieId"] for e in json.loads(releases.read_text(encoding="utf-8")))
    )
    if not 2500 <= len(inventory) <= 4096 or not set(inventory) <= set(full):
        raise ValueError("Use a matching supplemental snapshot and full release directory")
    pools = {k: [] for k in ("small", "directory", "reference", "deep")}
    rng = random.Random(seed)
    for n in range(96):
        hidden = rng.sample(inventory, (0, 1, 9, 41)[n % 4])
        history = rng.sample(primary, (0, 1, 3, 5, 10, 20)[n % 6]) + rng.sample(extra, n % 3)
        votes = [dict(id=i, weight=-1 if j % 4 == 3 else 1) for j, i in enumerate(history)]
        common = dict(signals=votes, blockedIds=hidden, limit=(9, 16, 24, 60)[n % 4])
        dense = inventory[n:] + inventory[:n]
        if n % 2:
            dense = dense[::-1]
        small = rng.sample(primary, (0, 24, 77, 147)[n % 4])
        options = dict(since=2004, until=2019) if n % 9 == 0 else {}
        pools["small"].append(dict(**common, eligibleIds=small, offset=n % 7, **options))
        pools["directory"].append(dict(**common, eligibleIds=dense, offset=n % 12 * 24, **options))
        reference = rng.choice(full)
        pools["reference"].append(
            dict(
                eligibleIds=dense,
                signals=[dict(id=reference, weight=1)],
                blockedIds=[reference],
                limit=10,
            )
        )
        offset = [60, 118, 120, 710, 9500, 9750, 9753, 11600, 22200, 63001, 87940, 87980][n % 12]
        pools["deep"].append(dict(**common, offset=offset))
    return {
        k: [("/v2/movies", json.dumps(d, separators=(",", ":"))) for d in rows]
        for k, rows in pools.items()
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("catalog", type=Path)
    cli.add_argument("ports", type=int, nargs=2)
    cli.add_argument("--repeat", type=int, choices=range(0, 7), default=0)
    cli.add_argument(
        "--directory",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "library/official-scenes.json",
    )
    cli.add_argument("--cases", nargs="+", choices=["small", "reference", "directory", "deep"])
    cli.add_argument("--clients", nargs="+", type=int, choices=(4, 12, 24, 36), default=(4, 12, 24))
    cli.add_argument("--batch-size", type=int, choices=(288, 1152, 2304, 4608), default=288)
    args = cli.parse_args()
    if len(set(args.ports)) != 2 or not all(8900 < p < 8980 for p in args.ports):
        cli.error("Use two separate isolated Java processes on local test ports")
    seed = 2717
    cases = make_cases(args.catalog, args.directory, seed)
    if args.cases:
        cases = {k: cases[k] for k in args.cases}
    result = exercise(
        args.ports, cases, args.repeat, batch_size=args.batch_size, concurrency=args.clients
    )
    print(json.dumps(dict(seed=seed, **result), indent=2))
