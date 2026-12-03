"""Filament calibration plates (forge.calib) and the slicer hooks they rely on (per-layer G-code, filament by height)."""
import json
import os
import re
import sys
import tempfile
import unittest

import trimesh

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
sys.path.insert(0, os.path.join(ROOT, "python"))
from forge import calib, slicer  # noqa: E402
from forge.common import ForgeError  # noqa: E402

BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
P2S = "Bambu Lab P2S 0.4 nozzle"
HAVE = os.path.exists(BAMBU)


def _slice(model, od, settings, **extra):
    return slicer.slice_model({"in": model, "printerId": P2S, "outDir": od, "bambuStudio": BAMBU,
                               "exportProject": False, "settings": settings, **extra})


class SlicerHookTest(unittest.TestCase):
    def test_layer_change_ranges(self):
        r = slicer._layer_change_ranges([{"zFrom": 0, "slot": 1}, {"zFrom": 2, "slot": 2}, {"zFrom": 3.5, "slot": 3}], 5.0, "0.08", 3)
        self.assertEqual([(a, b, o["extruder"]) for a, b, o in r], [(2.0, 3.5, "2"), (3.5, 5.0, "3")])
        with self.assertRaises(ForgeError):
            slicer._layer_change_ranges([{"zFrom": 1, "slot": 4}], 5.0, "0.2", 2)

    def test_overlap_rejected(self):
        with self.assertRaises(ForgeError):
            slicer._merge_ranges([(0, 3, {})], [(2, 5, {})])

    def test_layer_gcode_is_plain(self):
        txt = slicer._layer_gcode([{"z": 10, "gcode": "M104 S215"}], 0.2)
        self.assertIn("layer_z > 9.9990 and layer_z <= 10.1990", txt)
        for bad in ("M104 S{temp}", "[x]", ""):
            with self.assertRaises(ForgeError):
                slicer._layer_gcode([{"z": 1, "gcode": bad}], 0.2)

    def test_scarf_seam_setting(self):
        proc = slicer.apply_settings({}, {"scarfSeam": "outer"})
        self.assertEqual(proc["seam_slope_type"], "external")
        with self.assertRaises(ForgeError):
            slicer.apply_settings({}, {"scarfSeam": "sometimes"})


@unittest.skipUnless(HAVE, "Bambu Studio not installed")
class SliceHooksEndToEnd(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.cube = os.path.join(self.dir, "cube.stl")
        m = trimesh.creation.box((20, 20, 12))
        m.apply_translation([0, 0, 6])
        m.export(self.cube)

    def test_filament_by_height_and_layer_gcode(self):
        r = _slice(self.cube, os.path.join(self.dir, "s"), {
            "layerHeight": 0.2, "filamentSlots": ["Bambu PLA Basic", "Bambu PLA Basic"],
            "layerChanges": [{"zFrom": 0, "slot": 1}, {"zFrom": 6, "slot": 2}],
            "layerGcode": [{"z": 4, "gcode": "M104 S212 ; FORGE_T"}], "scarfSeam": "outer"})
        with open(r["gcodePath"]) as f:
            g = f.read()
        self.assertGreater(r["filamentPerSlotG"][1], 0.5)  # the upper half printed with slot 2
        self.assertEqual(len(re.findall(r"^M104 S212 ; FORGE_T", g, re.M)), 1)
        with open(os.path.join(self.dir, "s", "process.json")) as f:
            self.assertEqual(json.load(f)["seam_slope_type"], "external")


@unittest.skipUnless(HAVE, "Bambu Studio not installed")
class CalibrationPlatesTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def _make(self, kind, **kw):
        return calib.calibration_plate({"kind": kind, "out": os.path.join(self.dir, f"{kind}.stl"),
                                        "out3mf": os.path.join(self.dir, f"{kind}_input.3mf"), "bed": [256, 256], **kw})

    def test_flow_pass1_per_block_flow(self):
        c = self._make("flow1", baseRatio=0.98)
        self.assertEqual(len(c["table"]), 9)
        self.assertEqual(c["table"][0]["label"], "-20")
        self.assertAlmostEqual(c["table"][0]["value"], 0.98 * 0.8, places=4)
        r = _slice(c["path"], os.path.join(self.dir, "f1"), c["settings"], prebuilt3mf=c["prebuilt3mf"])
        g = open(r["gcodePath"]).read()
        e, cur = {}, None
        for line in g.splitlines():  # extrusion per object block (M624 ... M625)
            if line.startswith("M624"):
                cur = line.split()[1]
            elif line.startswith("M625"):
                cur = None
            elif cur and line.startswith("G1") and " E" in line:
                v = float(re.search(r" E(-?[\d.]+)", line).group(1))
                if v > 0:
                    e[cur] = e.get(cur, 0) + v
        big = sorted(v for v in e.values() if v > 100)
        self.assertGreaterEqual(len(big), 8)
        self.assertGreater(big[-1] / big[0], 1.3)  # +20 % vs -20 % flow

    def test_pa_tower_commands(self):
        c = self._make("pa", start=0.0, step=0.002)
        r = _slice(c["path"], os.path.join(self.dir, "pa"), c["settings"])
        ks = [float(k) for k in re.findall(r"^M900 K([\d.]+) ; Forge PA", open(r["gcodePath"]).read(), re.M)]
        self.assertGreater(len(ks), 50)
        self.assertEqual(ks, sorted(ks))
        self.assertAlmostEqual(ks[-1], 0.12, places=3)

    def test_temperature_tower(self):
        c = self._make("temp", filament="Bambu PLA Basic")
        self.assertEqual([t["value"] for t in c["table"]][:2], [230, 225])
        self.assertAlmostEqual(trimesh.load(c["path"]).bounds[1, 2], 90.0, places=1)
        r = _slice(c["path"], os.path.join(self.dir, "t"), c["settings"])
        temps = re.findall(r"^M104 S(\d+) ; Forge temperature", open(r["gcodePath"]).read(), re.M)
        self.assertEqual([int(t) for t in temps], [225, 220, 215, 210, 205, 200, 195, 190])

    def test_maxflow_speed_rises(self):
        c = self._make("maxflow", start=10, end=20, step=2)
        r = _slice(c["path"], os.path.join(self.dir, "mf"), c["settings"])
        with open(r["gcodePath"]) as f:
            g = f.read()
        speeds, z, feed, feat = {}, 0.0, 0, ""
        for line in g.splitlines():  # the feedrate is modal: it carries over to the following moves
            if line.startswith("; Z_HEIGHT:"):
                z = float(line.split(":")[1])
            if line.startswith("; FEATURE:"):
                feat = line.split(":")[1].strip()
            m = re.search(r"F(\d+)", line)
            if line[:2] in ("G1", "G2", "G3") and m:
                feed = int(m.group(1))
            if line[:2] in ("G1", "G2", "G3") and " E" in line and feat == "Outer wall" and z > 0.5:
                speeds.setdefault(int(z // 2), []).append(feed)
        top = {k: max(set(v), key=v.count) for k, v in speeds.items()}  # most common speed per band
        ks = sorted(top)
        self.assertGreater(top[ks[-1]], top[ks[0]] * 1.5)  # 20 vs 10 mm³/s

    def test_bad_kind(self):
        with self.assertRaises(ForgeError):
            self._make("retraction")


if __name__ == "__main__":
    unittest.main()
