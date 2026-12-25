"""Score the complete no-footage cohort against a private loopback Studio."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from itertools import chain
import json
from pathlib import Path
import random
import sys
import time

from catalog_pages import inspect
from alternatives import catalog, inventory, validate, summary
from compare_profiles import Profile


def percentiles(values):
    rows = sorted(values)
    return {f"p{p}": round(rows[int((len(rows) - 1) * p / 100)], 1) for p in (50, 95, 99)}


def group(films, ids, results):
    aggregate = summary(films, ids, results)
    sets = Counter(tuple(sorted(results[i])) for i in ids if len(results[i]) == 3)
    return {
        **aggregate,
        "partial": sum(0 < len(results[i]) < 3 for i in ids),
        "distinctSets": len(sets),
        "mostCommonSet": max(sets.values(), default=0),
    }


def run(port, path, clients, trace=None):
    if not 1 <= clients <= 24 or not 3301 <= port <= 3499:
        raise ValueError("Use 1–24 readers and a disposable local Studio on ports 3301–3499")
    if trace is not None and trace.exists():
        raise FileExistsError(trace)
    missing = []
    directory = inspect(port, missing=missing)
    links = inventory()
    films = catalog(path)
    if (
        len(missing) != len(set(missing))
        or not set(missing) <= films.keys()
        or set(missing) & links.keys()
    ):
        raise ValueError("Check directory version or alias groups")
    missing.sort(key=int)
    random.Random(41724).shuffle(missing)
    print("no-footage", len(missing), file=sys.stderr, flush=True)

    def worker(slot):
        p = Profile(port)
        answers = []
        try:
            if p.api("movies?view=cards&limit=1")["profile"]:
                raise ValueError("Expected a fresh profile")
            for ix, i in enumerate(missing[slot::clients]):
                t = time.perf_counter()
                ranking = validate(p, i, links)
                answers.append((i, ranking, round(1000 * (time.perf_counter() - t), 2)))
                if not slot and (ix + 1) % 500 == 0:
                    print("processed approximately", (ix + 1) * clients, file=sys.stderr, flush=True)
            if p.api("movies?view=cards&limit=1")["profile"]:
                raise ValueError("Detail lookups changed a profile")
            return answers
        finally:
            p.client.close()

    start = time.perf_counter()
    with ThreadPoolExecutor(clients) as pool:
        rows = list(chain.from_iterable(pool.map(worker, range(clients))))
    duration = time.perf_counter() - start
    results = {i: ranking for i, ranking, _ in rows}
    if set(results) != set(missing):
        raise ValueError("Missing reference")
    if trace is not None:
        with trace.open("x", encoding="utf8") as out:
            json.dump(results, out)
    groups = {
        "all": missing,
        "withGenres": [i for i in missing if films[i][0]],
        "noGenre": [i for i in missing if not films[i][0]],
        "documentaryOnly": [i for i in missing if films[i][0] == {"Documentary"}],
        "extendedSince2020": [i for i in missing if films[i][1] == "recent"],
    }
    tim = dict(
        clients=clients,
        requests=len(missing),
        elapsedSec=round(duration, 2),
        rps=round(len(missing) / duration, 1),
        **percentiles(t for _, _, t in rows),
    )
    return dict(
        directory=directory,
        timings=tim,
        **{name: group(films, ids, results) for name, ids in groups.items()},
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("port", type=int)
    cli.add_argument("catalog", type=Path)
    cli.add_argument("--clients", type=int, default=12)
    cli.add_argument("--trace", type=Path, help="Optional local-only title IDs, outside Git")
    args = cli.parse_args()
    print(json.dumps(run(args.port, args.catalog, args.clients, args.trace), indent=2))
