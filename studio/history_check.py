"""Exercise the lifetime of 320 explicit film votes on an isolated Studio instance.

The default checks the first two and final pages at each boundary. --full also
walks every page of both recommendation lists at the 320-vote boundary.
"""

import argparse
import json
from urllib.parse import urlencode, urlsplit

from harness import Client


CAP = 320
PAGE = 60
MODES = ("personal", "popular")


def require(value, message):
    if not value:
        raise AssertionError(message)


def ids(page):
    return [item["id"] for item in page["items"]]


def opinions(page):
    rows = page["profile"]
    require(all(m["origin"] == "manual" and m["weight"] in (-1, 1) for m in rows),
            "Unexpected implicit or invalid vote")
    votes = {m["id"]: m["weight"] for m in rows}
    require(len(votes) == len(rows), "Duplicate movie in profile")
    return votes


def run(base, full=False):
    addr = urlsplit(base)
    require(addr.scheme == "http" and addr.hostname in ("127.0.0.1", "::1", "localhost")
            and addr.port is not None and addr.port >= 1024 and addr.port != 3000
            and addr.path in ("", "/") and not (addr.username or addr.password or addr.query or addr.fragment),
            "Provide an isolated local QA origin with an explicit port, never the live instance")
    viewer, other = Client(base), Client(base)
    checks = []
    report = {"checks": checks, "cap": CAP, "full_at_cap": full, "pages_checked": {}}

    def check(label, ok):
        require(ok, label)
        checks.append(label)

    def films(who=viewer, mode="personal", offset=0, q=""):
        params = urlencode(dict(mode=mode, limit=PAGE, offset=offset, q=q))
        return who.call("/api/movies?" + params)

    def vote(mid, value):
        result = viewer.call("/api/movies/signals", "POST", {"id": mid, "weight": value})
        require(result.get("ok"), "Vote was not acknowledged")

    def reset():
        require(viewer.call("/api/movies/signals", "DELETE").get("ok"), "Reset failed")

    require(viewer.call("/api/health").get("ranker"), "Java ranker is unavailable")
    baseline = films()
    size = baseline["catalogSize"]
    check("Latest-small and two empty profiles",
          size == baseline["total"] in (9741,9742,62702,62711,87980,87989) and baseline["ratingCount"] == 100836
          and not opinions(baseline) and not opinions(films(other)))
    # The first votes are leaders without exclusions. An eviction is visible even
    # when the rest of the new recommendations happen to be far down the list.
    order = []
    for offset in range(0, CAP + 1, PAGE):
        order.extend(ids(films(mode="popular", offset=offset)))
    check("Distinct candidates and the same cold ranking in both modes",
          len(set(order)) == len(order) > CAP and order[:PAGE] == ids(baseline))
    early = order[:2]
    # Two early votes on films with video fall well outside the latest 80.
    negative, positive = "80834", "968"
    require(not set(early).intersection((negative, positive)), "Unexpected latest-small leaders")
    order = list(dict.fromkeys([*early, negative, positive, *order]))
    votes = {}

    def checkpoint(label, exhaustive=False):
        left = size - len(votes)
        offsets = range(0, left, PAGE) if exhaustive else (0, PAGE, ((left - 1) // PAGE) * PAGE)
        for mode in MODES:
            shown = set()
            for offset in offsets:
                page = films(mode=mode, offset=offset)
                prefix = f"{label}, {mode}, offset {offset}"
                require(page["total"] == page["retrieval"]["eligible"] == left, prefix + " count")
                require(opinions(page) == votes, prefix + " profile")
                batch = ids(page)
                require(len(batch) == len(set(batch)) == min(PAGE, left - offset),
                        prefix + " page length")
                require(shown.isdisjoint(batch) and set(batch).isdisjoint(votes),
                        prefix + " duplicate or already rated")
                shown.update(batch)
            check(f"{label}, {mode} excludes all stored votes on checked pages",
                  not exhaustive or len(shown) == left)
            report["pages_checked"][f"{label}_{mode}"] = len(offsets)

    try:
        for n, mid in enumerate(order[:CAP], 1):
            weight = -1 if n % 2 else 1
            vote(mid, weight)
            votes[mid] = weight
            if n in (81, 82, CAP):
                checkpoint(str(n), exhaustive=full and n == CAP)
                for mode in MODES:
                    for seed in early:
                        page = films(mode=mode, q=seed)
                        check(f"{n}, {mode} exact search still finds early {votes[seed]:+d}",
                              ids(page)[:1] == [seed] and opinions(page) == votes)

        for mode in MODES:
            clean = films(other, mode)
            check(f"{mode} votes isolated from the second browser",
                  not opinions(clean) and ids(clean) == ids(baseline) and clean["total"] == size)
        feed = viewer.call("/api/feed")
        check("The feed receives all 320 explicit votes", feed["opinionCount"] == CAP)
        galleries = {}
        for mid in (positive, negative):
            scenes = [c for c in feed["clips"] if c["movieId"] == mid]
            gallery = viewer.call(f"/api/movies/{mid}/clips")
            galleries[mid] = gallery["clips"]
            check(f"Early {votes[mid]:+d} reaches every scene in the feed and gallery",
                  gallery["personalized"] and scenes and gallery["clips"]
                  and all(c["affinity"] * votes[mid] > 0 for c in scenes + gallery["clips"]))
        scene = galleries[negative][0]
        event = {"jobId": scene["jobId"], "clipId": scene["id"], "type": "finish"}
        viewer.call("/api/events", "POST", event)

        def seen(who, route):
            return next(c["seen"] for c in who.call(route)["clips"]
                        if c["jobId"] == scene["jobId"] and c["id"] == scene["id"])

        gallery_path = f"/api/movies/{negative}/clips"
        check("A completed scene reaches the feed and gallery without replacing explicit votes",
              seen(viewer, "/api/feed") == seen(viewer, gallery_path) == 1
              and seen(other, gallery_path) == 0 and opinions(films()) == votes)
        viewer.call("/api/events", "DELETE")
        check("Resetting clip history keeps every film vote",
              seen(viewer, gallery_path) == 0 and opinions(films()) == votes)

        new = order[CAP]
        vote(new, -1)
        current = opinions(films())
        removed = votes.keys() - current.keys()
        check("321st vote retained, only the oldest film displaced",
              removed == {order[0]} and len(current) == CAP and current.get(new) == -1
              and all(current[k] == votes[k] for k in votes.keys() - removed))
        oldest = next(iter(removed))
        report["eviction"] = {"position": order.index(oldest) + 1, "weight": votes.pop(oldest),
                              "first_negative_kept": early[0] in current}
        votes[new] = -1
        checkpoint("321")
        check("The oldest film is eligible again after eviction",
              oldest in ids(films(mode="popular")))

        for weight in (-1, 1):
            # Use actual cold-start leaders. The two injected video fixtures need
            # not make the first popularity page after we release a vote.
            anchor = next(mid for mid in ids(baseline) if votes.get(mid) == weight
                          and mid not in (negative, positive))
            vote(anchor, 0)
            del votes[anchor]
            neutral = films(mode="popular")
            check(f"Undo an early {weight:+d} restores the film to the neutral ranking",
                  opinions(neutral) == votes and anchor in ids(neutral)
                  and neutral["total"] == size - len(votes))
        checkpoint("undo")
        vote(new, 1)
        votes[new] = 1
        check("Changing the sign replaces only that vote", opinions(films()) == votes)
    finally:
        reset()
    for mode in MODES:
        clean = films(mode=mode)
        check(f"{mode} full reset restores the cold order and count",
              not opinions(clean) and ids(clean) == ids(baseline) and clean["total"] == size)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="Isolated Studio QA origin on loopback")
    parser.add_argument("--full", action="store_true", help="Check all pages at 320 votes")
    options = parser.parse_args()
    print(json.dumps(run(options.base, options.full), indent=2))
