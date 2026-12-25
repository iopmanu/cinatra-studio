"""Check paging, visibility, hiding and profile isolation in a disposable complete directory."""

import argparse
import hashlib
import json
import secrets
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlencode

from compare_profiles import Profile

DIRECTORY = Path(__file__).resolve().parents[1] / "library/official-scenes.json"
PROFILES = {"new": [], "fantasy": ["2571", "79132"], "drama": ["1721", "356"]}


def pages(port, votes, expected):
    origin = "feed/cinema?limit=9"
    viewer = Profile(port)
    try:
        if votes:
            viewer.api("feed/favorites", {"ids": votes})
        first = viewer.api(origin)
        if first["page"]["total"] != len(expected) or first["scope"]["seen"] or first["scope"]["hidden"]:
            raise ValueError("Incomplete directory or shared state")
        # An issued card is not an impression. Deliberately hide the last one
        # before recording exposure, then reload without ever restoring it.
        muted = first["items"][-1]["id"]
        viewer.api("feed/cinema/hide", {"id": muted, "requestId": secrets.token_hex(16)})
        remaining = set(expected) - {muted}
        order = {}
        path = origin
        count = 0
        while path:
            item = viewer.api(path)
            count += 1
            if item["page"]["total"] != len(remaining) or item["scope"]["hidden"] != 1:
                raise ValueError("Changed scope across a traversal")
            if len(item["items"]) != min(9, len(remaining) - len(order)):
                raise ValueError("Unexpected page length")
            for row in item["items"]:
                key = row["id"]
                if key not in remaining or key in order:
                    raise ValueError("Duplicate, hidden or foreign release")
                clips = [scene["videoId"] for scene in row["scenes"]]
                if len(clips) != len(expected[key]) or set(clips) != expected[key]:
                    raise ValueError("Lost or duplicated a scene")
                order[key] = tuple(clips)
                viewer.api("feed/cinema/visible", {"display": row["display"]})
            cursor = item["page"]["nextCursor"]
            path = origin + "&" + urlencode({"cursor": cursor}) if cursor else None
            if count > len(remaining) // 9 + 1:
                raise ValueError("Traversal did not terminate")
        if order.keys() != remaining:
            raise ValueError("Incomplete traversal")
        reload = viewer.api(origin)
        if (
            reload["items"]
            or reload["page"]["total"] != 0
            or reload["page"]["nextCursor"]
            or reload["scope"]["seen"] != len(remaining)
            or reload["scope"]["hidden"] != 1
        ):
            raise ValueError("Seen or hidden title returned after refresh")
        return order, {
            "pages": count,
            "available": len(expected),
            "hidden": 1,
            "visible": len(order),
            "links": sum(map(len, order.values())),
            "duplicates": 0,
            "afterReload": len(reload["items"]),
        }
    finally:
        viewer.client.close()


def run(port):
    if not 3301 <= port <= 3499:
        raise ValueError("Use a disposable test instance on 127.0.0.1:3301–3499")
    expected = defaultdict(set)
    for row in json.loads(DIRECTORY.read_bytes()):
        expected[row["movieId"]].add(row["videoId"])
    report = {"sha256": hashlib.sha256(DIRECTORY.read_bytes()).hexdigest(), "profiles": {}}
    views = {}
    for name, votes in PROFILES.items():
        views[name], report["profiles"][name] = pages(port, votes, expected)
    a, b = views["fantasy"], views["drama"]
    multiple = {i for i in a.keys() & b.keys() if len(a[i]) >= 2}
    report["comparison"] = {
        "commonInFirstNine": len(set(list(a)[:9]) & set(list(b)[:9])),
        "commonWithChoice": len(multiple),
        "differentOrder": sum(a[i] != b[i] for i in multiple),
        "differentLead": sum(a[i][0] != b[i][0] for i in multiple),
    }
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", type=int)
    print(json.dumps(run(parser.parse_args().port), indent=2))
