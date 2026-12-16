"""Fetch or verify ml-latest-small outside Git and materialise only two Java inputs."""
import argparse
import hashlib
import io
from pathlib import Path
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile

SHA = "696d65a3dfceac7c45750ad32df2c259311949efec81f0f144fdfb91ebc9e436"
URL = "https://files.grouplens.org/datasets/movielens/ml-latest-small.zip"

def prepare(raw, out):
    if hashlib.sha256(raw).hexdigest() != SHA:
        raise ValueError("MovieLens archive changed, check the manifest before updating this version")
    if out.exists():
        raise FileExistsError("Choose a new location for the catalogue")
    out.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(io.BytesIO(raw)) as z, tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        root = Path(tmp)
        for name in ("movies.csv", "ratings.csv"):
            dest = root / name
            dest.write_bytes(z.read("ml-latest-small/" + name))
            # The bind-mounted catalogue has to be readable from the ranker container.
            dest.chmod(0o644)
        root.chmod(0o755)
        root.rename(out)

if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    cli.add_argument("--archive", type=Path, help="Use a local ZIP instead of downloading from GroupLens")
    args = cli.parse_args()
    if args.archive:
        raw = args.archive.read_bytes()
    else:
        with urlopen(URL, timeout=60) as response:
            raw = response.read(2_000_001)
    prepare(raw, args.output.resolve())
    print(args.output.resolve())
