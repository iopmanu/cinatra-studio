"""Create fixed controls from catalog tags. Positive votes below are synthetic."""
from collections import Counter
from pathlib import Path
import argparse
import csv
import json
import random


def csv_rows(path):
    with path.open(encoding="utf-8-sig",newline="") as file:
        yield from csv.DictReader(file)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--catalog",type=Path,required=True)
    p.add_argument("--library",type=Path,required=True)
    p.add_argument("--seed",type=int,default=291)
    p.add_argument("--repetitions",type=int,default=16)
    args=p.parse_args()
    if not 1 <= args.repetitions <= 256:
        p.error("Supply 1 to 256 repetitions per genre")
    with (args.library/"manifest.json").open(encoding="utf-8") as f:
        eligible={str(row["sourceId"]) for row in json.load(f) if row.get("sourceId") and not row.get("studioOnly")}
    tags={m["movieId"]:set(m["genres"].split("|")) for name in ["movies.csv","extras.csv"]
          if (args.catalog/name).exists() for m in csv_rows(args.catalog/name)}
    frequency=Counter(r["movieId"] for r in csv_rows(args.catalog/"ratings.csv"))
    genres=sorted({tag for key in eligible for tag in tags.get(key,set()) if tag!="(no genres listed)"})
    rng=random.Random(args.seed)
    cases=[]
    for genre in genres:
        available=sorted(key for key in eligible if genre in tags.get(key,()))
        pool=sorted(i for i,labels in tags.items() if genre in labels and i not in eligible and frequency[i] >= 8)
        if len(pool)<6:
            continue
        for n in range(args.repetitions):
            ids=rng.sample(pool,3 if n%2==0 else 6)
            cases.append(dict(genre=genre,movies=available,votes=[dict(id=v,weight=1) for v in ids]))
    print(json.dumps(cases))


if __name__=="__main__":
    main()
