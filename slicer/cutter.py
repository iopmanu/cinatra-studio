import shutil
import subprocess
from pathlib import Path


class CutterError(RuntimeError):
    pass


def ensure_ffmpeg() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise CutterError("ffmpeg not found in PATH — install via `brew install ffmpeg`")
    return path


def cut_clip(src: Path, start: float, end: float, dst: Path) -> None:
    """Re-encode a clip range with sane TikTok-friendly settings."""
    ensure_ffmpeg()
    duration = max(0.5, float(end) - float(start))
    dst.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-y",
        "-ss", f"{float(start):.3f}",
        "-i", str(src),
        "-t", f"{duration:.3f}",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "22",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "128k",
        "-movflags", "+faststart",
        str(dst),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise CutterError(f"ffmpeg failed for {dst.name}: {res.stderr[-500:]}")
