"""Exercise two isolated builds on contiguous pages, including the first empty one."""

import argparse
import json
import random
from http.client import HTTPConnection

from compare_catalog import request


def scenarios():
    signals = [("2571", 1), ("254726", 0.8), ("1", -1), ("1210", 0.7), ("1721", -0.4), ("4993", 1)]
    hidden = "32 3 5 3695 36517 976 3751 25 420 993 1256 293 268490".split()
    for n, options in enumerate(
        [
            {},
            {},
            dict(since=1994, until=2010),
            dict(since=2007),
            dict(since=1980, until=1990),
            dict(mode="popular"),
        ]
    ):
        yield dict(
            signals=[dict(id=mid, weight=weight) for mid, weight in signals[: n + 1]] if n else [],
            blockedIds=hidden if n else [],
            limit=60,
            **options,
        )


def compare(ports, *, full=False):
    if len(set(ports)) != 2 or not all(8900 < p < 8980 for p in ports):
        raise ValueError("Use two isolated Java ports")
    clients = [HTTPConnection("127.0.0.1", port, timeout=15) for port in ports]
    rng = random.Random(4413)
    output = []
    try:
        for n, args in enumerate(scenarios()):
            seen = set()
            queries = 0
            total = None
            if full:
                offsets = range(0, 100001, 60)
            else:
                offsets = sorted(
                    {
                        0,
                        60,
                        61,
                        80,
                        119,
                        120,
                        6960,
                        8200,
                        9380,
                        *range(9450, 10250, 19),
                        30000,
                        62000,
                        87600,
                        87900,
                        87999,
                        90000,
                        *(rng.randrange(0, 88000) for _ in range(80)),
                    }
                )
            for offset in offsets:
                row = {**args, "offset": offset}
                a, b = (request(c, row) for c in clients)
                if a != b:
                    diff = [k for k in set(a) | set(b) if a.get(k) != b.get(k)]
                    raise ValueError((n, offset, diff, len(a["items"]), len(b["items"])))
                if not queries:
                    total = a["total"]
                if total != a["total"] or len(a["items"]) != min(60, max(total - offset, 0)):
                    raise AssertionError(("window", offset, total))
                ids = {e["id"] for e in b["items"]}
                if len(ids) != len(b["items"]) or (full and seen & ids) or set(row["blockedIds"]) & ids:
                    raise AssertionError(("duplicate or blocked ID", offset, n))
                seen.update(ids)
                queries += 1
                if full and offset >= total:
                    break
            if full and (total != len(seen) or queries != 1 + (total + 59) // 60):
                raise AssertionError((n, total, len(seen), queries))
            output.append(dict(scenario=n, total=total, pages=queries, distinct=len(seen)))
    finally:
        for c in clients:
            c.close()
    return output


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("ports", type=int, nargs=2)
    cli.add_argument("--full", action="store_true")
    print(json.dumps(compare(**vars(cli.parse_args())), indent=2))
