"""Background pipeline: TwelveLabs upload → index → segments → ffmpeg cuts.

Large source files are split into overlapping chunks first; each chunk is
indexed separately, segments are shifted onto the source timeline, then
overlapping detections from adjacent chunks are merged by IoU.
"""

from __future__ import annotations

import re
import tempfile
from pathlib import Path
from typing import List, Optional

from .chunker import ChunkerError, chunk_video, cleanup_chunks, needs_chunking
from .config import CHUNK_DEDUP_IOU
from .cutter import cut_clip, CutterError
from .jobs import Job
from .storage import insert_clip, json_key_for, make_storage_key, put_file, put_json
from .twelvelabs_client import CinatraTL, Segment


def _safe_slug(s: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_-]+", "_", s.strip()).strip("_")
    return s.lower() or "movie"


def _merge_overlapping(segments: List[Segment], *, iou_threshold: float = CHUNK_DEDUP_IOU) -> List[Segment]:
    """Collapse near-duplicate detections that fall in chunk overlap regions."""
    if not segments:
        return []
    sorted_segs = sorted(segments, key=lambda s: (s.start, s.end))
    merged: List[Segment] = [sorted_segs[0]]
    for seg in sorted_segs[1:]:
        last = merged[-1]
        overlap = max(0.0, min(seg.end, last.end) - max(seg.start, last.start))
        union = max(seg.end, last.end) - min(seg.start, last.start)
        iou = overlap / union if union > 0 else 0.0
        if iou >= iou_threshold:
            merged[-1] = Segment(
                start=min(seg.start, last.start),
                end=max(seg.end, last.end),
                fields=last.fields,
            )
        else:
            merged.append(seg)
    return merged


def _process_local_chunked(
    client: CinatraTL, job: Job, *,
    local_path: Path, segment_definitions: list,
) -> List[Segment]:
    job.set_status("chunking", 5)
    chunk_dir = local_path.parent / f"{job.id}_chunks"
    try:
        chunks = chunk_video(local_path, chunk_dir, log=job.log)
    except ChunkerError as exc:
        raise RuntimeError(f"Chunking failed: {exc}") from exc

    job.log(f"Produced {len(chunks)} chunk(s).")

    all_raw: List[Segment] = []
    n = len(chunks)
    try:
        for i, chunk in enumerate(chunks, 1):
            base = 10 + int((i - 1) * 60 / max(1, n))
            job.set_status("uploading", base)
            job.log(f"[chunk {i}/{n}] uploading ({chunk.source_start:.0f}—{chunk.source_end:.0f}s)")
            asset_id = client.upload_local(str(chunk.path))
            client.wait_asset(asset_id)

            job.set_status("analyzing", base + 5)
            segs = client.analyze_segments(
                asset_id=asset_id,
                segment_definitions=segment_definitions,
            )
            for s in segs:
                s.start += chunk.source_start
                s.end += chunk.source_start
                s.fields.setdefault("_chunk", i)
            all_raw.extend(segs)
            job.log(f"[chunk {i}/{n}] got {len(segs)} segment(s)")

            try:
                chunk.path.unlink()
            except OSError:
                pass
    finally:
        cleanup_chunks(chunks)

    merged = _merge_overlapping(all_raw)
    job.log(f"Merged {len(all_raw)} raw → {len(merged)} unique segment(s)")
    return merged


def _process_local_direct(
    client: CinatraTL, job: Job, *,
    local_path: Path, segment_definitions: list,
) -> List[Segment]:
    job.set_status("uploading", 10)
    job.log(f"Uploading {local_path.name} ({local_path.stat().st_size/1_048_576:.1f} MiB)")
    asset_id = client.upload_local(str(local_path))
    client.wait_asset(asset_id)

    job.set_status("analyzing", 40)
    return client.analyze_segments(
        asset_id=asset_id,
        segment_definitions=segment_definitions,
    )


def _process_remote(
    client: CinatraTL, job: Job, *,
    url: str, segment_definitions: list,
) -> List[Segment]:
    job.set_status("uploading", 10)
    job.log(f"Submitting URL {url}")
    asset_id = client.upload_url(url)
    client.wait_asset(asset_id)
    job.set_status("analyzing", 40)
    return client.analyze_segments(
        asset_id=asset_id,
        segment_definitions=segment_definitions,
    )


