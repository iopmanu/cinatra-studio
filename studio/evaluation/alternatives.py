"""Test availability, relevance safeguards and response times on a disposable full Studio."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import argparse
import csv
import json
from pathlib import Path
import random
import re
import time

import numpy as np

from compare_profiles import Profile


def catalog(folder):
    def read(name):
        with (folder / (name + ".csv")).open(encoding="utf8", newline="") as f:
            yield from csv.DictReader(f)

    votes = Counter(r["movieId"] for r in read("ratings"))
    films = {}
    for name in ("movies", "extras"):
        for row in read(name):
            i = row["movieId"]
            year = re.search(r"\((\d{4})\)\s*$", row["title"])
            labels = set(row["genres"].split("|")) - {"IMAX", "(no genres listed)"}
            group = (
                "primary"
                if name == "movies"
                else "recent"
                if year and int(year[1]) >= 2020
                else "extended"
            )
            films[i] = (labels, group, votes[i] or int(row.get("ratingsCount", 0)))
    return films


def inventory(directory=None):
    path = directory or Path(__file__).resolve().parents[1] / "library" / "official-scenes.json"
    return Counter(x["movieId"] for x in json.loads(path.read_text()))


def sample(films, counts):
    for group in ("primary", "extended", "recent"):
        ids = [i for i, (genres, k, n) in films.items() if k == group and genres and i not in counts]
        ids.sort(key=lambda i: (-films[i][2], int(i)))
        yield from ids[:150]
        yield from random.Random(9307).sample(ids[150:], 150)


def validate(profile, i, counts):
    return validate_cards(profile.api("movies/" + i + "/alternatives")["items"], i, counts)


def validate_cards(rows, i, counts):
    order = [m["id"] for m in rows]
    if (
        len(rows) > 3
        or len(set(order)) != len(order)
        or i in order
        or any(
            m.get("officialCount", 0) <= 0
            or counts[m["id"]] != m["officialCount"]
            or m.get("reason")
            or m.get("display")
            for m in rows
        )
    ):
        raise ValueError("Unexpected release or viewer state")
    return order


def summary(films, ids, results):
    triples = [results[i] for i in ids]
    hits = Counter(m for row in triples for m in row)
    genre = sum(not (films[i][0] & films[m][0]) for i in ids for m in results[i])
    return dict(
        seeds=len(ids),
        filled=sum(len(row) == 3 for row in triples),
        empty=triples.count([]),
        distinct=len(hits),
        mostCommon=max(hits.values(), default=0),
        slots=hits.total(),
        noSharedGenre=genre,
    )


def run(port, folder, directory=None):
    if not 3301 <= port <= 3499:
        raise ValueError("Use an isolated Studio on a loopback test port")
    films = catalog(folder)
    counts = inventory(directory)
    seeds = list(sample(films, counts))
    profiles = [Profile(port) for _ in range(24)]
    for p in profiles:
        if p.api("movies?limit=1")["profile"]:
            raise ValueError("Expected an empty profile")

    def batch(clients, items):
        # Inactive HTTP connections expire between series. Keep profile cookies.
        for p in profiles:
            p.client.close()
        def loop(slot):
            result = []
            for i in items[slot::clients]:
                start = time.perf_counter()
                ranks = validate(profiles[slot], i, counts)
                result.append((i, ranks, (time.perf_counter() - start) * 1000))
            return result

        with ThreadPoolExecutor(clients) as pool:
            start = time.perf_counter()
            rows = [r for local in pool.map(loop, range(clients)) for r in local]
            duration = time.perf_counter() - start
        quantiles = np.percentile([t for i, r, t in rows], [50, 95, 99])
        return (
            {i: r for i, r, t in rows},
            dict(
                clients=clients,
                requests=len(rows),
                rps=round(len(rows) / duration, 1),
                p50=round(float(quantiles[0]), 1),
                p95=round(float(quantiles[1]), 1),
                p99=round(float(quantiles[2]), 1),
            ),
        )

    try:
        ranks, _ = batch(4, seeds)
        report = {
            g: summary(films, [i for i in seeds if films[i][1] == g], ranks)
            for g in ("primary", "extended", "recent")
        }
        report["total"] = summary(films, seeds, ranks)
        rng = random.Random(90871)
        timings = []
        for c in (1, 6, 12, 24):
            items = rng.sample(seeds, 144 if c == 1 else 432)
            rows, run = batch(c, items)
            if any(rows[i] != ranks[i] for i in items):
                raise ValueError("Unstable recommendation sequence")
            timings.append(run)
        report["timings"] = timings
        if any(p.api("movies?limit=1")["profile"] for p in profiles):
            raise ValueError("Browsing changed a profile")
        return report
    finally:
        for p in profiles:
            p.client.close()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("port", type=int)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--directory", type=Path, help="Release JSON served by this test instance")
    args = cli.parse_args()
    print(json.dumps(run(args.port, args.folder, args.directory), indent=2))
