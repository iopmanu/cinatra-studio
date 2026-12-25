"""Bounded long-film analysis. No model files or media downloads."""
import math
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

import analyze as worker


class HighlightTests(unittest.TestCase):
    def test_windows_stratify_and_bound_work_for_the_full_duration_range(self):
        for duration in (180.001, 181, 240.41, 590, 601, 720, 721, 3599.99, 7200):
            with self.subTest(duration=duration):
                energy = np.ones(math.ceil(duration), np.float32)
                windows = list(worker.highlight_windows(duration, energy))
                self.assertTrue(12 <= len(windows) <= 24)
                self.assertLessEqual(sum(n for _, n in windows), 432)
                self.assertTrue(all(0 <= t < t+n <= duration and 5 <= n <= 18 for t,n in windows))
                self.assertTrue(all(a+n <= b for (a,n),(b,_) in zip(windows, windows[1:])))
                self.assertEqual({int((t+n/2)*3/duration) for t,n in windows}, {0,1,2})

    def test_scout_handles_partial_batches_and_trailing_missing_frames(self):
        rng = np.random.default_rng(4)
        frames = np.zeros((257, 46, 80), np.uint8)
        frames[125:131] = rng.integers(0, 255, (6,46,80))
        with patch.object(worker.subprocess, "run", return_value=SimpleNamespace(stdout=frames.tobytes())) as run:
            signal = worker.scout(Path("test.mp4"), 615.32)
        self.assertEqual(len(signal), 616)
        self.assertIn("nokey", run.call_args.args[0])
        np.testing.assert_array_equal(np.flatnonzero(signal), np.arange(125,131))

    def test_favors_sustained_detail_and_bounds_the_local_cut(self):
        energy = np.zeros(7200, np.float32)
        energy[39] = 1
        energy[256:268] = .8
        start, length = next(worker.highlight_windows(7200, energy))
        self.assertLessEqual(start, 256)
        self.assertGreaterEqual(start+length, 268)
        frames = np.zeros((18*worker.FPS, 60, 60, 3), dtype=np.uint8)
        rng = np.random.default_rng(23)
        frames[10:26] = rng.integers(0,255,frames[10:26].shape,dtype=np.uint8)
        a, b = worker.highlight(frames, 18, None)
        self.assertTrue(4 <= a <= 6 and 12 <= b <= 14)
        self.assertTrue(5 <= b-a <= 12)

    def test_offsets_apply_to_absolute_video_times_only(self):
        frames = np.arange(36)
        with patch.object(worker, "decode", return_value=(frames, None)) as decode, \
             patch.object(worker, "highlight", return_value=(1.5, 8)):
            only, = worker.regions_for(Path("movie"), 7200, False, (80,46), [(7182,18)])
        decode.assert_called_once_with(Path("movie"), 18, False, (80,46), 7182)
        self.assertEqual(only[:2], (7183.5, 7190))
        np.testing.assert_array_equal(only[2], frames[3:16])
        self.assertEqual(only[-2:], (1.5, 8))
        with self.assertRaises(ValueError):
            worker.decode(Path("movie"), 7200, False, (80,46))

    def test_filter_removes_text_blank_and_near_duplicates_with_an_explicit_fallback(self):
        prompts = np.eye(len(worker.TITLE_CUES), dtype=np.float32)
        def clip(index, second):
            vector = prompts[index].tolist()
            return {"start":second, "end":second+5, "features":{"textureCoverage":1, "label":"А"},
                    "quality":.5, "reason":"Candidate", "imageEmbedding":vector, "videoEmbedding":vector}
        clips = [clip(i, n*100) for n,i in enumerate((0,5,6,6,7,9))]
        clips[5]["features"]["textureCoverage"] = .1
        self.assertEqual(worker.select_highlights(clips, 600, prompts),
                         ([1,2,4], {"duplicate":1, "blank":1, "credits":1, "review":0}))
        still = [clip(4, i*30) for i in range(6)]
        keep, stats = worker.select_highlights(still, 200, prompts)
        self.assertEqual(keep, [0,1,2])
        self.assertEqual(stats["review"], 2)
        self.assertIn("проверьте", still[2]["reason"])


if __name__ == "__main__":
    unittest.main()
