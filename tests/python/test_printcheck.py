"""End-to-end tests for the print-readiness ops in python/forge/printcheck.py (stdlib unittest via the worker).

Run:  python/.venv/bin/python -m unittest tests/python/test_printcheck.py -v
"""
from __future__ import annotations

import glob
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PY = os.path.join(ROOT, "python", ".venv", "bin", "python")
WORKER = os.path.join(ROOT, "python", "forge_worker.py")
BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
PRINTER = "Bambu Lab P2S 0.4 nozzle"
REINDEER_GLB = os.path.expanduser("~/Forge/Projects/reindeer-test/models/v1.glb")
REINDEER_GCODES = sorted(glob.glob(os.path.expanduser("~/Forge/Projects/reindeer-test/slices/*/plate_1.gcode")))

TIMINGS: list[tuple[str, float]] = []


def glb_height(path):
    import trimesh
    m = trimesh.load(path, force="mesh", process=False)
    return float(m.extents[2])


class Worker:
    def __init__(self):
        self.p = subprocess.Popen([PY if os.path.exists(PY) else sys.executable, "-I", WORKER],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  text=True, bufsize=1)
        self.n = 0

    def call(self, _op: str, _label: str | None = None, **args) -> dict:
        self.n += 1
        rid = f"r{self.n}"
        t = time.time()
        self.p.stdin.write(json.dumps({"id": rid, "op": _op, "args": args}) + "\n")
        self.p.stdin.flush()
        out = self.p.stdout.readline()
        if not out:
            raise RuntimeError("worker died")
        r = json.loads(out)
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

# Meshes are built in the worker with manifold3d so they are exact, closed solids.
BUILD = r"""
import manifold3d as m3
def box(x0, y0, z0, x1, y1, z1):
    return m3.Manifold.cube([x1 - x0, y1 - y0, z1 - z0]).translate([x0, y0, z0])
def tm(man):
    mm = man.to_mesh()
    return trimesh.Trimesh(np.asarray(mm.vert_properties)[:, :3], np.asarray(mm.tri_verts), process=True)
def put(name, mesh):
    mesh.export(os.path.join(workdir, name))
# box with a 0.5 mm fin on top
put('fin.stl', tm(box(-10, -10, 0, 10, 10, 10) + box(-6, -0.25, 10, 6, 0.25, 18)))
put('box20.stl', tm(box(-10, -10, 0, 10, 10, 10)))
# comb of 0.4 mm fins 0.05 mm apart (like hair strands / cloth folds): thickening can only make it worse
put('comb.stl', trimesh.util.concatenate([trimesh.load(os.path.join(workdir, 'box20.stl'))] + [
    trimesh.creation.box(extents=[0.4, 12, 8], transform=trimesh.transformations.translation_matrix([-5.8 + i * 0.45, 0, 14])) for i in range(26)]))
# L: 10x10x30 column with a 30 mm arm at the top
put('L.stl', tm(box(-5, -5, 0, 5, 5, 30) + box(-5, -5, 25, 25, 5, 30)))
# box + floating speck + internal shell (separate shells, concatenated)
main = trimesh.creation.box(extents=[20, 20, 20]); main.apply_translation([0, 0, 10])
speck = trimesh.creation.box(extents=[0.6, 0.6, 0.6]); speck.apply_translation([30, 0, 5])
inner = trimesh.creation.box(extents=[5, 5, 5]); inner.apply_translation([0, 0, 10])
put('messy.stl', trimesh.util.concatenate([main, speck, inner]))
sph = trimesh.creation.icosphere(subdivisions=5, radius=20); sph.apply_translation([0, 0, 20])
put('sphere.stl', sph)
cyl = trimesh.creation.cylinder(radius=3, height=80, sections=48); cyl.apply_translation([0, 0, 40])
put('pole.stl', cyl)
put('slab.stl', tm(box(-20, -20, 0, 20, 20, 10)))
# box with a dome on top and a dome on its +x side (orientation test)
domes = box(-10, -10, 0, 10, 10, 20) + m3.Manifold.sphere(8, 96).translate([0, 0, 20]) \
    + m3.Manifold.sphere(8, 96).translate([10, 0, 10])
put('domes.stl', tm(domes))
# slicer test piece: plate + 0.2 mm fin + column with a 20 mm unsupported arm
piece = box(-20, -12, 0, 20, 12, 2) + box(-14.1, -6, 2, -13.9, 6, 10) + box(-2, -5, 2, 8, 5, 20) \
    + box(8, -5, 16, 28, 5, 20)
put('piece.stl', tm(piece))
result = 'ok'
"""


