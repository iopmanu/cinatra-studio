"""Offline import checks. Run from studio with python -m unittest library.test_prepare."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from library import prepare


class PrepareTests(unittest.TestCase):
    def test_links_subset_and_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            links = Path(tmp) / "links.csv"
            links.write_text("movieId,imdbId\n72921,0007361\n", encoding="utf-8-sig")
            self.assertEqual([x["film"]["id"] for x in prepare.select(links)], ["snow"])
            links.write_text("movieId,imdbId\n72921,0007362\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "mapping changed"):
                prepare.select(links)

    def test_every_recipe_pins_source_and_credit(self):
        for item in prepare.select(None):
            with self.subTest(film=item["film"]["id"]):
                self.assertTrue(item["film"]["url"].startswith("https://commons.wikimedia.org/wiki/File:"))
                self.assertIn("Общественное достояние в США", item["film"]["credit"])
                for key in ["headerHash", "prefixHash", "fragmentHash"]:
                    self.assertRegex(item[key], r"^[0-9a-f]{64}$")
                self.assertLess(item["header"] + 65552, item["first"])
                self.assertLess(item["first"], item["stop"])
                self.assertLessEqual(item["stop"] - item["first"] + 1, prepare.MAX_FRAGMENT)

    def test_unknown_host_and_changed_bytes(self):
        item = prepare.select(None)[0]
        with patch.object(prepare.subprocess, "check_output", return_value=b"wrong") as curl:
            with self.assertRaisesRegex(ValueError, "Unexpected media URL"):
                prepare.read_range("https://example.org/x.mov", 0, 4, item["headerHash"])
            curl.assert_not_called()
            with self.assertRaisesRegex(ValueError, "Source bytes changed"):
                prepare.read_range(item["url"], 0, 4, item["headerHash"])

    def test_audio_rejected_before_media_requests(self):
        item = prepare.select(None)[0]
        header = b"0000ftyp" + bytes(12) + (item["header"] - 20).to_bytes(4, "big") + b"moov"
        header += bytes(item["header"] - len(header))
        tracks = [{"codec_type": "video", "codec_name": "mpeg4"}, {"codec_type": "audio"}]
        with tempfile.TemporaryDirectory() as tmp, patch.object(prepare, "streams", return_value=tracks), \
                patch.object(prepare, "read_range", return_value=header) as fetch:
            with self.assertRaisesRegex(ValueError, "Expected one MPEG-4"):
                prepare.extract(item, Path(tmp))
            fetch.assert_called_once_with(item["url"], 0, item["header"] - 1, item["headerHash"])
