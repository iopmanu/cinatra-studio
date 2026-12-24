"""Compare two isolated installations of the same dataset. Creates fresh synthetic profiles."""

import json
import sys
from http.client import HTTPConnection

VOLATILE = {
    "display",
    "requestId",
    "nextCursor",
    "token",
    "receipt",
    "at",
    "expires",
    "availableAt",
    "version",
}
ENDPOINTS = [
    "movies?limit=24",
    "movies?mode=popular&limit=24",
    "movies?since=2020&limit=24",
    "movies?q=the",
    "movies?official=1",
    "movies/80834/clips",
    "feed?limit=12",
    "feed/cinema?limit=9",
    "feed?limit=12&collection=modern",
]
PROFILES = [[], ["2571", "109487"], ["1265", "1721"], ["254726", "217465"]]


class Profile:
    def __init__(self, port):
        self.client = HTTPConnection("127.0.0.1", port, timeout=25)
        self.cookie = ""

    def api(self, name, payload=None):
        self.client.request(
            "GET" if payload is None else "POST",
            "/api/" + name,
            body=json.dumps(payload).encode() if payload else None,
            headers={"Cookie": self.cookie, "Content-Type": "application/json"},
        )
        r = self.client.getresponse()
        if r.getheader("Set-Cookie"):
            self.cookie = r.getheader("Set-Cookie").split(";")[0]
        result = json.loads(r.read())
        if r.status != 200:
            raise RuntimeError((r.status, name))
        return result


def stable(x):
    if isinstance(x, list):
        return [stable(v) for v in x]
    if isinstance(x, dict):
        return {k: stable(v) for k, v in x.items() if k not in VOLATILE}
    return x


def compare(ports):
    if len(set(ports)) != 2 or len(ports) != 2 or not all(3300 < port < 3400 for port in ports):
        raise ValueError("Specify two different loopback test ports between 3301 and 3399")
    for p, votes in enumerate(PROFILES):
        pair = [Profile(port) for port in ports]
        try:
            if votes:
                for user in pair:
                    user.api("feed/favorites", {"ids": votes})
            for route in ENDPOINTS:
                left, right = [stable(user.api(route)) for user in pair]
                if left != right:
                    raise ValueError(f"Different responses in case {p} on {route}")
        finally:
            for user in pair:
                user.client.close()
    print(f"Compared {len(PROFILES) * len(ENDPOINTS)} responses")


if __name__ == "__main__":
    compare(list(map(int, sys.argv[1:])))
