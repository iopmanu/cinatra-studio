"""Prepare pinned, silent source files from video tracks or existing local excerpts."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.request import Request, urlopen
from urllib.parse import urljoin
from xml.etree import ElementTree as ET

from prepare import HERE, read, verify_video
import video_ranges


AAU = "https://ftp.itec.aau.at/datasets/DASHDataset2014/"
# Film folder, exact video representation ID, directory, media suffix, count.
SEGMENTED = {
    "bunny": ("BigBuckBunny", "1280x720 1.2Mbps", "bunny_1207152bps", "_4s", 150),
    "elephants": ("ElephantsDream", "1280x720 1.0Mbps", "ed_1016017bps", "_4s", 164),
    "steel": ("TearsOfSteel", "1280x720 1.5Mbps", "tos_1506971bps", "_4s_", 184),
    "valkaama": ("Valkaama", "854x480 574.0kbps", "valkaama_574104bps", "_4", 300)
}
SINTEL = "https://storage.googleapis.com/shaka-demo-assets/sintel/dash.mpd"
OFFLINE = {
    "spring": ("spring-285-366.webm", "17d180da6a98d43e2319e6c8f0544088f6b16ec1acf1d9525c67e6a499dd7f2a"),
    "llama": ("llama-38-110.webm", "694beb59eed9fc734eaf87a3ed783c1ce530e581a5ce9f1d3b3b6c64c8c27153")
}


def retrieve(url, size):
    for attempt in range(3):
        try:
            request = Request(url, headers={"User-Agent": "CINATRA educational CC video collection/1.0"})
            with urlopen(request, timeout=100) as response:
                if response.status != 200 or response.url != url:
                    raise ValueError("Unexpected DASH response")
                data = response.read(size + 1)
                if len(data) > size or not data:
                    raise ValueError("Unexpected DASH object size")
                return data
        except OSError:
            if attempt == 2:
                raise
            time.sleep(1 + attempt)


def video_urls(key):
    if key == "sintel":
        url, identity = SINTEL, "14"
    else:
        film, identity, folder, suffix, count = SEGMENTED[key]
        url = f"{AAU}{film}/4sec/{film}_4s_simple_2014_05_09.mpd"
    doc = ET.fromstring(retrieve(url, 1_000_000))
    for group in doc.findall(".//{*}AdaptationSet"):
        for rep in group.findall("{*}Representation"):
            if rep.get("id") != identity:
                continue
            if (rep.get("mimeType", group.get("mimeType")) != "video/mp4"
                    or not rep.get("codecs", "").startswith("avc1.")
                    or group.find(".//{*}ContentProtection") is not None):
                raise ValueError("Expected clear DASH video track")
            if key == "sintel":
                name = "v-0480p-1000k-libx264.mp4"
                if rep.findtext("{*}BaseURL") != name:
                    raise ValueError("Unexpected representation path")
                return [urljoin(url, name)]
            template = group.find("{*}SegmentTemplate")
            base = f"{folder}/{film}{suffix}"
            init = base + "_init.mp4"
            expected = {"initialization": init, "media": base + "$Number$.m4s"}
            if template is None or template.get("startNumber") != "1" or any(
                template.get(k, "").replace("$Bandwidth$", rep.get("bandwidth")) != v
                for k, v in expected.items()
            ):
                raise ValueError("Unexpected video segment template")
            return [urljoin(url, init)] + [urljoin(url, f"{base}{n}.m4s") for n in range(1, count + 1)]
    raise ValueError("Video representation missing")


def local_window(key, recipe, cache, output):
    source, digest = OFFLINE[key]
    path = cache / source
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"Wrong local archive revision for {key}")
    start, end, _ = recipe["windows"][0]
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file",
        "-filter_threads", "1", "-threads", "2", "-copyts", "-an", "-i", path,
        "-ss", str(start), "-t", str(end - start), "-map", "0:v:0", "-map_metadata", "-1",
        "-an", "-vf", "scale=640:-2,setsar=1", "-c:v", "libx264", "-threads", "2", "-crf", "18",
        "-pix_fmt", "yuv420p", "-preset", "veryfast", "-r", "24", "-fps_mode", "cfr", output], check=True)


def download(key, recipe, sources, cache):
    target = sources / (key + ".mp4")
    if target.exists():
        verify_video(target, recipe["sha256"])
        return
    if key in OFFLINE and cache is None:
        print(f"Skipping optional local source {key}")
        return
    with tempfile.TemporaryDirectory(dir=sources) as work:
        temp = Path(work) / target.name
        if key in OFFLINE:
            local_window(key, recipe, cache, temp)
        else:
            with temp.open("xb") as out:
                if key in video_ranges.FILES:
                    video_ranges.download(key, out)
                else:
                    chain = video_urls(key)
                    with ThreadPoolExecutor(max_workers=3) as pool:
                        limit = 130_000_000 if len(chain) == 1 else 7_000_000
                        for part in pool.map(lambda url: retrieve(url, limit), chain):
                            out.write(part)
        verify_video(temp, recipe["sha256"])
        temp.rename(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("films", nargs="*")
    parser.add_argument("--local-cache", type=Path, help="Optional local Spring and Caminandes captures")
    args = parser.parse_args()
    args.sources.mkdir(parents=True, exist_ok=True)
    recipes = read(HERE / "recipes.json")
    for film in (args.films or recipes):
        if film not in recipes:
            parser.error("Unknown recipe")
        download(film, recipes[film], args.sources, args.local_cache)
        print(film, "verified" if (args.sources / (film + ".mp4")).is_file() else "absent")
