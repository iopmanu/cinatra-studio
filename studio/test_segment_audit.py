"""Metric invariants, independent of local media or CLIP weights."""
import unittest

import segment_holdout
import segment_topics
from scene_audit import matched


class BoundaryTests(unittest.TestCase):
    def test_matching_is_one_to_one_inclusive_and_order_independent(self):
        self.assertEqual(matched([2, 1.125, 1], [1, 2.25]), 2)
        self.assertEqual(matched([2], [2.251]), 0)
        self.assertEqual(matched([2], []), 0)

    def test_f1_pools_counts_before_division(self):
        windows = [dict(proposed=11, detector=1, before=0, after=1),
                   dict(proposed=11, detector=7, before=3, after=5)]
        totals = segment_holdout.summary([dict(windows=windows)])
        self.assertEqual((totals["f1_before"], totals["f1_after"]), (.2, .4))


class TopicTests(unittest.TestCase):
    def setUp(self):
        self.refs = [dict(start=0, end=1000, tags={"а"}, id="c01"),
                     dict(start=1000, end=3000, tags={"б"}, id="c02")]
        self.clips = [dict(start=0, end=2, features=dict(label="А", labelPolicy="base"), id="c01"),
                      dict(start=2, end=3, features=dict(label="Б", labelPolicy="scene"), id="c02")]

    def test_frozen_intervals(self):
        data = segment_topics.references(segment_topics.DEFAULT_LABELS)
        self.assertEqual(sum(len(rows) for rows in data.values()), 40)
        self.assertEqual(sum(rows[-1]["end"] for rows in data.values()), 200000)

    def test_equal_overlap_prefers_first_but_coverage_uses_both(self):
        scored = segment_topics.score(self.clips, self.refs)
        self.assertEqual(scored[0]["reference"], "c01")
        self.assertEqual(segment_topics.summary(scored),
                         dict(clips=2, duration_ms=3000, literal=2, matched_ms=2000, abstained=0))

    def test_no_partial_match_or_abstention_credit(self):
        self.clips[0]["features"]["label"] = "А Б"
        self.clips[1]["features"]["labelPolicy"] = "uncertain"
        totals = segment_topics.summary(segment_topics.score(self.clips, self.refs))
        self.assertEqual((totals["literal"], totals["matched_ms"], totals["abstained"]), (0, 0, 1))

    def test_invalid_duration_and_clip_budget(self):
        with self.assertRaises(ValueError):
            segment_topics.score(self.clips[:1], self.refs)
        self.clips[1]["start"] = 2.2
        with self.assertRaises(ValueError):
            segment_topics.score(self.clips, self.refs)


if __name__ == "__main__":
    unittest.main()
