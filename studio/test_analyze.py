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


def previous_segments(frames, duration):
    """Fixed comparison with analyze.py in 22abde883195, at the same clip budget."""
    pixels = frames[:, ::5, ::5, :].astype(np.float32) / 255
    diffs = np.abs(np.diff(pixels, axis=0)).mean(axis=(1, 2, 3))
    count = min(12, max(3, round(duration / 5)))
    step = duration / count
    threshold = max(0.045, float(np.median(diffs)) * 2.5)
    edges = [0.0]
    for i in range(1, count):
        target = i * step
        indices = np.where(np.abs((np.arange(len(diffs)) + 1) / 2 - target) <= step * .25)[0]
        if len(indices):
            best = indices[np.argmax(diffs[indices])]
            if diffs[best] >= threshold:
                target = (best + 1) / 2
        edges.append(round(target, 3))
    edges.append(round(duration, 3))
    return list(zip(edges, edges[1:]))


def benchmark_frames(rng, shots, mode):
    # Establish the edit list before drawing any images. Each 30 s sample may
    # have fewer or more shots than the 6 available proposals. No audio cues.
    while True:
        cuts = np.sort(rng.choice(np.arange(1, 60), size=shots - 1, replace=False))
        bounds = np.r_[0, cuts, 60]
        if np.min(np.diff(bounds)) >= 4:
            break
    frames = np.empty((60, 32, 48, 3), np.uint8)
    for a, b in zip(bounds, bounds[1:]):
        blocks = rng.integers(16, 240, (4, 6, 3), np.uint8)
        pattern = blocks.repeat(8, axis=0).repeat(8, axis=1)
        for i in range(a, b):
            frames[i] = np.roll(pattern, 2 * (i - a) if mode == "pan" else 0, axis=1)
        if mode == "flash":
            frames[rng.integers(a + 1, b - 1)] = 255
    return frames, cuts / 2


def boundary_benchmark():
    rng = np.random.default_rng(4201)
    report = {}
    for mode in ("static", "pan", "flash"):
        hits = {"previous": 0, "current": 0}
        proposals = expected = 0
        for shots in (4, 5, 6, 7, 8):
            for _ in range(12):
                frames, cuts = benchmark_frames(rng, shots, mode)
                expected += len(cuts)
                proposals += 5
                for variant, generate in (("previous", previous_segments), ("current", worker.segments)):
                    regions = generate(frames, 30)
                    if len(regions) != 6:
                        raise AssertionError("changed clip budget")
                    # Interior edges only. Targets are at least 2 s apart.
                    available = set(cuts)
                    for _, edge in regions[:-1]:
                        match = next((t for t in available if abs(edge - t) <= .25), None)
                        if match is not None:
                            hits[variant] += 1
                            available.remove(match)
        report[mode] = {k: dict(hits=n, predicted=proposals, reference=expected,
                                f1=round(2 * n / (proposals + expected), 4)) for k, n in hits.items()}
    return report


