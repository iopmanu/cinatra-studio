"""Use public episode descriptions as probes. No browser history or click events."""
import argparse
from collections import Counter
import json
from pathlib import Path
import statistics
import time
from urllib import request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--library", required=True, type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--episodes", action="store_true")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535 or args.port == 3000:
        parser.error("Use an isolated local instance with the same public library.")
    manifest = json.loads((args.library/"manifest.json").read_text(encoding="utf-8"))
    videos = [v for v in manifest if not v.get("studioOnly") and v.get("description")]
    group = {v["id"]:str(v.get("sourceId") or v.get("groupId") or v["id"]) for v in videos}
    group["demo"] = "demo"
    counts = Counter(group.values())
    opener = request.build_opener(request.ProxyHandler({}))
    url = f"http://127.0.0.1:{args.port}/api/search"
    results, times = [], []
    for v in videos:
        body = json.dumps({"query":v["description"][:240],"episodes":args.episodes}, ensure_ascii=False).encode()
        start = time.perf_counter()
        with opener.open(request.Request(url, headers={"Content-Type":"application/json"}, data=body),timeout=20) as r:
            data = json.load(r)
        times.append(round((time.perf_counter()-start)*1000, 2))
        rows = data["items"]
        assert data["mode"] == ("sources" if args.episodes else "library") and rows and all(row["jobId"] in group for row in rows)
        assert len(rows) == len(set((c["jobId"] if args.episodes else group[c["jobId"]]) for c in rows))
        assert all(a["evidence"] >= b["evidence"] for a,b in zip(rows, rows[1:]))
        actual = v["id"]
        target = group[actual]
        files = [row["jobId"] for row in rows]
        works = [group[file] for file in files]
        results.append((actual,works.index(target)+1 if target in works else None,
                        files.index(actual)+1 if actual in files else None,counts[target] > 1))
    def summarize(subset):
        def count(k, exact):
            return sum(1 for row in subset if (rank:=row[2 if exact else 1]) and rank <= k)
        return {"queries":len(subset),**{name:{str(k):count(k,exact) for k in (1,3,10,18)}
                    for name,exact in (("work",False),("episode",True))}}
    report = {"mode":"sources" if args.episodes else "library","all":summarize(results),"multiple":summarize([r for r in results if r[-1]]),
              "latencyMs":{"first":times[0],"p50":statistics.median(times[1:]),
                           "p95":statistics.quantiles(times[1:],n=100,method="inclusive")[94]} if len(times)>2 else {}}
    print(json.dumps(report,ensure_ascii=False))
    if args.out:
        with args.out.open("x",encoding="utf-8") as f:
            json.dump({**report,"ranks":results},f,ensure_ascii=False,indent=2)
            f.write("\n")


if __name__ == "__main__":
    main()
