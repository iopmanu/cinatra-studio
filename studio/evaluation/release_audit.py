"""Measure exposure on identical inventories. These are not future relevance labels."""

import argparse
import json
from http.client import HTTPConnection
from pathlib import Path
from statistics import mean, median

from columns import ask
from shelf_load import cases_for

LIB = Path(__file__).resolve().parents[1] / "library"


def collect(port, inventory, profiles, public):
    conn = HTTPConnection("127.0.0.1", port, timeout=15)
    rows = []
    try:
        for profile in profiles:
            req = json.dumps(profile, separators=(",", ":"))
            row = ask(conn, ("/v2/movies", req))[1]
            page = row["items"]
            ids = {x["id"] for x in page}
            if (
                len(page) != 9
                or len(ids) != 9
                or not ids <= inventory
                or ids & set(profile["blockedIds"])
                or any(x["rank"] != i + 1 for i, x in enumerate(page))
            ):
                raise ValueError("Invalid top nine")
            if any(x["year"] and x["year"] < profile.get("since", 0) for x in page):
                raise ValueError("Out-of-range year")
            for x in page:
                if x["id"] in public:
                    expected = int(public[x["id"]]["date"][:4])
                    if x["year"] != expected or x["rating"] is not None or x["ratingsCount"] != 0:
                        raise ValueError("Unexpected year or synthetic ratings")
            rows.append(page)
        return rows
    finally:
        conn.close()


def stats(pages, public):
    flat = [film for page in pages for film in page]
    recent = [x for x in flat if x["id"] in public]
    counts = [public[x["id"]]["votes"] for x in recent]

    def avg(condition):
        return round(sum(1 for x in flat if condition(x)) / len(pages), 3)

    return {
        "pages": len(pages),
        "distinct": len({x["id"] for x in flat}),
        "meanSince2024": avg(lambda x: (x["year"] or 0) >= 2024),
        "meanSince2025": avg(lambda x: (x["year"] or 0) >= 2025),
        "meanBefore2000": avg(lambda x: 0 < (x["year"] or 0) < 2000),
        "medianYear": median(x["year"] for x in flat if x["year"]),
        "meanWith1000TmdbVotes": avg(lambda x: x["id"] in public and public[x["id"]]["votes"] >= 1000),
        "meanGenreBoost": avg(lambda x: x.get("priorMatch") == "interests"),
        "meanPromoted": avg(lambda x: x.get("priorMatch") in {"interests", "popular"}),
        "medianTmdbVotesAmongRecent": median(counts) if counts else None,
        "withRecent": sum(any((m["year"] or 0) >= 2024 for m in p) for p in pages),
        "topNine": [
            {"id": m["id"], "title": m.get("ruTitle") or m["title"], "year": m["year"]} for m in flat
        ]
        if len(pages) == 1
        else None,
    }


def audit(catalog, ports):
    public = json.loads((LIB / "official/releases.json").read_bytes())
    result = {}
    for history in [0, 5, 20]:
        seed, _, inventory, cases = cases_for(catalog, LIB / "official-scenes.json", history or None)
        if history == 0:
            cases = [
                (
                    "",
                    json.dumps(
                        {
                            "limit": 9,
                            "offset": 0,
                            "eligibleIds": sorted(inventory, key=int),
                            "mode": "personal",
                            "signals": [],
                            "blockedIds": [],
                        }
                    ),
                )
            ]
        params = [json.loads(raw) for _, raw in cases]
        for d in params:
            d.pop("since", None)
            d.pop("until", None)
        groups = [(str(history), params)]
        if history == 0:
            groups.extend(
                [("since" + str(year), [dict(params[0], since=year)]) for year in (2024, 2025, 2026)]
            )
        for key, profiles in groups:
            a, b = (collect(p, inventory, profiles, public) for p in ports)
            common = [
                len({x["id"] for x in x1} & {x["id"] for x in x2}) for x1, x2 in zip(a, b, strict=True)
            ]
            result[key] = {
                "baseline": stats(a, public),
                "candidate": stats(b, public),
                "meanRetained": round(mean(common), 3),
            }
    return {"seed": seed, "linked": len(inventory), "supplement": len(public), "comparisons": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("ports", type=int, nargs=2)
    args = parser.parse_args()
    if args.ports[0] == args.ports[1]:
        parser.error("Supply two different isolated ranking services")
    print(json.dumps(audit(args.catalog, args.ports), ensure_ascii=False, indent=2))
