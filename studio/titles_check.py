"""Check title-based retrieval on an isolated Studio with MovieLens latest-small and optional extended metadata."""

import argparse
import json
from urllib.parse import urlencode, urlsplit

from harness import Client


SEED = "1"
SEQUELS = {"3114", "78499"}
PAGE = 60


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def ids(page):
    return [card["id"] for card in page["items"]]


def channel(stats):
    rows = [c["count"] for c in stats["channels"] if c["id"] == "titles"]
    if not rows:
        return 0
    require(len(rows) == 1 and type(rows[0]) is int and 1 <= rows[0] <= 32,
            "Expected a single non-empty titles channel with up to 32 films")
    return rows[0]


def scenes(feed):
    return [(c["jobId"], c["id"]) for c in feed["clips"]]


def run(base):
    address = urlsplit(base)
    require(address.scheme == "http" and address.hostname in ("127.0.0.1", "localhost", "::1")
            and address.port is not None and address.port >= 1024 and address.port != 3000
            and address.path in ("", "/")
            and not (address.username or address.password or address.query or address.fragment),
            "Use the loopback origin of a dedicated QA instance")
    viewer, other = Client(base), Client(base)
    checks = []

    def check(label, ok):
        require(ok, label)
        checks.append(label)

    def films(client=viewer, **params):
        return client.call("/api/movies?" + urlencode(dict(limit=PAGE, **params)))

    def vote(weight):
        response = viewer.call("/api/movies/signals", "POST", {"id": SEED, "weight": weight})
        require(response.get("ok"), "Rating was not acknowledged")

    def candidates(first, **params):
        stats = first["retrieval"]
        count = stats["pool"]
        require(0 < count <= first["total"] <= first["catalogSize"], "Incorrect pool size")
        rows = list(first["items"])
        for offset in range(PAGE, count, PAGE):
            page = films(offset=offset, **params)
            require(page["retrieval"] == stats, "Pool changed during pagination")
            rows.extend(page["items"])
        rows = rows[:count]
        require(len(rows) == len({m["id"] for m in rows}) == count
                and all(m["rank"] == i for i, m in enumerate(rows, 1)), "Duplicate or missing rank")
        matches = {m["id"]: m for m in rows if "titles" in m["channels"]}
        require(len(matches) == channel(stats), "Channel count differs from actual candidates")
        return rows, matches

    def verify_sources(first, **params):
        stats = first["retrieval"]
        rows, _ = candidates(first, **params)
        rated = {m["id"] for m in first["profile"]}
        for entry in stats["channels"]:
            source = entry["id"]
            expected = [m for m in rows if source in m["channels"]]
            if source == "extension":
                require(0 < len(expected) <= 32 and all(m["channels"] == ["extension"]
                        and m["id"] not in rated for m in expected),
                        "Extra films must be outside the profile and all primary sources")
            actual = []
            for offset in range(0, max(1, entry["count"]), PAGE):
                page = films(channel=source, offset=offset, **params)
                require(page["total"] == len(expected) == entry["count"], "Wrong channel size")
                require(page["retrieval"] == stats and page["profile"] == first["profile"],
                        "Channel filtering affected the viewer or the pool")
                require(page["showcase"] == first["showcase"], "Unexpected shelf change")
                actual.extend(page["items"])
            require(actual == expected, "Channel membership, card or global position changed")
        return stats

    cold = films()
    start = viewer.call("/api/feed")
    check("Cold recommendations have no title signal",
          cold["catalogSize"] == cold["total"] in (9741,9742,62702,62711,87980,87989) and cold["ratingCount"] == 100836
          and not cold["profile"] and not channel(cold["retrieval"])
          and not channel(start["funnel"]) and bool(scenes(start)))
    check("Cold and popular order agree", ids(cold) == ids(films(mode="popular")))
    check("Extra recommendations require a positive signal",
          not any(c["id"] == "extension" for c in cold["retrieval"]["channels"])
          and films(channel="extension")["total"] == 0)
    try:
        vote(1)
        personal = films()
        stats = personal["retrieval"]
        check("Liking Toy Story activates title candidates",
              channel(stats) > 0 and stats["eligible"] == personal["total"] == cold["catalogSize"] - 1)
        rows, matches = candidates(personal)
        check("Both sequels enter via titles and the liked film is excluded",
              SEQUELS <= matches.keys() and all(m["id"] != SEED for m in rows))
        check("Recommendations point to the liked film",
              all(matches[mid]["reasonMovieId"] == SEED and matches[mid]["reason"]
                  for mid in SEQUELS))

        feed = viewer.call("/api/feed")
        check("The feed reports the same global candidates before filtering by available video",
              feed["funnel"]["personalized"] and all(feed["funnel"][key] == stats[key]
                  for key in ("catalogSize", "eligible", "pool", "ranked", "channels")))
        available = {j["sourceId"] for j in personal["showcase"] if j["sourceId"]}
        video = films(onlyClips=1)
        playable = ids(video)
        for offset in range(PAGE, video["total"], PAGE):
            playable.extend(ids(films(onlyClips=1, offset=offset)))
        check("A related title cannot add unavailable films to the playable catalog",
              0 < len(available) == video["total"] == len(playable)
              and set(playable) == available and available.isdisjoint(SEQUELS)
              and not channel(video["retrieval"]))
        check("The feed preserves all playable scenes and adds no duplicate footage",
              set(scenes(feed)) == set(scenes(start)) and len(scenes(feed)) == len(set(scenes(feed)))
              and all(c["movieId"] not in SEQUELS for c in feed["clips"]))
        for query in ("Toy Story", "История игрушек"):
            search = films(q=query)
            check(f"Search for {query} includes the liked title and its sequels",
                  {SEED, *SEQUELS} <= set(ids(search))
                  and all("titles" not in m["channels"] for m in search["items"]))
        animation, animated = candidates(films(genre="Animation"), genre="Animation")
        check("Matching genre preserves related titles",
              SEQUELS <= animated.keys() and all("Animation" in m["genres"] for m in animation))
        horror = films(genre="Horror")
        check("Unrelated genre filters out the sequels",
              horror["items"] and not channel(horror["retrieval"])
              and all("Horror" in m["genres"] for m in horror["items"]))

        popular = films(mode="popular")
        check("Popular ignores the like except for the exclusion",
              not channel(popular["retrieval"]) and popular["profile"] == personal["profile"]
              and popular["total"] == personal["total"] and SEED not in ids(popular)
              and all("titles" not in m["channels"] for m in popular["items"]))
        separate = films(other)
        other_feed = other.call("/api/feed")
        check("Another browser retains the cold catalog and feed",
              not separate["profile"] and separate["items"] == cold["items"]
              and not channel(separate["retrieval"]) and not channel(other_feed["funnel"])
              and scenes(other_feed) == scenes(start))

        vote(0)
        restored = films()
        after = viewer.call("/api/feed")
        check("Undo restores the initial catalog, channel counts and feed order",
              not restored["profile"] and restored["retrieval"] == cold["retrieval"]
              and restored["items"] == cold["items"] and scenes(after) == scenes(start)
              and not channel(after["funnel"]))
        vote(-1)
        check("A negative opinion cannot seed related titles",
              not channel(films()["retrieval"]) and not channel(viewer.call("/api/feed")["funnel"]))
        check("Popular order is independent of the sign of the same vote",
              films(mode="popular")["items"] == popular["items"])
        for query in ("channel=", "channel=catalog", "channel=genre&channel=titles",
                      "channel=ease&q=Toy", "channel=extension&q=Toy", "channel=unknown"):
            viewer.call("/api/movies?" + query, expected=400)
        check("Invalid, duplicate and search channels rejected", True)
        vote(1)
        for movie_id in ("588", "364", "595", "2355", "4886"):
            viewer.call("/api/movies/signals", "POST", {"id": movie_id, "weight": 1})
        active = verify_sources(films())
        sources = {c["id"] for c in active["channels"] if c["count"]}
        check("Primary and extra sources preserve the original cards and global positions",
              {"ease", "collaborative", "genre", "popular", "discovery", "neighbors",
               "returning", "recent", "forecast", "focus", "titles", "extension"} <= sources)
        check("Playable filters are applied before channel browsing",
              verify_sources(films(onlyClips=1), onlyClips=1)["eligible"] == len(available))
        check("Genre filters retain full channel membership within the genre",
              verify_sources(films(genre="Animation"), genre="Animation")["eligible"] < active["eligible"])
        popular_stats = verify_sources(films(mode="popular"), mode="popular")
        quotas = {"popular": 120}
        if cold["catalogSize"] in (62702,62711,87980,87989):
            quotas["extended"] = 20
        check("Popular browsing preserves the original quota and the extra film quota",
              popular_stats["pool"] == sum(quotas.values())
              and {c["id"]: c["count"] for c in popular_stats["channels"] if c["count"]} == quotas)
        check("Inactive channels return an empty page without fallback",
              films(mode="popular", channel="titles")["total"] == 0
              and films(mode="popular", channel="extension")["total"] == 0
              and not films(offset=1000, channel="titles")["items"])
        return {
            "six_likes": active,
            "checks": checks,
            "seed": SEED,
            "pool": stats["pool"],
            "title_candidates": len(matches),
            "sequels": [{key: matches[mid][key] for key in
                        ("id", "rank", "baseRank", "reasonMovieId", "reason", "channels")}
                        for mid in sorted(SEQUELS)],
            "available_films": len(available),
            "scenes": len(scenes(feed)),
        }
    finally:
        viewer.call("/api/movies/signals", "DELETE")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="Dedicated local Studio QA origin")
    print(json.dumps(run(parser.parse_args().base), indent=2, ensure_ascii=False))