def run_job(
    job: Job,
    *,
    api_key: str,
    segment_definitions: list,
    local_path: Optional[Path],
    url: Optional[str],
    keep_source: bool = False,
) -> None:
    try:
        client = CinatraTL(api_key, log=job.log)
        movie_slug = _safe_slug(job.movie)

        if local_path is not None and needs_chunking(local_path):
            segments = _process_local_chunked(
                client, job,
                local_path=local_path,
                segment_definitions=segment_definitions,
            )
        elif local_path is not None:
            segments = _process_local_direct(
                client, job,
                local_path=local_path,
                segment_definitions=segment_definitions,
            )
        elif url:
            segments = _process_remote(
                client, job,
                url=url,
                segment_definitions=segment_definitions,
            )
        else:
            raise RuntimeError("No source provided")

        job.set_status("analyzing", 70)
        job.log(f"Total segments: {len(segments)}")
        if not segments:
            job.set_status("done", 100)
            job.log("No segments returned — pipeline finished with 0 clips.")
            return

        if local_path is None:
            raise RuntimeError(
                "Cutting from a remote URL is not implemented. Provide a local file "
                "or extend pipeline.py to download the source first."
            )

        job.set_status("cutting", 75)
        total = len(segments)
        produced: list[str] = []
        tmp_root = Path(tempfile.gettempdir()) / "cinatra-cuts"
        tmp_root.mkdir(parents=True, exist_ok=True)
        for i, seg in enumerate(segments, 1):
            clip_id = f"{movie_slug}__{job.id}__{i:03d}"
            tmp_path = tmp_root / f"{clip_id}.mp4"
            try:
                cut_clip(local_path, seg.start, seg.end, tmp_path)
            except CutterError as e:
                job.log(f"  ✗ clip {i}/{total} failed: {e}")
                continue

            storage_key = make_storage_key(f"{clip_id}.mp4")
            try:
                size = put_file(storage_key, tmp_path, content_type="video/mp4")
                fields = {k: v for k, v in seg.fields.items() if not k.startswith("_")}
                try:
                    json_key = json_key_for(storage_key)
                    put_json(json_key, {
                        "storage_key": storage_key,
                        "movie": job.movie,
                        "source_file": local_path.name,
                        "start_sec": float(seg.start),
                        "end_sec": float(seg.end),
                        "duration_sec": float(seg.end - seg.start),
                        "content_type": "video/mp4",
                        "size_bytes": size,
                        "manual": False,
                        "fields": fields,
                    })
                    job.log(f"    · metadata → {json_key}")
                except Exception as je:  # noqa: BLE001
                    job.log(f"    · metadata json failed (clip kept): {je}")
                insert_clip(
                    storage_key=storage_key,
                    source_file=local_path.name,
                    size=size,
                    content_type="video/mp4",
                    movie=job.movie,
                    start_sec=float(seg.start),
                    end_sec=float(seg.end),
                    description=fields.get("description"),
                    emotional_tone=fields.get("emotional_tone"),
                    key_entities=fields.get("key_entities"),
                    moment_type=fields.get("moment_type"),
                    tiktok_appeal=fields.get("tiktok_appeal"),
                    manual=False,
                )
            except Exception as e:  # noqa: BLE001
                job.log(f"  ✗ clip {i}/{total} upload/db failed: {e}")
                continue
            finally:
                try:
                    tmp_path.unlink()
                except OSError:
                    pass

            produced.append(storage_key)
            job.clips = produced
            job.set_status("cutting", 75 + int(23 * i / total))
            job.log(f"  ✓ clip {i}/{total} → {storage_key}  ({seg.start:.1f}—{seg.end:.1f}s)")

        if not keep_source and local_path and local_path.exists():
            try:
                local_path.unlink()
                job.log(f"Removed source upload {local_path.name}")
            except OSError:
                pass

        job.set_status("done", 100)
        job.log(f"Job done: {len(produced)} clip(s) uploaded to S3.")

    except Exception as exc:  # noqa: BLE001
        job.set_status("failed")
        job.error = str(exc)
        job.log(f"ERROR: {exc}")
