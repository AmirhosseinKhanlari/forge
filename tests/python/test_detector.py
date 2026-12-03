"""On-device failure detector: post-processing and status (the model itself is downloaded by the user)."""
import hashlib
import os
import sys
import tempfile
import unittest

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "python"))
from forge import detector  # noqa: E402
from forge.common import ForgeError  # noqa: E402


class DetectorTest(unittest.TestCase):
    def test_postprocess_thresholds_and_nms(self):
        boxes = np.zeros((1, 4, 1, 4), np.float32)
        boxes[0, 0, 0] = [0.10, 0.10, 0.30, 0.30]
        boxes[0, 1, 0] = [0.11, 0.11, 0.31, 0.31]  # overlaps the first: suppressed
        boxes[0, 2, 0] = [0.60, 0.60, 0.80, 0.90]
        boxes[0, 3, 0] = [0.40, 0.40, 0.50, 0.50]  # below the threshold
        confs = np.array([[[0.9], [0.8], [0.5], [0.1]]], np.float32)
        d = detector.postprocess(boxes, confs, conf_thresh=0.2, nms=0.4)
        self.assertEqual(len(d), 2)
        self.assertAlmostEqual(d[0]["confidence"], 0.9, places=4)
        self.assertAlmostEqual(d[1]["confidence"], 0.5, places=4)
        np.testing.assert_allclose(d[0]["box"], [0.1, 0.1, 0.3, 0.3], atol=1e-4)

    def test_postprocess_empty(self):
        self.assertEqual(detector.postprocess(np.zeros((1, 3, 1, 4)), np.zeros((1, 3, 1))), [])

    def test_status(self):
        with tempfile.TemporaryDirectory() as d:
            r = detector.detector_status({"model": os.path.join(d, "missing.onnx")})
            self.assertFalse(r["model"])
            self.assertIn("runtime", r)
            f = os.path.join(d, "m.onnx")
            with open(f, "wb") as fh:
                fh.write(b"abc")
            good = hashlib.sha256(b"abc").hexdigest()
            self.assertTrue(detector.detector_status({"model": f, "sha256": good, "verify": True})["sha256ok"])
            self.assertFalse(detector.detector_status({"model": f, "sha256": "0" * 64, "verify": True})["sha256ok"])

    def test_detect_needs_files(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ForgeError):
                detector.detect_failure({"image": os.path.join(d, "x.jpg"), "model": os.path.join(d, "m.onnx")})


if __name__ == "__main__":
    unittest.main()
