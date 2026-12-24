"""Analyze verified, silent source movies with the Studio CLIP pipeline."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
STUDIO = HERE.parents[1]


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def save(path, obj):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(obj, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8")
    temp.replace(path)


def source_name(key, recipe):
    extension = recipe.get("format", "mp4")
    if extension not in ("webm", "mp4"):
        raise ValueError("Unsupported silent source container")
    return f"{key}.{extension}"


def verify_video(file, digest):
    with file.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"Wrong source revision: {file}")
    data = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-show_entries",
        "stream=codec_type:format=duration", "-of", "json", file]))
    if [s["codec_type"] for s in data["streams"]] != ["video"]:
        raise ValueError(f"Expected one video track and no audio: {file}")
    if "duration" in data["format"]:
        return float(data["format"]["duration"])
    # Concatenated WebM DASH segments can lack a duration in the header.
    packets = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-show_entries",
        "packet=pts_time,duration_time", "-of", "json", file]))["packets"]
    return max(float(p["pts_time"]) + float(p["duration_time"]) for p in packets)


def analyze(source, target, window, row, origin):
    begin, stop, _ = window
    seconds = stop - begin
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        scratch = Path(tmp)
        combined = scratch / "result"
        combined.mkdir()
        clips, elapsed, result = [], 0, None
        cuts = [begin, stop] if seconds <= 60 else [begin, begin + seconds // 2, stop]
        for start, end in zip(cuts, cuts[1:]):
            sample = scratch / "window.mp4"
            subprocess.run([
                "ffmpeg", "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file",
                "-threads", "2", "-filter_threads", "1", "-an", "-ss", str(start - origin),
                "-i", source, "-t", str(end - start), "-map", "0:v:0", "-an", "-sn", "-dn",
                "-map_metadata", "-1", "-map_chapters", "-1", "-vf", "scale=640:-2,setsar=1",
                "-c:v", "libx264", "-threads", "2", "-crf", "18", "-pix_fmt", "yuv420p",
                "-preset", "veryfast", "-r", "24", "-fps_mode", "cfr", sample], check=True)
            part = scratch / str(start)
            subprocess.run([sys.executable, "-B", STUDIO / "analyze.py", sample, part,
                            "--title=" + row["title"], "--description=" + row["description"]], check=True)
            data = read(part / "analysis.json")
            if result and result["modelRevision"] != data["modelRevision"]:
                raise ValueError("CLIP model changed within a window")
            if abs(data["duration"] - (end - start)) > .05:
                raise ValueError(f"Unexpected source duration for {row['id']}")
            result = data
            elapsed += data["elapsedSec"]
            for clip in data["clips"]:
                old = clip["id"]
                new = f"c{len(clips) + 1:02d}"
                if any(len(clip[k]) != 512 for k in ["imageEmbedding", "videoEmbedding", "textEmbedding"]):
                    raise ValueError("Incomplete CLIP output")
                for ext in [".jpg", ".mp4"]:
                    (part / (old + ext)).rename(combined / (new + ext))
                clip.update(id=new, start=round(clip["start"] + start - begin, 3),
                            end=round(clip["end"] + start - begin, 3),
                            title=re.sub(r"^\d+ · ", new[1:] + " · ", clip["title"]))
                clips.append(clip)
        if not 1 <= len(clips) <= 24 or abs(clips[-1]["end"] - seconds) > .05:
            raise ValueError("Window cannot be published")
        result.update(clips=clips, duration=seconds, sourceStartSec=begin, elapsedSec=round(elapsed, 3))
        save(combined / "analysis.json", result)
        combined.rename(target)


def build(sources, catalog, output, selected):
    recipes = read(HERE / "recipes.json")
    if set(selected) - recipes.keys():
        raise ValueError("Unknown film selection")
    output.mkdir(parents=True, exist_ok=True)
    manifest = output / "manifest.json"
    rows = {row["id"]: row for row in read(manifest)} if manifest.exists() else {}
    with (catalog / "links.csv").open(encoding="utf-8-sig", newline="") as file:
        ids = {row["movieId"]: row["imdbId"] for row in csv.DictReader(file)}
    for name, movie in recipes.items():
        if selected and name not in selected:
            continue
        if movie.get("sourceId") and ids.get(movie["sourceId"]) != movie["imdb"]:
            raise ValueError(f"Wrong MovieLens identity for {name}")
        source = sources / source_name(name, movie)
        if not selected and "origin" in movie and not source.exists():
            print(f"Skipping optional local source {name}")
            continue
        origin = movie.get("origin", 0)
        duration = verify_video(source, movie["sha256"])
        previous = 0
        for window in movie["windows"]:
            start, end, description = window
            if not (origin <= start < end <= origin + duration + .05 and previous <= start and 6 <= end-start <= 120):
                raise ValueError(f"Invalid window for {name}")
            if any(start < right and end > left for left, right in movie["exclude"]):
                raise ValueError(f"Overlap with the original library for {name}")
            previous = end
            key = f"open-{name}-{start}"
            row = dict(id=key, title=movie["title"], description=description, url=movie["url"],
                       credit=movie["credit"] + f" Видео без звука, интервал {start}–{end} с. Перекодировано и нарезано.")
            if movie.get("sourceId"):
                row["sourceId"] = movie["sourceId"]
            else:
                row["groupId"] = name
            target = output / key
            if target.exists():
                if rows.get(key) != row or not (target / "analysis.json").is_file():
                    raise ValueError(f"Existing window differs from recipe: {key}")
                continue
            print(f"Building {key}: {start}–{end}", flush=True)
            analyze(source, target, window, row, origin)
            rows[key] = row
            save(manifest, list(rows.values()))
    print(json.dumps({"windows": len(rows), "scenes": sum(len(read(output / k / "analysis.json")["clips"])
                                                             for k in rows)}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("films", nargs="*")
    args = parser.parse_args()
    build(args.sources, args.catalog, args.output, args.films)
