"""Support-needed mask: overhangs get ENFORCE, protected spheres get BLOCK, nothing else."""
import os
import sys
import tempfile
import unittest

import numpy as np
import trimesh

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "python"))
from forge.supportopt import support_mask  # noqa: E402


class SupportMaskTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        # T shape: a post with a wide flat overhanging top
        post = trimesh.creation.box((6, 6, 30)).apply_translation((0, 0, 15))
        top = trimesh.creation.box((40, 6, 4)).apply_translation((0, 0, 32))
        self.path = os.path.join(self.tmp, "t.stl")
        trimesh.boolean.union([post, top]).export(self.path)

    def _mask(self, **kw):
        out = os.path.join(self.tmp, "m.bin")
        r = support_mask({"path": self.path, "out": out, **kw})
        return r, np.fromfile(out, dtype=np.uint8), trimesh.load(self.path, force="mesh", process=False)

    def test_overhang_enforced_only_underneath(self):
        r, m, mesh = self._mask(angleDeg=45)
        self.assertEqual(len(m), len(mesh.faces))
        enforced = mesh.triangles_center[m == 1]
        self.assertGreater(len(enforced), 0)
        self.assertTrue(np.all(enforced[:, 2] > 29), "enforcers only under the T's arms")
        self.assertTrue(np.all(mesh.face_normals[m == 1][:, 2] < 0.3), "only downward-ish faces")
        self.assertAlmostEqual(r["neededAreaMm2"], 2 * 17 * 6, delta=20)  # two arms, 17 x 6 mm each

    def test_protect_blocks_and_reports_conflict(self):
        r, m, mesh = self._mask(angleDeg=45, protect=[{"point": [15, 0, 30], "radiusMm": 5}])
        self.assertGreater((m == 2).sum(), 0)
        self.assertGreater(r["conflictAreaMm2"], 0, "protected area that needs support is a conflict")

    def test_upright_box_needs_nothing(self):
        p = os.path.join(self.tmp, "b.stl")
        trimesh.creation.box((20, 20, 20)).apply_translation((0, 0, 10)).export(p)
        out = os.path.join(self.tmp, "b.bin")
        r = support_mask({"path": p, "out": out})
        self.assertEqual(r["enforcedFaces"], 0)


if __name__ == "__main__":
    unittest.main()
