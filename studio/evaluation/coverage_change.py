"""Paired checks on a fixed sample when a release directory grows.

The same 900 reference films are replayed on two private instances. If a
reference has acquired its own links, check those separately from substitutes.
"""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import threading

from alternatives import catalog, inventory, sample, summary, validate, Profile


def replay(port, directory, references):
    if not 3301 <= port <= 3499:
        raise ValueError("Use isolated test instances")
    batch = threading.local()

    def look_up(i):
        if not hasattr(batch, "viewer"):
            batch.viewer = Profile(port)
        viewer = batch.viewer
        if i in directory:
            native = viewer.api("movies/" + i + "/clips")["official"]
            if len({x["videoId"] for x in native}) != directory[i]:
                raise ValueError("Incorrect direct count")
            return i, None
        return i, validate(viewer, i, directory)

    with ThreadPoolExecutor(4) as pool:
        return dict(pool.map(look_up, references))


def paired(before, after, films, seeds):
    direct = [i for i in seeds if after[i] is None]
    common = [i for i in seeds if after[i] is not None]
    recovered = [i for i in common if len(before[i]) == 0 and len(after[i]) == 3]
    blank = [i for i in seeds if not before[i]]
    sets = Counter(tuple(sorted(after[i])) for i in recovered)
    return dict(
        references=len(seeds),
        own_links=len(direct),
        no_links_before=len(blank),
        empty_to_direct=sum(i in direct for i in blank),
        empty_to_three=len(recovered),
        empty_to_three_documentary=sum("Documentary" in films[i][0] for i in recovered),
        recovered_sets=len(sets),
        most_common_recovered_set=max(sets.values(), default=0),
        recovered_titles=len({m for i in recovered for m in after[i]}),
        lost_slots=sum(len(after[i]) < len(before[i]) for i in common),
        before_remaining=summary(films, common, before),
        after_remaining=summary(films, common, after),
    )


def report(folder, baseline, instances, present=None):
    if len(set(instances)) != 2:
        raise ValueError("Expected two different instances")
    films = catalog(folder)
    old = inventory(baseline)
    new = inventory(present)
    if not old.keys() <= new.keys():
        raise ValueError("Use an expanding catalog")
    references = list(sample(films, old))
    before = replay(instances[0], old, references)
    after = replay(instances[1], new, references)
    return {
        key: paired(before, after, films, [i for i in references if key in ("all", films[i][1])])
        for key in ("all", "primary", "extended", "recent")
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("ports", type=int, nargs=2)
    parser.add_argument("--current", type=Path)
    args = parser.parse_args()
    print(json.dumps(report(args.catalog, args.baseline, args.ports, args.current), indent=2))
