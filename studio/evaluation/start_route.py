"""Compare complete JSON pages for the configurable short-history branch.

All three rankers must be loopback instances using the SAME snapshot.
The second one uses the starting graph in place of the main one, so it is
not a valid production configuration.
"""

from collections import Counter
import argparse
from http.client import HTTPConnection
from itertools import islice
import json
from pathlib import Path
from compare_catalog import request


def compare(ports, profiles):
    if len(set(ports)) != 3 or not all(3000 < p <= 65535 for p in ports):
        raise ValueError("Three distinct local QA ports are required")
    clients = [HTTPConnection("127.0.0.1", port, timeout=35) for port in ports]
    counts = Counter()
    try:
        with profiles.open("r", encoding="utf-8") as f:
            for i, line in enumerate(islice(f, 36)):
                signals = json.loads(line)["votes"]
                for count in [0, 1, 2, 3, 4, 20]:
                    votes = signals[:count]
                    if len(votes) != count:
                        continue
                    body = dict(signals=votes, limit=30, blockedIds=["1", "10", "100"])
                    full = request(clients[0], body)
                    short = request(clients[1], body)
                    check = request(clients[2], body)
                    if 0 < count <= 3:
                        expected = short
                        counts["distinctShortPages"] += int(full != check)
                    else:
                        expected = full
                    if check != expected:
                        raise ValueError(f"Unexpected page at row {i}, length {count}")
                    counts["history" + str(count)] += 1
                    if count < 1 or count > 3:
                        continue
                    for change in (
                        dict(mode="popular"),
                        dict(query="The Matrix"),
                        dict(eligibleIds=["318", "2571", "356", "4993"]),
                    ):
                        variant = dict(body, **change)
                        if request(clients[0], variant) != request(clients[2], variant):
                            raise ValueError("Branch leaking into another mode")
                        counts["unchangedModes"] += 1
                    # Verify page boundaries before and after grouped retrieval's fast path.
                    if count == 3:
                        seen = set()
                        for offset in [0, 30, 60, 90, 120, 150]:
                            row = request(clients[2], dict(body, offset=offset))
                            keys = {movie["id"] for movie in row["items"]}
                            if len(keys) != 30 or seen & keys:
                                raise ValueError("Pagination mismatch")
                            if keys & (set(body["blockedIds"]) | {s["id"] for s in votes}):
                                raise ValueError("Vetoed item in a page")
                            seen.update(keys)
                            counts["pages"] += 1
        if not counts["distinctShortPages"]:
            raise ValueError("No graph effects found")
        return dict(counts)
    finally:
        for c in clients:
            c.close()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("profiles", type=Path)
    cli.add_argument("ports", nargs=3, type=int)
    opt = cli.parse_args()
    print(json.dumps(compare(opt.ports, opt.profiles)))
