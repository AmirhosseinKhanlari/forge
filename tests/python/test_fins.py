"""Support fins (vendor/support-fins): measured here, sliced as part of the model with supports off."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import trimesh

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
sys.path.insert(0, os.path.join(ROOT, "python"))
from forge import printcheck, slicer  # noqa: E402
from forge.fins import fins_info  # noqa: E402

BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
CLI = os.path.join(ROOT, "vendor", "support-fins", "support-fins.mjs")
NODE = shutil.which("node")


def shelf_part():
    """An upright post with a flat 25 mm shelf sticking out at 30 mm: a real overhang that needs support."""
    post = trimesh.creation.box((10, 20, 40))
    post.apply_translation([0, 0, 20])
    shelf = trimesh.creation.box((25, 20, 4))
    shelf.apply_translation([17.5, 0, 32])
    return trimesh.boolean.union([post, shelf], engine="manifold")


class FinsInfoTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def test_volume_grams_pieces(self):
        a = trimesh.creation.box((10, 1, 20))
        b = trimesh.creation.box((10, 1, 20))
        b.apply_translation([0, 5, 0])
        path = os.path.join(self.dir, "fins.stl")
        trimesh.util.concatenate([a, b]).export(path)
        r = fins_info({"path": path})
        self.assertEqual(r["pieces"], 2)
        self.assertAlmostEqual(r["volumeCm3"], 0.4, places=3)
        self.assertAlmostEqual(r["grams"], 0.4 * 1.24, places=2)

    def test_protected_contact(self):
        fin = trimesh.creation.box((1, 10, 10))
        fin.apply_translation([20, 0, 5])
        path = os.path.join(self.dir, "fins.stl")
        fin.export(path)
        near = {"point": [20, 0, 10], "normal": [0, 0, 1], "radiusMm": 4}
        far = {"point": [-30, 0, 10], "normal": [0, 0, 1], "radiusMm": 4}
        r = fins_info({"path": path, "protect": [far, near]})
        self.assertEqual([h["index"] for h in r["protectedHits"]], [1])

    def test_paint_extends_for_fin_faces(self):
        p = np.array([1, 0, 2], dtype=np.uint8)
        self.assertEqual(slicer._with_fins(p, 2).tolist(), [1, 0, 2, 0, 0])
        self.assertIsNone(slicer._with_fins(None, 5))

    def test_fins_mode_needs_a_file(self):
        with self.assertRaises(Exception):
            slicer._fins_mesh({"supports": "fins"})
        self.assertIsNone(slicer._fins_mesh({"supports": "none"}))


@unittest.skipUnless(NODE and os.path.exists(CLI), "node or the vendored support-fins missing")
class FinsEndToEndTest(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp())  # Node's permission check uses real paths (/var -> /private/var)
        self.part = os.path.join(self.dir, "part.stl")
        shelf_part().export(self.part)
        out = subprocess.run(
            [NODE, "--permission", f"--allow-fs-read={os.path.dirname(os.path.realpath(CLI))}", f"--allow-fs-read={self.dir}",
             f"--allow-fs-write={self.dir}", CLI, "part.stl", "--fins-only", "--json", "-o", "fins.stl", "--coverage", "100"],
            cwd=self.dir, capture_output=True, text=True, timeout=300)
        self.assertEqual(out.returncode, 0, out.stderr[-500:])
        self.res = json.loads([l for l in out.stdout.splitlines() if l.startswith("{")][-1])
        self.fins = os.path.join(self.dir, "fins.stl")

    def test_tool_makes_fins_lined_up_with_the_part(self):
        self.assertGreater(self.res["stats"]["braces"], 0)
        f = trimesh.load(self.fins, force="mesh")
        p = trimesh.load(self.part, force="mesh")
        # under the shelf, standing on the bed, not inside the post
        self.assertAlmostEqual(f.bounds[0, 2], 0, places=2)
        self.assertGreater(f.bounds[1, 0], 5)
        self.assertLessEqual(f.bounds[1, 2], p.bounds[1, 2] + 0.5)

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_slices_with_fins_and_no_slicer_supports(self):
        od = os.path.join(self.dir, "slice")
        r = slicer.slice_model({"in": self.part, "printerId": "Bambu Lab P2S 0.4 nozzle", "outDir": od, "bambuStudio": BAMBU,
                                "exportProject": False,
                                "settings": {"layerHeight": 0.2, "supports": "fins", "finsPath": self.fins}})
        self.assertTrue(r["ok"], r.get("warnings"))
        with open(os.path.join(od, "process.json")) as f:
            self.assertEqual(json.load(f)["enable_support"], "0")
        self.assertFalse(r.get("supportG"))
        rep = printcheck.gcode_report({"gcode": r["gcodePath"], "model": self.part, "modelOffset": r.get("modelOffset") or [0, 0],
                                       "outDir": od, "lineWidth": 0.42, "nozzleMm": 0.4, "fins": self.fins})
        # the fins hold the shelf: nothing printed into air
        self.assertEqual([i for i in rep["air"] if i["severity"] == "red"], [])

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_without_fins_the_shelf_prints_into_air(self):
        od = os.path.join(self.dir, "bare")
        r = slicer.slice_model({"in": self.part, "printerId": "Bambu Lab P2S 0.4 nozzle", "outDir": od, "bambuStudio": BAMBU,
                                "exportProject": False, "settings": {"layerHeight": 0.2, "supports": "none"}})
        rep = printcheck.gcode_report({"gcode": r["gcodePath"], "model": self.part, "modelOffset": r.get("modelOffset") or [0, 0],
                                       "outDir": od, "lineWidth": 0.42, "nozzleMm": 0.4})
        self.assertTrue([i for i in rep["air"] if i["severity"] == "red"])


if __name__ == "__main__":
    unittest.main()
