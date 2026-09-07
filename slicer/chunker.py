"""Split a large source video into overlapping chunks small enough for TwelveLabs direct upload."""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, List, Optional

from .config import CHUNK_OVERLAP_SEC, CHUNK_TARGET_MB, UPLOAD_LIMIT_MB


class ChunkerError(RuntimeError):
    pass


@dataclass
class Chunk:
    path: Path
    source_start: float   # offset of this chunk's t=0 inside the source movie (seconds)
    source_end: float


def _ensure_tools() -> None:
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            raise ChunkerError(f"{tool} not found in PATH — install with `brew install ffmpeg`")


def probe_duration(src: Path) -> float:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "json",
        str(src),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return float(json.loads(res.stdout)["format"]["duration"])


def needs_chunking(path: Path, limit_mb: int = UPLOAD_LIMIT_MB) -> bool:
    """True if file is too big for TwelveLabs direct upload (with a 5 MiB safety margin)."""
    return path.stat().st_size > max(1, limit_mb - 5) * 1024 * 1024


def chunk_video(
    src: Path,
    out_dir: Path,
    *,
    target_mb: int = CHUNK_TARGET_MB,
    overlap: float = CHUNK_OVERLAP_SEC,
    log: Optional[Callable[[str], None]] = None,
) -> List[Chunk]:
    """
    Stream-copy chunks of approximately `target_mb` each. Chunks share `overlap`
    seconds so a moment near a chunk boundary still sits inside at least one chunk.

    Stream copy is fast (~5 s/chunk) but snaps to keyframe boundaries — actual
    chunk start can drift up to ~2 s from `source_start`. For the use case of
    "find interesting moments and re-cut from the original" that drift is fine,
    because the final cuts come from the original file, not from the chunks.
    """
    _ensure_tools()
    log = log or (lambda _msg: None)
    out_dir.mkdir(parents=True, exist_ok=True)

    duration = probe_duration(src)
    total_bytes = src.stat().st_size
    bitrate = total_bytes / duration  # bytes per second
    target_bytes = target_mb * 1024 * 1024
    chunk_dur = max(60.0, target_bytes / bitrate)

    log(
        f"source: {duration:.0f}s, {total_bytes / 1_048_576:.0f} MiB "
        f"({bitrate * 8 / 1_000_000:.1f} Mbps) → "
        f"chunks ≈ {chunk_dur:.0f}s with {overlap:.0f}s overlap"
    )

    chunks: List[Chunk] = []
    t = 0.0
    idx = 0
    while t < duration - 0.5:
        end = min(duration, t + chunk_dur)
        out_path = out_dir / f"chunk_{idx:03d}.mp4"
        cmd = [
            "ffmpeg", "-y",
            "-ss", f"{t:.3f}",
            "-i", str(src),
            "-t", f"{end - t:.3f}",
            "-c", "copy",
            "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart",
            "-loglevel", "error",
            str(out_path),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise ChunkerError(f"ffmpeg chunking failed at chunk {idx}: {res.stderr[-400:]}")

        size = out_path.stat().st_size
        log(f"  chunk {idx:03d}: {t:6.1f}s → {end:6.1f}s   ({size / 1_048_576:6.1f} MiB)")
        chunks.append(Chunk(path=out_path, source_start=t, source_end=end))

        idx += 1
        if end >= duration:
            break
        t = end - overlap

    return chunks


def cleanup_chunks(chunks: List[Chunk]) -> None:
    for c in chunks:
        try:
            c.path.unlink()
        except OSError:
            pass
    if chunks:
        try:
            chunks[0].path.parent.rmdir()
        except OSError:
            pass
