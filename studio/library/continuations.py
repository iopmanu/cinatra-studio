"""Analyze adjacent silent intervals from matching, locally supplied source files."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from assemble import WINDOWS, read


def append(source, destination, name, title):
    _, split, stop = WINDOWS[name]
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        sample = Path(tmp) / "fragment.mp4"
        subprocess.run([
            "ffmpeg", "-nostdin", "-loglevel", "error", "-threads", "2", "-copyts",
            "-i", source, "-ss", str(split), "-t", str(stop - split),
            "-map", "0:v:0", "-map_metadata", "-1", "-an", "-vf", "scale=640:-2",
            "-c:v", "libx264", "-threads", "2", "-crf", "20", "-preset", "veryfast",
            "-fps_mode", "cfr", "-r", "24", sample
        ], check=True)
        output = Path(tmp) / "analysis"
        subprocess.run([sys.executable, "-B", Path(__file__).resolve().parents[1] / "analyze.py",
                        sample, output, "--title=" + title], check=True)
        if abs(read(output / "analysis.json")["duration"] - (stop - split)) > .05:
            raise ValueError(f"Incorrect source window in {source}")
        output.rename(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("base", "videos", "output"):
        parser.add_argument(key, type=Path)
    args = parser.parse_args()
    added = []
    for row in read(args.base / "manifest.json"):
        name = row["id"]
        if name not in WINDOWS:
            continue
        video = args.videos / (name + ".webm")
        destination = args.output / name
        if video.is_file() and not destination.exists():
            append(video, destination, name, row["title"])
            added.append(name)
    print(json.dumps({"added": added}))
