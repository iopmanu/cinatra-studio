"""Look up every display title, title with year and verified publisher variant in Studio."""

import argparse
import csv
import json
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode

from compare_profiles import Profile

ROOT = Path(__file__).resolve().parents[1] / "library/official"


def queries(folder):
    labels = json.loads((ROOT / "titles-ru.json").read_bytes())
    aliases = json.loads((ROOT / "publisher-names.json").read_bytes())
    catalog = {}
    for name in ("movies.csv", "extras.csv"):
        with (folder / name).open(encoding="utf8", newline="") as f:
            catalog.update((r["movieId"], r["title"]) for r in csv.DictReader(f))
    for key, name in labels.items():
        yield "name", key, name
        year = re.search(r"\(\d{4}\)\s*$", catalog[key])
        if year:
            yield "dated", key, name + " " + year[0].strip()
    for key, info in aliases.items():
        yield "publisher", key, info["publisher"]


def audit(folder, port, clients):
    if not 3301 <= port <= 3499 or not 1 <= clients <= 8:
        raise ValueError("Use a test server on ports 3301–3499 with at most eight clients")
    local = threading.local()
    active = []

    def one(row):
        kind, key, text = row
        if not hasattr(local, "reader"):
            local.reader = Profile(port)
            active.append(local.reader)
        result = local.reader.api("movies?" + urlencode({"view": "cards", "q": text, "limit": 60}))
        ids = set()
        rank = 0
        for pos, item in enumerate(result["items"], start=1):
            aliases = item.get("aliases", [item["id"]])
            if item["id"] not in aliases or ids.intersection(aliases):
                raise ValueError("Duplicate or invalid identity in title search")
            ids.update(aliases)
            if key in aliases:
                if not item.get("officialCount"):
                    raise ValueError("Lost publisher links in title search")
                rank = pos
        return kind, key, text, rank

    try:
        with ThreadPoolExecutor(clients) as pool:
            rows = list(pool.map(one, queries(folder)))
        totals = {}
        for kind in ("name", "dated", "publisher"):
            ranks = [rank for mode, _, _, rank in rows if mode == kind]
            totals[kind] = {
                "queries": len(ranks),
                "first": ranks.count(1),
                "top3": sum(1 <= rank <= 3 for rank in ranks),
                "top60": sum(rank > 0 for rank in ranks),
                "notTopThree": [key for mode, key, _, rank in rows if mode == kind and rank > 3],
                "notFirst": [key for mode, key, _, rank in rows if mode == kind and rank > 1]
                if kind != "name"
                else None,
                "missing": [key for mode, key, _, rank in rows if mode == kind and not rank],
            }
        return totals
    finally:
        for reader in active:
            reader.client.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("port", type=int)
    parser.add_argument("--clients", type=int, default=3)
    print(json.dumps(audit(**vars(parser.parse_args())), indent=2))
