"""repair closes holes larger than a quad (photo scans, AI meshes) with fan patches."""
import os
import sys
import unittest

import numpy as np
import trimesh

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "python"))
from forge.meshops import _fan_fill_loops, repair_mesh  # noqa: E402


class FanFillTest(unittest.TestCase):
    def _holed_sphere(self):
        m = trimesh.creation.icosphere(subdivisions=3, radius=20)
        top = m.triangles_center[:, 2] > 17  # a cap of many faces: an n-gon hole
        m.update_faces(~top)
        m.remove_unreferenced_vertices()
        self.assertFalse(m.is_watertight)
        return m

    def test_fills_large_hole(self):
        m = self._holed_sphere()
        self.assertEqual(_fan_fill_loops(m), 1)
        self.assertTrue(m.is_watertight)
        self.assertTrue(m.is_winding_consistent)

    def test_repair_mesh_closes_it(self):
        steps = []
        g = repair_mesh(self._holed_sphere(), use_pymeshlab=False, steps=steps)
        self.assertTrue(g.is_watertight)
        self.assertGreater(g.volume, 0)
        self.assertTrue(any("fan patches" in s for s in steps))

    def test_closed_mesh_untouched(self):
        m = trimesh.creation.box(extents=[10, 10, 10])
        n = len(m.faces)
        self.assertEqual(_fan_fill_loops(m), 0)
        self.assertEqual(len(m.faces), n)


if __name__ == "__main__":
    unittest.main()
