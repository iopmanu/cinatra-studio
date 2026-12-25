"""Audit publisher coverage against MovieLens 32M without exporting viewer records."""

import argparse
import csv
import hashlib
import json
import re
from collections import Counter
from pathlib import Path
from zipfile import ZipFile

ARCHIVE = "e4a68655d7386b8f95f2f2424b2ff975dfdd15ffd59e0d864a14dca43e99d6ee"
DIRECTORY = Path(__file__).resolve().parents[1] / "library/official-scenes.json"


def rating_counts(archive):
    with archive.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != ARCHIVE:
            raise ValueError("Expected the verified MovieLens 32M release")
    with ZipFile(archive) as data, data.open("ml-32m/ratings.csv") as rows:
        if next(rows).strip() != b"userId,movieId,rating,timestamp":
            raise ValueError("Unexpected ratings header")
        counts = Counter(int(row.split(b",", 2)[1]) for row in rows)
    if counts.total() != 32_000_204:
        raise ValueError("Incomplete rating history")
    return counts


def catalogue(catalog):
    years = {}
    for file in ("movies.csv", "extras.csv"):
        with (catalog / file).open(encoding="utf8", newline="") as f:
            for row in csv.DictReader(f):
                movie = int(row["movieId"])
                if movie in years:
                    raise ValueError("Duplicate movie id")
                year = re.search(r"\(((?:19|20)\d{2})\)\s*$", row["title"])
                years[movie] = int(year[1]) if year else 0
    return years


def summary(path, years, counts):
    data = json.loads(path.read_bytes())
    if not data or len({item["videoId"] for item in data}) != len(data):
        raise ValueError("Expected distinct publisher records")
    groups = Counter(int(item["movieId"]) for item in data)
    if not groups.keys() <= years.keys():
        raise ValueError("The catalogue does not cover the directory")
    result = {"sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
    ordered = sorted(counts, key=lambda key: (-counts[key], key))
    for name, since in (("all", None), ("recent", 2020)):
        ids = [i for i in ordered if since is None or years.get(i, 0) >= since]
        group = {i: n for i, n in groups.items() if since is None or years[i] >= since}
        output = {}
        for limit in (100, 250, 500, 1000):
            top = ids[:limit]
            covered = [i for i in top if i in group]
            events = sum(counts[i] for i in top)
            output[str(limit)] = {
                "size": len(top),
                "covered": len(covered),
                "atLeastThree": sum(group[i] >= 3 for i in covered),
                "ratingsShare": round(sum(counts[i] for i in covered) / events, 5) if events else None,
            }
        result[name] = {
            "movies": len(group),
            "multiple": sum(n >= 2 for n in group.values()),
            "atLeastThree": sum(n >= 3 for n in group.values()),
            "links": sum(group.values()),
            "top": output,
        }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--before", type=Path)
    parser.add_argument("--directory", type=Path, default=DIRECTORY)
    args = parser.parse_args()
    totals = rating_counts(args.archive)
    releases = catalogue(args.catalog)
    report = {"archive": ARCHIVE, "ratings": totals.total()}
    if args.before:
        report["before"] = summary(args.before, releases, totals)
    report["current"] = summary(args.directory, releases, totals)
    print(json.dumps(report, indent=2))
