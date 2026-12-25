"""Check installed MovieLens IDs against the release counters and visit every cinema page."""

import argparse
import csv
import json
from collections import defaultdict
from pathlib import Path

from compare_profiles import Profile
from film_walk import DIRECTORY, pages


def audit(folder, port):
    if not 3301 <= port <= 3499:
        raise ValueError("Use a disposable test instance on 127.0.0.1:3301–3499")
    members = set()
    for name in ["movies.csv", "extras.csv"]:
        source = folder / name
        if not source.is_file() and name == "extras.csv":
            continue
        with source.open(encoding="utf8", newline="") as stream:
            for record in csv.DictReader(stream):
                key = record["movieId"]
                if key in members:
                    raise ValueError("Expected distinct catalogue keys")
                members.add(key)
    refs = json.loads(DIRECTORY.read_bytes())
    expected = defaultdict(set)
    for row in refs:
        if row["movieId"] in members:
            expected[row["movieId"]].add(row["videoId"])
    films, scenes = len(expected), sum(map(len, expected.values()))
    if films < 10:
        raise ValueError("Use an installation with at least ten linked titles")
    viewer = Profile(port)
    try:
        card = viewer.api("movies?view=cards&official=1&limit=1")
        page = viewer.api("feed/cinema?limit=9")
        scope = page["scope"]
        if (
            {
                card["total"],
                card["officialTotal"],
                scope["films"],
                page["page"]["total"],
                page["librarySize"],
            }
            != {films}
            or {card["officialScenes"], scope["scenes"]} != {scenes}
            or scope["catalog"] != card["catalogSize"]
        ):
            raise ValueError("Coverage counter mismatch")
        for suffix in ["since=2020", "until=1988", "since=1990&until=1999"]:
            selection = viewer.api("feed/cinema?limit=9&" + suffix)
            subset = viewer.api("movies?view=cards&official=1&limit=1&" + suffix)
            if (
                selection["scope"]["period"]["excluded"] + subset["total"] != films
                or subset["total"] != selection["page"]["total"]
            ):
                raise ValueError("Wrong date filter denominator")
        recent = viewer.api("feed/cinema?limit=9&since=2020")["page"]["total"]
    finally:
        viewer.client.close()
    _, walk = pages(port, [], expected)
    return {
        "rows": len(members),
        "catalogue": card["catalogSize"],
        "linkedFilms": films,
        "linkedScenes": scenes,
        "since2020": recent,
        "directoryOnlyFilms": len({r["movieId"] for r in refs}) - films,
        "directoryOnlyScenes": len(refs) - scenes,
        "walk": walk,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("port", type=int)
    print(json.dumps(audit(**vars(parser.parse_args())), indent=2))
