"""Shared, local-only setup for the Studio acceptance tests."""
import argparse
import os
from pathlib import Path
import re
from urllib.parse import urlsplit


def arguments():
    parser = argparse.ArgumentParser(description="CINATRA browser acceptance checks")
    parser.add_argument("--base", default="http://127.0.0.1:3000", help="Local Studio URL")
    parser.add_argument("--out", required=True, type=Path, help="Output directory outside Git")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Remove -O or PYTHONOPTIMIZE to enable test assertions.")
    if not re.fullmatch(r"http://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?/?", args.base):
        parser.error("Use the HTTP address of a local test instance, e.g. http://localhost:3000")
    try:
        port = urlsplit(args.base).port
    except ValueError as exc:
        parser.error(str(exc))
    if port == 0:
        parser.error("A running test instance needs a port between 1 and 65535.")
    out = args.out.expanduser().resolve()
    markers = (directory / ".git" for directory in (out, *out.parents))
    if any(marker.is_file() or (marker / "HEAD").is_file() for marker in markers):
        parser.error("Use an output directory outside Git.")
    out.mkdir(parents=True, exist_ok=True)
    return args.base.rstrip("/"), out


def launch(playwright):
    """Normally use Playwright's Chromium. A system build can supply H.264/AAC codecs."""
    return playwright.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None)
