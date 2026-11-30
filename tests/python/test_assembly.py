"""End-to-end tests for the Assembly Studio ops (python/forge/assembly.py) through the worker subprocess.

Run:  python/.venv/bin/python -I tests/python/test_assembly.py   (or: -m unittest discover -s tests/python)
"""
from __future__ import annotations

import math
import os
import shutil
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_worker import BAMBU, REINDEER, Worker  # noqa: E402

TIMINGS: list[tuple[str, float]] = []
SETTINGS = {"layerHeight": 0.2, "supports": "none", "supportType": "tree", "supportAngle": 30, "walls": 2,
            "infillPct": 15, "infillPattern": "grid", "filament": "Bambu PLA Basic"}


def circle_area(r, seg=48):  # manifold3d polygonal circle
    return 0.5 * seg * r * r * math.sin(2 * math.pi / seg)


class AssemblyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="forge_asm_")
        cls.w = Worker()
        ok = cls.w.ok
        # dumbbell: two 30 mm cubes joined by a 6x6x24 bar (neck at z 28..52)
        ok("primitive", out=cls.p("db1.stl"), shape="box", size=[30, 30, 30], at=[0, 0, 15])
        ok("primitive", out=cls.p("db2.stl"), shape="box", size=[6, 6, 24], at=[0, 0, 40])
        ok("primitive", out=cls.p("db3.stl"), shape="box", size=[30, 30, 30], at=[0, 0, 67])
        ok("boolean", a=cls.p("db1.stl"), b=cls.p("db2.stl"), out=cls.p("db12.stl"), op="union")
        ok("boolean", a=cls.p("db12.stl"), b=cls.p("db3.stl"), out=cls.p("dumbbell.stl"), op="union")
        # stepped plinth: 60x60x10 base + 20x20x40 figure
        ok("primitive", out=cls.p("pl1.stl"), shape="box", size=[60, 60, 10], at=[0, 0, 5])
        ok("primitive", out=cls.p("pl2.stl"), shape="box", size=[20, 20, 40], at=[0, 0, 30])
        ok("boolean", a=cls.p("pl1.stl"), b=cls.p("pl2.stl"), out=cls.p("plinth.stl"), op="union")
        ok("primitive", out=cls.p("tall.stl"), shape="box", size=[40, 30, 80], at=[0, 0, 40])
        ok("primitive", out=cls.p("short.stl"), shape="box", size=[40, 30, 40], at=[0, 0, 20])

    @classmethod
    def tearDownClass(cls):
        cls.w.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)
        print("\nAssembly timings:")
        for name, t in TIMINGS:
            print(f"  {name:<34s} {t:7.2f}s")

    @classmethod
    def p(cls, name):
        return os.path.join(cls.tmp, name)

    def run_ok(self, _op, _label=None, **args):
        t = time.time()
        r = self.w.ok(_op, _label, **args)
        TIMINGS.append((_label or _op, time.time() - t))
        return r

    def split_tall(self, ctype, label=False, src=None, cut_z=40.0, **conn):
        spec = {"type": ctype, "diameterMm": 5, "lengthMm": 20, "clearanceMm": 0.15, "count": 2}
        spec.update(conn)
        return self.run_ok("split", f"split:{ctype}{':label' if label else ''}", **{
            "in": src or self.p("tall.stl"), "outDir": self.p(f"split_{ctype}_{label}_{cut_z}"),
            "cuts": [{"origin": [0, 0, cut_z], "normal": [0, 0, 1]}], "connector": spec, "label": label,
            "layFlat": True, "bed": [256, 256, 256], "explodeMm": 25})

    def bottom_area(self, path):
        """Area of downward faces lying on z=0 (computed in the worker)."""
        code = ("import numpy as np\nm = forge.load(%r)\n"
                "mask = (np.abs(m.triangles_center[:, 2]) < 1e-3) & (m.face_normals[:, 2] < -0.99)\n"
                "result = {'area': float(m.area_faces[mask].sum()), 'zmin': float(m.bounds[0, 2]),"
                " 'zmax': float(m.bounds[1, 2])}" % path)
        return self.w.ok("runPython", code=code)["result"]

    def parts_by_id(self, r):
        return {p["id"]: p for p in r["parts"]}

    # ------------------------------------------------------------ seams

    def test_01_seams_dumbbell_neck(self):
        s = self.run_ok("seams", "seams:dumbbell", path=self.p("dumbbell.stl"), count=5)
        self.assertGreaterEqual(len(s), 1)
        top = s[0]
        self.assertEqual(set(["origin", "normal", "sectionAreaMm2", "score", "reason"]) - set(top), set())
        self.assertEqual(top["normal"], [0.0, 0.0, 1.0])
        self.assertTrue(28 < top["origin"][2] < 52, top)
        self.assertAlmostEqual(top["sectionAreaMm2"], 36, delta=1)
        self.assertIn("narrowest", top["reason"])
        self.assertEqual(s, sorted(s, key=lambda c: -c["score"]))
        sz = self.run_ok("seams", "seams:dumbbell z", path=self.p("dumbbell.stl"), axes="z")
        self.assertTrue(all(c["normal"] == [0.0, 0.0, 1.0] for c in sz))

    def test_02_seams_plinth_step(self):
        s = self.run_ok("seams", "seams:plinth", path=self.p("plinth.stl"))
        top = s[0]
        self.assertTrue(10.0 <= top["origin"][2] <= 11.0, top)
        self.assertIn("top of the base step", top["reason"])
        self.assertAlmostEqual(top["sectionAreaMm2"], 400, delta=5)

    # ------------------------------------------------------------ split

    def check_common(self, r, n_parts=2):
        parts = [p for p in r["parts"] if p["kind"] == "part"]
        self.assertEqual(len(parts), n_parts)
        for p in r["parts"]:
            for k in ("id", "name", "kind", "assembledPath", "printPath", "count", "explode", "stats", "fitsBed"):
                self.assertIn(k, p)
            self.assertTrue(os.path.isabs(p["assembledPath"]) and os.path.isfile(p["assembledPath"]))
            self.assertTrue(os.path.isfile(p["printPath"]))
            self.assertTrue(p["stats"]["watertight"], p)
            self.assertEqual(p["stats"]["bodies"], 1, p)
            self.assertGreater(p["stats"]["volumeCm3"], 0)
            self.assertAlmostEqual(p["stats"]["bounds"][0][2], 0.0, places=3)  # printPath on the bed
            self.assertTrue(p["fitsBed"])
        a, b = self.parts_by_id(r)["A"], self.parts_by_id(r)["B"]
        self.assertLess(a["explode"][2], -20)  # bottom part moves down, top part up: apart
        self.assertGreater(b["explode"][2], 20)
        self.assertLess(sum(x * y for x, y in zip(a["explode"], b["explode"])), 0)
        # assembled files keep the original position
        ia = self.w.ok("info", path=a["assembledPath"])
        ib = self.w.ok("info", path=b["assembledPath"])
        pegs = [c.get("heightMm", 0) for c in r["connectors"] if c["type"] in ("peg", "keyed")]
        self.assertAlmostEqual(ia["bounds"][1][2], 40 + max(pegs or [0]), delta=0.01)  # pegs stick up from A
        self.assertAlmostEqual(ib["bounds"][0][2], 40, delta=0.01)
        return a, b

    def test_03_split_none(self):
        r = self.split_tall("none")
        a, b = self.check_common(r)
        self.assertEqual(r["connectors"], [])
        self.assertAlmostEqual(a["stats"]["volumeCm3"], 48.0, places=3)
        self.assertAlmostEqual(b["stats"]["volumeCm3"], 48.0, places=3)

    def test_04_split_dowel(self):
        r = self.split_tall("dowel")
        a, b = self.check_common(r)
        hole = 2 * circle_area(2.65) * 10.6 / 1000
        self.assertAlmostEqual(48.0 - a["stats"]["volumeCm3"], hole, delta=0.01)
        self.assertAlmostEqual(48.0 - b["stats"]["volumeCm3"], hole, delta=0.01)
        pin = self.parts_by_id(r)["pin"]
        self.assertEqual(pin["kind"], "pin")
        self.assertEqual(pin["count"], 2)
        self.assertEqual(len(r["connectors"]), 2)
        self.assertEqual(pin["stats"]["extents"][0], 20.0)  # lying on its side
        self.assertAlmostEqual(pin["stats"]["extents"][2], 4.7, places=2)  # 0.3 mm flat
        self.assertAlmostEqual(pin["stats"]["volumeCm3"], 0.38, delta=0.01)
        c0, c1 = r["connectors"]
        self.assertEqual(c0["type"], "dowel")
        self.assertEqual(c0["normal"], [0.0, 0.0, 1.0])
        self.assertAlmostEqual(c0["at"][2], 40, places=3)
        # asymmetric pattern: the midpoint of the two dowels is off the section centre
        mid = [(c0["at"][i] + c1["at"][i]) / 2 for i in range(2)]
        self.assertGreater(math.hypot(*mid), 1.0)
        # both parts print cut face down: the bed face has the two holes in it
        for p in (a, b):
            ba = self.bottom_area(p["printPath"])
            self.assertAlmostEqual(ba["area"], 1200 - 2 * circle_area(2.65), delta=2)

    def test_05_split_dowel_labels(self):
        plain = self.split_tall("dowel")
        r = self.split_tall("dowel", label=True)
        self.check_common(r)
        for pid in ("A", "B"):
            v0 = self.parts_by_id(plain)[pid]["stats"]["volumeCm3"]
            v1 = self.parts_by_id(r)[pid]["stats"]["volumeCm3"]
            self.assertTrue(0.001 < v0 - v1 < 0.05, (pid, v0, v1))  # 0.6 mm deep letter
            # the label is on the cut face (now on the bed): less bed contact than holes alone
            ba = self.bottom_area(self.parts_by_id(r)[pid]["printPath"])
            self.assertLess(ba["area"], 1200 - 2 * circle_area(2.65) - 1)

    def test_06_split_peg(self):
        r = self.split_tall("peg")
        a, b = self.check_common(r)
        peg = 2 * circle_area(2.5) * 10 / 1000
        gain = a["stats"]["volumeCm3"] - 48.0
        self.assertTrue(0.93 * peg < gain < peg, (gain, peg))  # chamfer removes a little
        hole = 2 * circle_area(2.65) * 10.6 / 1000
        self.assertAlmostEqual(48.0 - b["stats"]["volumeCm3"], hole, delta=0.01)
        self.assertNotIn("pin", self.parts_by_id(r))
        # part A carries the pegs, so it prints on its flat original bottom with pegs up
        ba = self.bottom_area(a["printPath"])
        self.assertAlmostEqual(ba["area"], 1200, delta=1)
        self.assertAlmostEqual(ba["zmax"], 50, delta=0.05)

    def test_07_split_keyed(self):
        r = self.split_tall("keyed", diameterMm=5)
        a, b = self.check_common(r)
        rr, flat = 2.5, 1.5
        seg = rr * rr * math.acos(flat / rr) - flat * math.sqrt(rr * rr - flat * flat)
        d_area = math.pi * rr * rr - seg
        gain = a["stats"]["volumeCm3"] - 48.0
        self.assertAlmostEqual(gain, 2 * d_area * 10 / 1000, delta=0.03)
        loss = 48.0 - b["stats"]["volumeCm3"]
        self.assertGreater(loss, gain)  # hole = D + clearance, 0.6 mm deeper
        self.assertTrue(all("flatAngleDeg" in c for c in r["connectors"]))

    def test_08_split_magnet(self):
        r = self.split_tall("magnet", diameterMm=6, magnetHeightMm=3)
        a, b = self.check_common(r)
        pocket = 2 * circle_area(3.15) * 3.2 / 1000
        self.assertAlmostEqual(48.0 - a["stats"]["volumeCm3"], pocket, delta=0.01)
        self.assertAlmostEqual(48.0 - b["stats"]["volumeCm3"], pocket, delta=0.01)

    def test_09_split_screw(self):
        r = self.split_tall("screw", screw="M3")
        a, b = self.check_common(r)
        self.assertAlmostEqual(48.0 - a["stats"]["volumeCm3"], 2 * circle_area(2.0) * 5.7 / 1000, delta=0.01)
        self.assertAlmostEqual(48.0 - b["stats"]["volumeCm3"], 2 * circle_area(1.7) * 12 / 1000, delta=0.01)
        self.assertTrue(any("12 mm deep" in n for n in r.get("notes", [])), r)
        # 20 mm thick top part -> clearance hole goes through (with a counterbore)
        r2 = self.split_tall("screw", src=self.p("short.stl"), cut_z=20.0, screw="M3")
        b2 = self.parts_by_id(r2)["B"]
        self.assertGreater(24.0 - b2["stats"]["volumeCm3"], 2 * circle_area(1.7) * 20 / 1000)
        self.assertTrue(all(c.get("through") for c in r2["connectors"]))
        self.assertTrue(any("screw ~" in n for n in r2.get("notes", [])), r2)

    def test_10_connector_fallback(self):
        ok = self.w.ok
        ok("primitive", out=self.p("thin6.stl"), shape="box", size=[6, 6, 60], at=[0, 0, 30])
        ok("primitive", out=self.p("thin35.stl"), shape="box", size=[3.5, 3.5, 60], at=[0, 0, 30])
        r = self.run_ok("split", "split:fallback 6mm", **{
            "in": self.p("thin6.stl"), "outDir": self.p("fb6"), "cuts": [{"origin": [0, 0, 30], "normal": [0, 0, 1]}],
            "connector": {"type": "dowel", "diameterMm": 5, "lengthMm": 20, "clearanceMm": 0.15, "count": "auto"}})
        self.assertEqual(len(r["connectors"]), 1)
        self.assertLess(r["connectors"][0]["diameterMm"], 5)
        self.assertTrue(any("too small" in w for w in r["warnings"]), r["warnings"])
        self.assertEqual(self.parts_by_id(r)["pin"]["count"], 1)
        r = self.run_ok("split", "split:fallback 3.5mm", **{
            "in": self.p("thin35.stl"), "outDir": self.p("fb35"), "cuts": [{"origin": [0, 0, 30], "normal": [0, 0, 1]}],
            "connector": {"type": "dowel", "diameterMm": 5, "lengthMm": 20, "clearanceMm": 0.15, "count": "auto"}})
        self.assertEqual(r["connectors"], [])
        self.assertTrue(any("glue only" in w for w in r["warnings"]), r["warnings"])
        self.assertTrue(all(p["stats"]["watertight"] for p in r["parts"]))
        bad = self.w.call("split", **{"in": self.p("tall.stl"), "outDir": self.p("bad"), "cuts": []})
        self.assertFalse(bad["ok"])
        bad = self.w.call("split", **{"in": self.p("tall.stl"), "outDir": self.p("bad"),
                                      "cuts": [{"origin": [0, 0, 500], "normal": [0, 0, 1]}]})
        self.assertFalse(bad["ok"])
        self.assertIn("do not split", bad["error"])

    # ------------------------------------------------------------ bedSplit / clearance

    def test_11_bed_split_cylinder(self):
        cyl = self.p("cyl400.stl")
        self.w.ok("primitive", out=cyl, shape="cylinder", size=[60, 400], at=[0, 0, 200])
        r = self.run_ok("bedSplit", "bedSplit:cyl400", **{"in": cyl, "bed": [256, 256, 256], "margin": 5})
        self.assertEqual(len(r["cuts"]), 1)
        self.assertEqual(r["cuts"][0]["normal"], [0.0, 0.0, 1.0])
        self.assertIn("400", r["reason"])
        s = self.run_ok("split", "split:cyl400 bedSplit cuts", **{
            "in": cyl, "outDir": self.p("cylsplit"), "cuts": r["cuts"],
            "connector": {"type": "dowel", "diameterMm": 6, "lengthMm": 24, "clearanceMm": 0.15, "count": "auto"}})
        parts = [p for p in s["parts"] if p["kind"] == "part"]
        self.assertEqual(len(parts), 2)
        for p in parts:
            self.assertTrue(p["fitsBed"])
            self.assertLessEqual(max(p["stats"]["extents"]), 251)
        small = self.run_ok("bedSplit", **{"in": self.p("tall.stl"), "bed": [256, 256, 256]})
        self.assertEqual(small["cuts"], [])

    def test_12_clearance(self):
        ok = self.w.ok
        ok("primitive", out=self.p("ca.stl"), shape="box", size=[10, 10, 10], at=[0, 0, 5])
        ok("primitive", out=self.p("cb.stl"), shape="box", size=[10, 10, 10], at=[10.1, 0, 5])  # 0.1 mm gap
        ok("primitive", out=self.p("cc.stl"), shape="box", size=[10, 10, 10], at=[0, 8, 5])  # overlaps ca
        ok("primitive", out=self.p("cd.stl"), shape="box", size=[10, 10, 10], at=[0, -60, 5])  # far away
        r = self.run_ok("clearance", paths=[self.p(n) for n in ("ca.stl", "cb.stl", "cc.stl", "cd.stl")],
                        minGapMm=0.3)
        self.assertFalse(r["ok"])
        pairs = {(p["a"], p["b"]): p for p in r["pairs"]}
        self.assertAlmostEqual(pairs[(0, 1)]["minGapMm"], 0.1, delta=0.01)
        self.assertFalse(pairs[(0, 1)]["intersecting"])
        self.assertTrue(pairs[(0, 1)]["tooClose"])
        self.assertTrue(pairs[(0, 2)]["intersecting"])
        self.assertAlmostEqual(pairs[(0, 2)]["overlapMm3"], 200, delta=1)
        self.assertFalse(any(3 in k for k in pairs))
        r2 = self.run_ok("clearance", paths=[self.p("ca.stl"), self.p("cd.stl")])
        self.assertTrue(r2["ok"])

    # ------------------------------------------------------------ plates

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_13_plates(self):
        r = self.run_ok("split", "split:3 parts", **{
            "in": self.p("tall.stl"), "outDir": self.p("three"),
            "cuts": [{"origin": [0, 0, 27], "normal": [0, 0, 1]}, {"origin": [0, 0, 54], "normal": [0, 0, 1]}],
            "connector": {"type": "dowel", "diameterMm": 5, "lengthMm": 16, "clearanceMm": 0.15, "count": 2}})
        by = self.parts_by_id(r)
        self.assertEqual(sorted(by), ["A", "B", "C", "pin"])
        self.assertEqual(by["pin"]["count"], 4)
        self.assertEqual(by["B"]["explode"], [0.0, 0.0, 0.0])  # middle part stays
        self.assertLess(by["A"]["explode"][2], 0)
        self.assertGreater(by["C"]["explode"][2], 0)
        pl = self.run_ok("plates", "plates:3 parts + 4 pins", **{
            "parts": [{"path": p["printPath"], "count": p["count"], "name": p["name"]} for p in r["parts"]],
            "printerId": "Bambu Lab P2S 0.4 nozzle", "settings": SETTINGS, "outDir": self.p("plates"),
            "bambuStudio": BAMBU})
        self.assertTrue(os.path.isfile(pl["projectPath"]))
        self.assertGreaterEqual(pl["plates"], 1)
        self.assertEqual(pl["instances"], 7)
        self.assertEqual(pl["placed"], 7)
        self.assertGreater(pl["timeSeconds"], 600)
        self.assertGreater(pl["filamentG"], 20)
        self.assertTrue(pl["timeText"])
        self.assertTrue(all(os.path.isfile(g) for g in pl["gcodePaths"]))
        self.assertFalse(any("not placed" in w or "past the printable" in w for w in pl["warnings"]), pl["warnings"])

    # ------------------------------------------------------------ real model

    @unittest.skipUnless(os.path.exists(REINDEER), "reindeer model not available")
    def test_14_reindeer_smoke(self):
        t = time.time()
        s = self.run_ok("seams", "seams:reindeer", path=REINDEER, count=8)
        z = [c for c in s if c["normal"] == [0.0, 0.0, 1.0]]
        self.assertTrue(z, s)
        best = z[0]
        r = self.run_ok("split", "split:reindeer dowel", **{
            "in": REINDEER, "outDir": self.p("reindeer"), "cuts": [{"origin": best["origin"], "normal": best["normal"]}],
            "connector": {"type": "dowel", "diameterMm": 5, "lengthMm": 20, "clearanceMm": 0.15, "count": "auto"}})
        parts = [p for p in r["parts"] if p["kind"] == "part"]
        self.assertGreaterEqual(len(parts), 2)
        for p in r["parts"]:
            self.assertTrue(p["stats"]["watertight"], p)
            self.assertAlmostEqual(p["stats"]["bounds"][0][2], 0.0, places=3)
        print(f"\n  reindeer: best Z seam z={best['origin'][2]:.1f} ({best['reason']}); "
              f"{len(parts)} parts + {sum(p['count'] for p in r['parts'] if p['kind'] == 'pin')} pins; "
              f"seams+split {time.time() - t:.1f}s; warnings={r['warnings']}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
