"""Black-box tests for the five-film Studio distribution. Requires FFmpeg + ffprobe."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
from subprocess import check_output
from tempfile import TemporaryDirectory

from harness import Client


def frame(path, seconds):
    # Decode the same relative instant from the source and the exported MP4.
    return check_output([
        "ffmpeg", "-nostdin", "-v", "error", "-ss", f"{seconds:.6f}", "-i", str(path),
        "-vf", "scale=64:36", "-pix_fmt", "rgb24", "-frames:v", "1", "-f", "rawvideo", "-",
    ])


def probe(path):
    return json.loads(check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_name,duration,nb_frames",
        "-of", "json", str(path)
    ]))["streams"]


def export(client, root, report):
    scenes = client.call("/api/jobs/demo/clips")["clips"]
    source = {row["id"]: row for row in scenes}
    # The three cuts cover the same source shots as the earlier selection.csv.
    # Montage order, in-points and out-points are deliberately different.
    cuts = [{"id": "c12", "inMs": 500, "outMs": 3500},
            {"id": "c01", "inMs": 1000, "outMs": 4000},
            {"id": "c07", "inMs": 250, "outMs": 4250}]
    route = "/api/jobs/demo/promo"
    for bad in [[], cuts*2, [dict(cuts[0], inMs=-1)], [dict(cuts[0], outMs=5010)],
                [dict(cuts[0], outMs=900)], [dict(cuts[0], id="c99")]]:
        client.call(route, "POST", {"cuts": bad}, 400)
    report["checks"].append("Empty, duplicate, negative, out-of-bounds, too short and unknown cuts rejected")
    client.call("/api/jobs/missing/promo", "POST", {"cuts": cuts}, 404)
    report["checks"].append("Unknown job rejected")
    movie = client.call(route, "POST", {"cuts": cuts})
    dest = root / "promo.mp4"
    dest.write_bytes(movie)
    streams = probe(dest)
    stream = next(s for s in streams if s["codec_name"] == "h264")
    assert any(s["codec_name"] == "aac" for s in streams)
    assert int(stream["nb_frames"]) == 240 and abs(float(stream["duration"]) - 10) < .001
    report["checks"].append("10 seconds, 240 H.264 frames and AAC")
    report["output"] = {"durationSeconds": 10, "sha256": hashlib.sha256(movie).hexdigest(),
                        "order": [cut["id"] for cut in cuts], "frameChecks": []}
    cursor = 0
    with (root / "promo.csv").open("w", encoding="utf-8", newline="") as output:
        rows = csv.writer(output)
        rows.writerow(["clip_id", "start_sec", "end_sec", "score_100"])
        for cut in cuts:
            clip = source[cut["id"]]
            start, end = cut["inMs"]/1000, cut["outMs"]/1000
            rows.writerow([clip["id"], f"{clip['start']+start:.3f}", f"{clip['start']+end:.3f}",
                           int(clip["score"]*100+.5)])
            with TemporaryDirectory() as work:
                original = Path(work) / "scene.mp4"
                original.write_bytes(client.call(clip["src"]))
                for at in (.125, (end-start)/2, end-start-.125):
                    a, b = frame(original, start+at), frame(dest, cursor+at)
                    assert len(a) == len(b) == 64*36*3
                    mae = sum(abs(x-y) for x,y in zip(a,b))/len(a)
                    assert mae < 6, (cut["id"], at, mae)
                    report["output"]["frameChecks"].append(
                        dict(id=cut["id"], at=cursor+at, rgbMeanError=round(mae,3)))
            cursor += end-start
    report["checks"].append("Nine decoded frames match the source cuts in montage order")
    silent = client.call("/api/jobs/sintel/promo", "POST", {"cuts": [dict(id="c01",inMs=250,outMs=1250)]})
    with TemporaryDirectory() as work:
        short = Path(work) / "silent.mp4"
        short.write_bytes(silent)
        streams = probe(short)
        assert len(streams)==1 and int(streams[0]["nb_frames"])==24
    report["checks"].append("Silent source keeps video only")


def discovery(client, report):
    def ids(response):
        return [film["id"] for film in response["items"]]
    route = "/api/movies/saved?ids="
    for bad in ["", "1,1", "0", "blank", ",".join(map(str, range(1,102)))]:
        client.call(route+bad, expected=400)
    report["checks"].append("Invalid or oversized watchlist requests rejected")
    known = client.call(route+"2571,999999999,1,80834")
    assert ids(known)==["2571","1","80834"] and known["items"][0]["ruTitle"]=="Матрица"
    report["checks"].append("Saved titles keep user order, omit missing IDs and use localized names")
    similar = "/api/movies/similar?id="
    client.call(similar+"blank",expected=400)
    client.call(similar+"999999999",expected=404)
    report["checks"].append("Unknown and malformed titles handled")
    before = client.call(similar+"2571")
    assert len(set(ids(before)))==10 and "2571" not in ids(before)
    assert all(film["reason"].strip() for film in before["items"])
    report["checks"].append("Ten different similar titles with reasons, excluding the seed")
    try:
        client.call("/api/movies/signals","POST",{"id":"2571","weight":1})
        assert ids(client.call(route+"2571,1"))==["2571","1"]
        assert client.call(similar+"2571")==before
        report["checks"].append("Votes do not hide saved films or bias film-to-film similarity")
    finally:
        client.call("/api/movies/signals","DELETE")
    assert not client.call("/api/movies?limit=10")["profile"]
    report["checks"].append("Lookup and similarity requests leave no opinion or playback signal")


def run(base, output, video_only=False):
    report = {"checks": []}
    client = Client(base)
    export(client, output, report)
    if not video_only:
        discovery(client, report)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://127.0.0.1:3000")
    parser.add_argument("--export-dir", type=Path, help="New folder for the NASA promo and CSV")
    parser.add_argument("--video-only", action="store_true")
    args = parser.parse_args()
    with TemporaryDirectory() as work:
        out = args.export_dir or Path(work)
        if args.export_dir:
            out.mkdir(parents=True, exist_ok=False)
        print(json.dumps(run(args.base,out,args.video_only), ensure_ascii=False, indent=2))
