"""Verify the lightweight catalog response on a disposable local Studio with MovieLens 32M."""

import json
import sys
from urllib.parse import urlencode
from compare_profiles import Profile

CASES = [
    {},
    {"offset": 24},
    {"offset": 48},
    {"offset": 120},
    {"offset": 501},
    {"offset": 74821},
    {"offset": 87979},
    {"since": 2020},
    {"until": 1982},
    {"since": 2020, "offset": 48},
    {"genre": "Drama"},
    {"genre": "Sci-Fi", "offset": 24},
    {"q": "Matrix", "limit": 6},
    {"q": "Брат", "limit": 6},
    {"q": "2571", "limit": 1},
    {"q": "Dune (2021)", "limit": 6},
    {"onlyClips": 1},
    {"onlyClips": 1, "offset": 24},
    {"onlyClips": 1, "q": "the"},
    {"onlyClips": 1, "genre": "Comedy"},
    {"official": 1},
    {"official": 1, "offset": 24},
    {"official": 1, "q": "the"},
    {"official": 1, "offset": 120, "genre": "Comedy"},
]
PROFILES = [
    [],
    [2571],
    [1721, 1265],
    [589, 110, -780],
    [254726, 217465, 1, -318, 589, -260, 593],
    [
        1,
        260,
        318,
        356,
        480,
        588,
        589,
        -527,
        110,
        50,
        150,
        47,
        457,
        1214,
        32,
        1196,
        -592,
        2959,
        1198,
        364,
    ],
]


def check(port):
    if not 3300 < port < 3500:
        raise ValueError("Pass an isolated QA port in the range 3301–3499")
    counter = total = 0
    for index, profile in enumerate(PROFILES):
        user = Profile(port)
        try:
            user.api("jobs")
            for mid in profile:
                user.api("movies/signals", {"id": str(abs(mid)), "weight": 1 if mid > 0 else -1})
            if index % 2:
                user.api("feed/cinema/hide", {"id": "296", "requestId": "c0" * 16})
            for mode in ["personal", "popular"]:
                for opt in CASES:
                    path = "movies?" + urlencode({"mode": mode, **opt})
                    full = user.api(path)
                    light = user.api(path + "&view=cards")
                    if "showcase" not in full or "showcase" in light or "videoRanking" in light:
                        raise ValueError("Unexpected response shape")
                    del full["showcase"]
                    full.pop("videoRanking", None)
                    if full != light:
                        fields = [k for k in full.keys() | light.keys() if full.get(k) != light.get(k)]
                        raise ValueError((index, path, fields))
                    if len({m["id"] for m in light["items"]}) != len(light["items"]):
                        raise ValueError("Unexpected duplicates")
                    counter += 1
                    total += len(light["items"])
        finally:
            user.client.close()
    return dict(profiles=len(PROFILES), pages=counter, cards=total)


if __name__ == "__main__":
    print(json.dumps(check(int(sys.argv[1]))))
