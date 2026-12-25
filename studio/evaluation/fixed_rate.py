"""Send a fixed mix to two isolated rankers at the same scheduled rate. No retries."""

import argparse
import asyncio
import json
import random
import re
import sys
from collections import Counter
from pathlib import Path
from time import perf_counter

import aiohttp
from inventory_perf import make_cases, statistics


async def batch(http, port, rate, plan, saved):
    async def run(index, due):
        scheduled = perf_counter()
        path, body = plan[index]
        try:
            async with http.post(
                f"http://127.0.0.1:{port}{path}",
                data=body,
                allow_redirects=False,
                headers={"Content-Type": "application/json"},
            ) as response:
                payload = await response.read()
                end = perf_counter()
                status = response.status
                if status == 200:
                    if json.loads(payload) != saved[index]:
                        raise ValueError(("Different reply", port, index))
                elif status != 503 or response.headers.get("Retry-After") != "1":
                    raise ValueError((status, port, index))
                phases = {
                    k: float(v)
                    for k, v in re.findall(
                        r"([a-z_]+);dur=([.0-9]+)", response.headers.get("Server-Timing", "")
                    )
                }
                return status, 1000 * (end - due), 1000 * (scheduled - due), phases
        except (aiohttp.ClientError, TimeoutError):
            return 0, 1000 * (perf_counter() - due), 1000 * (scheduled - due), {}

    # Deadlines are independent of completion. Include client scheduling delays in
    # the measured latency. Keep the client pool below the HTTP connection limit.
    work = []
    start = perf_counter()
    for n in range(len(plan)):
        due = start + n / rate
        wait = due - perf_counter()
        if wait > 0:
            await asyncio.sleep(wait)
        work.append(asyncio.create_task(run(n, due)))
    samples = await asyncio.gather(*work)
    elapsed = perf_counter() - start
    successful = [s for s in samples if s[0] == 200]
    codes = Counter(s[0] for s in samples)
    if not successful:
        raise ValueError("No successful replies")
    return dict(
        rate=rate,
        requests=len(plan),
        ok=codes[200],
        busy=codes[503],
        network=codes[0],
        elapsed=round(elapsed, 3),
        goodput=round(len(successful) / elapsed, 1),
        response=statistics(s[1] for s in successful),
        clientLag=statistics(s[2] for s in samples),
        phases={
            k: statistics(s[3][k] for s in successful if k in s[3])
            for k in ("dispatch", "queue", "decode_rank", "read", "encode")
        },
        refused=statistics(s[1] for s in samples if s[0] == 503),
    )


async def compare(args):
    cases = make_cases(args.catalog, args.directory, 2717)
    unique = [pair for kind in cases.values() for pair in kind]
    random.Random(6684).shuffle(unique)
    saved = []
    rows = []
    for k, port in enumerate(args.ports):
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=5), trust_env=False
        ) as session:
            for i, (path, body) in enumerate(unique):
                async with session.post(
                    f"http://127.0.0.1:{port}{path}",
                    data=body,
                    headers={"Content-Type": "application/json"},
                    allow_redirects=False,
                ) as response:
                    if response.status != 200:
                        raise ValueError(("Warmup", port, response.status))
                    item = await response.json()
                    if k == 0:
                        saved.append(item)
                    elif item != saved[i]:
                        raise ValueError(("Different responses", port, i))
    for n in range(args.repeat):
        for j, rate in enumerate(args.rates):
            size = rate * args.seconds
            plan = [unique[i % len(unique)] for i in range(size)]
            expected = [saved[i % len(unique)] for i in range(size)]
            first = (n + j) % 2
            for k in (first, 1 - first):
                async with aiohttp.ClientSession(
                    connector=aiohttp.TCPConnector(limit=96),
                    timeout=aiohttp.ClientTimeout(total=5),
                    trust_env=False,
                ) as session:
                    record = await batch(session, args.ports[k], rate, plan, expected)
                row = dict(round=n + 1, version=("a", "b")[k], **record)
                rows.append(row)
                print(json.dumps(row), file=sys.stderr, flush=True)
    return dict(shuffle=6684, perCase=len(unique) // 4, seconds=args.seconds, series=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("ports", type=int, nargs=2)
    parser.add_argument(
        "--directory",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "library/official-scenes.json",
    )
    parser.add_argument(
        "--rates",
        type=int,
        choices=(100, 150, 200, 250, 300, 350, 400, 450, 500),
        nargs="+",
        default=(150, 300, 450),
    )
    parser.add_argument("--seconds", type=int, choices=range(2, 31), default=8)
    parser.add_argument("--repeat", type=int, choices=range(1, 6), default=2)
    args = parser.parse_args()
    if len(set(args.ports)) != 2 or not all(8900 < p < 8980 for p in args.ports):
        parser.error("Use two isolated Java instances")
    print(json.dumps(asyncio.run(compare(args)), indent=2))
