"""Compare two fixed-budget segmenters to FFmpeg on unseen windows of local videos."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

import analyze
import numpy as np

from scene_audit import matched
from test_analyze import previous_segments

SECONDS = 60
TOLERANCE = .25
THRESHOLD = 10


def read_window(path, start, width, height):
    """Decode the ranker's samples and run a separate full-frame-rate detector."""
    args = ["ffmpeg", "-nostdin", "-hide_banner", "-filter_threads", "1", "-threads", "2",
            "-protocol_whitelist", "file", "-ss", str(start), "-i", str(path), "-t", str(SECONDS),
            "-map", "0:v:0", "-an", "-threads", "1", "-vf"]
    raw = analyze.run(*args, f"fps=2,scale={width}:{height}", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
    frames = np.frombuffer(raw, np.uint8).reshape(-1, height, width, 3)
    if len(frames) != 2 * SECONDS:
        raise ValueError(f"Incomplete window in {path.name} at {start} s")
    log = subprocess.run([*args, f"scdet=threshold={THRESHOLD}", "-f", "null", "-"],
                         capture_output=True, text=True, timeout=90, check=True).stderr
    marks = [float(s) for s in re.findall(r"lavfi.scd.time:\s*([\d.]+)", log) if 0 < float(s) < SECONDS]
    return frames, marks


def compare(frames, marks):
    before = [end for _, end in previous_segments(frames, SECONDS)[:-1]]
    after = [end for _, end in analyze.segments(frames, SECONDS)[:-1]]
    if len(before) != len(after):
        raise ValueError("Different segment budgets")
    return dict(proposed=len(before), detector=len(marks), before=matched(before, marks, TOLERANCE),
                after=matched(after, marks, TOLERANCE), old=before, new=after, detector_seconds=marks)


def inspect(path, starts):
    stream = json.loads(analyze.run("ffprobe", *analyze.FF_INPUT, "-select_streams", "v:0",
                                    "-show_entries", "stream=width,height", "-of", "json", str(path)))
    video = stream["streams"][0]
    scale = 320 / max(video["width"], video["height"])
    size = [max(16, round(video[k] * scale)) for k in ("width", "height")]
    with path.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    windows = [dict(start=start, **compare(*read_window(path, start, *size))) for start in starts]
    return dict(source=path.name, sha256=digest, windows=windows)


def summary(files):
    rows = [window for source in files for window in source["windows"]]
    counts = {key: sum(row[key] for row in rows) for key in ("proposed", "detector", "before", "after")}
    for key in ("before", "after"):
        counts["f1_" + key] = round(2 * counts[key] / (counts["proposed"] + counts["detector"]), 4)
    return dict(seconds=SECONDS * len(rows), **counts)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, nargs="+", help="Local full-length WebM or MP4 files")
    parser.add_argument("--starts", type=int, nargs="+", default=[80, 165], help="60-second window starts in seconds")
    args = parser.parse_args()
    starts = sorted(args.starts)
    if starts[0] < 0 or any(b - a < SECONDS for a, b in zip(starts, starts[1:])):
        parser.error("Expected non-overlapping windows starting at or after zero")
    files = [inspect(path.resolve(strict=True), starts) for path in args.sources]
    if len({f["sha256"] for f in files}) != len(files):
        parser.error("Duplicate source")
    print(json.dumps(dict(threshold=THRESHOLD, tolerance=TOLERANCE, totals=summary(files), files=files), indent=2))
