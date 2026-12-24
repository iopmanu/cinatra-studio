"""Replay CLIP on two segmentations and compare labels to frozen interval tags."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

import analyze
from test_analyze import previous_segments

DEFAULT_LABELS = Path(__file__).parent / "tests" / "fixtures" / "scene-topics.tsv"


def references(path):
    movies = {}
    with path.open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f, delimiter="\t"):
            spans = movies.setdefault(row["source"], [])
            start, end = int(row["start_ms"]), int(row["end_ms"])
            tags = {tag.strip().casefold() for tag in row["topics"].split(",")}
            if (start != (spans[-1]["end"] if spans else 0) or end <= start or "" in tags
                    or row["id"] != f"c{len(spans)+1:02d}"):
                raise ValueError(f"Invalid reference row in {path.name} for {row['source']}")
            spans.append(dict(id=row["id"], start=start, end=end, tags=tags))
    return movies


def score(clips, spans):
    """Use integer milliseconds. On equal overlaps the earlier reference wins."""
    rows = []
    cursor = 0
    for clip in clips:
        start, end = round(1000 * clip["start"]), round(1000 * clip["end"])
        if start != cursor or end <= start:
            raise ValueError("Invalid prediction intervals")
        cursor = end
        label = clip["features"]["label"]
        tag = label.casefold()
        overlap = [max(0, min(end, ref["end"]) - max(start, ref["start"])) for ref in spans]
        ref = spans[overlap.index(max(overlap))]
        matched_ms = sum(ms for ms, span in zip(overlap, spans) if tag in span["tags"])
        abstained = clip["features"]["labelPolicy"] in ("contrast", "uncertain")
        rows.append(dict(id=clip["id"], start_ms=start, end_ms=end, reference=ref["id"], label=label,
                         literal=tag in ref["tags"] and not abstained, abstained=abstained,
                         matched_ms=0 if abstained else matched_ms))
    if cursor != spans[-1]["end"] or len(rows) != len(spans):
        raise ValueError("Source duration or clip count differs from the reference")
    return rows


def summary(rows):
    totals = {key: sum(row[key] for row in rows) for key in ("literal", "abstained", "matched_ms")}
    return dict(clips=len(rows), duration_ms=sum(row["end_ms"] - row["start_ms"] for row in rows), **totals)


def inspect(path, spans):
    # Both variants use the same bytes, encoder, prompt bank and label policy.
    # Skip writing MP4/JPEG. This diagnostic only needs the three sampled frames.
    def baseline(frames, duration, audio):
        return previous_segments(frames, duration)

    with tempfile.TemporaryDirectory() as tmp, patch.object(analyze, "export", return_value=None):
        with patch.object(analyze, "segments", baseline):
            before = score(analyze.analyze(path, Path(tmp))["clips"], spans)
        if any((c["start_ms"], c["end_ms"]) != (s["start"], s["end"]) for c, s in zip(before, spans)):
            raise ValueError(f"Baseline boundaries differ from the reference for {path.name}")
        after = score(analyze.analyze(path, Path(tmp))["clips"], spans)
    with path.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    return dict(source=path.name, sha256=digest, before=before, after=after)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, nargs="+", help="Local episodes named like the TSV source IDs")
    parser.add_argument("--labels", type=Path, default=DEFAULT_LABELS, help="TSV with frozen intervals and topics")
    args = parser.parse_args()
    gold = references(args.labels)
    if len({p.stem for p in args.sources}) != len(args.sources) or any(p.stem not in gold for p in args.sources):
        parser.error("Expected distinct source stems listed in the TSV")
    files = [inspect(path.resolve(strict=True), gold[path.stem]) for path in args.sources]
    totals = {key: summary([row for f in files for row in f[key]]) for key in ("before", "after")}
    print(json.dumps(dict(totals=totals, files=files), ensure_ascii=False, indent=2))
