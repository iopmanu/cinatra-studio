"""Enumerate every page of an isolated catalog. Save aggregate counts only."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from urllib.parse import urlencode

from compare_profiles import Profile


def inspect(port, columns=4, *, missing=None):
    if not 3301 <= port <= 3499 or not 1 <= columns <= 6:
        raise ValueError("Use a local disposable test instance and 1–6 parallel readers")
    library = Path(__file__).resolve().parent.parent / "library"
    with (library / "official-scenes.json").open(encoding="utf8") as src:
        links = Counter(row["movieId"] for row in json.load(src))
    metadata = Profile(port).api("movies?view=cards&limit=1")
    size = metadata["catalogSize"]
    if metadata["profile"] or metadata["total"] != size or size < 87000:
        raise ValueError("Expected the expanded directory without personal filters")
    if (metadata["officialTotal"], metadata["officialScenes"]) != (len(links), links.total()):
        raise ValueError("The client and server must use the same release inventory")

    def browse(expected, **args):
        def worker(start):
            profile = Profile(port)
            result = {}
            try:
                for offset in range(60 * start, expected, 60 * columns):
                    params = dict(view="cards", limit=60, offset=offset, **args)
                    page = profile.api("movies?" + urlencode(params))
                    if (
                        page["catalogSize"] != size
                        or page["total"] != expected
                        or len(page["items"]) != min(60, expected - offset)
                        or page.get("retrieval", {}).get("catalogSize", size) != size
                    ):
                        raise ValueError(f"Page counts changed at {offset}")
                    for movie in page["items"]:
                        key = movie["id"]
                        group = tuple(movie.get("aliases", [key]))
                        if key not in group or group in result:
                            raise ValueError(f"Duplicate or invalid release at {offset}")
                        if movie.get("officialCount", 0) != sum(links[k] for k in group):
                            raise ValueError(f"Missing or misplaced scene directory at {offset}")
                        if args.get("since") and movie["year"] < args["since"]:
                            raise ValueError("Release year does not match filter")
                        result[group] = (key, movie.get("officialCount", 0))
            finally:
                profile.client.close()
            return result

        with ThreadPoolExecutor(columns) as executor:
            entries = {
                g: item for part in executor.map(worker, range(columns)) for g, item in part.items()
            }
        if len(entries) != expected:
            raise ValueError("Overlapping pages")
        return entries

    all_titles = browse(size)
    official = browse(len(links), official=1)
    local = browse(metadata["clipsTotal"], onlyClips=1)
    recent_total = Profile(port).api("movies?view=cards&since=2020&limit=1")["total"]
    recent = browse(recent_total, since=2020)
    with_links = {k for k, (_, n) in all_titles.items() if n}
    if official.keys() != with_links or not (local.keys() | recent.keys()) <= all_titles.keys():
        raise ValueError("Inconsistent scope membership")
    if {key for key, _ in official.values()} != links.keys():
        raise ValueError("Wrong source keys on release shelf")
    if missing is not None:
        missing.extend(all_titles[k][0] for k in all_titles.keys() - local.keys() - official.keys())
    return dict(
        cards=len(all_titles),
        pages=(size + 59) // 60,
        raw_keys=sum(map(len, all_titles)),
        unique_keys=len({key for group in all_titles for key in group}),
        official=len(official),
        local=len(local),
        available_in_both=len(local.keys() & official.keys()),
        any_video=len(local.keys() | official.keys()),
        metadata_only=len(all_titles.keys() - local.keys() - official.keys()),
        references=sum(n for _, n in official.values()),
        recent=len(recent),
        recent_with_links=len(recent.keys() & official.keys()),
        recent_references=sum(n for group, (_, n) in recent.items() if group in official),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", type=int)
    parser.add_argument("--clients", type=int, default=4)
    args = parser.parse_args()
    result = inspect(args.port, args.clients)
    if result["raw_keys"] != result["unique_keys"]:
        raise ValueError("Aliases overlap across release groups")
    print(json.dumps(result, indent=2))
