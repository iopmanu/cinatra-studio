"""Offline Studio state backup for one stopped web process on local Linux storage."""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import tempfile
from zipfile import ZipFile, ZIP_STORED, BadZipFile

DATABASE = "studio.sqlite"
MANIFEST = "manifest.json"
JOB = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
MEMBER = re.compile(rf"(?:studio\.sqlite|{JOB}/(?:analysis\.json|original|c[0-9]+\.(?:mp4|jpg)))")
BLOCK = 1024 * 1024


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(stream, output=None):
    checksum = sha256()
    while chunk := stream.read(BLOCK):
        checksum.update(chunk)
        if output is not None:
            output.write(chunk)
    return checksum.hexdigest()


def check_file(path):
    require(not path.is_symlink() and path.is_file() and path.stat().st_size > 0,
            "Expected a non-empty regular file")


def assets(db, root):
    """Select authoritative assets only. Exclude debris from interrupted workers."""
    require(db.execute("PRAGMA quick_check").fetchall() == [("ok",)], "Bad SQLite snapshot")
    files = {}
    for job, raw in db.execute("SELECT id, meta FROM jobs ORDER BY id"):
        meta = json.loads(raw)
        require(re.fullmatch(JOB, job) and meta["id"] == job, "Bad job identifier")
        status = meta["status"]
        folder = root / job
        require(not folder.is_symlink(), "Linked job directory")
        if status == "error":
            continue
        if status in {"pending", "processing"}:
            source = folder / "original"
            if status == "pending" and not source.exists() and not source.is_symlink():
                # The row was committed but the server had not finished renaming the upload.
                source = root / (".incoming-" + job)
            files[job + "/original"] = source
            continue
        require(status == "ready", "Unsupported job state")
        analysis = folder / "analysis.json"
        check_file(analysis)
        clips = json.loads(analysis.read_text(encoding="utf-8"))["clips"]
        require(len(clips) == meta["count"] > 0, "Incorrect number of clips")
        files[job + "/analysis.json"] = analysis
        for clip in clips:
            name = clip["id"]
            require(re.fullmatch(r"c[0-9]+", name) and job + "/" + name + ".mp4" not in files,
                    "Invalid or duplicate clip identifier")
            for ext in (".mp4", ".jpg"):
                files[job + "/" + name + ext] = folder / (name + ext)
    for path in files.values():
        check_file(path)
    return files


def backup(root, archive):
    require(root.is_dir() and not root.is_symlink(), "Invalid state directory")
    require(not os.path.lexists(archive) and root.resolve() not in archive.resolve().parents,
            "Use a new archive outside the state directory")
    database = root / DATABASE
    check_file(database)
    for suffix in ("-wal", "-shm", "-journal"):
        require(not (root / (DATABASE + suffix)).is_symlink(), "Linked SQLite sidecar")
    with tempfile.TemporaryDirectory(dir=archive.parent) as work:
        temp = Path(work)
        stage = temp / "state.zip"
        # Studio keeps a WAL connection open even when idle. Exclusive mode
        # fails if that connection exists. Hold the read transaction until all
        # media have been copied. SQLite backup also includes committed WAL rows.
        with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=rw", uri=True, timeout=0)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA locking_mode=EXCLUSIVE")
            db.execute("BEGIN")
            require(db.execute("PRAGMA journal_mode").fetchone() == ("wal",), "Expected Studio WAL database")
            files = assets(db, root)
            snapshot = temp / DATABASE
            with closing(sqlite3.connect(snapshot)) as target:
                db.backup(target)
            hashes = {}
            with ZipFile(stage, "x", compression=ZIP_STORED) as output:
                for name, path in {DATABASE: snapshot, **files}.items():
                    with path.open("rb") as source, output.open(name, "w", force_zip64=True) as item:
                        hashes[name] = digest(source, item)
                output.writestr(MANIFEST, json.dumps({"version": 1, "sha256": hashes}, sort_keys=True))
        stage.chmod(0o600)
        with stage.open("rb") as stream:
            os.fsync(stream.fileno())
            checksum = digest(stream)
        # Publish only a complete archive. link() cannot overwrite an existing entry.
        os.link(stage, archive)
    return checksum


def unpack(stream, root):
    with ZipFile(stream) as archive:
        members = archive.infolist()
        names = {entry.filename for entry in members}
        require(len(names) == len(members) and {DATABASE, MANIFEST} <= names, "Missing or repeated archive entry")
        for entry in members:
            require(entry.orig_filename == entry.filename
                    and (entry.filename == MANIFEST or MEMBER.fullmatch(entry.filename))
                    and stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG)
                    and entry.compress_type == ZIP_STORED and entry.compress_size == entry.file_size
                    and entry.file_size > 0, "Unexpected archive entry")
        require(archive.getinfo(MANIFEST).file_size <= BLOCK, "Manifest too large")
        manifest = json.loads(archive.read(MANIFEST))
        hashes = manifest["sha256"]
        require(manifest["version"] == 1 and isinstance(hashes, dict) and set(hashes) == names - {MANIFEST},
                "Unexpected manifest")
        for name, expected in hashes.items():
            target = root / (".restoring.sqlite" if name == DATABASE else name)
            target.parent.mkdir(mode=0o700, exist_ok=True)
            with archive.open(name) as source, target.open("xb") as out:
                target.chmod(0o600)
                require(digest(source, out) == expected, "Member checksum mismatch")
                out.flush()
                os.fsync(out.fileno())
    pending = root / ".restoring.sqlite"
    database = pending.resolve().as_uri()
    with closing(sqlite3.connect(database + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        require(set(assets(db, root)) | {DATABASE} == set(hashes), "Snapshot and job files disagree")
    # Only a verified restore may expose an existing database to Studio.
    os.link(pending, root / DATABASE)
    pending.unlink()


def restore(archive, root, checksum):
    require(re.fullmatch("[0-9a-f]{64}", checksum), "Expected a SHA-256 digest")
    check_file(archive)
    with archive.open("rb") as stream:
        require(digest(stream) == checksum, "Archive checksum mismatch")
        stream.seek(0)
        # mkdir(exist_ok=False) rejects every existing path, even an empty
        # directory or symlink. Only the new private directory is ours to clean.
        root.mkdir(mode=0o700)
        try:
            unpack(stream, root)
        except BaseException:
            shutil.rmtree(root)
            raise


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=("backup", "restore"))
    cli.add_argument("state", type=Path, help="Existing state for backup, new directory for restore")
    cli.add_argument("archive", type=Path)
    cli.add_argument("--offline", required=True, action="store_true", help="Confirm the web process is stopped")
    cli.add_argument("--sha256", help="Trusted archive digest printed at backup (required for restore)")
    args = cli.parse_args()
    if (args.action == "restore") != (args.sha256 is not None):
        cli.error("Use --sha256 only with restore")
    try:
        if args.action == "backup":
            print(backup(args.state, args.archive))
        else:
            restore(args.archive, args.state, args.sha256)
            print("Verified and restored")
    except (OSError, sqlite3.Error, ValueError, BadZipFile, KeyError, TypeError, RuntimeError) as error:
        cli.exit(1, f"Backup operation failed: {error}\n")


if __name__ == "__main__":
    main()
