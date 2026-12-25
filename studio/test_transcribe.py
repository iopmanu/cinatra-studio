"""No model download or live audio required. Set CINATRA_SPEECH_FIXTURE for real Vosk."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import transcribe as speech


class SpeechTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        env = patch.dict(os.environ, {"CINATRA_SPEECH": str(self.root / "models")})
        env.start()
        self.addCleanup(env.stop)

    def manifest(self, clips, duration=6):
        (self.root / "analysis.json").write_text(
            json.dumps({"duration": duration, "clips": clips}), encoding="utf-8")

    def test_no_model_cli_is_offline_and_returns_only_json(self):
        with patch.dict(os.environ, {"CINATRA_SPEECH": ""}):
            run = subprocess.run([sys.executable, "-B", speech.__file__, str(self.root)],
                                 check=True, text=True, capture_output=True)
        self.assertEqual(len(run.stdout.splitlines()), 1)
        result = json.loads(run.stdout)
        self.assertEqual(result["cues"], [])
        self.assertIn("SRT", result["warning"])
        self.assertFalse((self.root / "models").exists())

    def test_install_checks_archive_and_never_extracts_unknown_paths(self):
        archive = self.root / "model.zip"
        with ZipFile(archive, "w") as f:
            f.writestr(f"{speech.MODEL}/am/final.mdl", b"fixture")
            f.writestr(f"{speech.MODEL}/../../escaped", b"ignored")
        with self.assertRaisesRegex(ValueError, "контрольная сумма"):
            speech.prepare_model(archive)
        self.assertFalse(speech.model_path().exists())
        with patch.object(speech, "ARCHIVE_SHA256", hashlib.sha256(archive.read_bytes()).hexdigest()), \
             patch.object(speech, "MODEL_FILES", {"am/final.mdl": hashlib.sha256(b"fixture").hexdigest()}):
            path = speech.prepare_model(archive)
            self.assertTrue(speech.check_model(path))
            self.assertFalse(list(self.root.rglob("escaped")))
            with patch.object(speech, "urlopen", side_effect=AssertionError):
                self.assertEqual(speech.prepare_model(), path)
            (path / "am/final.mdl").write_bytes(b"changed")
            self.assertFalse(speech.check_model(path))
            with self.assertRaisesRegex(ValueError, "изменён"):
                speech.prepare_model(archive)

    def test_timeline_absolute_placement_with_gaps_short_and_missing_audio(self):
        for cid in ("c01", "c02", "c03"):
            (self.root / f"{cid}.mp4").touch()
        self.manifest([{"id": "c03", "start": 4.25, "end": 6},
                       {"id": "c02", "start": 2.5, "end": 4.25},
                       {"id": "c01", "start": 0.2, "end": 2.2}])
        duration, spans = speech.timeline(self.root)
        self.assertEqual([f.name for _, _, f in spans], ["c01.mp4", "c02.mp4", "c03.mp4"])
        with patch.object(speech, "decode", side_effect=[b"ab", None, b"cd"]):
            pcm = speech.join_audio(duration, spans)
        self.assertEqual(len(pcm), 6000 * 32)
        self.assertEqual(pcm[200*32:200*32+2], b"ab")
        self.assertEqual(pcm[4250*32:4250*32+2], b"cd")
        self.assertEqual(pcm.count(0), len(pcm) - 4)

    def test_timeline_rejects_unknown_paths_overlaps_duplicates_and_oversized_video(self):
        for cid in ("c01", "c02"):
            (self.root / f"{cid}.mp4").touch()
        first = {"id": "c01", "start": 0, "end": 2}
        for clips, duration in (([first, first], 6),
                                ([first, dict(first, id="c02")], 6),
                                ([dict(first, id="../c01")], 6),
                                ([dict(first, start=-1)], 6),
                                ([dict(first, end=7)], 6),
                                ([dict(first, end=181)], 181),
                                ([dict(first, end=160), dict(first, id="c02", start=160, end=320)], 7200),
                                ([first], 7201)):
            with self.subTest(clips=clips, duration=duration), self.assertRaises(ValueError):
                self.manifest(clips, duration)
                speech.timeline(self.root)

    def test_grouping_preserves_cross_clip_speech_and_absolute_milliseconds(self):
        words = [{"start": 4.51, "end": 4.98, "word": "добрый"},
                 {"start": 5, "end": 5.3, "word": "день"},
                 {"start": 5.8, "end": 6.41, "word": "привет"}]
        self.assertEqual(speech.captions(words, 6000),
                         [{"startMs": 4510, "endMs": 5300, "text": "добрый день"},
                          {"startMs": 5800, "endMs": 6000, "text": "привет"}])

    def test_sparse_transcription_bounds_work_and_keeps_absolute_clock(self):
        clips = [{"id": "c01", "start": 2.75, "end": 4.25},
                 {"id": "c02", "start": 450, "end": 453},
                 {"id": "c03", "start": 7198.25, "end": 7200}]
        for clip in clips:
            (self.root / (clip["id"]+".mp4")).touch()
        self.manifest(clips, 7200)
        with patch.object(speech, "check_model", return_value=True), \
             patch.object(speech, "join_audio", side_effect=AssertionError("dense timeline")), \
             patch.object(speech, "decode", side_effect=[b"ab", None, b"cd"]), \
             patch.object(speech, "load_model", return_value=object()) as model, \
             patch.object(speech, "recognize", return_value=[{"start": .25, "end": 2, "word": "слово"}]) as recog:
            result = speech.transcribe(self.root)
        self.assertEqual(result["cues"], [
            {"startMs": 3000, "endMs": 4250, "text": "слово"},
            {"startMs": 7198500, "endMs": 7200000, "text": "слово"}])
        self.assertEqual(recog.call_count, 2)
        model.assert_called_once()
        with patch.object(speech, "decode", return_value=None):
            self.assertIn("нет звуковой", speech.sparse_captions(speech.timeline(self.root)[1], self.root)[1])

    def test_output_limits_and_unknown_words(self):
        words = [{"start": i / 10, "end": (i + 1) / 10, "word": "я" * 70} for i in range(600)]
        result = speech.captions(words, 180000)
        self.assertEqual(len(result), 500)
        self.assertTrue(all(len(c["text"]) <= 300 for c in result))
        self.assertEqual(speech.captions(
            [dict(words[0], word=s) for s in ["[unk]", "<unk>", "", "а" * 301]], 6000), [])

    def test_music_artifact_alone_is_not_a_transcript(self):
        with patch.object(speech, "check_model", return_value=True), \
             patch.object(speech, "timeline", return_value=(10000, [])), \
             patch.object(speech, "join_audio", return_value=b"AB"), \
             patch.object(speech, "recognize", return_value=[{"start": 8.16, "end": 9.66, "word": "и"}]):
            result = speech.transcribe(self.root)
        self.assertEqual(result["cues"], [])
        self.assertIn("SRT", result["warning"])

    def test_real_ffmpeg_silence_and_missing_track(self):
        self.manifest([{"id": "c01", "start": 0, "end": 1}], duration=1)
        with patch.object(speech, "check_model", return_value=True), patch.object(speech, "recognize") as model:
            for audio, expected in [([], "нет звуковой"), (["-f", "lavfi", "-i", "anullsrc=d=1"], "тишина")]:
                subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi",
                                "-i", "color=size=64x64:r=24:d=1", *audio, "-c:v", "libx264",
                                "-threads", "1", "-c:a", "aac", str(self.root / "c01.mp4")], check=True)
                result = speech.transcribe(self.root)
                self.assertEqual(result["cues"], [])
                self.assertIn(expected, result["warning"])
            model.assert_not_called()


@unittest.skipUnless(os.environ.get("CINATRA_SPEECH_FIXTURE"), "Supply a local Russian speech fixture")
class LocalRecognitionTest(unittest.TestCase):
    def test_real_model_has_no_network_or_writable_home_dependency(self):
        fixture = Path(os.environ["CINATRA_SPEECH_FIXTURE"])
        with patch.dict(os.environ, {"HOME": "/nonexistent"}), \
             patch("socket.socket.connect", side_effect=AssertionError("network call")) as network:
            result = speech.transcribe(fixture)
        network.assert_not_called()
        self.assertEqual(result["warning"], "")
        self.assertTrue(result["cues"])
        self.assertTrue(all(0 <= cue["startMs"] < cue["endMs"] for cue in result["cues"]))


if __name__ == "__main__":
    unittest.main()
