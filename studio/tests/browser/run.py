"""Run each scenario in a clean browser and keep all outcomes on failure."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from common import arguments

TESTS = ("edits-test", "draft", "watch-check", "watch-related", "watch-edges", "pilot-check", "feed-hide", "film-scenes",
         "movie-ranking", "funnel", "studio-shelf")
if os.environ.get("AUTHORIZED_VIDEO"):
    TESTS += ("share",)


def main():
    base, out = arguments()
    if any(out.iterdir()):
        raise SystemExit("Choose an empty output directory for a fresh run.")
    if not shutil.which("ffprobe"):
        raise SystemExit("Install ffprobe (FFmpeg) to verify the rendered video.")
    results = {}
    for name in TESTS:
        print(f"\n=== {name} ===", flush=True)
        script = Path(__file__).resolve().with_name(name + ".py")
        result = subprocess.run(
            [sys.executable, "-B", str(script), "--base", base, "--out", str(out)],
            check=False,
        )
        results[name] = result.returncode == 0
        if not results[name]:
            print("FAILED", name, flush=True)
        (out / "summary.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    print(f"\nPassed {sum(results.values())}/{len(TESTS)} scenarios. Outputs in {out}")
    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
