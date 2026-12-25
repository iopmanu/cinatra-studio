"""Compare read-only catalog responses from two isolated loopback Java servers."""
import argparse
import csv
from http.client import HTTPConnection
import json
from pathlib import Path
import random


def sample(catalog, seed):
    def ids(filename):
        with (catalog / filename).open(encoding="utf-8", newline="") as fp:
            return [r["movieId"] for r in csv.DictReader(fp)]

    primary = ids("movies.csv")
    extra = ids("extras.csv")
    all_ids = primary + extra
    with (Path(__file__).resolve().parents[1] / "library/official-scenes.json").open(encoding="utf-8") as fp:
        cinema = list(dict.fromkeys(r["movieId"] for r in json.load(fp)))
    rng = random.Random(seed)
    for i in range(64):
        k = i % 8
        marks = rng.sample(primary, k) + rng.sample(extra, k % 3) + rng.sample(cinema, k)
        votes = [{"id": mid, "weight": rng.choice([-1, -.4, .55, 1, 1, 1])} for mid in dict.fromkeys(marks)]
        blocked = rng.sample(primary, 4) + rng.sample(extra, 2)
        head = {"mode": "popular" if i % 5 == 0 else "personal", "signals": votes,
                "limit": 1 + i % 60, "blockedIds": blocked}
        for variation in (
            {},
            dict(offset=rng.choice([0, 1, 24, 60, 750, 9750, 65000, 87939])),
            dict(genre=rng.choice(["Comedy", "Fantasy", "Film-Noir", "Horror", "IMAX"])),
            dict(query=rng.choice(["Дюна", "Барби", "Матрица", "the", "Alien", "7", "Dune 2021", "zzzzzz"])),
            dict(channel=rng.choice(["popular", "extended", "history", "genre"])),
            dict(eligibleIds=rng.sample(cinema, rng.choice([0, 52, 100, min(700, len(cinema))]))),
            dict(eligibleIds=rng.sample(all_ids, 260)),
            dict(similarTo=rng.choice(all_ids), blockedIds=[]),
        ):
            yield head | variation


def request(client, body):
    client.request("POST", "/v2/movies", json.dumps(body), {"Content-Type": "application/json"})
    response = client.getresponse()
    result = json.load(response)
    if response.status != 200 or not isinstance(result.get("items"), list):
        raise ValueError(f"Invalid response from {client.port}, HTTP {response.status}")
    return result


def compare(catalog, ports, seed=972112):
    if len(set(ports)) != 2 or not all(3000 < p <= 65535 for p in ports):
        raise ValueError("Expected two distinct private test ports")
    clients = [HTTPConnection("127.0.0.1", port, timeout=20) for port in ports]
    n = slots = 0
    try:
        for row in sample(catalog, seed):
            a, b = (request(c, row) for c in clients)
            if a != b:
                fields = [key for key in set(a) | set(b) if a.get(key) != b.get(key)]
                raise AssertionError((n, list(row), fields))
            n += 1
            slots += len(a["items"])
        return dict(seed=seed, requests=n, items=slots)
    finally:
        for client in clients:
            client.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("ports", type=int, nargs=2)
    print(json.dumps(compare(**vars(parser.parse_args()))))