def glb_accessor_count(path: str) -> int:
    with open(path, "rb") as f:
        head = f.read(20)
        assert head[:4] == b"glTF"
        jlen, jtype = struct.unpack("<II", head[12:20])
        assert jtype == 0x4E4F534A
        doc = json.loads(f.read(jlen))
    n = 0
    for mesh in doc["meshes"]:
        for prim in mesh["primitives"]:
            n += doc["accessors"][prim["attributes"]["POSITION"]]["count"]
    return n


def load_vertices(path: str) -> np.ndarray:
    import trimesh
    return np.asarray(trimesh.load(path, force="mesh", process=True).vertices, float)


class PrintcheckTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="forge_pc_test_")
        cls.w = Worker()
        cls.w.ok("runPython", "build meshes", code=BUILD, workdir=cls.tmp)

    @classmethod
    def tearDownClass(cls):
        cls.w.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)
        print("\nTimings:")
        for name, t in TIMINGS:
            print(f"  {name:<32s} {t:7.2f}s")

    @classmethod
    def path(cls, name):
        return os.path.join(cls.tmp, name)

    def assertStats(self, s):
        self.assertTrue(STATS_KEYS <= set(s), s)

    def assertMatrixMaps(self, M, src, dst, mask_fn=None, tol=1e-3):
        """Every (selected) input vertex transformed by M lands on an output vertex."""
        from scipy.spatial import cKDTree
        M = np.asarray(M, float)
        self.assertEqual(M.shape, (4, 4))
        self.assertTrue(np.allclose(M[3], [0, 0, 0, 1]))
        a = load_vertices(src)
        a = a @ M[:3, :3].T + M[:3, 3]
        if mask_fn is not None:
            a = a[mask_fn(a)]
        self.assertGreater(len(a), 0)
        d, _ = cKDTree(load_vertices(dst)).query(a)
        self.assertLess(float(d.max()), tol)

    # ------------------------------------------------------------ thickness

    def test_01_thickness_glb_roundtrip(self):
        glb = self.path("fin.glb")
        t = self.w.ok("transform", **{"in": self.path("fin.stl"), "out": glb, "ops": []})
        self.assertMatrixMaps(t["matrix"], self.path("fin.stl"), glb)
        out = self.path("fin_thick.bin")
        r = self.w.ok("thickness", path=glb, out=out, nozzleMm=0.4)
        n_acc = glb_accessor_count(glb)
        self.assertEqual(r["vertexCount"], n_acc)
        self.assertEqual(os.path.getsize(out), 4 * n_acc)
        vals = np.fromfile(out, "<f4")
        self.assertTrue(np.all(np.isfinite(vals)))
        self.assertAlmostEqual(r["minMm"], 0.5, delta=0.1)
        self.assertGreater(r["thinPct"], 5)
        self.assertGreaterEqual(len(r["thinRegions"]), 1)
        reg = r["thinRegions"][0]
        self.assertAlmostEqual(reg["minMm"], 0.5, delta=0.1)
        self.assertGreater(reg["at"][2], 10)  # on the fin (box top is z=10 after re-seat)
        self.assertLess(abs(reg["at"][1]), 1)
        self.assertGreater(reg["areaMm2"], 50)
        # plain box: no thin regions; STL input gives one value per STL vertex (triangle soup)
        r2 = self.w.ok("thickness", path=self.path("box20.stl"), out=self.path("box_thick.bin"))
        self.assertEqual(r2["thinRegions"], [])
        self.assertEqual(r2["thinPct"], 0)
        self.assertGreater(r2["minMm"], 9.5)
        self.assertEqual(os.path.getsize(self.path("box_thick.bin")), 4 * r2["vertexCount"])

    def test_02_thicken(self):
        out = self.path("fin_thick.stl")
        r = self.w.ok("thicken", **{"in": self.path("fin.stl"), "out": out, "minMm": 1.2})
        self.assertStats(r)
        self.assertTrue(r["watertight"])
        self.assertAlmostEqual(r["beforeMinMm"], 0.5, delta=0.1)
        self.assertGreaterEqual(r["afterMinMm"], 1.05)
        self.assertGreater(r["thickenedAreaMm2"], 100)
        self.assertEqual(r["matrix"], [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])
        t = self.w.ok("thickness", path=out, out=self.path("fin_thick2.bin"))
        self.assertGreaterEqual(t["minMm"], 1.05)
        self.assertEqual(t["thinRegions"], [])
        # the box itself is unchanged in size; volume grew by roughly the added fin material
        self.assertAlmostEqual(r["extents"][2], 18, delta=0.8)
        self.assertGreater(r["volumeCm3"], 4.0 + 0.04)

    def test_02b_thicken_refuses_when_it_would_damage(self):
        out = self.path("comb_thick.stl")
        r = self.w.call("thicken", **{"in": self.path("comb.stl"), "out": out, "minMm": 1.2})
        self.assertFalse(r["ok"], "thickening packed fins must be refused, not inflate the model")
        self.assertIn("can't safely", r["error"])
        self.assertFalse(os.path.exists(out), "no output file when refused")

    # ------------------------------------------------------------ cleanup

    def test_03_cleanup_shells(self):
        out = self.path("messy_clean.stl")
        r = self.w.ok("cleanup", **{"in": self.path("messy.stl"), "out": out})
        self.assertStats(r)
        rep = r["report"]
        self.assertEqual(rep["removedShells"], 1)
        self.assertEqual(rep["removedInternalShells"], 1)
        self.assertEqual(r["bodies"], 1)
        self.assertAlmostEqual(r["volumeCm3"], 8.0, places=2)
        self.assertEqual(rep["flattenedMm"], 0)  # flat box bottom: nothing to flatten
        self.assertNotIn("decimatedFrom", rep)
        self.assertMatrixMaps(r["matrix"], out, out)  # sanity: matrix is a rigid translation
        main_mask = lambda a: (np.abs(a[:, 0]) <= 10.01) & (np.abs(a[:, 1]) <= 10.01)  # noqa: E731
        M = np.asarray(r["matrix"])
        self.assertTrue(np.allclose(M[:3, :3], np.eye(3)))
        self.assertMatrixMaps(r["matrix"], self.path("messy.stl"), out,
                              mask_fn=lambda a: main_mask(a) & ((np.abs(a[:, 0]) > 3) | (np.abs(a[:, 2] - 10) > 3)))

    def test_04_cleanup_flatten_base(self):
        out = self.path("sphere_flat.stl")
        r = self.w.ok("cleanup", **{"in": self.path("sphere.stl"), "out": out, "flattenBaseMm": "auto"})
        rep = r["report"]
        self.assertGreater(rep["flattenedMm"], 0)
        self.assertLessEqual(rep["flattenedMm"], 1.5)
        self.assertLess(rep["contactBeforeMm2"], 20)
        self.assertGreaterEqual(rep["contactAfterMm2"], 50)
        self.assertTrue(r["watertight"])
        self.assertAlmostEqual(r["bounds"][0][2], 0, places=4)
        self.assertAlmostEqual(r["extents"][2], 40 - rep["flattenedMm"], delta=0.05)
        cut = rep["flattenedMm"]
        self.assertAlmostEqual(r["matrix"][2][3], -cut, delta=1e-3)
        self.assertMatrixMaps(r["matrix"], self.path("sphere.stl"), out, mask_fn=lambda a: a[:, 2] > 0.01)
        r2 = self.w.ok("cleanup", **{"in": self.path("sphere.stl"), "out": self.path("sphere_flat1.stl"),
                                     "flattenBaseMm": 1.0, "smoothIterations": 2, "maxFaces": 5000})
        self.assertAlmostEqual(r2["report"]["flattenedMm"], 1.0)
        self.assertAlmostEqual(r2["extents"][2], 39, delta=0.1)
        self.assertGreater(r2["report"]["decimatedFrom"], 19000)  # icosphere(5) minus the cut cap region
        self.assertLessEqual(r2["faces"], 5200)
        r3 = self.w.ok("cleanup", **{"in": self.path("sphere.stl"), "out": self.path("sphere_noflat.stl"),
                                     "flattenBaseMm": 0})
        self.assertEqual(r3["report"]["flattenedMm"], 0)

    # ------------------------------------------------------------ stability

    def test_05_stability(self):
        pole = self.w.ok("stability", path=self.path("pole.stl"), bed=[256, 256, 256])
        self.assertEqual(pole["wobbleRisk"], "high")
        self.assertGreater(pole["heightToBase"], 10)
        self.assertAlmostEqual(pole["com"][2], 40, delta=0.5)
        self.assertGreater(pole["comMarginMm"], 2.5)
        self.assertTrue(any("brim" in s.lower() for s in pole["recommendations"]))
        slab = self.w.ok("stability", path=self.path("slab.stl"), bed=[256, 256, 256])
        self.assertEqual(slab["wobbleRisk"], "low")
        self.assertEqual(slab["tipRisk"], "low")
        self.assertAlmostEqual(slab["baseHullAreaMm2"], 1600, delta=5)
        self.assertAlmostEqual(slab["comMarginMm"], 20, delta=0.1)
        # L: the arm puts the COM near the edge of the 10x10 column footprint
        L = self.w.ok("stability", path=self.path("L.stl"), bed=[256, 256, 256])
        self.assertEqual(L["tipRisk"], "high")
        self.assertLess(L["comMarginMm"], 2)
        for k in ("com", "baseHullAreaMm2", "comMarginMm", "heightToBase", "tipRisk", "wobbleRisk",
                  "recommendations"):
            self.assertIn(k, L)

    # ------------------------------------------------------------ orient

    def test_06_orient(self):
        before = self.w.ok("analyze", path=self.path("L.stl"))
        out = self.path("L_orient.stl")
        r = self.w.ok("orient", **{"in": self.path("L.stl"), "out": out})
        self.assertStats(r)
        self.assertLess(r["overhangAreaMm2"], 5)
        self.assertGreater(before["overhangAreaPct"], 5)
        self.assertTrue(r["feasible"])
        self.assertLessEqual(len(r["candidates"]), 8)
        self.assertEqual(len(r["rotation"]), 3)
        self.assertAlmostEqual(r["bounds"][0][2], 0, places=4)
        self.assertMatrixMaps(r["matrix"], self.path("L.stl"), out)
        # domes: protecting one dome makes the optimizer point that dome up
        for name, pt, n, axis in (("top", [0, 0, 28], [0, 0, 1], [0, 0, 1]),
                                  ("side", [18, 0, 10], [1, 0, 0], [1, 0, 0])):
            o = self.w.ok("orient", f"orient:{name}", **{"in": self.path("domes.stl"), "out": self.path(f"d_{name}.stl"),
                                                        "protect": [{"point": pt, "normal": n, "radiusMm": 9}],
                                                        "overhangAngle": 40})
            M = np.asarray(o["matrix"])
            up = M[:3, :3] @ np.array(axis, float)
            self.assertGreater(up[2], 0.99, (name, up, o["candidates"][:2]))
            self.assertLess(o["protectedOverhangMm2"], 1)
            self.assertTrue(o["feasible"])
            self.assertGreater(o["overhangAreaMm2"], 10)  # the other dome still overhangs
            self.assertMatrixMaps(o["matrix"], self.path("domes.stl"), self.path(f"d_{name}.stl"), tol=2e-3)

    # ------------------------------------------------------------ band / calibration / layFlat matrix

    def test_07_band(self):
        out = self.path("L_band.stl")
        r = self.w.ok("band", **{"in": self.path("L.stl"), "out": out, "zFrom": 10, "zTo": 20})
        self.assertTrue(r["watertight"])
        self.assertAlmostEqual(r["extents"][2], 10, places=3)
        self.assertAlmostEqual(r["volumeCm3"], 1.0, places=3)
        self.assertAlmostEqual(r["bounds"][0][2], 0, places=4)
        self.assertAlmostEqual(r["matrix"][2][3], -10, places=4)
        sb = self.path("sphere_band.stl")
        r1 = self.w.ok("band", **{"in": self.path("sphere.stl"), "out": sb, "zFrom": 10, "zTo": 20})
        self.assertAlmostEqual(r1["extents"][2], 10, places=3)
        self.assertMatrixMaps(r1["matrix"], self.path("sphere.stl"), sb,
                              mask_fn=lambda a: (a[:, 2] > 1e-3) & (a[:, 2] < 10 - 1e-3))
        bad = self.w.call("band", **{"in": self.path("L.stl"), "out": out, "zFrom": 50, "zTo": 60})
        self.assertFalse(bad["ok"])

    def test_08_layflat_matrix(self):
        out = self.path("L_lf.stl")
        r = self.w.ok("layFlat", **{"in": self.path("L.stl"), "out": out, "mode": "minSupport"})
        self.assertMatrixMaps(r["matrix"], self.path("L.stl"), out)
        out2 = self.path("L_tf.stl")
        r2 = self.w.ok("transform", **{"in": self.path("L.stl"), "out": out2, "ops": [
            {"type": "rotate", "axis": "z", "deg": 30}, {"type": "scale", "factor": 2},
            {"type": "mirror", "axis": "x"}, {"type": "translate", "vec": [3, 4, 5]}]})
        self.assertMatrixMaps(r2["matrix"], self.path("L.stl"), out2)
        # a known point: the L's arm tip corner (25, 5, 30)
        M = np.asarray(r2["matrix"])
        p = M @ np.array([25, 5, 30, 1.0])
        d = np.linalg.norm(load_vertices(out2) - p[:3], axis=1).min()
        self.assertLess(d, 1e-3)
        r3 = self.w.ok("transform", **{"in": self.path("L.stl"), "out": self.path("L_yup.stl"), "ops": [],
                                       "zUpFromYUp": True})
        self.assertMatrixMaps(r3["matrix"], self.path("L.stl"), self.path("L_yup.stl"))

    def test_09_calibration_models(self):
        for kind in ("overhang", "tolerance", "minFeature", "bridge"):
            out = self.path(f"calib_{kind}.stl")
            r = self.w.ok("calibrationModel", f"calibration:{kind}", kind=kind, out=out, nozzleMm=0.4)
            self.assertStats(r)
            self.assertTrue(r["watertight"], kind)
            self.assertTrue(r["description"] and r["howToRead"])
            self.assertLess(max(r["extents"]), 80)
            self.assertAlmostEqual(r["bounds"][0][2], 0, places=4)
        tol = self.w.ok("info", path=self.path("calib_tolerance.stl"))
        self.assertEqual(tol["bodies"], 7)  # plate + 6 loose pins
        self.assertFalse(self.w.call("calibrationModel", kind="nope", out=self.path("x.stl"))["ok"])

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_10_calibration_print_time(self):
        for kind in ("overhang", "tolerance", "minFeature", "bridge"):
            path = self.path(f"calib_{kind}.stl")
            if not os.path.exists(path):
                self.w.ok("calibrationModel", kind=kind, out=path)
            r = self.w.ok("slice", f"slice:calib:{kind}", **{
                "in": path, "printerId": PRINTER, "outDir": self.path(f"slice_calib_{kind}"), "exportProject": False,
                "settings": {"layerHeight": 0.2, "supports": "none", "filament": "Bambu PLA Basic"}})
            # the piece itself; timeSeconds also counts the P2S start sequence (~7 min of levelling/heating)
            self.assertLess(r["modelTimeSeconds"], 600, (kind, r["timeText"]))

    # ------------------------------------------------------------ G-code report

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_11_gcode_report(self):
        piece = self.path("piece.stl")
        od = self.path("slice_piece")
        s = self.w.ok("slice", "slice:piece", **{
            "in": piece, "printerId": PRINTER, "outDir": od, "exportProject": False,
            "settings": {"layerHeight": 0.2, "supports": "none", "walls": 2, "infillPct": 15,
                         "filament": "Bambu PLA Basic", "brim": "none"}})
        self.assertIn("gcodePath", s)
        self.assertIn("modelOffset", s)
        self.assertEqual(s["settings"]["brim"], "none")
        rep = self.w.ok("gcodeReport", **{"gcode": s["gcodePath"], "model": piece, "modelOffset": s["modelOffset"],
                                          "outDir": od, "lineWidth": 0.42})
        self.assertEqual(rep["featureTypes"][0], "Outer wall")
        self.assertEqual(len(rep["featureTypes"]), 11)
        self.assertEqual(rep["layerCount"], s["layers"])
        tp = np.fromfile(rep["toolpathsPath"], "<f4")
        self.assertEqual(tp.size % 6, 0)
        tp = tp.reshape(-1, 6)
        self.assertLessEqual(len(tp), 400_000)
        # toolpaths are in model coordinates: within the piece's bounds (x -20..28, y -12..12)
        self.assertGreater(tp[:, [0, 2]].min(), -20.6)
        self.assertLess(tp[:, [0, 2]].max(), 28.6)
        self.assertLess(np.abs(tp[:, [1, 3]]).max(), 12.6)
        self.assertLess(tp[:, 4].max(), 20.01)
        self.assertTrue(set(np.unique(tp[:, 5]).astype(int)) <= set(range(11)))
        # the 0.2 mm fin at x=-14 is dropped by the slicer
        fin = [i for i in rep["missing"] if abs(i["at"][0] + 14) < 1.5 and 2 <= i["at"][2] <= 10.5]
        self.assertEqual(len(fin), 1, rep["missing"])
        self.assertEqual(fin[0]["severity"], "red")
        self.assertEqual(fin[0]["kind"], "missing")
        self.assertGreater(fin[0]["sizeMm"], 5)
        # nothing else of note is missing
        self.assertLessEqual(len([i for i in rep["missing"] if i["severity"] == "red"]), 1, rep["missing"])
        # the unsupported arm (x 8..28, underside at z=16) prints into air
        arm = [i for i in rep["air"] if 8 <= i["at"][0] <= 29 and 15.5 <= i["at"][2] <= 17.5]
        self.assertGreaterEqual(len(arm), 1, rep["air"])
        self.assertEqual(arm[0]["severity"], "red")
        self.assertFalse([i for i in rep["air"] if i["at"][2] < 15], rep["air"])
        for i in rep["missing"] + rep["air"]:
            self.assertEqual(set(i) - {"kind", "severity", "at", "z", "sizeMm", "message"}, set())
        self.assertIsInstance(rep["smallLayers"], list)
        self.assertLessEqual(len(rep["smallLayers"]), 50)
        # the thin top of the column+arm (z 16-20) is a small, fast layer
        self.assertTrue(all(sl["seconds"] < 6 for sl in rep["smallLayers"]))
        self.assertEqual(rep["supportContacts"], [])

        # with supports (+ brim and a raw override) the arm is carried and contacts appear under it
        od2 = self.path("slice_piece_sup")
        s2 = self.w.ok("slice", "slice:piece+supports", **{
            "in": piece, "printerId": PRINTER, "outDir": od2, "exportProject": False,
            "settings": {"layerHeight": 0.2, "supports": "everywhere", "supportType": "normal",
                         "filament": "Bambu PLA Basic", "brim": "outer",
                         "overrides": {"outer_wall_speed": "123"}}})
        with open(s2["gcodePath"], errors="replace") as f:
            head = f.read(200_000)
        self.assertIn("; brim_type = outer_only", head)
        self.assertIn("; outer_wall_speed = 123", head)
        self.assertEqual(s2["settings"]["overrides"], {"outer_wall_speed": "123"})
        rep2 = self.w.ok("gcodeReport", "gcodeReport:supports", **{
            "gcode": s2["gcodePath"], "model": piece, "modelOffset": s2["modelOffset"], "outDir": od2})
        C = np.asarray(rep2["supportContacts"])
        self.assertGreater(len(C), 20)
        self.assertLessEqual(len(C), 2000)
        top = C[C[:, 2] > 10]
        self.assertGreater(len(top), 10)
        self.assertTrue(np.all((top[:, 0] > 7) & (top[:, 0] < 29)), top[:5])
        self.assertTrue(np.all(np.abs(top[:, 2] - 15.6) < 0.8), np.unique(top[:, 2]))
        arm2 = [i for i in rep2["air"] if 8 <= i["at"][0] <= 29 and 15.5 <= i["at"][2] <= 17.5
                and i["severity"] == "red"]
        self.assertEqual(arm2, [], rep2["air"])
        tp2 = np.fromfile(rep2["toolpathsPath"], "<f4").reshape(-1, 6)
        self.assertIn(7, set(tp2[:, 5].astype(int)))  # support
        self.assertIn(10, set(tp2[:, 5].astype(int)))  # brim -> Other

    def test_12_errors(self):
        r = self.w.call("thickness", path=self.path("missing.glb"), out=self.path("x.bin"))
        self.assertFalse(r["ok"])
        r = self.w.call("gcodeReport", gcode=self.path("piece.stl"), model=self.path("piece.stl"),
                        modelOffset=[1], outDir=self.path("x"))
        self.assertFalse(r["ok"])
        self.assertIn("modelOffset", r["error"])
        r = self.w.call("cleanup", **{"in": self.path("L.stl"), "out": self.path("x.stl"), "flattenBaseMm": "flat"})
        self.assertFalse(r["ok"])

    # ------------------------------------------------------------ real model timings

    @unittest.skipUnless(os.path.exists(REINDEER_GLB), "reindeer test project not present")
    def test_13_reindeer_timings(self):
        t = time.time()
        r = self.w.ok("thickness", "thickness:reindeer", path=REINDEER_GLB, out=self.path("reindeer_thick.bin"))
        dt = time.time() - t
        self.assertEqual(r["vertexCount"], glb_accessor_count(REINDEER_GLB))
        self.assertLess(dt, 5.0)
        # slice our own copy: never depend on the user's live projects (they edit and re-slice them)
        if not os.path.exists(BAMBU):
            self.skipTest("Bambu Studio not installed")
        sl = self.w.ok("slice", "slice:reindeer", **{"in": REINDEER_GLB, "printerId": "Bambu Lab P2S 0.4 nozzle",
                       "outDir": self.path("reindeer_slice"), "exportProject": False,
                       "settings": {"layerHeight": 0.2, "supports": "build-plate", "supportType": "tree", "supportAngle": 20,
                                    "walls": 2, "infillPct": 10, "infillPattern": "gyroid", "filament": "Bambu PLA Basic"}})
        height = glb_height(REINDEER_GLB)
        t = time.time()
        rep = self.w.ok("gcodeReport", "gcodeReport:reindeer", gcode=sl["gcodePath"], model=REINDEER_GLB,
                        modelOffset=sl["modelOffset"], outDir=self.path("reindeer_report"))
        dt = time.time() - t
        self.assertLess(dt, 25.0)
        self.assertGreater(rep["layerCount"], int(height / 0.2 * 0.9))  # ~one layer per 0.2 mm of height
        self.assertLessEqual(len(rep["supportContacts"]), 2000)


if __name__ == "__main__":
    unittest.main(verbosity=2)
