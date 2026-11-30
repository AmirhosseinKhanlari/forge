"""End-to-end tests for python/forge_worker.py (stdlib unittest).

Run:  python/.venv/bin/python -m unittest tests/python/test_worker.py -v
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PY = os.path.join(ROOT, "python", ".venv", "bin", "python")
WORKER = os.path.join(ROOT, "python", "forge_worker.py")
BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
FREECAD = "/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd"
REINDEER = os.environ.get("FORGE_TEST_REINDEER") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "local", "reindeer-150mm.obj")  # optional large real model; tests skip without it

TIMINGS: list[tuple[str, float]] = []


class Worker:
    def __init__(self):
        self.p = subprocess.Popen([PY if os.path.exists(PY) else sys.executable, "-I", WORKER],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  text=True, bufsize=1)
        self.n = 0

    def raw(self, line: str) -> dict:
        self.p.stdin.write(line + "\n")
        self.p.stdin.flush()
        out = self.p.stdout.readline()
        if not out:
            raise RuntimeError("worker died")
        return json.loads(out)  # every stdout line must be valid JSON

    def call(self, _op: str, _label: str | None = None, **args) -> dict:
        self.n += 1
        rid = f"r{self.n}"
        t = time.time()
        r = self.raw(json.dumps({"id": rid, "op": _op, "args": args}))
        TIMINGS.append((_label or _op, time.time() - t))
        assert r["id"] == rid, r
        return r

    def ok(self, _op: str, _label: str | None = None, **args):
        r = self.call(_op, _label, **args)
        if not r["ok"]:
            raise AssertionError(f"{_op} failed: {r['error']}\n{r.get('trace', '')}")
        return r["result"]

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=10)


STATS_KEYS = {"faces", "vertices", "bounds", "extents", "watertight", "bodies", "volumeCm3", "areaCm2"}


class WorkerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="forge_test_")
        cls.w = Worker()
        # L-shape: 10x10x30 column with a 30 mm arm at the top (overhang), built with worker ops
        cls.col = cls.path("col.stl")
        cls.arm = cls.path("arm.stl")
        cls.L = cls.path("L.stl")
        cls.w.ok("primitive", out=cls.col, shape="box", size=[10, 10, 30], at=[0, 0, 15])
        cls.w.ok("primitive", out=cls.arm, shape="box", size=[30, 10, 5], at=[10, 0, 27.5])
        cls.w.ok("boolean", a=cls.col, b=cls.arm, out=cls.L, op="union")

    @classmethod
    def tearDownClass(cls):
        cls.w.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)
        print("\nTimings:")
        for name, t in TIMINGS:
            print(f"  {name:<28s} {t:7.2f}s")

    @classmethod
    def path(cls, name):
        return os.path.join(cls.tmp, name)

    def assertStats(self, s):
        self.assertTrue(STATS_KEYS <= set(s), s)

    # ------------------------------------------------------------ protocol

    def test_00_ping_and_errors(self):
        self.assertEqual(self.w.ok("ping"), "pong")
        r = self.w.call("info", path=self.path("missing.stl"))
        self.assertFalse(r["ok"])
        self.assertIn("does not exist", r["error"])
        r = self.w.call("bogus")
        self.assertFalse(r["ok"])
        r = self.w.raw("this is not json")
        self.assertFalse(r["ok"])
        r = self.w.call("transform", **{"in": self.L, "out": self.path("x.stl"), "ops": [{"type": "spin"}]})
        self.assertFalse(r["ok"])
        self.assertEqual(self.w.ok("ping"), "pong")  # survived

    def test_01_info(self):
        s = self.w.ok("info", path=self.L)
        self.assertStats(s)
        self.assertTrue(s["watertight"])
        self.assertEqual(s["bodies"], 1)
        self.assertAlmostEqual(s["volumeCm3"], (10 * 10 * 30 + 20 * 10 * 5) / 1000, places=3)
        self.assertEqual(s["extents"], [30.0, 10.0, 30.0])

    def test_02_analyze(self):
        a = self.w.ok("analyze", path=self.L, bed=[256, 256, 256])
        self.assertStats(a)
        self.assertTrue(a["fitsBed"])
        self.assertGreater(a["overhangAreaPct"], 5)  # the arm's underside
        self.assertAlmostEqual(a["bedContactMm2"], 100, delta=2)
        self.assertEqual(a["floatingIslands"], [])
        self.assertEqual(a["holes"], 0)
        self.assertEqual(a["nonManifoldEdges"], 0)
        # a cube floating 10 mm above the L's arm -> one floating island, two bodies
        cube = self.path("float_cube.stl")
        both = self.path("L_float.stl")
        self.w.ok("primitive", out=cube, shape="box", size=[5, 5, 5], at=[20, 0, 45])
        self.w.ok("boolean", a=self.L, b=cube, out=both, op="union")
        a2 = self.w.ok("analyze", path=both, bed=[256, 256, 256], layer=0.2)
        self.assertEqual(len(a2["floatingIslands"]), 1, a2["floatingIslands"])
        isl = a2["floatingIslands"][0]
        self.assertAlmostEqual(isl["z"], 42.6, delta=0.3)
        self.assertAlmostEqual(isl["xy"][0], 20, delta=0.5)
        self.assertAlmostEqual(isl["areaMm2"], 25, delta=1)
        self.assertEqual(a2["bodies"], 2)
        self.assertTrue(any("floating" in w for w in a2["warnings"]))
        # doesn't fit a tiny bed
        a3 = self.w.ok("analyze", path=self.L, bed=[20, 20, 20])
        self.assertFalse(a3["fitsBed"])
        self.assertTrue(any("does not fit" in w for w in a3["warnings"]))

    def test_03_transform(self):
        out = self.path("t.glb")
        s = self.w.ok("transform", **{"in": self.L, "out": out, "ops": [
            {"type": "scale", "toHeight": 60}, {"type": "rotate", "axis": "z", "deg": 90},
            {"type": "mirror", "axis": "x"}, {"type": "translate", "vec": [5, 5, 5]}]})
        self.assertEqual(s["extents"], [20.0, 60.0, 60.0])
        self.assertTrue(s["watertight"])
        self.assertAlmostEqual(s["volumeCm3"], 2 * 2 * 2 * 4.0, places=2)  # positive => normals outward
        self.assertAlmostEqual(s["bounds"][0][2], 0.0, places=4)  # dropToBed
        self.assertAlmostEqual(s["bounds"][0][0] + s["bounds"][1][0], 0.0, places=4)  # centred
        s2 = self.w.ok("transform", **{"in": self.L, "out": self.path("t2.stl"),
                                       "ops": [{"type": "scale", "toSize": [15, 100, 100], "uniform": True}]})
        self.assertAlmostEqual(s2["extents"][0], 15, places=3)
        s3 = self.w.ok("transform", **{"in": self.L, "out": self.path("t3.stl"), "keepPosition": True,
                                       "ops": [{"type": "translate", "vec": [0, 0, 10]}]})
        self.assertAlmostEqual(s3["bounds"][0][2], 10, places=4)
        # Y-up -> Z-up normalisation with no ops
        s4 = self.w.ok("transform", **{"in": self.L, "out": self.path("t4.glb"), "ops": [], "zUpFromYUp": True})
        self.assertEqual(s4["extents"], [30.0, 30.0, 10.0])  # old Y (10) is now Z
        self.assertAlmostEqual(s4["bounds"][0][2], 0.0, places=4)

    def test_04_layflat(self):
        for mode in ("stable", "largestFace", "minSupport"):
            s = self.w.ok("layFlat", f"layFlat:{mode}", **{"in": self.L, "out": self.path(f"lf_{mode}.stl"),
                                                          "mode": mode})
            self.assertStats(s)
            self.assertEqual(len(s["rotation"]), 3)
            self.assertAlmostEqual(s["bounds"][0][2], 0, places=4)
        self.assertIn("candidates", s)
        self.assertGreaterEqual(len(s["candidates"]), 6)
        # the L lying on its side (extent z = 10) needs no support
        self.assertAlmostEqual(min(s["extents"]), 10, places=3)
        self.assertAlmostEqual(s["extents"][2], 10, places=3)

    def test_05_cut(self):
        od = self.path("cut")
        r = self.w.ok("cut", **{"in": self.L, "outDir": od, "origin": [0, 0, 15], "normal": [0, 0, 1],
                                "cap": True, "layFlat": True})
        self.assertEqual(len(r["parts"]), 2)
        vol = 0
        for p in r["parts"]:
            self.assertTrue(os.path.isfile(p["path"]))
            self.assertTrue(p["stats"]["watertight"])
            self.assertAlmostEqual(p["stats"]["bounds"][0][2], 0, places=4)
            vol += p["stats"]["volumeCm3"]
        self.assertAlmostEqual(vol, 4.0, places=3)
        r2 = self.w.call("cut", **{"in": self.L, "outDir": od, "origin": [0, 0, 500], "normal": [0, 0, 1]})
        self.assertFalse(r2["ok"])

    def test_06_symmetrize(self):
        s = self.w.ok("symmetrize", **{"in": self.L, "out": self.path("sym.stl"), "axis": "x", "keep": "positive"})
        self.assertTrue(s["watertight"])
        self.assertEqual(s["bodies"], 1)
        # bbox x centre is 10 -> plane x=10; positive half [10,25] mirrored -> [-5,25]
        self.assertAlmostEqual(s["bounds"][0][0], -5, places=3)
        self.assertAlmostEqual(s["bounds"][1][0], 25, places=3)

    def test_07_repair(self):
        # write a broken box: one face missing + one duplicate face
        code = ("m = trimesh.creation.box(extents=[10,10,10])\n"
                "f = np.vstack([m.faces[1:], m.faces[2:3]])\n"
                "trimesh.Trimesh(m.vertices, f, process=False).export(workdir + '/broken.stl')\n"
                "result = len(f)")
        r = self.w.ok("runPython", code=code, workdir=self.tmp)
        self.assertEqual(r["result"], 12)
        broken = self.path("broken.stl")
        a = self.w.ok("analyze", path=broken)
        self.assertFalse(a["watertight"])
        self.assertGreaterEqual(a["holes"], 1)
        rep = self.w.ok("repair", **{"in": broken, "out": self.path("fixed.stl")})
        self.assertTrue(rep["stats"]["watertight"])
        self.assertFalse(rep["report"]["before"]["watertight"])
        self.assertTrue(rep["report"]["after"]["watertight"])
        self.assertAlmostEqual(rep["stats"]["volumeCm3"], 1.0, places=3)

    def test_08_simplify_smooth(self):
        sph = self.path("sphere.stl")
        s0 = self.w.ok("primitive", out=sph, shape="sphere", size=[40], at=[0, 0, 20])
        self.assertGreater(s0["faces"], 4000)
        s = self.w.ok("simplify", **{"in": sph, "out": self.path("sphere_s.stl"), "targetFaces": 800})
        self.assertLessEqual(s["faces"], 900)
        self.assertTrue(s["watertight"])
        for method in ("taubin", "laplacian", "humphrey"):
            s2 = self.w.ok("smooth", f"smooth:{method}", **{"in": self.L, "out": self.path(f"sm_{method}.stl"),
                                                           "iterations": 5, "method": method})
            self.assertEqual(s2["faces"], self.w.ok("info", path=self.L)["faces"])

    def test_09_hollow(self):
        cube = self.path("cube40.stl")
        self.w.ok("primitive", out=cube, shape="box", size=[40, 40, 40], at=[0, 0, 20])
        s = self.w.ok("hollow", **{"in": cube, "out": self.path("hollow.stl"), "wallMm": 3, "drainHoleMm": 4})
        self.assertTrue(s["watertight"])
        # solid 64 cm3, cavity ~34^3 = 39 cm3 minus drain
        self.assertLess(s["volumeCm3"], 35)
        self.assertGreater(s["volumeCm3"], 18)
        self.assertGreater(s["innerVolumeCm3"], 30)
        self.assertTrue(any("drain" in n for n in s["notes"]))

    def test_10_boolean_primitives(self):
        for shape, size in (("cylinder", [10, 20]), ("cone", [10, 20]), ("cone", [10, 20, 4]), ("sphere", [8])):
            s = self.w.ok("primitive", f"primitive:{shape}", out=self.path(f"p_{shape}{len(size)}.stl"),
                          shape=shape, size=size, at=[0, 0, 0])
            self.assertTrue(s["watertight"], shape)
        hole = self.path("peg.stl")
        self.w.ok("primitive", out=hole, shape="cylinder", size=[4, 100], at=[0, 0, 15])
        d = self.w.ok("boolean", a=self.L, b=hole, out=self.path("L_hole.stl"), op="difference")
        self.assertTrue(d["watertight"])
        self.assertLess(d["volumeCm3"], 4.0)
        i = self.w.ok("boolean", a=self.L, b=hole, out=self.path("L_int.stl"), op="intersection")
        self.assertAlmostEqual(i["volumeCm3"] + d["volumeCm3"], 4.0, places=2)

    def test_11_split_bodies(self):
        both = self.path("two.stl")
        c1, c2 = self.path("c1.stl"), self.path("c2.stl")
        self.w.ok("primitive", out=c1, shape="box", size=[5, 5, 5], at=[0, 0, 0])
        self.w.ok("primitive", out=c2, shape="box", size=[8, 8, 8], at=[20, 0, 0])
        self.w.ok("boolean", a=c1, b=c2, out=both, op="union")
        r = self.w.ok("splitBodies", **{"in": both, "outDir": self.path("split")})
        self.assertEqual(len(r["parts"]), 2)
        self.assertAlmostEqual(r["parts"][0]["stats"]["volumeCm3"], 0.512, places=3)  # largest first

    def test_12_export(self):
        for fmt in ("stl", "obj", "glb", "3mf", "ply", "off"):
            out = self.path(f"export/L.{fmt}")
            r = self.w.ok("export", f"export:{fmt}", **{"in": self.L, "out": out, "format": fmt})
            self.assertTrue(os.path.getsize(r["path"]) > 0, fmt)
            back = self.w.ok("info", path=r["path"])
            self.assertAlmostEqual(back["volumeCm3"], 4.0, places=2)
            if fmt == "glb":  # exported Y-up: model height (30 in Z) now along Y
                self.assertAlmostEqual(back["extents"][1], 30.0, places=3)
                self.assertAlmostEqual(back["extents"][2], 10.0, places=3)

    @unittest.skipUnless(os.path.exists(FREECAD), "FreeCAD not installed")
    def test_13_export_step(self):
        r = self.w.ok("export", "export:step", **{"in": self.L, "out": self.path("export/L.step"), "format": "step"})
        with open(r["path"]) as f:
            self.assertIn("ISO-10303-21", f.read(200))

    def test_14_run_python(self):
        r = self.w.ok("runPython", code=f"m = forge.load({self.L!r})\nprint('faces', len(m.faces))\n"
                                        "result = {'vol': m.volume, 'info': forge.info(m)}")
        self.assertIn("faces", r["stdout"])
        self.assertAlmostEqual(r["result"]["vol"], 4000, places=2)
        r = self.w.call("runPython", code="print('before'); 1/0")
        self.assertFalse(r["ok"])
        self.assertIn("ZeroDivisionError", r["error"])
        self.assertIn("before", r["error"])
        r = self.w.ok("runPython", code="r = forge.op('info', path=%r)\nresult = r['faces']" % self.L)
        self.assertGreater(r["result"], 0)

    def test_15_printers(self):
        ps = self.w.ok("printers", bambuResources="/Applications/BambuStudio.app/Contents/Resources") \
            if os.path.isdir("/Applications/BambuStudio.app") else None
        if ps is None:
            self.skipTest("Bambu Studio not installed")
        ids = {p["id"]: p for p in ps}
        self.assertIn("Bambu Lab P2S 0.4 nozzle", ids)
        p = ids["Bambu Lab P2S 0.4 nozzle"]
        self.assertEqual(p["model"], "Bambu Lab P2S")
        self.assertEqual(p["nozzle"], 0.4)
        self.assertEqual(p["bed"][:2], [256.0, 256.0])
        self.assertFalse(any("template" in i for i in ids))

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_16_slice(self):
        od = self.path("slice")
        r = self.w.ok("slice", **{"in": self.L, "printerId": "Bambu Lab P2S 0.4 nozzle", "outDir": od,
                                  "bambuStudio": BAMBU, "exportProject": True,
                                  "settings": {"layerHeight": 0.2, "supports": "build-plate", "supportType": "tree",
                                               "supportAngle": 30, "walls": 2, "infillPct": 15,
                                               "infillPattern": "grid", "filament": "Bambu PLA Basic"}})
        self.assertTrue(r["ok"])
        self.assertGreater(r["timeSeconds"], 60)
        self.assertGreater(r["filamentG"], 1.5)
        self.assertGreaterEqual(r["layers"], 150)
        self.assertTrue(os.path.isfile(r["gcodePath"]))
        self.assertTrue(os.path.isfile(r["projectPath"]))
        self.assertEqual(r["settings"]["layerHeight"], 0.2)
        self.assertEqual(r["settings"]["supports"], "build-plate")
        self.assertIn("supportPreviewPath", r)
        self.assertGreater(r["supportG"], 0)
        size = os.path.getsize(r["supportPreviewPath"])
        self.assertEqual(size % 20, 0)
        import numpy as np
        segs = np.fromfile(r["supportPreviewPath"], "<f4").reshape(-1, 5)
        # supports sit under the arm (model coords: x in ~[5, 30], z below 25)
        self.assertGreater(np.median(segs[:, 0]), 3)
        self.assertLess(segs[:, 4].max(), 26)


if __name__ == "__main__":
    unittest.main(verbosity=2)
