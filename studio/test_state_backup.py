"""Round-trip, offline locking and integrity checks using only temporary fixtures."""
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

from state_backup import backup, restore, DATABASE

CLI = Path(__file__).with_name("state_backup.py")
READY = "00000000-0000-4000-8000-000000000001"
QUEUED = "00000000-0000-4000-8000-000000000002"


class StateBackupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.state, self.archive, self.target = base / "source", base / "backup.zip", base / "restored"
        self.state.mkdir()
        folder = self.state / READY
        folder.mkdir()
        (folder / "analysis.json").write_text(json.dumps({"clips": [{"id": "c01"}]}))
        (folder / "c01.mp4").write_bytes(b"private-video")
        (folder / "c01.jpg").write_bytes(b"private-image")
        (folder / "original").write_bytes(b"should-be-deleted")
        (self.state / ("..unrelated")).write_bytes(b"unrelated")
        (self.state / QUEUED).mkdir()
        (self.state / (".incoming-" + QUEUED)).write_bytes(b"queued")
        with closing(sqlite3.connect(self.state / DATABASE)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE jobs(id TEXT PRIMARY KEY, owner TEXT, at INTEGER, meta TEXT)")
            db.execute("CREATE TABLE opinions(movie TEXT, weight INTEGER)")
            for job, status in [(READY, "ready"), (QUEUED, "pending")]:
                meta = {"id": job, "status": status, "count": 1}
                db.execute("INSERT INTO jobs VALUES(?,?,?,?)", (job, "private", 42, json.dumps(meta)))
            db.commit()

    def cli(self, *args):
        return subprocess.run([sys.executable, "-B", str(CLI), *args], capture_output=True, text=True, timeout=10)

    def test_round_trip_includes_committed_wal_and_only_required_job_files(self):
        # Simulate abrupt exit before SQLite had a chance to checkpoint.
        subprocess.run([sys.executable, "-c", """
import sqlite3, sys, os
db = sqlite3.connect(sys.argv[1])
db.execute("INSERT INTO opinions VALUES('11',1)")
db.commit()
os._exit(0)
""", str(self.state / DATABASE)], check=True)
        self.assertTrue((self.state / (DATABASE + "-wal")).exists())
        result = self.cli("backup", self.state, self.archive, "--offline")
        self.assertEqual(result.returncode, 0, result.stderr)
        checksum = result.stdout.strip()
        self.assertEqual(checksum, sha256(self.archive.read_bytes()).hexdigest())
        self.assertEqual(self.archive.stat().st_mode & 0o777, 0o600)
        result = self.cli("restore", self.target, self.archive, "--offline", "--sha256", checksum)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.target / READY / "c01.mp4").read_bytes(), b"private-video")
        self.assertFalse((self.target / READY / "original").exists())
        self.assertFalse((self.target / "..unrelated").exists())
        self.assertEqual((self.target / QUEUED / "original").read_bytes(), b"queued")
        with closing(sqlite3.connect(self.target / DATABASE)) as db:
            self.assertEqual(db.execute("SELECT * FROM opinions").fetchall(), [("11", 1)])
            self.assertEqual(db.execute("SELECT count(*) FROM jobs").fetchone(), (2,))
            self.assertEqual(db.execute("PRAGMA journal_mode").fetchone(), ("wal",))

    def test_live_wal_database_and_missing_offline_flag_are_rejected(self):
        self.assertNotEqual(self.cli("backup", self.state, self.archive).returncode, 0)
        with closing(sqlite3.connect(self.state / DATABASE)) as db:
            db.execute("SELECT * FROM jobs").fetchall()
            result = self.cli("backup", self.state, self.archive, "--offline")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("locked", result.stderr)
        self.assertFalse(self.archive.exists())

    def test_missing_and_linked_asset_fail_before_archive_publication(self):
        asset = self.state / READY / "c01.mp4"
        asset.unlink()
        with self.assertRaises(ValueError):
            backup(self.state, self.archive)
        asset.symlink_to(self.state / READY / "c01.jpg")
        with self.assertRaises(ValueError):
            backup(self.state, self.archive)
        self.assertFalse(self.archive.exists())

    def test_no_overwrite_or_in_place_restore(self):
        checksum = backup(self.state, self.archive)
        with self.assertRaises(ValueError):
            backup(self.state, self.archive)
        with self.assertRaises(ValueError):
            backup(self.state, self.state / "private.zip")
        self.target.mkdir()
        for dest in (self.target, self.state):
            with self.assertRaises(FileExistsError):
                restore(self.archive, dest, checksum)
        self.assertTrue((self.state / DATABASE).exists())
        self.assertEqual(list(self.target.iterdir()), [])

    def test_corruption_rejected_before_writing(self):
        checksum = backup(self.state, self.archive)
        with self.archive.open("ab") as stream:
            stream.write(b"corrupt")
        with self.assertRaisesRegex(ValueError, "Archive checksum"):
            restore(self.archive, self.target, checksum)
        self.assertFalse(self.target.exists())

    def test_repacked_archive_rejects_changed_member_or_traversal_and_cleans_target(self):
        backup(self.state, self.archive)
        for traversal in (False, True):
            repacked = self.archive.with_name("altered.zip")
            with ZipFile(self.archive) as old, ZipFile(repacked, "w") as new:
                for name in old.namelist():
                    data = old.read(name)
                    if not traversal and name.endswith("mp4"):
                        data += b"bad"
                    new.writestr(name, data)
                if traversal:
                    new.writestr("../outside", b"bad")
            checksum = sha256(repacked.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "Unexpected archive entry" if traversal else "Member checksum"):
                restore(repacked, self.target, checksum)
            self.assertFalse(self.target.exists())
            self.assertFalse((self.target.parent / "outside").exists())


if __name__ == "__main__":
    unittest.main()
