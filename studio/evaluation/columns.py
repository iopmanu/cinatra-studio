"""Read-only candidate generator replay on two isolated local Java instances.

Checks parsed JSON in full before timing a deterministic workload. Timing ends
after reading the body. During sweeps validation happens between requests.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import csv
from http.client import HTTPConnection
import json
from math import ceil
from pathlib import Path
import random
import sys
from time import perf_counter


def requests(folder, seed):
    def read(name):
        with (folder / name).open(encoding="utf-8-sig", newline="") as f:
            return [r["movieId"] for r in csv.DictReader(f)]

    primary, extra = read("movies.csv"), read("extras.csv")
    rng = random.Random(seed)
    result = {k: [] for k in ("catalog", "limited", "similar", "discovery")}
    heads = [["2571"], ["260", "1214"], ["527", "858", "912"], ["1", "588", "364", "356"]]
    for n in range(96):
        marks = heads[n] if n < len(heads) else rng.sample(primary, (1, 2, 4, 12, 32, 80, 120, 0)[n % 8])
        votes = [dict(id=i, weight=-1 if j % 5 == 4 else 1) for j, i in enumerate(marks)]
        blocked = rng.sample(primary, (0, 2, 12, 40)[n % 4]) + rng.sample(extra, 3)
        window = dict(since=1995, until=2019) if n % 11 == 10 else {}
        limit = [9, 16, 24, 60][n % 4]
        head = dict(mode="personal", signals=votes, limit=limit, blockedIds=blocked)
        subset = rng.sample(primary, (0, 17, 77, 205, 45, 169)[n % 6])
        result["catalog"].append(head | window)
        result["limited"].append(head | dict(eligibleIds=subset, offset=n % 4))
        result["similar"].append(
            dict(
                similarTo=rng.choice(primary),
                limit=limit,
                blockedIds=blocked,
                **(dict(genre="Drama") if n % 4 == 3 else {}),
            )
        )
        result["discovery"].append(
            dict(mode="personal", eligible=subset, votes=votes, blockedIds=blocked)
        )
    return {
        kind: [
            ("/v2/discovery" if kind == "discovery" else "/v2/movies", json.dumps(body)) for body in rows
        ]
        for kind, rows in result.items()
    }


def ask(client, case):
    path, body = case
    start = perf_counter()
    client.request("POST", path, body, {"Content-Type": "application/json"})
    reply = client.getresponse()
    raw = reply.read()
    latency = (perf_counter() - start) * 1000
    if reply.status != 200:
        raise ValueError((reply.status, path, raw[:180]))
    return latency, json.loads(raw)


def exercise(ports, rows, repetitions):
    direct = [HTTPConnection("127.0.0.1", p, timeout=20) for p in ports]
    saved = {}
    verified = {}
    try:
        for kind, cases in rows.items():
            expected = []
            cards = 0
            for k, case in enumerate(cases):
                a, b = [ask(c, case)[1] for c in direct]
                if a != b:
                    keys = [key for key in set(a) | set(b) if a.get(key) != b.get(key)]
                    raise ValueError((kind, k, keys))
                for part in (a, a.get("head") or {}, a.get("playable") or {}):
                    cards += len(part.get("items", []))
                expected.append(a)
            saved[kind] = expected
            verified[kind] = dict(requests=len(cases), items=cards)
    finally:
        for c in direct:
            c.close()

    def batch(kind, version, clients, count):
        def worker(k):
            client = HTTPConnection("127.0.0.1", ports[version], timeout=20)
            elapsed = []
            try:
                for i in range(k, count, clients):
                    idx = i % len(rows[kind])
                    duration, response = ask(client, rows[kind][idx])
                    if response != saved[kind][idx]:
                        raise ValueError(("Output changed under load", kind, version, clients, i))
                    elapsed.append(duration)
            finally:
                client.close()
            return elapsed

        with ThreadPoolExecutor(clients) as pool:
            start = perf_counter()
            timings = sorted(t for part in pool.map(worker, range(clients)) for t in part)
            duration = perf_counter() - start

        def p(x):
            return round(timings[ceil(len(timings) * x / 100) - 1], 2)

        return dict(
            case=kind,
            variant=("previous", "column")[version],
            clients=clients,
            requests=count,
            rps=round(count / duration, 1),
            p50=p(50),
            p95=p(95),
            p99=p(99),
        )

    series = []
    if repetitions:
        for v in range(2):
            for kind in rows:
                batch(kind, v, 6, 96)
    for rep in range(repetitions):
        for n, kind in enumerate(rows):
            for clients in (4, 12, 24):
                first = (rep + n) % 2
                for v in (first, 1 - first):
                    series.append(dict(round=rep + 1, **batch(kind, v, clients, 288)))
                    print(json.dumps(series[-1]), file=sys.stderr, flush=True)
    return dict(verified=verified, series=series)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("ports", type=int, nargs=2)
    parser.add_argument("--repeat", type=int, choices=range(0, 7), default=0)
    args = parser.parse_args()
    if len(set(args.ports)) != 2 or not all(8900 < p < 8990 for p in args.ports):
        parser.error("Use two different private loopback test ports")
    seed = 9307
    print(
        json.dumps(
            dict(seed=seed, **exercise(args.ports, requests(args.catalog, seed), args.repeat)), indent=2
        )
    )
