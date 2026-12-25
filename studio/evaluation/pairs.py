"""Pipe anonymous chronological evaluation pairs to evaluate_pairs.mjs. No IDs of viewers are exported."""
import argparse
import csv
import itertools
import io
import json
from pathlib import Path
import random
import zipfile

def pair(rows, playable):
    # The first playable ratings at opposite ends of the scale become the targets.
    # Use only prior ratings of OTHER movies even if the targets have the same timestamp.
    targets = {}
    history = []
    for ts, mid, rating in sorted(rows):
        if mid in playable:
            if rating >= 4 or rating <= 3:
                targets.setdefault(rating >= 4, (ts, mid))
                if len(targets) == 2:
                    break
        elif rating >= 4 or rating <= 2:
            history.append((ts, mid, 1 if rating >= 4 else -1))
    if len(targets) < 2:
        return
    cutoff = min(t[0] for t in targets.values())
    votes = [dict(id=m, weight=w) for t, m, w in history if t < cutoff][-20:]
    if len(votes) >= 5 and any(v["weight"] > 0 for v in votes):
        return dict(votes=votes, preferred=targets[True][1], other=targets[False][1])

def sample(archive, playable, count, split):
    rng = random.Random(27)
    selected, remaining, eligible = [], [], 0
    with zipfile.ZipFile(archive) as z, z.open("ml-25m/ratings.csv") as ratings:
        reader = csv.reader(io.TextIOWrapper(ratings, encoding="utf-8-sig"))
        assert next(reader) == ["userId", "movieId", "rating", "timestamp"]
        for user, items in itertools.groupby(reader, lambda r: r[0]):
            case = pair(((int(ts), m, float(r)) for _, m, r, ts in items), playable)
            if case:
                case["_odd"] = int(user) % 2 == 1
                eligible += 1
                index = len(selected) if len(selected) < count else rng.randrange(eligible)
                if index < len(selected):
                    if split != "tuning":
                        remaining.append(selected[index])
                    selected[index] = case
                elif index < count:
                    selected.append(case)
                elif split != "tuning":
                    remaining.append(case)
    if not selected:
        raise ValueError("No eligible profiles")
    if split != "tuning":
        reserved = random.Random(28).sample(range(len(remaining)), min(len(remaining), 600))
        if split == "validation":
            selected = [remaining[i] for i in reserved]
        else:
            excluded = set(reserved)
            selected = [case for i, case in enumerate(remaining) if i not in excluded
                        and case["_odd"] == (split == "test")]
    for row in selected:
        del row["_odd"]
    return dict(eligible=eligible, cases=selected)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("showcase", type=Path)
    parser.add_argument("--count", type=int, default=200)
    parser.add_argument("--split", choices=("tuning", "validation", "test", "development"), default="tuning")
    args = parser.parse_args()
    rows = json.loads((args.showcase / "manifest.json").read_text(encoding="utf-8"))
    playable = {str(m["sourceId"]) for m in rows if m.get("sourceId") and not m.get("studioOnly")}
    print(json.dumps(sample(args.archive, playable, args.count, args.split)))
