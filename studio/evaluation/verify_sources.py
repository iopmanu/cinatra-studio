"""Check pagination and attribution against a local combined MovieLens build, never a public endpoint."""

import sys
from http.client import HTTPConnection

from compare_catalog import request

if len(sys.argv) != 2 or not 3000 < int(sys.argv[1]) < 65536:
    raise SystemExit("Supply one private Java test port")

port = int(sys.argv[1])
client = HTTPConnection("127.0.0.1", port, timeout=60)
count = slots = 0


def get(req):
    global count, slots
    d = request(client, req)
    count += 1
    slots += len(d["items"])
    return d


def check(person, blocked, genre=""):
    sig = [dict(id=str(abs(mid)), weight=1 if mid > 0 else -1) for mid in person]
    args = dict(mode="personal", signals=sig, limit=60, blockedIds=list(map(str, blocked)), genre=genre)
    d = get(args)
    r = d["retrieval"]
    pool = r["pool"]
    cards = list(d["items"])
    while len(cards) < min(d["total"], pool + 120):
        page = get(args | dict(offset=len(cards)))
        assert page["retrieval"] == r and len(page["items"]) > 0
        cards.extend(page["items"])
    keys = [c["id"] for c in cards]
    assert len(keys) == len(set(keys))
    assert not (set(keys) & (set(args["blockedIds"]) | {a["id"] for a in sig}))
    assert all(c["rank"] == i + 1 for i, c in enumerate(cards))
    for start in [0, 30, 61, 110, 119, 120, 150, pool - 14]:
        for width in (1, 9, 60):
            assert get(args | dict(offset=start, limit=width))["items"] == cards[start : start + width]
    for ch in r["channels"]:
        name = ch["id"]
        expected = [c for c in cards if name in c["channels"]]
        resp = get(args | dict(channel=name))
        actual = resp["items"][:]
        while len(actual) < resp["total"]:
            following = get(args | dict(channel=name, offset=len(actual)))
            assert following["items"] and following["total"] == resp["total"]
            actual.extend(following["items"])
        assert ch["count"] == len(expected) == len(actual) and expected == actual, (
            person,
            name,
            ch["count"],
            len(expected),
            len(actual),
            [c["rank"] for c in actual if c not in expected][:10],
        )


for p in [
    [2571],
    [205383, 79132, -1],
    [91529, 58559, 318, -1198, 50, -356, 260],
    [164179],
    [99114, -79132, 1, -3, 168252],
    [178111, 2329, 3578],
    [-1, -2],
    [205383],
]:
    check(p, [21, 1261, 1206, 1199, 296, 858, 593, 2959])
    check(p, [1097], "Action")

client.close()
print(dict(requests=count, cards=slots))
