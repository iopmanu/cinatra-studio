import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from evaluation.pairs import pair, sample


class PairSelectionTests(unittest.TestCase):
    def test_strictly_prior_non_playable_history(self):
        rows = [(i, str(i), 4.0) for i in range(1, 30)]
        rows += [(30, "a", 4.0), (32, "b", 3.0), (8, "c", 3.5),
                 (30, "same", 1.0), (31, "after", 2.0)]
        result = pair(rows, {"a", "b", "c"})
        self.assertEqual([str(i) for i in range(10, 30)], [v["id"] for v in result["votes"]])
        self.assertEqual(("a", "b"), (result["preferred"], result["other"]))
        self.assertIsNone(pair(rows, {"a", "c"}))

    def test_evaluation_viewers_are_disjoint_and_odd(self):
        with TemporaryDirectory() as root:
            archive = Path(root) / "test.zip"
            with ZipFile(archive, "w") as z:
                lines = ["userId,movieId,rating,timestamp"]
                for uid in range(1, 1001):
                    lines.extend(f"{uid},{uid * 10 + i},5,{i}" for i in range(5))
                    lines.extend([f"{uid},a,4,10", f"{uid},b,2,11"])
                z.writestr("ml-25m/ratings.csv", "\n".join(lines))
            groups = []
            for split in ("tuning", "validation", "test", "development"):
                result = sample(archive, {"a", "b"}, 200, split)
                self.assertNotIn("_odd", json.dumps(result))
                groups.append({int(c["votes"][0]["id"]) // 10 for c in result["cases"]})
            self.assertEqual(1000, sum(map(len, groups)))
            self.assertEqual(1000, len(set.union(*groups)))
            self.assertTrue(groups[2] and all(i % 2 == 1 for i in groups[2]))
