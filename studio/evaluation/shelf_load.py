"""Validate policy changes and repeat the same constrained requests per JVM."""

import argparse
import json
import sys
from http.client import HTTPConnection
from pathlib import Path
from statistics import median

from columns import ask
from inventory_perf import load_batch, make_cases


def cases_for(catalog, sources):
    seed = 320410
    pool = make_cases(catalog, sources, seed)
    inventory = {r["movieId"] for r in json.loads(sources.read_text())}
    cases = []
    for _, body in pool["directory"]:
        d = json.loads(body)
        d["limit"] = 9
        d["offset"] = 0
        if len(d["signals"]) < 2:
            d["signals"] = [{"id": "356", "weight": 1}, {"id": "2571", "weight": 1}]
        d["mode"] = "personal"
        d["blockedIds"] = sorted(
            set(d["blockedIds"]) | {v["id"] for v in d["signals"] if v["weight"] < 0}
        )
        cases.append(("/v2/movies", json.dumps(d, separators=(",", ":"))))
    return seed, pool, inventory, cases


def trace(catalog, sources, port):
    """Use a single warmed JVM for a separate allocation profile without A/B traffic."""
    seed, _, _, cases = cases_for(catalog, sources)
    connection = HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        answers = [ask(connection, case)[1] for case in cases]
    finally:
        connection.close()
    batches = [load_batch(port, cases, answers, n, 1152) for n in (4, 12, 24)]
    if any(batch["accepted"] != 1152 for batch in batches):
        raise ValueError("The allocation profile requires three complete batches")
    return dict(seed=seed, requests=len(cases) + 3456, batches=batches)


def run(catalog, sources, ports, clients, cycles, size, same):
    seed, pool, inventory, cases = cases_for(catalog, sources)
    # A single reference or an unrestricted request must retain its full response.
    # At most four surviving candidates cannot trigger the new fusion policy.
    tiny = []
    for path, body in cases:
        q = json.loads(body)
        q["eligibleIds"] = q["eligibleIds"][:4]
        tiny.append((path, json.dumps(q, separators=(",", ":"))))
    connections = [HTTPConnection("127.0.0.1", port, timeout=20) for port in ports]
    previous = []
    verified = {}
    try:
        for name, unchanged in [("global", pool["deep"]), ("single", pool["reference"]), ("tiny", tiny)]:
            for case in unchanged:
                a, b = (ask(c, case)[1] for c in connections)
                if a != b:
                    raise ValueError(("Unexpected difference", name))
            verified[name] = len(unchanged)
        for conn in connections:
            rows = [ask(conn, case)[1] for case in cases]
            for (_, raw), row in zip(cases, rows, strict=True):
                q = json.loads(raw)
                ids = {i["id"] for i in row["items"]}
                if len(ids) != 9 or not ids <= inventory or ids.intersection(q["blockedIds"]):
                    raise ValueError("Violated the inventory or exclusion set")
            previous.append(rows)
        different = sum(
            [r["id"] for r in a["items"]] != [r["id"] for r in b["items"]]
            for a, b in zip(*previous, strict=True)
        )
        if same and previous[0] != previous[1]:
            raise ValueError("Expected identical ranking, reasons and counters")
        if not same and not different:
            raise ValueError("This comparison needs different multi-signal shelf policies")
    finally:
        for c in connections:
            c.close()
    for port, answers in zip(ports, previous, strict=True):
        if load_batch(port, cases, answers, 6, len(cases) * 4)["accepted"] != len(cases) * 4:
            raise ValueError("Warm-up failed")
    trials = []
    for i in range(cycles):
        for j, n in enumerate(clients):
            turn = (i + j) % 2
            for v in (turn, 1 - turn):
                batch = load_batch(ports[v], cases, previous[v], n, size)
                if batch["transport"] or batch["accepted"] + batch["busy"] != size:
                    raise ValueError("Broken connection or incomplete batch")
                trials.append(dict(cycle=i + 1, variant=("baseline", "candidate")[v], **batch))
                print(
                    i,
                    n,
                    v,
                    batch["p95"],
                    batch["p99"],
                    batch["busy"],
                    batch["rps"],
                    file=sys.stderr,
                    flush=True,
                )
    summary = []
    for n in clients:
        for v in ("baseline", "candidate"):
            series = [t for t in trials if t["clients"] == n and t["variant"] == v]
            summary.append(
                dict(
                    clients=n,
                    variant=v,
                    **{k: sum(t[k] for t in series) for k in ("requests", "accepted", "busy")},
                    **{k: round(median(t[k] for t in series), 2) for k in ("p50", "p95", "p99", "rps")},
                )
            )
    return dict(
        seed=seed,
        checked=verified,
        cases=len(cases),
        reordered=different,
        summary=summary,
        trials=trials,
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("catalog", type=Path)
    cli.add_argument("ports", type=int, nargs="+")
    cli.add_argument("--trace", action="store_true", help="One warmed JVM, 3552 requests, for JFR")
    cli.add_argument(
        "--directory",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "library/official-scenes.json",
    )
    cli.add_argument("--clients", nargs="+", type=int, choices=(4, 12, 24, 36), default=[4, 24])
    cli.add_argument(
        "--same", action="store_true", help="Require identical results across both variants"
    )
    cli.add_argument("--cycles", type=int, choices=range(1, 7), default=3)
    cli.add_argument("--size", type=int, choices=(288, 1152, 2304), default=1152)
    params = cli.parse_args()
    if any(not 8900 < p < 8980 for p in params.ports):
        cli.error("Use isolated loopback services on ports 8901 to 8979")
    if params.trace:
        if len(params.ports) != 1 or params.same:
            cli.error("Use exactly one port for --trace")
        print(json.dumps(trace(params.catalog, params.directory, params.ports[0]), indent=2))
        sys.exit(0)
    if len(params.ports) != 2 or params.ports[0] == params.ports[1]:
        cli.error("Provide two separate loopback test services")
    print(
        json.dumps(
            run(
                params.catalog,
                params.directory,
                params.ports,
                params.clients,
                params.cycles,
                params.size,
                params.same,
            ),
            indent=2,
        )
    )
