"""Compare an isolated local Studio's release pages with the union of the two CSV parts."""

from __future__ import annotations

import argparse
import csv
import json
import re
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[1]
CASES = (
    {"since": 2020},
    {"since": 2010, "until": 2019, "official": 1},
    {"since": 2006, "until": 2016, "genre": "Sci-Fi"},
    {"until": 1931},
)


def verify(port, catalog):
    if not __debug__ or not 3000 < port < 65536:
        raise ValueError("Run on a private local Studio test port with assertions enabled")
    connection = HTTPConnection("127.0.0.1", port, timeout=30)
    cookie = ""

    def get(**params):
        nonlocal cookie
        connection.request("GET", "/api/movies?" + urlencode(params), headers={"Cookie": cookie})
        response = connection.getresponse()
        if assigned := response.getheader("Set-Cookie"):
            cookie = assigned.split(";")[0]
        page = json.loads(response.read())
        assert response.status == 200, (response.status, list(page))
        assert not page["profile"], "Expected a fresh session"
        return page

    rows = {}
    for name in ("movies.csv", "extras.csv"):
        with (catalog / name).open(encoding="utf-8-sig", newline="") as source:
            for row in csv.DictReader(source):
                match = re.search(r"\s+\((\d{4})\)$", row["title"].strip())
                year = int(match[1]) if match else None
                assert row["movieId"] not in rows
                rows[row["movieId"]] = year, row["genres"].split("|")
    external = {r["movieId"] for r in json.loads((ROOT / "library/official-scenes.json").read_text())}
    for params in CASES:
        wanted = {
            k
            for k, (year, genres) in rows.items()
            if year is not None
            and params.get("since", 1000) <= year <= params.get("until", 9999)
            and ("genre" not in params or params["genre"] in genres)
            and ("official" not in params or k in external)
        }
        seen = set()
        for offset in range(0, len(wanted) + 60, 60):
            data = get(**params, limit=60, offset=offset)
            assert data["catalogSize"] == len(rows)
            assert data["total"] == len(wanted), (data["total"], len(wanted), params, offset)
            assert len(data["items"]) == min(60, max(0, len(wanted) - offset))
            for position, movie in enumerate(data["items"], offset + 1):
                key = movie["id"]
                assert key in wanted and key not in seen
                assert movie["year"] == rows[key][0] and movie["rank"] == position
                seen.add(key)
        assert seen == wanted
        print(json.dumps({"query": params, "distinct": len(seen)}), flush=True)
    connection.close()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("port", type=int)
    cli.add_argument("catalog", type=Path)
    verify(**vars(cli.parse_args()))