class SceneTests(unittest.TestCase):
    def test_shift_to_visual_cut(self):
        frames = np.zeros((30, 32, 32, 3), np.uint8)
        frames[9:] = 255  # A single jump at t=4.5, near the regular boundary t=5.
        self.assertEqual(worker.segments(frames, 15), [(0, 4.5), (4.5, 10), (10, 15)])

    def test_grid_is_contiguous(self):
        for seconds in (6, 6.013, 15, 30, 59.786, 60, 90, 180):
            frames = np.zeros((round(2 * seconds), 32, 32, 3), np.uint8)
            regions = worker.segments(frames, seconds)
            self.assertEqual(regions, previous_segments(frames, seconds))
            self.assertEqual((regions[0][0], regions[-1][1]), (0, seconds))
            self.assertTrue(all(a < b for a, b in regions))
            self.assertTrue(all(x[1] == y[0] for x, y in zip(regions, regions[1:])))

    def test_flash_is_not_a_cut(self):
        frames = np.zeros((30, 32, 32, 3), np.uint8)
        frames[9] = 255
        self.assertFalse(worker.visual_cuts(frames))
        self.assertEqual(worker.segments(frames, 15), [(0, 5), (5, 10), (10, 15)])

    def test_local_contrast_recovers_quiet_cut_after_motion(self):
        frames = np.zeros((60, 32, 32, 3), np.uint8)
        frames[:40] = np.random.default_rng(81).integers(0, 256, frames[:40].shape, np.uint8)
        frames[50:] = 30
        self.assertIn(25., worker.visual_cuts(frames))

    def test_fallback_can_move_to_keep_a_short_intro(self):
        frames = np.zeros((30, 32, 32, 3), np.uint8)
        frames[4:] = 255
        self.assertEqual(worker.segments(frames, 15), [(0, 2), (2, 8.75), (8.75, 15)])

    def test_joint_choice_avoids_two_adjacent_cuts(self):
        frames = np.zeros((30, 32, 32, 3), np.uint8)
        frames[7:13] = 70
        frames[13:15] = 255
        frames[15:] = 10
        starts = worker.segments(frames, 15)
        self.assertEqual(starts, [(0, 3.5), (3.5, 7.5), (7.5, 15)])

    def test_pause_requires_sustained_activity_on_both_sides(self):
        frames = np.zeros((30, 32, 32, 3), np.uint8)
        grid = worker.segments(frames, 15)
        rate = worker.AUDIO_RATE
        levels = np.zeros(15 * rate, np.float32)
        self.assertEqual(worker.segments(frames, 15, levels), grid)
        levels[:6 * rate] = .1
        self.assertEqual(worker.segments(frames, 15, levels), grid)
        levels[round(6.4 * rate):] = .1
        levels[10 * rate:round(10.04 * rate)] = 0
        self.assertEqual(worker.pause_centers(levels), [6.2])
        self.assertEqual(worker.segments(frames, 15, levels), [(0, 6.2), (6.2, 10), (10, 15)])

    def test_duration_bounds_with_frequent_changes(self):
        rng = np.random.default_rng(99)
        for duration in (6., 6.253, 10.83, 21., 58.01, 180.):
            frames = rng.integers(0, 255, (round(2 * duration), 1, 1, 3), np.uint8)
            regions = worker.segments(frames, duration)
            step = duration / len(regions)
            self.assertEqual((regions[0][0], regions[-1][1]), (0, duration))
            self.assertTrue(all(max(1.5, step / 3) <= b - a <= 1.5 * step for a, b in regions))
            self.assertTrue(all(x[1] == y[0] for x, y in zip(regions, regions[1:])))

    def test_blank_frames_do_not_imply_exposure_or_sustained_motion(self):
        frames = np.zeros((10, 30, 30, 3), np.uint8)
        frames[1::2] = 255
        quality, features = worker.frame_features(frames, None, 0, 5)
        self.assertEqual(quality, 0)
        self.assertEqual(features["motion"], 1)
        self.assertEqual(features["sustainedMotion"], 0)
        self.assertEqual(features["textureCoverage"], 0)

    def test_motion_spike_and_orientation(self):
        frames = np.zeros((10, 30, 30, 3), np.uint8)
        frames[:, ::2] = 255
        frames[5:] = 255 - frames[5:]
        quality, spike = worker.frame_features(frames, None, 0, 5)
        rotated, _ = worker.frame_features(frames.swapaxes(1, 2), None, 0, 5)
        self.assertAlmostEqual(quality, rotated)
        self.assertGreater(quality, .95)
        self.assertGreater(spike["motion"], .09)
        self.assertAlmostEqual(spike["sustainedMotion"], 1 / 9, places=5)
        frames[5:] = frames[:5]
        frames[1::2] = 255 - frames[1::2]
        _, sustained = worker.frame_features(frames, None, 0, 5)
        self.assertEqual(sustained["sustainedMotion"], 1)

    def test_absent_audio_and_silence_are_different(self):
        pixels = np.zeros((3, 24, 24, 3), np.uint8)
        _, missing = worker.frame_features(pixels, None, 0, 1)
        _, silent = worker.frame_features(pixels, np.zeros(8000), 0, 1)
        self.assertIsNone(missing["audioDb"])
        self.assertFalse(missing["hasAudio"])
        self.assertTrue(silent["hasAudio"])
        self.assertEqual(silent["audioDb"], -100)

    def test_boundary_benchmark(self):
        for mode, scores in boundary_benchmark().items():
            with self.subTest(mode=mode):
                self.assertGreater(scores["current"]["f1"], scores["previous"]["f1"])



class TopicTests(unittest.TestCase):
    def test_support_uses_correct_bank_and_reduces_unstable_label_weight(self):
        vectors = np.array([[1., 0.], [0., 1.], [1., 0.]])
        base = np.zeros((len(worker.LABELS), 2))
        scenes = np.zeros((len(worker.SCENES), 2))
        base[list(worker.LABELS).index("Море")] = [0., 1.]
        scenes[list(worker.SCENES).index("Море")] = [1., 0.]
        self.assertAlmostEqual(worker.topic_support(vectors, "Море", "scene", base, scenes), 2 / 3)
        self.assertAlmostEqual(worker.topic_support(vectors, "Море", "base", base, scenes), 1 / 3)
        self.assertEqual(worker.topic_support(vectors, "?", "uncertain", base, scenes), 0)
        scenes[list(worker.SCENES).index("Море")] = [.26, .3]
        scenes[list(worker.SCENES).index("Рынок")] = [.3, .301]
        self.assertAlmostEqual(worker.topic_support(vectors, "Море", "scene", base, scenes), 1 / 3)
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
            self.assertNotIn("appeal", clip)
            self.assertTrue(0 <= clip["features"]["topicSupport"] <= 1)
            self.assertEqual(clip["features"]["labelPolicy"], "contrast")
            self.assertEqual(clip["features"]["topicSupport"], 0)
            self.assertEqual(clip["features"]["sustainedMotion"], 0)
            self.assertEqual(clip["features"]["textureCoverage"], 0)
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
