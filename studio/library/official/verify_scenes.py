"""Check the external-link catalog. Never request a video/audio stream."""
import argparse
from collections import Counter
from functools import lru_cache
import hashlib
import csv
import json
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
YT = "https://www.youtube-nocookie.com"
NON_SCENE = re.compile(r"\b(?:trailers?|teasers?|interviews?|tv spots?|promos?|previews?|documentary|"
                       r"featurettes?|compilations?|recap|highlights?|music(?:al)?|songs?|soundtracks?|"
                       r"karaoke|concert|remix|singing|dance|montage|bloopers?|deleted|commentary|"
                       r"sneak peek|first [0-9]+ minutes|making of|behind the scenes|music video|lyrics?)\b", re.I)


def require(ok, why):
    if not ok:
        raise ValueError(why)


@lru_cache(maxsize=6)
def get_metadata(url, referer=None):
    # TMDB redirects the numeric movie URL once to a canonical title slug.
    request = ["curl", "--disable", "--fail", "--silent", "--show-error", "--compressed",
               "--max-time", "20", "--max-filesize", "1100000"]
    if url.startswith("https://www.themoviedb.org/movie/"):
        request += ["--location", "--max-redirs", "1", "--proto-redir", "=https"]
    if referer:
        request += ["--referer", referer]
    return subprocess.check_output(request + [url], timeout=25).decode("utf-8")


def online(item, evidence, origin):
    vid = item["videoId"]
    if "tmdbSource" in evidence:
        doc = get_metadata(evidence["tmdbSource"])
        cards = [chunk for chunk in doc.split('class="video card ')[1:]
                 if f'data-site="YouTube" data-id="{vid}"' in chunk]
        require(len(cards) == 1 and '<h3 class="sub">Clip ' in cards[0]
                and '/video/channel/' + evidence["channelId"] in cards[0]
                and 'class="glyphicons verify-check"' in cards[0], f"TMDB Clip mismatch for {vid}")
    info = json.loads(get_metadata(f"{YT}/oembed?url=https://www.youtube.com/watch?v={vid}&format=json"))
    require(info["title"] == item["title"] and info["author_name"] == item["studio"]
            and info["author_url"] == evidence["channelUrl"] and "/embed/" + vid in info["html"],
            f"oEmbed data changed for {vid}")
    source = get_metadata(f"{YT}/embed/{vid}?autoplay=0&mute=1", origin)
    block, _ = json.JSONDecoder().raw_decode(source.split('"embedded_player_response":', 1)[1])
    obj = json.loads(block)
    status = obj["previewPlayabilityStatus"]
    require(status["status"] == "OK" and status.get("playableInEmbed") is True,
            f"Unplayable preview for {vid}")
    preview = obj["embedPreview"]["thumbnailPreviewRenderer"]
    channel = preview["videoDetails"]["embeddedPlayerOverlayVideoDetailsRenderer"]["channelThumbnailEndpoint"]
    require(channel["urlEndpoint"]["url"] == "/channel/" + evidence["channelId"]
            and int(preview["videoDurationSeconds"]) == evidence["durationSeconds"]
            and preview["title"]["runs"][0]["text"] == item["title"], f"Player mismatch for {vid}")


def oxford_map(path):
    # Condensed Movies, clips.csv. Only the two public identifiers are used.
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    require(digest == "02958a978af5075871a557b28f7aa9f3fca56f4cdba64178f25d5a4539f0f140",
            "Unknown Condensed Movies release")
    with path.open(encoding="utf-8-sig", newline="") as fp:
        return {(r["videoid"], r["imdbid"]) for r in csv.DictReader(fp)}


def check_source(x, y, record, pairs):
    mid, vid = x["movieId"], x["videoId"]
    require((vid, mid) == (y["videoId"], y["movieId"]), f"Incorrect evidence row for {vid}")
    if y.get("source") == "CondensedMovies":
        imdb = "tt" + record["imdbId"]
        require(re.fullmatch("tt[0-9]{5,10}", imdb) and imdb == y["imdbId"]
                and (pairs is None or (vid, imdb) in pairs)
                and x["studio"] == "Movieclips" and y["channelId"] == "UC3gNmTGu-TTbFPpfSs5kNkg"
                and y["channelUrl"].lower() == "https://www.youtube.com/@movieclips"
                and re.search(r"\b(?:scene|clip)\b", x["title"], re.I),
                f"Condensed Movies reference mismatch for {vid}")
    else:
        tmdb = record["tmdbId"]
        require("source" not in y and tmdb.isdigit() and tmdb == y["tmdbId"]
                and y["tmdbSource"] == f"https://www.themoviedb.org/movie/{tmdb}/videos?active_nav_item=Clips&language=en-US"
                and y["tmdbType"] == "Clip", f"Movie reference mismatch for {vid}")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("links", type=Path, help="MovieLens links.csv for the combined catalog")
    p.add_argument("--origin", help="HTTPS origin of your UI for optional online metadata checks")
    p.add_argument("--movie", action="append", default=[], help="Restrict checks to this MovieLens ID")
    p.add_argument("--oxford", type=Path, help="Local Condensed Movies CSV to verify every IMDb/video join")
    args = p.parse_args()
    pairs = oxford_map(args.oxford) if args.oxford else None
    if args.origin:
        parsed = urlsplit(args.origin)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                or parsed.query or parsed.fragment or parsed.path not in ("", "/")):
            p.error("Use an HTTPS origin without paths or credentials")
    items = json.loads((ROOT.parent / "official-scenes.json").read_text())
    evidence = []
    for part in ("evidence.json", "condensed.json"):
        evidence.extend(json.loads((ROOT / part).read_text(encoding="utf-8")))
    names = json.loads((ROOT / "titles-ru.json").read_text())
    require(set(names) == {x["movieId"] for x in items}, "Title index does not cover movie IDs")
    require(all(isinstance(t, str) and t == t.strip() and t and len(t) <= 240
                and not re.search(r"[<>\x00-\x1f]", t) for t in names.values()), "Invalid display title")
    with args.links.open(encoding="utf-8-sig", newline="") as fp:
        ids = {r["movieId"]: r for r in csv.DictReader(fp)}
    seen = set()
    counts = Counter()
    for x, y in zip(items, evidence, strict=True):
        mid, vid = x["movieId"], x["videoId"]
        if args.movie and mid not in args.movie:
            continue
        require(re.fullmatch(r"[\w-]{11}", vid, re.ASCII) and vid not in seen, f"Bad ID {vid}")
        seen.add(vid)
        require(set(x) == {"movieId", "videoId", "studio", "title"}
                and x["studio"].strip() and x["title"].strip()
                and not NON_SCENE.search(x["title"]), f"Invalid title or record for {vid}")
        check_source(x, y, ids[mid], pairs)
        require(re.fullmatch(r"UC[\w-]{22}", y["channelId"], re.ASCII)
                and y["channelUrl"].startswith("https://www.youtube.com/")
                and y["youtubePreview"] == "OK" and y["playableInEmbed"] is True
                and y["oEmbedMatches"] is True and y["startSeconds"] == 0
                and 20 <= y["durationSeconds"] <= 600, f"Incomplete evidence for {vid}")
        if args.origin:
            online(x, y, args.origin)
            time.sleep(.6)
        counts[mid] += 1
    require(counts and not (set(args.movie) - counts.keys()), "Missing movie")
    print(json.dumps({"films": len(counts), "clips": len(seen), "online": bool(args.origin)}))


if __name__ == "__main__":
    main()
