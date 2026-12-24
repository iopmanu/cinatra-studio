"""Pure checks and optional local, pinned multilingual encoder integration."""
import base64
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest

import numpy as np

import semantic as s


class QueryTests(unittest.TestCase):
    def test_projection_and_validation(self):
        def data(weights):
            header = json.dumps({"linear.weight":weights}).encode()
            return len(header).to_bytes(8,"little")+header+bytes(512*768*4)

        spec = {"shape":[512,768],"dtype":"F32","data_offsets":[0,512*768*4]}
        self.assertEqual(s.projection(data(spec)).shape, (512,768))
        for delta in [{"shape":[768,512]}, {"dtype":"I32"}, {"data_offsets":[4,512*768*4]}]:
            with self.assertRaises(ValueError):
                s.projection(data({**spec, **delta}))

    def test_packing_signed_and_javascript_rounding(self):
        v = np.zeros(512)
        v[:6] = [127,-127,-1.5,-.5,.5,1.5]
        raw = np.frombuffer(base64.b64decode(s.pack(v),validate=True), dtype=np.int8)
        self.assertEqual(len(raw),512)
        self.assertEqual(list(raw[:6]),[127,-127,-1,0,1,2])
        self.assertEqual(s.pack(v*2),s.pack(v))
        for bad in [v[1:],np.zeros_like(v),np.full_like(v,np.inf),np.full_like(v,np.nan)]:
            with self.assertRaises(ValueError):
                s.pack(bad)
        for bad in [np.zeros_like(v),np.full_like(v,np.nan)]:
            with self.assertRaises(ValueError):
                s.normalize(bad)

    def test_integrity_checked_before_inference(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            blob = folder/"file"
            data = b"some bytes"
            digest = hashlib.sha256(data).hexdigest()
            blob.write_bytes(data)
            s.verify(blob,len(data),digest)
            link = folder/"link"
            link.symlink_to(blob)
            for bad, length, expected in [(link,len(data),digest),(blob,len(data)+1,digest),(blob,len(data),'0'*64)]:
                with self.assertRaises(ValueError):
                    s.verify(bad,length,expected)
            with self.assertRaises(ValueError):
                s.models(folder)

    @unittest.skipUnless(os.environ.get("RUN_QUERY_TEST")=="1", "set RUN_QUERY_TEST=1 and CINATRA_QUERY_MODEL")
    def test_pinned_model_is_deterministic_and_cross_lingual(self):
        enc = s.Encoder(Path(os.environ["CINATRA_QUERY_MODEL"]))
        query = "поезд в горах"
        first = enc.encode(query)
        self.assertGreater(enc.raw(query) @ enc.raw("a train in the mountains"),
                           enc.raw(query) @ enc.raw("we are dancing"))
        self.assertEqual(enc.encode(query),first)
        self.assertEqual(len(base64.b64decode(first,validate=True)),512)
        for bad in [" ",None,"x"*513]:
            with self.assertRaises(ValueError):
                enc.encode(bad)


if __name__=="__main__":
    unittest.main()
