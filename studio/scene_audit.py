"""Cross-check exported scene proposals against a separate FFmpeg detector. No model scores as labels."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

from analyze import decode, probe, segments


def matched(predictions, references, tolerance=.25):
    """Maximum cardinality, one-to-one on a line for a fixed tolerance."""
    expected = iter(sorted(references))
    target = next(expected, None)
    hits = 0
    for proposal in sorted(predictions):
        while target is not None and target < proposal - tolerance:
            target = next(expected, None)
        if target is not None and target <= proposal + tolerance:
            hits += 1
            target = next(expected, None)
    return hits


def inspect(path, previous):
    duration, audio, size = probe(path)
    frames, samples = decode(path, duration, audio, size)
    cuts = segments(frames, duration, samples)
    before = json.loads(previous.read_text())
    if abs(before["duration"] - duration) > .05:
        raise ValueError("Duration mismatch for " + path.name)
    old = [c["end"] for c in before["clips"][:-1]]
    new = [end for _, end in cuts[:-1]]
    if len(old) != len(new):
        raise ValueError("Different scene budgets for " + path.name)
    if cuts[0][0] != 0 or abs(cuts[-1][1] - duration) > .001 or any(
        a >= b or (i and a != cuts[i-1][1]) for i, (a,b) in enumerate(cuts)):
        raise ValueError("Gap or overlap for " + path.name)
    log = subprocess.run(["ffmpeg","-nostdin","-hide_banner","-threads","2","-i",str(path),
        "-an","-vf","scdet=threshold=10","-f","null","-"], capture_output=True,
        text=True, timeout=90, check=True).stderr
    marks = [float(s) for s in re.findall(r"lavfi.scd.time:\s*([\d.]+)",log) if 0 < float(s) < duration]
    return dict(source=path.name,sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                seconds=duration, proposed=len(new), detector=len(marks), before=matched(old,marks),
                after=matched(new,marks), detector_seconds=marks, old=old, new=new)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous", type=Path, help="Parent of <source stem>/analysis.json")
    parser.add_argument("sources", type=Path, nargs="+")
    args = parser.parse_args()
    rows = [inspect(p,args.previous / p.stem / "analysis.json") for p in args.sources]
    totals = {key:sum(row[key] for row in rows) for key in ("seconds","proposed","detector","before","after")}
    print(json.dumps(dict(threshold=10,tolerance=.25,totals=totals,files=rows), indent=2))
