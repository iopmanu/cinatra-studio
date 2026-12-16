"""Deterministic local media tests. RUN_CLIP_TEST=1 also loads the real models."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

import analyze as worker


class SceneTests(unittest.TestCase):
    def test_shift_to_visual_cut(self):
        frames = np.zeros((30, 32, 32, 3), np.uint8)
        frames[9:] = 255  # A single jump at t=4.5, near the regular boundary t=5.
        self.assertEqual(worker.segments(frames, 15), [(0, 4.5), (4.5, 10), (10, 15)])

    def test_grid_is_contiguous(self):
        for seconds in (6, 15, 30, 60, 90, 180):
            frames = np.zeros((2 * seconds, 32, 32, 3), np.uint8)
            regions = worker.segments(frames, seconds)
            self.assertTrue(3 <= len(regions) <= 12)
            self.assertEqual((regions[0][0], regions[-1][1]), (0, seconds))
            self.assertTrue(all(a < b for a, b in regions))
            self.assertTrue(all(x[1] == y[0] for x, y in zip(regions, regions[1:])))

    def test_absent_audio_and_silence_are_different(self):
        pixels = np.zeros((3, 24, 24, 3), np.uint8)
        _, missing = worker.frame_features(pixels, None, 0, 1)
        _, silent = worker.frame_features(pixels, np.zeros(8000), 0, 1)
        self.assertIsNone(missing["audioDb"])
        self.assertFalse(missing["hasAudio"])
        self.assertTrue(silent["hasAudio"])
        self.assertEqual(silent["audioDb"], -100)



class TopicTests(unittest.TestCase):
    def topic(self, coarse, detail, center=None, contrast=.2):
        base = np.zeros((len(worker.LABELS), 2))
        scenes = np.zeros((len(worker.SCENES), 2))
        for key, value in coarse.items():
            base[list(worker.LABELS).index(key), 0] = value
        for key, value in detail.items():
            scenes[list(worker.SCENES).index(key), 0] = value
        if center:
            scenes[list(worker.SCENES).index(center), 1] = .3
        return worker.topic(np.array([1., 0.]), np.array([0., 1.]), base, scenes, contrast)

    def test_visual_subject_instead_of_medium(self):
        label, _, _, policy = self.topic({"Анимация": .31}, {"Кошка": .28})
        self.assertEqual((label, policy), ("Кошка", "scene"))

    def test_concrete_base_survives_near_tie(self):
        label, _, _, policy = self.topic({"Море": .29}, {"Море": .291})
        self.assertEqual((label, policy), ("Море", "base"))

    def test_decline_weak_flat_or_conflicting_signals(self):
        self.assertEqual(self.topic({}, {"Кошка": .18})[-1], "uncertain")
        self.assertEqual(self.topic({}, {"Кошка": .31}, contrast=0)[-1], "contrast")
        self.assertEqual(self.topic({}, {"Поезд": .3, "Кошка": .299}, "Дождь")[-1], "uncertain")
        self.assertEqual(self.topic({}, {"Поезд": .3, "Кошка": .299}, "Поезд")[-1], "scene")

    def test_related_objects_back_off_to_family(self):
        label, _, _, policy = self.topic({"Транспорт": .26}, {"Поезд": .3, "Автомобили": .299})
        self.assertEqual((label, policy), ("Транспорт", "family"))


class TopicCacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.enterContext(patch.object(worker, "MODELS", self.root))
        # No tokenizer or ONNX installation required for the synthetic matrix tests.
        self.enterContext(patch.object(worker, "version", return_value="test"))
        self.path = self.root / worker.TOPIC_CACHE
        self.calls = []

    def encoder(self, prompts):
        self.calls.append(prompts)
        start = len(self.calls) * 100
        rows = np.arange(len(prompts) * 512, dtype=np.float32).reshape(-1, 512)
        return worker.unit(rows + start)

    def test_identical_vectors_and_no_text_calls_on_hit(self):
        self.assertIsNone(worker.cached_topics())
        self.assertFalse(self.path.exists())
        expected = worker.topic_vectors(self.encoder)
        self.assertEqual([len(batch) for batch in self.calls], [23, 54, 54, 54, 54])
        self.calls.clear()
        worker.prepare_topic_cache(self.encoder)
        self.assertEqual(len(self.calls), 5)
        self.calls.clear()
        self.path.chmod(0o444)
        actual = worker.cached_topics() or worker.topic_vectors(self.encoder)
        self.assertEqual(self.calls, [])
        for new, old in zip(actual, expected):
            self.assertFalse(new.flags.writeable)
            np.testing.assert_array_equal(new, old)

    def test_invalidates_model_tokenizer_prompts_order_and_runtime(self):
        worker.prepare_topic_cache(self.encoder)
        previous = self.path.read_bytes()
        for name, value in [
            ("REV", "another-model"),
            ("WEIGHTS", {**worker.WEIGHTS, "tokenizer.json": "updated"}),
            ("LABELS", dict(reversed(worker.LABELS.items()))),
            ("SCENES", {**worker.SCENES, "Лес": "a forest in a fog"}),
            ("STYLES", (*worker.STYLES[:-1], "a different image of {}")),
            ("TOPIC_REVISION", worker.TOPIC_REVISION + 1),
            ("version", lambda name: "other"),
        ]:
            with self.subTest(name=name), patch.object(worker, name, value):
                self.assertIsNone(worker.cached_topics())
                self.assertEqual(self.path.read_bytes(), previous)

    def test_corrupt_cache_falls_back_without_rewriting(self):
        worker.prepare_topic_cache(self.encoder)
        original = self.path.read_bytes()
        invalid = np.full((len(worker.LABELS)+len(worker.SCENES), 512), np.nan, dtype="<f4").tobytes()
        for payload in [b"", original[:-1], original + b"extra",
                        original[:-1] + bytes([original[-1] ^ 1]), worker.topic_digest(invalid) + invalid]:
            self.path.write_bytes(payload)
            self.calls.clear()
            base, scenes = worker.cached_topics() or worker.topic_vectors(self.encoder)
            self.assertEqual((len(base), len(scenes), len(self.calls)), (23, 54, 5))
            self.assertEqual(self.path.read_bytes(), payload)

    def test_preparation_cannot_replace_a_good_cache_with_malformed_vectors(self):
        worker.prepare_topic_cache(self.encoder)
        previous = self.path.read_bytes()
        with self.assertRaises(ValueError):
            worker.prepare_topic_cache(lambda prompts: np.ones((len(prompts), 3), dtype=np.float32))
        self.assertEqual(self.path.read_bytes(), previous)


class MediaTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def generate(self, size="640x360", seconds=8):
        destination = self.root / "recording.bin"  # Web gateway assigns its own name.
        worker.run("ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=white:size={size}:r=24:d={seconds}",
                   "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=16000:duration={seconds}",
                   "-codec:v", "libx264", "-threads", "1", "-codec:a", "aac", "-shortest",
                   "-f", "mp4", "-y", str(destination))
        return destination

    def test_regression_no_black_padding(self):
        for size in ("640x360", "360x640"):
            video = self.generate(size=size)
            frames, audio = worker.decode(video, *worker.probe(video))
            quality, features = worker.frame_features(frames, audio, 0, 8)
            self.assertGreater(features["brightness"], .98)
            self.assertLess(features["contrast"], .01)
            self.assertLess(quality, .02)
            self.assertAlmostEqual(features["audioDb"], -21, delta=1)

    def test_too_short(self):
        with self.assertRaises(ValueError):
            worker.probe(self.generate(seconds=2))

    def test_corrupt_container(self):
        path = self.root / "broken.mp4"
        path.write_bytes(b"Not a video")
        with self.assertRaises(subprocess.CalledProcessError):
            worker.probe(path)

    @unittest.skipUnless(os.environ.get("RUN_CLIP_TEST") == "1", "Set RUN_CLIP_TEST=1 for inference")
    def test_real_prompt_vectors_match_before_rounding(self):
        worker.models()
        _, text = worker.clip_model()
        with patch.object(worker, "MODELS", self.root):
            worker.prepare_topic_cache(text)
            cached = worker.cached_topics()
        for entry, fresh in zip(cached, worker.topic_vectors(text)):
            np.testing.assert_array_equal(entry, fresh)

    @unittest.skipUnless(os.environ.get("RUN_CLIP_TEST") == "1", "Set RUN_CLIP_TEST=1 for inference")
    def test_end_to_end(self):
        out = self.root / "result"
        worker.run(sys.executable, worker.__file__, str(self.generate()), str(out),
                   "--title", "Тест", "--description", "White frame")
        data = json.loads((out / "analysis.json").read_text(encoding="utf-8"))
        self.assertEqual(len(data["clips"]), 3)
        for clip in data["clips"]:
            self.assertTrue(0 <= clip["appeal"] <= 1)
            self.assertEqual(clip["features"]["labelPolicy"], "contrast")
            for key in ("videoEmbedding", "imageEmbedding", "textEmbedding"):
                self.assertEqual(len(clip[key]), 512)
                self.assertAlmostEqual(np.linalg.norm(clip[key]), 1, delta=.00001)
            for ext in (".mp4", ".jpg"):
                self.assertGreater((out / (clip["id"] + ext)).stat().st_size, 100)
            streams = worker.run("ffprobe", "-v", "error", "-show_entries",
                                 "stream=codec_name", "-of", "csv=p=0", str(out / (clip["id"] + ".mp4")))
            self.assertIn(b"h264", streams)
            self.assertIn(b"aac", streams)


if __name__ == "__main__":
    unittest.main()
