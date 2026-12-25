"""Offline diagnostic of within-film title ordering.

A task uses one genre and one movie with both positive and other titles.
A keyword match is an automatic text proxy. It is not a viewer judgement.
The two sources never share movies, even if a second publisher adds scenes to an
original movie. Optionally verify scores against a local Java service.
"""

import argparse
import json
import math
import random
import re
import urllib.request
from collections import defaultdict
from pathlib import Path
from statistics import fmean

ROOT = Path(__file__).resolve().parents[1] / "library"
SEEDS = {
    "Comedy": "5",
    "Action": "9",
    "Horror": "177",
    "Western": "210",
    "Romance": "638",
    "Crime": "1447",
    "Sci-Fi": "2311",
    "War": "2669",
    "Mystery": "8228",
    "Fantasy": "25771",
}
PATTERNS = {
    "Action": r"fight\w*|punch\w*|battl\w*|versus|vs|duel\w*|showdown|chase\w*|shootout|car crash|attack\w*|rescu\w*",
    "Sci-Fi": r"bot\w*|robots?|spaceship\w*|aliens?|time travel|planet\w*|outer space|rocket\w*|android\w*|moon|mars|space",
    "Horror": r"scream\w*|zombies?|ghos\w*|horror|undead|nightmares?|scary|vampires?|demon\w*|terrifi\w*|haunt\w*",
    "Romance": r"kiss\w*|love\w*|wedding\w*|date\w*|marri\w*|girlfriend|boyfriend|proposal|romantic\w*",
    "Fantasy": r"fairy|magical?|spells?|witch\w*|wizard\w*|dragon\w*|gods?|princess\w*",
    "Crime": r"heist\w*|robber\w*|criminal\w*|police\w*|arrest\w*|murder\w*|prison\w*|steal\w*|gangster\w*|thief|cops?|interroga\w*",
    "War": r"troops?|soldier\w*|navy|military|war|army|squadron\w*",
    "Comedy": r"jokes?|prank\w*|funny|laugh\w*|silly|hilarious|comedy",
    "Western": r"cowboy\w*|sheriff\w*|ranch\w*|wild west",
    "Mystery": r"clues?|suspicion|suspicious|mystery|detective\w*|investigat\w*",
}


def cosine(a, b):
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    return dot / math.sqrt(sum(x * x for x in a) * sum(x * x for x in b))


def check(port, genre, batch, index, scores):
    body = {
        "mode": "profile",
        "limit": len(batch),
        "profile": {
            "votes": [{"id": SEEDS[genre], "weight": 1}],
            "prototypes": index["prototypes"],
            "rows": [{"id": k, "vector": index["entries"][k][2]} for k in batch],
        },
    }
    query = urllib.request.Request(
        f"http://127.0.0.1:{port}/v2/search",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(query, timeout=10) as response:
        result = json.load(response)
    ids = [row["id"] for row in result["items"]]
    if result["more"] or sorted(ids) != sorted(batch):
        raise ValueError("Invalid response")
    previous = math.inf
    for row in result["items"]:
        score = row["score"]
        if not math.isfinite(score) or score > previous or abs(score - scores[row["id"]]) > 1.0e-6:
            raise ValueError((genre, row, scores[row["id"]]))
        previous = score


def interval(deltas):
    # Sample entire films with replacement. A film can supply several tasks.
    rng = random.Random(260117)
    clusters = [(sum(values), len(values)) for values in deltas.values()]
    samples = []
    for _ in range(4000):
        draws = rng.choices(clusters, k=len(clusters))
        samples.append(sum(s for s, n in draws) / sum(n for s, n in draws))
    samples.sort()
    return [round(samples[i], 5) for i in (99, 3899)]


def evaluate(groups, index, port):
    entries = index["entries"]
    rows = []
    checked = 0
    deltas = defaultdict(list)
    by_genre = {}
    eligible = {
        f: keys
        for f, keys in groups.items()
        if len(keys) > 1 and all(len(entries[k]) == 3 for k in keys)
    }
    for genre, pattern in PATTERNS.items():
        rule = re.compile(r"\b(?:" + pattern + r")\b", re.I)
        seed = index["prototypes"][genre]
        tasks = []
        batch = []
        for film, keys in eligible.items():
            gold = {k for k in keys if rule.search(entries[k][1])}
            if not gold or len(gold) == len(keys):
                continue
            scores = {k: cosine(seed, entries[k][2]) for k in keys}
            first = keys[0] in gold
            best = max(keys, key=scores.get) in gold
            pairs = fmean(
                1.0 if scores[x] > scores[y] else 0.5 if scores[x] == scores[y] else 0.0
                for x in gold
                for y in keys
                if y not in gold
            )
            row = (first, best, pairs)
            tasks.append(row)
            deltas[film].append(int(best) - int(first))
            if port:
                if len(batch) + len(keys) > 128:
                    check(
                        port, genre, list(batch), index, {k: cosine(seed, entries[k][2]) for k in batch}
                    )
                    checked += len(batch)
                    batch = []
                batch.extend(keys)
        if port and batch:
            check(port, genre, batch, index, {k: cosine(seed, entries[k][2]) for k in batch})
            checked += len(batch)
        if tasks:
            by_genre[genre] = dict(
                tasks=len(tasks), plain=sum(x[0] for x in tasks), profile=sum(x[1] for x in tasks)
            )
            rows.extend(tasks)
    result = dict(
        films=len(groups),
        rankable=len(eligible),
        tasks=len(rows),
        testedFilms=len(deltas),
        checkedScores=checked,
        byGenre=by_genre,
    )
    if rows:
        result.update(
            plain=sum(r[0] for r in rows),
            profile=sum(r[1] for r in rows),
            pairAccuracy=round(fmean(r[2] for r in rows), 5),
            gain95=interval(deltas),
        )
    return result


def run(port=None, releases=False):
    def read(file):
        return json.loads((ROOT / file).read_text(encoding="utf-8"))

    index = read("official/descriptions.json")
    original = {r["movieId"] for r in read("official/evidence.json")}
    groups = {"initial": defaultdict(list), "additional": defaultdict(list)}
    recent = set(read("official/releases.json")) if releases else set()
    if recent:
        groups["recent"] = defaultdict(list)
    for row in read("official-scenes.json"):
        film = row["movieId"]
        bucket = "recent" if film in recent else "initial" if film in original else "additional"
        groups[bucket][film].append(row["videoId"])
    return {source: evaluate(subset, index, port) for source, subset in groups.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--port", type=int, help="Also compare scores with this local /v2/search service"
    )
    parser.add_argument("--releases", action="store_true", help="Separate the latest release supplement")
    print(json.dumps(run(**vars(parser.parse_args())), indent=2))
