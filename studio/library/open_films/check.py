"""Check silent MP4 tracks, clip identity, timelines and CLIP vectors without a network connection."""
import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path

from prepare import HERE, read
from video_ranges import boxes, one


def require(condition, what):
    if not condition:
        raise ValueError(what)


def silent_video(data):
    moov = one(data, b"moov")
    track = one(moov, b"trak")
    media = one(track, b"mdia")
    return one(media, b"hdlr")[8:12] == b"vide" and bool(one(data, b"mdat"))


def check(root, original=None):
    recipes = read(HERE / "recipes.json")
    entries = read(root / "manifest.json")
    unique, windows, counts, revisions = set(), set(), Counter(), set()
    if original:
        for path in original.glob("*/c*.mp4"):
            unique.add(hashlib.sha256(path.read_bytes()).digest())
    expected = {}
    for name, film in recipes.items():
        previous = 0
        for start, end, description in film["windows"]:
            require(previous <= start < end and 6 <= end - start <= 120, name)
            require(all(start >= b or end <= a for a, b in film["exclude"]), name)
            previous = end
            expected[f"open-{name}-{start}"] = (name, start, end, description)
    for entry in entries:
        key = entry["id"]
        require(key in expected and key not in windows, key)
        windows.add(key)
        name, start, end, description = expected[key]
        film = recipes[name]
        require(entry["title"] == film["title"] and entry["url"] == film["url"]
                and entry["description"] == description and entry["credit"].startswith(film["credit"])
                and f"интервал {start}–{end} с." in entry["credit"], key)
        require(entry.get("sourceId") == film.get("sourceId")
                and entry.get("groupId") == (None if film.get("sourceId") else name), key)
        job = root / key
        info = read(job / "analysis.json")
        require(info["sourceStartSec"] == start and info["duration"] == end - start, key)
        revisions.add((info["modelRevision"], info["topicRevision"]))
        clips = info["clips"]
        require(1 <= len(clips) <= 24, key)
        counts[name] += len(clips)
        cursor = 0
        for i, clip in enumerate(clips, 1):
            local = f"c{i:02d}"
            require(clip["id"] == local and abs(clip["start"] - cursor) < .01 and clip["end"] > cursor, key)
            cursor = clip["end"]
            for field in ("imageEmbedding", "textEmbedding", "videoEmbedding"):
                vector = clip[field]
                require(len(vector) == 512 and all(math.isfinite(v) for v in vector)
                        and .99 < sum(v * v for v in vector) < 1.01, f"{key}/{local}: {field}")
            require((job / (local + ".jpg")).read_bytes().startswith(b"\xff\xd8"), key)
            media = (job / (local + ".mp4")).read_bytes()
            digest = hashlib.sha256(media).digest()
            require(digest not in unique and silent_video(media), f"{key}/{local}: duplicate or invalid track")
            unique.add(digest)
        require(abs(cursor - info["duration"]) <= .05, key)
    require(len(revisions) == 1, "Mismatched CLIP revisions")
    for key, (name, _, _, _) in expected.items():
        if "origin" not in recipes[name] or name in counts:
            require(key in windows, "Missing window " + key)
    return {"windows": len(entries), "films": len(counts), "clips": sum(counts.values()), "byFilm": dict(counts)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--base", type=Path, help="Original Studio library for cross-checking clip hashes")
    args = parser.parse_args()
    print(json.dumps(check(args.root, args.base), indent=2))
