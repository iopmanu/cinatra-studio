"""Build the silent film extension from pinned, video-only Wikimedia Commons byte ranges."""
import argparse
import csv
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
RECIPES = HERE / "recipes.json"
WORKER = HERE.parent / "analyze.py"
MAX_HEADER = 8 * 1024**2
MAX_FRAGMENT = 40 * 1024**2


def read_range(url, start, stop, digest):
    """Inclusive offsets. Never fall back to a whole movie or follow a redirect."""
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc != "upload.wikimedia.org"
            or not parsed.path.startswith("/wikipedia/commons/transcoded/")
            or not parsed.path.endswith(".360p.mpeg4.mov") or parsed.query or parsed.fragment):
        raise ValueError("Unexpected media URL")
    length = stop - start + 1
    if start < 0 or not 1 <= length <= MAX_FRAGMENT:
        raise ValueError("Invalid byte range")
    data = subprocess.check_output([
        "curl", "--disable", "--fail", "--silent", "--show-error", "--max-time", "90",
        "--retry", "2", "--retry-delay", "4", "--max-filesize", str(length),
        "--range", f"{start}-{stop}", url
    ], timeout=300)
    if len(data) != length or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Source bytes changed at {start}–{stop}. Recheck the file and its rights.")
    return data


def streams(path):
    data = subprocess.check_output([
        "ffprobe", "-v", "quiet", "-protocol_whitelist", "file", "-show_entries",
        "stream=codec_type,codec_name,duration", "-of", "json", str(path)
    ], timeout=30)
    return json.loads(data)["streams"]


def extract(item, scratch):
    """Check the complete MOV track table before fetching any media samples."""
    url, length = item["url"], item["header"]
    if not 28 < length <= MAX_HEADER:
        raise ValueError("Invalid MOV header size")
    header = read_range(url, 0, length - 1, item["headerHash"])
    if (header[4:8] != b"ftyp" or header[24:28] != b"moov"
            or int.from_bytes(header[20:24], "big") + 20 != length or b"soun" in header):
        raise ValueError("Expected a front-loaded MOV without audio")
    source = scratch / "video.mov"
    source.write_bytes(header)
    tracks = streams(source)
    video = [s for s in tracks if s["codec_type"] == "video"]
    if (len(video) != 1 or video[0]["codec_name"] != "mpeg4"
            or any(s["codec_type"] not in ("video", "data") for s in tracks)):
        raise ValueError("Expected one MPEG-4 video track and optional chapter metadata")
    # Include the first 64 KiB for codec probing. Leave unused samples as holes
    # so FFmpeg can seek to the requested keyframe with the original offsets.
    prefix = read_range(url, 0, length + 16 + 65536 - 1, item["prefixHash"])
    if not prefix.startswith(header) or prefix[length + 12:length + 16] != b"mdat":
        raise ValueError("Unexpected MOV layout")
    size = length + 8 + int.from_bytes(prefix[length + 8:length + 12], "big")
    if not len(prefix) <= item["first"] < item["stop"] < size:
        raise ValueError("Unexpected sample offsets")
    chunk = read_range(url, item["first"], item["stop"], item["fragmentHash"])
    with source.open("wb") as f:
        f.write(prefix)
        f.seek(item["first"])
        f.write(chunk)
        f.truncate(size)
    output = scratch / "episode.mp4"
    subprocess.run([
        "ffmpeg", "-v", "error", "-nostdin", "-probesize", "16k", "-threads", "2",
        "-protocol_whitelist", "file", "-ss", str(item["start"]), "-i", str(source),
        "-map", "0:v:0", "-t", "30", "-an", "-map_metadata", "-1", "-map_chapters", "-1",
        "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "20",
        "-pix_fmt", "yuv420p", "-r", "24", str(output)
    ], timeout=90, check=True)
    check_video(output, 30)
    return output


def check_video(path, seconds):
    tracks = streams(path)
    if (len(tracks) != 1 or tracks[0]["codec_name"] != "h264" or tracks[0]["codec_type"] != "video"
            or not math.isclose(float(tracks[0]["duration"]), seconds, abs_tol=.05)):
        raise ValueError(f"Expected one silent H.264 video track of the right duration in {path.name}")


