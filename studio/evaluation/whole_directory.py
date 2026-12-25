"""Score the complete no-footage cohort against a private loopback Studio."""

import argparse
import csv
import json
import math
import random
import re
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from itertools import chain
from pathlib import Path

from alternatives import catalog, inventory, summary, validate_cards
from catalog_pages import inspect
from compare_profiles import Profile


def percentiles(values):
    rows = sorted(values)
    return {f"p{p}": round(rows[int((len(rows) - 1) * p / 100)], 1) for p in (50, 95, 99)}


def group(films, ids, results):
    aggregate = summary(films, ids, results)
    sets = Counter(tuple(sorted(results[i])) for i in ids if len(results[i]) == 3)
    exposure = Counter(m for anchor in ids for m in results[anchor])
    shares = [n / exposure.total() for n in exposure.values()]
    return {
        **aggregate,
        "effectiveTitles": round(math.exp(-sum(p * math.log(p) for p in shares)), 2) if shares else 0,
        "maxShareOfCards": round(max(exposure.values(), default=0) / max(1, len(ids)), 5),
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
    years = {}
    for name in ("movies.csv", "extras.csv"):
        with (path / name).open(encoding="utf-8", newline="") as fp:
            for row in csv.DictReader(fp):
                release = re.search(r"\((\d{4})\)\s*$", row["title"])
                if release:
                    years[row["movieId"]] = int(release[1])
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
                reply = p.api("movies/" + i + "/alternatives")
                latency = round(1000 * (time.perf_counter() - t), 2)
                ranking = validate_cards(reply["items"], i, links)
                browse = []
                if "period" in reply:
                    period = reply["period"]
                    first = years[i] // 10 * 10
                    browse = validate_cards(period["items"], i, links)
                    if (
                        ranking
                        or not browse
                        or period["since"] != first
                        or period["until"] != first + 9
                        or any(years[m] // 10 != first // 10 for m in browse)
                    ):
                        raise ValueError("Invalid decade fallback")
                other = validate_cards(reply.get("other", []), i, links)
                if other and (ranking or browse or any(m not in years for m in other)):
                    raise ValueError("Ambiguous browsing response")
                answers.append((i, ranking, latency, browse, other))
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
    results = {i: ranking for i, ranking, _, _, _ in rows}
    by_period = {i: browse for i, _, _, browse, _ in rows if browse}
    wider = {i: other for i, _, _, _, other in rows if other}
    dated_members = {years[m] // 10 for m in links if m in years}
    if any(i in years and years[i] // 10 in dated_members for i in wider):
        raise ValueError("A matching decade is available")
    if set(results) != set(missing):
        raise ValueError("Missing reference")
    if trace is not None:
        with trace.open("x", encoding="utf8") as out:
            json.dump(results, out)
    period_sets = Counter(tuple(sorted(ids)) for ids in by_period.values())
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
        **percentiles(t for _, _, t, _, _ in rows),
    )
    return dict(
        directory=directory,
        timings=tim,
        periodOnly=dict(
            cards=len(by_period),
            full=sum(len(ids) == 3 for ids in by_period.values()),
            distinct=len(set(chain.from_iterable(by_period.values()))),
            distinctSets=len(period_sets),
            mostCommonSet=max(period_sets.values(), default=0),
            meanYearGap=round(
                sum(abs(years[i] - years[m]) for i, v in by_period.items() for m in v)
                / max(1, sum(map(len, by_period.values()))),
                3,
            ),
        ),
        otherOnly=dict(
            cards=len(wider),
            full=sum(len(v) == 3 for v in wider.values()),
            distinct=len(set(chain.from_iterable(wider.values()))),
            distinctSets=len({tuple(sorted(v)) for v in wider.values()}),
            missingYear=sum(i not in years for i in wider),
            noRoute=sum(not r and not b and not o for _, r, _, b, o in rows),
        ),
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
