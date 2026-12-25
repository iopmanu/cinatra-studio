"""The offline dictionary is immutable, independent of uploads and reproducible."""

import base64
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import public_search as public


class DictionaryTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.dest = self.root / "index"
        self.library = self.root / "library"
        (self.library / "official").mkdir(parents=True)
        self.rows = [
            {"videoId": "id1", "movieId": "1", "title": "Studio sky"},
            {"videoId": "id2", "movieId": "2", "title": "Studio waves"},
            {"videoId": "id3", "movieId": "2", "title": "Studio blank"},
        ]
        values = [
            self.rows,
            {"1": "Небо", "2": "Море"},
            {"id1": "Облака"},
            {"entries": {"id1": [120, "Clouds"], "id2": [90, "Surf"], "id3": [70, ""]}},
            {"id1": ["Clouds", "Surf"], "id2": ["Surf", "Clouds"], "id3": ["", ""]},
        ]
        for name, value in zip(public.INPUTS, values, strict=True):
            (self.library / name).write_text(json.dumps(value))

    def test_lexical_is_network_free_and_agrees_with_node(self):
        info = public.build(self.library, self.dest, None)
        self.assertEqual((info["size"], info["vectors"], info["width"]), (3, 0, 0))
        self.assertEqual(public.seal(self.dest), (self.dest / "sha256").read_text())
        with self.assertRaises(FileExistsError):
            public.build(self.library, self.dest, None)
        try:
            rev = subprocess.check_output(
                [
                    "node",
                    "--input-type=module",
                    "-e",
                    'import {directoryRevision} from "./public-search.mjs";console.log(directoryRevision(process.argv[1]))',
                    str(self.library),
                ],
                cwd=Path(__file__).parent,
                text=True,
            )
        except FileNotFoundError:
            self.skipTest("Node unavailable")
        self.assertEqual(info["revision"], rev.strip())
        (self.library / public.INPUTS[2]).write_text("{}")
        self.assertNotEqual(info["revision"], public.source(self.library)[0])

    def test_duplicate_ids_and_invalid_embeddings(self):
        (self.library / public.INPUTS[0]).write_text(json.dumps(self.rows + self.rows))
        with self.assertRaises(ValueError):
            public.build(self.library, self.dest, None)
        self.assertFalse(self.dest.exists())
        for v in [np.ones(512), np.ones(896) * np.nan, np.zeros(896)]:
            with self.assertRaises(ValueError):
                public.project(v, np.zeros_like(v))

    def test_vectors_use_only_english_labels_and_absent_values_remain_missing(self):
        rng = np.random.default_rng(77)
        cache = {s: rng.normal(size=public.WIDTH) for s in ["Clouds", "Surf"]}
        encoder = SimpleNamespace(raw=cache.__getitem__)
        info = public.build(self.library, self.dest, encoder)
        self.assertEqual(info["vectors"], 2)
        rows = json.loads((self.dest / "entries.json").read_bytes())["rows"]
        self.assertEqual(rows[0]["fields"]["label"], "Облака")
        self.assertNotIn("vector", rows[-1])
        self.assertEqual(info["references"], 2)
        self.assertEqual(info["indexedReferences"], 2)
        self.assertNotIn("related", rows[-1])
        self.assertNotEqual(rows[0]["related"], rows[0]["vector"])
        self.assertEqual(len(base64.b64decode(rows[0]["related"])), public.WIDTH)
        raw = np.frombuffer(base64.b64decode(rows[0]["vector"]), dtype=np.int8)
        self.assertEqual(len(raw), 896)
        self.assertAlmostEqual(np.linalg.norm(raw[:512]) / np.linalg.norm(raw[512:]), 1, places=2)
        (self.dest / "entries.json").write_text("[]")
        with patch.object(public, "encoders") as boot, self.assertRaises(ValueError):
            public.serve(self.dest)
        boot.assert_not_called()

    def test_candidate_rows_preserve_coordinates_and_never_truncate(self):
        def row(i, *values):
            vector = base64.b64encode(np.array(values, np.int8).tobytes()).decode()
            return {"id": str(i), "related": vector}

        rows = [row(1, 0, 5), {"id": "2"}, row(3, 0, 4), row(4, 1, 0), row(5, -1, 0)]
        table = public.candidate_table(rows, 2)
        self.assertEqual(table, {"floor": 0.3, "rows": {"1": [0, 2], "3": [0, 2], "4": [3], "5": [4]}})
        self.assertEqual(public.candidate_table(rows, 2, per_row=1)["rows"], {"4": [3], "5": [4]})
        self.assertEqual(public.candidate_table(rows, 2, budget=3)["rows"], {"1": [0, 2], "4": [3]})
        self.assertIsNone(public.candidate_table(rows, 2, budget=0))
        self.assertIsNone(public.candidate_table([{"id": "x"}], 0))
        with self.assertRaises(ValueError):
            public.candidate_table([row(1, 0, 0)], 2)
        with self.assertRaises(ValueError):
            public.candidate_table(rows, 3)

    def test_join_includes_every_exact_match_across_blocks(self):
        values = np.random.default_rng(22).integers(-127, 128, (400, 32), dtype=np.int8)
        rows = [{"id": str(i), "related": base64.b64encode(x).decode()} for i, x in enumerate(values)]
        table = public.candidate_table(rows, 32)
        x = values.astype(float)
        norms = np.linalg.norm(x, axis=1)
        exact = (x @ x.T) / np.outer(norms, norms)
        for i, value in enumerate(exact):
            candidates = table["rows"][str(i)]
            self.assertTrue(set(np.flatnonzero(value >= table["floor"])).issubset(candidates))
            self.assertTrue(np.all(value[candidates] >= table["floor"] - 0.001))

    def test_size_limit_drops_optional_join_before_failing(self):
        query, manifest = {"x": "я"}, {"rows": [], "neighbors": {"rows": {"abc": [1, 2, 3]}}}
        with patch.object(public, "MAX_INDEX_BYTES", 24):
            output = public.encode_index(manifest, query)
            self.assertEqual(json.loads(output["entries.json"]), {"rows": []})
            self.assertNotIn("neighbors", manifest)
        with (
            patch.object(public, "MAX_INDEX_BYTES", 1),
            self.assertRaisesRegex(ValueError, "serving size"),
        ):
            public.encode_index(manifest, query)

    def test_contexts_are_bound_to_the_complete_catalog(self):
        path = self.library / public.INPUTS[-1]
        original = json.loads(path.read_bytes())
        rev = public.source(self.library)[0]
        for values in (
            {},
            dict(original, id1=["x"]),
            dict(original, id4=["", ""]),
            dict(original, id1=["x", None]),
            dict(original, id1=["x" * 513, ""]),
            dict(original, id1=["", " "]),
        ):
            path.write_text(json.dumps(values))
            with self.assertRaisesRegex(ValueError, "contexts"):
                public.source(self.library)
        path.write_text(json.dumps(dict(original, id1=["Else", ""])))
        self.assertNotEqual(rev, public.source(self.library)[0])

    @unittest.skipUnless(os.getenv("RUN_DOCUMENT_TEST") == "1", "Needs pinned CLIP and E5 files")
    def test_local_pinned_projection(self):
        model = public.encoders()
        public.build(self.library, self.dest, model)
        center = np.array(json.loads((self.dest / "centers.json").read_bytes())["center"], np.float32)
        self.assertEqual(len(base64.b64decode(public.project(model.raw("небо"), center))), 896)
        self.assertRaises(ValueError, model.raw, " ")
