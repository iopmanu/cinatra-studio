import json
import tempfile
import unittest
from pathlib import Path

from evaluation.publisher_coverage import summary
from library.official.descriptions import caption


class DirectoryBuildTest(unittest.TestCase):
    def test_numbered_release_extracts_an_action_even_when_the_sequel_name_differs(self):
        cases = [
            (
                "Star Trek 4: The Voyage Home (2/10) Movie CLIP - Saving the World (1986) HD",
                "Star Trek IV: The Voyage Home (1986)",
                "Saving the World",
            ),
            (
                "John Wick: Chapter 3 - Parabellum (2019) - He Shot My Dog Scene (3/12) | Movieclips",
                "John Wick 3 (2019)",
                "He Shot My Dog",
            ),
            (
                "Beverly Hills Cop 3 (2/9) Movie CLIP - Billy’s Green Lines (1994) HD",
                "Beverly Hills Cop III (1994)",
                "Billy's Green Lines",
            ),
            ("The Mask | Clip - Balloon Animals | 4K", "The Mask (1994)", "Balloon Animals"),
            ("A Title (1956) - A Title Scene (1/2) | Movieclips", "A Title (1956)", ""),
        ]
        for release, work, expected in cases:
            with self.subTest(release=release):
                self.assertEqual(caption(release, "Movieclips", work), expected)

    def test_publication_counts_and_rating_share_use_different_denominators(self):
        years = {10: 2019, 12: 2020, 18: 0, 20: 2021}
        counts = {10: 50, 12: 10, 18: 40, 20: 30}
        entries = [{"movieId": "10", "videoId": "old"}]
        entries += [{"movieId": "12", "videoId": str(i)} for i in range(3)]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "table.json"
            path.write_text(json.dumps(entries))
            report = summary(path, years, counts)
            self.assertEqual(report["all"]["movies"], 2)
            self.assertEqual(report["all"]["links"], 4)
            self.assertEqual(report["recent"]["movies"], 1)
            self.assertEqual(report["recent"]["atLeastThree"], 1)
            self.assertEqual(
                report["recent"]["top"]["100"],
                {"size": 2, "covered": 1, "atLeastThree": 1, "ratingsShare": 0.25},
            )
            with self.assertRaisesRegex(ValueError, "cover"):
                summary(path, {10: 2019}, counts)
            path.write_text(json.dumps(entries + entries))
            with self.assertRaisesRegex(ValueError, "distinct"):
                summary(path, years, counts)
