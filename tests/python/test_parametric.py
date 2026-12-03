"""Parametric parts (forge.parametric + the built-in library in forge.partlib)."""
import os
import sys
import tempfile
import time
import unittest

import trimesh

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
sys.path.insert(0, os.path.join(ROOT, "python"))
from forge import parametric  # noqa: E402
from forge.common import ForgeError  # noqa: E402

PLATE = '''
PARAMS = {
    "width": {"default": 40, "min": 10, "max": 100, "unit": "mm"},
    "holes": {"default": 2, "min": 0, "max": 4, "step": 1},
    "screw": {"default": "M3", "options": ["M3", "M4"]},
    "rounded": {"default": True},
}

def build(p):
    plate = cad.rounded_box(p.width, 20, 4, r=3 if p.rounded else 0)
    for x in cad.spread(p.holes, p.width - 10):
        plate -= cad.screw_hole(p.screw, depth=4).translate([x, 0, 4])
    return plate
'''


class ParametricTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.out = os.path.join(self.dir, "part.stl")

    def test_build_and_clamp(self):
        r = parametric.parametric_build({"code": PLATE, "out": self.out, "params": {"width": 500, "holes": 3}})
        self.assertEqual(r["params"]["width"], 100)  # clamped to max
        self.assertEqual(r["params"]["holes"], 3)
        self.assertTrue(r["watertight"])
        m = trimesh.load(self.out)
        self.assertAlmostEqual(m.extents[0], 100, places=2)
        self.assertAlmostEqual(m.bounds[0, 2], 0, places=4)
        self.assertEqual([s["type"] for s in r["schema"]], ["number", "number", "choice", "bool"])
        # three M3 holes remove material
        full = parametric.parametric_build({"code": PLATE, "out": self.out, "params": {"width": 100, "holes": 0}})
        self.assertLess(r["volumeCm3"], full["volumeCm3"])

    def test_errors_are_readable(self):
        with self.assertRaises(ForgeError) as e:
            parametric.parametric_build({"code": "def build(p):\n    return cad.box(1, 2)\n", "out": self.out})
        self.assertIn("build(p) failed", str(e.exception))
        with self.assertRaises(ForgeError):
            parametric.parametric_build({"code": "x = 1\n", "out": self.out})
        with self.assertRaises(ForgeError):
            parametric.parametric_build({"code": "def build(p):\n    return cad.circle(3)\n", "out": self.out})

    def test_every_template_builds_watertight(self):
        temps = parametric.parametric_templates({})
        self.assertGreaterEqual(len(temps), 8)
        for t in temps:
            t0 = time.time()
            r = parametric.parametric_build({"code": t["code"], "out": self.out})
            self.assertTrue(r["watertight"], t["id"])
            self.assertFalse(r["warnings"], (t["id"], r["warnings"]))
            self.assertLess(time.time() - t0, 10, t["id"])
            # and with every parameter at its extremes
            for end in ("min", "max"):
                vals = {s["name"]: s[end] for s in t["schema"] if s["type"] == "number" and end in s}
                r = parametric.parametric_build({"code": t["code"], "out": self.out, "params": vals})
                self.assertTrue(r["watertight"], (t["id"], end))


if __name__ == "__main__":
    unittest.main()
