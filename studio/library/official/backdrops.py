"""Build identifier-only film artwork references for an educational MovieLens catalogue.

Read the first 48 MiB of the public CSV snapshot. No still, poster, video, plot,
popularity score or playback URL is copied into the project. The mapping is not
an input to the recommender. See SOURCE.md for attribution and scope.
"""

import argparse
import csv
import hashlib
import io
import json
import re
from itertools import islice
from pathlib import Path

SOURCE = "https://huggingface.co/datasets/ada-datadruids/full_tmdb_movies_dataset"
SNAPSHOT = "13ba9f3a87c60eaa07b235e1cfd2e16cc1c9105c"
PREFIX = 48 * 1024**2
SHA256 = "531337870405a37d01c43d8dd5711bf0c1c4336954ee942780ea189abbb90c21"
# Discard the trailing record, which may be incomplete or include embedded line breaks.
ROWS = 75158


def match(rows, links):
    ids = {}
    for link in links:
        pair = link["tmdbId"], "tt" + link["imdbId"]
        mid = link["movieId"]
        if not all(re.fullmatch(r"[1-9][0-9]*", k) for k in (mid, pair[0])):
            continue
        if not re.fullmatch(r"tt[0-9]{7,9}", pair[1]):
            continue
        ids.setdefault(pair, set()).add(mid)
    keys = {}
    for row in rows:
        path = row["backdrop_path"]
        if row["status"] != "Released" or row["adult"].lower() != "false":
            continue
        if not re.fullmatch(r"/[A-Za-z0-9]{25,30}\.jpg", path):
            continue
        for mid in ids.get((row["id"], row["imdb_id"]), ()):
            if mid in keys and keys[mid] != path[1:-4]:
                raise ValueError(f"Conflicting artwork for {mid}")
            keys[mid] = path[1:-4]
    return dict(sorted(keys.items(), key=lambda x: int(x[0])))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path, help=f"{SOURCE}/resolve/{SNAPSHOT}/TMDB_movie_dataset_v11.csv")
    parser.add_argument("links", type=Path, help="MovieLens links.csv")
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    with args.csv.open("rb") as src:
        data = src.read(PREFIX)
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError("Unexpected snapshot, verify the revision and size of the source CSV")
    with args.links.open(encoding="utf-8", newline="") as f:
        rows = csv.DictReader(io.TextIOWrapper(io.BytesIO(data), encoding="utf-8", newline=""))
        values = match(islice(rows, ROWS), csv.DictReader(f))
    with args.dest.open("x", encoding="utf-8") as out:
        json.dump(values, out, separators=(",\n", ":"))
        out.write("\n")
    print(f"{len(values)} matched films")


if __name__ == "__main__":
    main()