def verify(folder):
    expected = {"analysis.json"} | {f"c{i:02d}.{ext}" for i in range(1, 7) for ext in ("jpg", "mp4")}
    if (folder.is_symlink() or {p.name for p in folder.iterdir()} != expected
            or any(p.is_symlink() or not p.is_file() for p in folder.iterdir())):
        raise ValueError(f"Unexpected media files in {folder.name}")
    data = json.loads((folder / "analysis.json").read_text(encoding="utf-8"))
    cursor = 0
    if len(data["clips"]) != 6:
        raise ValueError("Expected six proposals")
    for i, clip in enumerate(data["clips"], 1):
        cid = f"c{i:02d}"
        if (clip["id"] != cid or clip["start"] != cursor or not cursor < clip["end"] <= 30.05
                or clip["features"]["hasAudio"] or not (folder / (cid + ".jpg")).stat().st_size
                or any(len(clip[field]) != 512 or not all(map(math.isfinite, clip[field]))
                       for field in ("videoEmbedding", "imageEmbedding", "textEmbedding"))):
            raise ValueError(f"Invalid analysis in {folder.name}/{cid}")
        check_video(folder / (cid + ".mp4"), clip["end"] - cursor)
        cursor = clip["end"]
    if abs(cursor - 30) > .05 or not math.isclose(data["duration"], cursor, abs_tol=.001):
        raise ValueError("Episode length mismatch")


def select(links):
    items = json.loads(RECIPES.read_text(encoding="utf-8"))
    if links:
        with links.open(newline="", encoding="utf-8-sig") as f:
            movies = {r["movieId"]: r["imdbId"] for r in csv.DictReader(f)}
        items = [item for item in items if item["film"]["sourceId"] in movies]
        if any(movies[item["film"]["sourceId"]] != item["imdb"] for item in items):
            raise ValueError("MovieLens to IMDb mapping changed")
    if not items:
        raise ValueError("No matching films")
    for key in ("id", "sourceId"):
        if len({item["film"][key] for item in items}) != len(items):
            raise ValueError(f"Duplicate {key}")
    for item in items:
        if not re.fullmatch("[a-z][a-z0-9-]{0,30}", item["film"]["id"]):
            raise ValueError("Invalid film ID")
    return items


def build(item, folder, cache):
    """Cache only complete, validated films so a failed request can be retried."""
    if cache:
        key = hashlib.sha256(WORKER.read_bytes() + Path(__file__).read_bytes()
                             + json.dumps(item, sort_keys=True).encode()).hexdigest()
        saved = cache / key
        if saved.exists():
            verify(saved)
            shutil.copytree(saved, folder)
            return
    with tempfile.TemporaryDirectory() as scratch:
        episode = extract(item, Path(scratch))
        subprocess.run([sys.executable, str(WORKER), str(episode), str(folder),
                        "--title", item["analysisTitle"]], check=True, timeout=300)
    verify(folder)
    if cache:
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as staging:
            shutil.copytree(folder, Path(staging) / "film").rename(saved)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("output", type=Path, help="New extension directory, outside Git")
    p.add_argument("--links", type=Path, help="Keep only films in this MovieLens links.csv and check their IMDb IDs")
    p.add_argument("--cache", type=Path, help="Private directory for validated films, reused on retry")
    p.add_argument("--verify-only", action="store_true", help="Check an existing extension without network access")
    args = p.parse_args()
    items = select(args.links)
    manifest = [item["film"] for item in items]
    if args.verify_only:
        if json.loads((args.output / "manifest.json").read_text(encoding="utf-8")) != manifest:
            raise ValueError("Manifest does not match the selected recipes")
        for film in manifest:
            verify(args.output / film["id"])
    else:
        if args.output.exists():
            p.error("Choose a new output directory")
        if args.cache and args.cache.resolve().is_relative_to(args.output.resolve()):
            p.error("Choose a cache outside the output directory")
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=args.output.parent) as tmp:
            root = Path(tmp) / "library"
            root.mkdir()
            for item in items:
                folder = root / item["film"]["id"]
                print(folder.name, flush=True)
                build(item, folder, args.cache)
            (root / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                                                encoding="utf-8")
            root.rename(args.output)
    print(json.dumps(dict(films=len(items), scenes=6 * len(items))))


if __name__ == "__main__":
    main()
