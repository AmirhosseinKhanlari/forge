"""End-to-end tests for python/forge/quality.py ops and the slicer extensions (stdlib unittest via the worker).

Run:  python/.venv/bin/python -m unittest tests/python/test_quality.py -v
"""
from __future__ import annotations

import collections
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile

import numpy as np
import trimesh

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PY = os.path.join(ROOT, "python", ".venv", "bin", "python")
WORKER = os.path.join(ROOT, "python", "forge_worker.py")
BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
PRINTER = "Bambu Lab P2S 0.4 nozzle"
REINDEER = os.environ.get("FORGE_TEST_REINDEER") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "local", "reindeer-150mm.obj")  # optional large real model; tests skip without it
HAVE_BAMBU = os.path.exists(BAMBU)

TIMINGS: list[tuple[str, float]] = []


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


def gcode_scan(path: str) -> dict:
    """Layer z list, tool changes, Z of ironing moves and the per-filament weights of a Bambu G-code file."""
    zs, tools, iron = [], collections.Counter(), set()
    z, feat, weights, cfg = 0.0, None, [], {}
    with open(path, errors="replace") as f:
        for ln in f:
            if ln.startswith("; Z_HEIGHT:"):
                z = float(ln[11:])
                zs.append(z)
            elif ln.startswith("; FEATURE:"):
                feat = ln[10:].strip()
            elif ln.startswith("; total filament weight"):
                weights = [float(x) for x in ln.split(":")[-1].split(",")]
            elif ln.startswith("; ") and " = " in ln:
                k, _, v = ln[2:].partition(" = ")
                cfg[k.strip()] = v.strip()
            elif ln[:1] == "T" and ln[1:].strip().isdigit():
                tools[ln.strip()] += 1
            elif ln.startswith("M620 S"):
                tools[ln.split()[1]] += 1
            if feat == "Ironing" and ln.startswith("G1") and " E" in ln:
                iron.add(round(z, 2))
    return {"z": np.array(zs), "tools": tools, "ironZ": sorted(iron), "weights": weights, "cfg": cfg}


class QualityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="forge_quality_")
        cls.w = Worker()
        P = cls.path
        sph = trimesh.creation.icosphere(subdivisions=5, radius=15)
        sph.apply_translation([0, 0, 15])
        sph.export(P("sphere.stl"))
        cyl = trimesh.creation.cylinder(radius=10, height=30, sections=64)
        cyl.apply_translation([0, 0, 15])
        cyl.export(P("cyl.stl"))
        cube = trimesh.creation.box([20, 20, 20])
        cube.apply_translation([0, 0, 10])
        cube.export(P("cube.stl"))
        # finely tessellated cube for painting (faces above z=10 painted slot 2)
        fine = cube.copy()
        for _ in range(3):
            fine = fine.subdivide()
        fine.export(P("cube_fine.stl"))
        # plate with a 2 mm vertical pin (fragile) and the same pin lying flat (fused to the plate)
        plate = trimesh.creation.box([40, 40, 4])
        plate.apply_translation([0, 0, 2])
        pin = trimesh.creation.cylinder(radius=1.0, height=25, sections=24)
        pin.apply_translation([0, 0, 4 + 12.5 - 0.5])
        trimesh.boolean.union([plate, pin], engine="manifold").export(P("vpin.stl"))
        hp = trimesh.creation.cylinder(radius=1.0, height=25, sections=24)
        hp.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [0, 1, 0]))
        hp.apply_translation([0, 0, 4.8])
        trimesh.boolean.union([plate, hp], engine="manifold").export(P("hpin.stl"))
        # two-step block: 30x30x10 base + 15x15x10 top
        a = trimesh.creation.box([30, 30, 10])
        a.apply_translation([0, 0, 5])
        b = trimesh.creation.box([15, 15, 10])
        b.apply_translation([0, 0, 15])
        step = trimesh.boolean.union([a, b], engine="manifold")
        for _ in range(2):
            step = step.subdivide()
        step.export(P("step.stl"))
        # L-bracket: 10x10x30 column with a 25 mm arm (x 5..30) whose underside is at z=25
        col = trimesh.creation.box([10, 10, 30])
        col.apply_translation([0, 0, 15])
        arm = trimesh.creation.box([30, 10, 5])
        arm.apply_translation([15, 0, 27.5])
        lb = trimesh.boolean.union([col, arm], engine="manifold")
        lb = trimesh.Trimesh(*trimesh.remesh.subdivide_to_size(lb.vertices, lb.faces, max_edge=2.0))
        lb.export(P("Lb.stl"))

    @classmethod
    def tearDownClass(cls):
        cls.w.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)
        print("\nTimings:")
        for name, t in TIMINGS:
            print(f"  {name:<34s} {t:7.2f}s")

    @classmethod
    def path(cls, name):
        return os.path.join(cls.tmp, name)

    def paint_file(self, stl: str, name: str, fn) -> str:
        m = trimesh.load(stl, force="mesh", process=False)
        vals = np.asarray(fn(m.triangles_center), np.uint8)
        p = self.path(name)
        vals.tofile(p)
        return p

    def slice(self, label: str, model: str, settings: dict, **extra):
        base = {"layerHeight": 0.2, "supports": "none", "filament": "Bambu PLA Basic"}
        return self.w.ok("slice", f"slice:{label}", **{"in": model, "printerId": PRINTER,
                                                       "outDir": self.path(f"slice_{label}"),
                                                       "settings": {**base, **settings}, **extra})

    # ------------------------------------------------------------ adaptiveLayers

    @staticmethod
    def layer_ratios(profile):
        hs = [h for _, h in profile]
        return [max(a, b) / min(a, b) for a, b in zip(hs[1:-1], hs[2:-1])]  # skip first layer + top remainder

    def test_01_adaptive_sphere(self):
        r = self.w.ok("adaptiveLayers", "adaptive:sphere", path=self.path("sphere.stl"))
        prof = np.array(r["profile"])
        self.assertEqual(prof[0].tolist(), [0.0, 0.2])
        self.assertAlmostEqual(prof[-1][0], 30.0, places=3)
        self.assertTrue(np.all(np.diff(prof[:, 0]) >= -1e-9))
        self.assertTrue(np.all((prof[:, 1] >= 0.08 - 1e-9) & (prof[:, 1] <= 0.28 + 1e-9)))

        def h_at(z):
            i = int(np.searchsorted(prof[:, 0], z, side="right")) - 1
            return prof[i, 1]
        # fine near the poles, coarse at the equator (vertical wall)
        self.assertLess(h_at(1.0), 0.15)
        self.assertLess(h_at(29.0), 0.15)
        self.assertGreaterEqual(h_at(15.0), 0.27)
        self.assertLessEqual(max(self.layer_ratios(r["profile"])), 1.3 + 1e-6)
        self.assertEqual(r["baselineLayers"], 150)
        self.assertEqual(r["baselineHeight"], 0.2)
        self.assertAlmostEqual(r["savedPct"], 100 * (1 - r["layers"] / 150), places=1)
        hi = self.w.ok("adaptiveLayers", "adaptive:sphere q=1", path=self.path("sphere.stl"), quality=1.0)
        self.assertGreater(hi["layers"], r["layers"])
        self.assertTrue(any(b["reason"] == "shallow slope" for b in hi["detailBands"]), hi["detailBands"])

    def test_02_adaptive_cylinder_and_protect(self):
        r = self.w.ok("adaptiveLayers", "adaptive:cylinder", path=self.path("cyl.stl"))
        prof = np.array(r["profile"])
        inner = prof[(prof[:, 0] > 1.0) & (prof[:, 0] < 29.0)]
        self.assertTrue(np.allclose(inner[:, 1], 0.28), prof)
        self.assertGreater(r["savedPct"], 20)
        self.assertEqual(r["detailBands"], [])
        p = self.w.ok("adaptiveLayers", "adaptive:cylinder+protect", path=self.path("cyl.stl"),
                      protect=[{"point": [10, 0, 15], "radiusMm": 2}])
        bands = [b for b in p["detailBands"] if b["reason"] == "protected detail"]
        self.assertEqual(len(bands), 1, p["detailBands"])
        self.assertAlmostEqual(bands[0]["zFrom"], 12.0, delta=0.1)
        self.assertAlmostEqual(bands[0]["zTo"], 18.0, delta=0.1)
        pp = np.array(p["profile"])
        mid = pp[(pp[:, 0] > 12.5) & (pp[:, 0] < 17.5)]
        self.assertTrue(np.allclose(mid[:, 1], 0.08), mid)
        self.assertGreater(p["layers"], r["layers"])
        self.assertLessEqual(max(self.layer_ratios(p["profile"])), 1.3 + 1e-6)

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_03_adaptive_profile_slices(self):
        r = self.w.ok("adaptiveLayers", "adaptive:sphere", path=self.path("sphere.stl"), quality=0.8)
        s = self.slice("adaptive", self.path("sphere.stl"), {"variableLayers": r["profile"]})
        g = gcode_scan(s["gcodePath"])
        dz = np.round(np.diff(g["z"]), 3)
        self.assertGreater(len(set(dz.tolist())), 5)  # heights really vary
        self.assertLess(dz.min(), 0.12)
        self.assertGreater(dz.max(), 0.26)
        self.assertLessEqual(abs(len(g["z"]) - r["layers"]), 3)
        self.assertEqual(s["settings"]["variableLayers"], r["profile"])

    # ------------------------------------------------------------ strength

    def test_04_strength(self):
        r = self.w.ok("strength", "strength:vertical pin", path=self.path("vpin.stl"))
        self.assertEqual(len(r["fragile"]), 1, r)
        f = r["fragile"][0]
        self.assertEqual(f["kind"], "fragile")
        self.assertEqual(f["severity"], "red")
        self.assertAlmostEqual(f["sizeMm"], 2.0, delta=0.2)
        self.assertLess(np.hypot(f["at"][0], f["at"][1]), 1.0)
        self.assertGreater(f["at"][2], 8)
        self.assertIn("layers run across it", f["message"])
        self.assertLess(r["score"], 50)
        flat = self.w.ok("strength", "strength:flat pin", path=self.path("hpin.stl"))
        self.assertEqual(flat["fragile"], [])
        self.assertGreater(flat["score"], 90)
        cube = self.w.ok("strength", "strength:cube", path=self.path("cube.stl"))
        self.assertEqual(cube["fragile"], [])
        self.assertEqual(cube["score"], 100)

    def test_05_orient_strength_weight(self):
        base = self.w.ok("orient", "orient:pin", **{"in": self.path("vpin.stl"), "out": self.path("vpin_o.stl")})
        self.assertNotIn("fragility", base)
        r = self.w.ok("orient", "orient:pin+strength", **{"in": self.path("vpin.stl"), "out": self.path("vpin_s.stl"),
                                                         "weights": {"strength": 1.0}})
        self.assertIn("fragility", r)
        self.assertIn("fragility", r["candidates"][0])
        R = np.array(r["rotation"])
        pin_axis = R @ np.array([0, 0, 1.0])
        self.assertLess(abs(pin_axis[2]), 0.5)  # the pin no longer stands up
        s = self.w.ok("strength", "strength:reoriented", path=self.path("vpin_s.stl"))
        self.assertGreater(s["score"], 70)
        bad = self.w.call("orient", **{"in": self.path("vpin.stl"), "out": self.path("x.stl"), "weights": {"strength": 3}})
        self.assertFalse(bad["ok"])

    # ------------------------------------------------------------ compare

    def test_06_compare(self):
        a = self.path("sphere.stl")
        same = self.path("sphere.glb")
        trimesh.load(a, force="mesh").export(same)
        big = trimesh.load(a, force="mesh")
        big.apply_scale(1.01)
        bigp = self.path("sphere_big.glb")
        big.export(bigp)
        out = self.path("diff.bin")
        r = self.w.ok("compare", "compare:identical", a=a, b=same, out=out)
        self.assertLess(r["maxMm"], 1e-3)
        self.assertEqual(r["changedAreaPct"], 0)
        self.assertEqual(os.path.getsize(out), 4 * r["vertexCount"])
        r = self.w.ok("compare", "compare:scaled", a=a, b=bigp, out=out)
        raw = trimesh.load(bigp, force="mesh", process=False)
        self.assertEqual(r["vertexCount"], len(raw.vertices))
        d = np.fromfile(out, "<f4")
        # exact distances for a sample (sphere surface 15 mm from (0,0,15) -> scaled vertex is |p|*1.01 away)
        _, exact, _ = trimesh.proximity.closest_point(trimesh.load(a, force="mesh"), raw.vertices[:300])
        self.assertLess(np.abs(exact - d[:300]).max(), 0.01)
        self.assertGreater(r["changedAreaPct"], 50)
        vol_a = trimesh.load(a, force="mesh").volume
        self.assertAlmostEqual(r["volumeChangeCm3"], vol_a * (1.01 ** 3 - 1) / 1000, places=2)
        self.assertGreater(r["maxMm"], r["meanMm"])

    @unittest.skipUnless(os.path.exists(REINDEER), "reindeer model not available")
    def test_07_reindeer_timings(self):
        t = time.time()
        r = self.w.ok("adaptiveLayers", "reindeer:adaptiveLayers", path=REINDEER)
        print(f"\n[reindeer] adaptiveLayers {time.time() - t:.2f}s: {r['layers']} layers vs {r['baselineLayers']} "
              f"at 0.2 mm (saved {r['savedPct']}%), bands {r['detailBands']}")
        self.assertAlmostEqual(r["profile"][-1][0], r["heightMm"], places=3)
        t = time.time()
        s = self.w.ok("strength", "reindeer:strength", path=REINDEER)
        print(f"[reindeer] strength {time.time() - t:.2f}s: score {s['score']}, "
              + "; ".join(f"{i['severity']} @ {i['at']}: {i['message']}" for i in s["fragile"]))
        glb = self.path("reindeer.glb")
        m = trimesh.load(REINDEER, force="mesh")
        sel = m.vertices[:, 2] > 140
        m.vertices[sel] += m.vertex_normals[sel] * 0.5
        m.export(glb)
        t = time.time()
        c = self.w.ok("compare", "reindeer:compare", a=REINDEER, b=glb, out=self.path("reindeer_diff.bin"))
        dt = time.time() - t
        print(f"[reindeer] compare {dt:.2f}s: {c}")
        self.assertLess(dt, 5.0)
        self.assertAlmostEqual(c["maxMm"], 0.5, delta=0.02)

    # ------------------------------------------------------------ slicer extensions

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_08_seam_ironing_fuzzy(self):
        s = self.slice("seam", self.path("cube.stl"), {"seam": "back", "ironing": "top", "fuzzySkin": "external"})
        g = gcode_scan(s["gcodePath"])
        self.assertEqual(g["cfg"]["seam_position"], "back")
        self.assertEqual(g["cfg"]["ironing_type"], "top")
        self.assertEqual(g["cfg"]["fuzzy_skin"], "external")
        self.assertEqual(g["ironZ"], [20.0])
        self.assertEqual(s["settings"]["seam"], "back")
        s = self.slice("seam2", self.path("cube.stl"), {"seam": "random", "ironing": "all", "fuzzySkin": "all"})
        g = gcode_scan(s["gcodePath"])
        self.assertEqual((g["cfg"]["seam_position"], g["cfg"]["ironing_type"], g["cfg"]["fuzzy_skin"]),
                         ("random", "solid", "all"))
        for k, v in (("seam", "front"), ("ironing", "yes"), ("fuzzySkin", "some")):
            r = self.w.call("slice", **{"in": self.path("cube.stl"), "printerId": PRINTER,
                                        "outDir": self.path("slice_bad"), "settings": {k: v}})
            self.assertFalse(r["ok"])
            self.assertIn(k, r["error"])

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_09_variable_layers(self):
        s = self.slice("vl", self.path("sphere.stl"),
                       {"variableLayers": [[0, 0.08], [5, 0.08], [6, 0.28], [24, 0.28], [25, 0.08], [30, 0.08]]})
        g = gcode_scan(s["gcodePath"])
        dz = np.round(np.diff(g["z"]), 3)
        self.assertGreater((dz == 0.08).sum(), 80)
        self.assertGreater((dz == 0.28).sum(), 50)
        self.assertAlmostEqual(g["z"][0], 0.2, places=3)  # first layer stays fixed
        self.assertAlmostEqual(g["z"][-1], 30.0, delta=0.08)
        self.assertGreater(s["layers"], 160)
        self.assertTrue(os.path.isfile(s["inputPath"]))
        with zipfile.ZipFile(s["inputPath"]) as z:
            txt = z.read("Metadata/layer_heights_profile.txt").decode()
        self.assertTrue(txt.startswith("object_id=1|0;0.2;0.2;"), txt)
        self.assertTrue(txt.rstrip().endswith(";30;0.08"), txt)

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_10_height_ranges(self):
        s = self.slice("ranges", self.path("step.stl"),
                       {"heightRanges": [{"zFrom": 15, "zTo": 20, "overrides": {"ironing_type": "top"}}]})
        g = gcode_scan(s["gcodePath"])
        self.assertEqual(g["cfg"]["ironing_type"], "no ironing")
        self.assertEqual(g["ironZ"], [20.0])  # top of the upper block only, not the z=10 step
        s2 = self.slice("ranges_ref", self.path("step.stl"), {"ironing": "top"})
        ref = gcode_scan(s2["gcodePath"])["ironZ"]
        self.assertIn(10.0, ref)  # global ironing also irons the z=10 step
        self.assertIn(20.0, ref)
        with zipfile.ZipFile(s["inputPath"]) as z:
            xml = z.read("Metadata/layer_config_ranges.xml").decode()
        self.assertIn('<range min_z="15" max_z="20">', xml)
        self.assertIn('<option opt_key="ironing_type">top</option>', xml)
        self.assertIn('<option opt_key="layer_height">0.2</option>', xml)

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_11_paint_two_colours(self):
        paint = self.paint_file(self.path("cube_fine.stl"), "cube.paint", lambda c: (c[:, 2] > 10).astype(int))
        s = self.slice("paint", self.path("cube_fine.stl"),
                       {"filamentSlots": ["Bambu PLA Basic", "Bambu PLA Matte"], "paintFacesPath": paint})
        g = gcode_scan(s["gcodePath"])
        self.assertGreaterEqual(g["tools"]["T1"], 1)
        self.assertGreaterEqual(g["tools"]["S1A"], 1)  # M620 S1A: AMS slot 2 loaded
        self.assertEqual(len(g["weights"]), 2)
        self.assertEqual(len(s["filamentPerSlotG"]), 2)
        self.assertTrue(all(x > 0.5 for x in s["filamentPerSlotG"]), s["filamentPerSlotG"])
        self.assertAlmostEqual(s["filamentG"], sum(s["filamentPerSlotG"]), delta=0.05)
        self.assertEqual(s["profiles"]["filaments"], ["Bambu PLA Basic @BBL P2S", "Bambu PLA Matte @BBL P2S"])
        # 3MF triangle attribute: slot 2 -> paint_color="8"
        with zipfile.ZipFile(s["inputPath"]) as z:
            model = z.read("3D/3dmodel.model").decode()
        self.assertIn('paint_color="8"', model)
        # paint uses slot 3 but only 2 filaments loaded / wrong length
        bad = self.paint_file(self.path("cube_fine.stl"), "bad.paint", lambda c: np.full(len(c), 2))
        r = self.w.call("slice", **{"in": self.path("cube_fine.stl"), "printerId": PRINTER, "outDir": self.path("sb"),
                                    "settings": {"filamentSlots": ["Bambu PLA Basic", "Bambu PLA Matte"],
                                                 "paintFacesPath": bad}})
        self.assertFalse(r["ok"])
        self.assertIn("slot 3", r["error"])
        short = self.path("short.paint")
        np.zeros(5, np.uint8).tofile(short)
        r = self.w.call("slice", **{"in": self.path("cube_fine.stl"), "printerId": PRINTER, "outDir": self.path("sb"),
                                    "settings": {"paintFacesPath": short}})
        self.assertFalse(r["ok"])
        self.assertIn("faces", r["error"])

    def test_12_paint_codes(self):
        sys.path.insert(0, os.path.join(ROOT, "python"))
        from forge.slicer import paint_code
        self.assertEqual([paint_code(s) for s in range(0, 7)], ["", "4", "8", "0C", "1C", "2C", "3C"])
        self.assertEqual(paint_code(16), "DC")

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_13_everything_combined(self):
        paint = self.paint_file(self.path("step.stl"), "step.paint", lambda c: (c[:, 2] > 12).astype(int))
        s = self.slice("combined", self.path("step.stl"), {
            "seam": "aligned", "ironing": "none", "fuzzySkin": "external",
            "variableLayers": [[0, 0.2], [8, 0.12], [12, 0.28], [20, 0.28]],
            "heightRanges": [{"zFrom": 15, "zTo": 20, "overrides": {"ironing_type": "top"}}],
            "filamentSlots": ["Bambu PLA Basic", "Bambu PLA Matte"], "paintFacesPath": paint})
        g = gcode_scan(s["gcodePath"])
        dz = np.round(np.diff(g["z"]), 3)
        self.assertGreater(len(set(dz.tolist())), 3)
        self.assertGreaterEqual((dz == 0.28).sum(), 10)
        self.assertGreaterEqual(g["tools"]["T1"], 1)
        self.assertEqual(len(s["filamentPerSlotG"]), 2)
        self.assertEqual(len(g["ironZ"]), 1)
        self.assertAlmostEqual(g["ironZ"][0], 20.0, delta=0.1)
        self.assertEqual(g["cfg"]["seam_position"], "aligned")
        self.assertEqual(g["cfg"]["fuzzy_skin"], "external")
        # the exported project is a sliced 3MF that keeps the variable layers
        with zipfile.ZipFile(s["projectPath"]) as z:
            names = z.namelist()
        self.assertIn("Metadata/plate_1.gcode", names)
        self.assertIn("Metadata/layer_heights_profile.txt", names)

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_15_filament_and_machine_overrides(self):
        ref = self.slice("ov_ref", self.path("cube.stl"), {}, exportProject=False)
        g0 = gcode_scan(ref["gcodePath"])
        self.assertEqual(g0["cfg"]["nozzle_temperature"], "220")  # PLA Basic default on the P2S
        s = self.slice("ov", self.path("cube.stl"), {
            "filamentOverrides": {"nozzle_temperature": "210", "nozzle_temperature_initial_layer": "210",
                                  "filament_retraction_length": "1.0", "filament_wipe": "1",
                                  "filament_retract_before_wipe": "70%"},
            "machineOverrides": {"z_hop_types": "Spiral Lift"},
            "overrides": {"reduce_crossing_wall": "1"}}, exportProject=False)
        g = gcode_scan(s["gcodePath"])
        cfg = g["cfg"]
        self.assertEqual(cfg["nozzle_temperature"], "210")
        self.assertEqual(cfg["nozzle_temperature_initial_layer"], "210")
        self.assertEqual(cfg["filament_retraction_length"], "1")
        self.assertEqual(cfg["filament_wipe"], "1")
        self.assertEqual(cfg["filament_retract_before_wipe"], "70%")
        self.assertEqual(cfg["z_hop_types"], "Spiral Lift")
        self.assertEqual(cfg["reduce_crossing_wall"], "1")
        with open(s["gcodePath"]) as f:
            body = [ln.strip() for ln in f if ln.lstrip().startswith(("M104 S", "M109 S"))]
        self.assertIn("M104 S210", body)
        self.assertIn("M109 S210", body)
        self.assertNotIn("M109 S220", body)
        self.assertEqual(s["settings"]["filamentOverrides"]["nozzle_temperature"], "210")
        self.assertEqual(s["settings"]["machineOverrides"], {"z_hop_types": "Spiral Lift"})
        self.assertFalse(any("T65535" in w for w in s["warnings"]), s["warnings"])
        # profile includes are resolved: the real P2S start G-code, not the generic stub
        self.assertIn("P2S start gcode", cfg["machine_start_gcode"])
        r = self.w.call("slice", **{"in": self.path("cube.stl"), "printerId": PRINTER, "outDir": self.path("sb"),
                                    "settings": {"filamentOverrides": ["x"]}})
        self.assertFalse(r["ok"])

    # ------------------------------------------------------------ support painting

    def arm_underside(self):
        m = trimesh.load(self.path("Lb.stl"), force="mesh", process=False)
        c = m.triangles_center
        return c, (m.face_normals[:, 2] < -0.9) & (np.abs(c[:, 2] - 25) < 0.01) & (c[:, 0] > 5)

    @staticmethod
    def support_x(s):
        if not s.get("supportPreviewPath"):
            return None
        seg = np.fromfile(s["supportPreviewPath"], "<f4").reshape(-1, 5)
        return np.r_[seg[:, 0], seg[:, 2]]

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_16_painted_supports(self):
        c, under = self.arm_underside()
        half = self.paint_file(self.path("Lb.stl"), "Lb_half.sup", lambda cc: np.where(under & (c[:, 0] > 17.5), 1, 0))
        block = self.paint_file(self.path("Lb.stl"), "Lb_block.sup", lambda cc: np.where(under, 2, 0))
        base = {"supportType": "normal"}
        auto = self.slice("sup_auto", self.path("Lb.stl"), {**base, "supports": "everywhere"}, exportProject=False)
        xa = self.support_x(auto)
        self.assertIsNotNone(xa)
        self.assertLess(xa.min(), 6)  # automatic supports fill the whole arm underside
        # (a) manual: only the enforced outer half (x > 17.5) gets support
        p = self.slice("sup_painted", self.path("Lb.stl"),
                       {**base, "supports": "painted", "supportPaintPath": half}, exportProject=False)
        xp = self.support_x(p)
        self.assertIsNotNone(xp)
        self.assertGreater(xp.min(), 12.0)  # painted edge at 17.5 minus the support's XY expansion
        self.assertLess(p["supportG"], auto["supportG"])
        self.assertEqual(p["settings"]["supports"], "painted")
        g = gcode_scan(p["gcodePath"])
        self.assertEqual(g["cfg"]["support_type"], "normal(manual)")
        with zipfile.ZipFile(p["inputPath"]) as z:
            model = z.read("3D/3dmodel.model").decode()
        self.assertEqual(model.count('paint_supports="4"'), int((under & (c[:, 0] > 17.5)).sum()))
        none = self.slice("sup_painted_none", self.path("Lb.stl"), {**base, "supports": "painted"}, exportProject=False)
        self.assertIsNone(self.support_x(none))
        self.assertTrue(any("supportPaintPath" in w for w in none["warnings"]), none["warnings"])
        # (b) automatic supports with the arm underside blocked: nothing under the arm
        b = self.slice("sup_blocked", self.path("Lb.stl"),
                       {**base, "supports": "everywhere", "supportPaintPath": block}, exportProject=False)
        xb = self.support_x(b)
        self.assertTrue(xb is None or (xb > 5.5).sum() == 0, None if xb is None else (xb.min(), xb.max()))
        bad = self.paint_file(self.path("Lb.stl"), "Lb_bad.sup", lambda cc: np.full(len(cc), 3))
        r = self.w.call("slice", **{"in": self.path("Lb.stl"), "printerId": PRINTER, "outDir": self.path("sb"),
                                    "settings": {"supports": "painted", "supportPaintPath": bad}})
        self.assertFalse(r["ok"])

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_17_supports_colour_and_layers_combined(self):
        c, under = self.arm_underside()
        half = self.paint_file(self.path("Lb.stl"), "Lb_half2.sup", lambda cc: np.where(under & (c[:, 0] > 17.5), 1, 0))
        colour = self.paint_file(self.path("Lb.stl"), "Lb.paint", lambda cc: (cc[:, 2] > 25).astype(int))
        s = self.slice("sup_combined", self.path("Lb.stl"), {
            "supportType": "normal", "supports": "painted", "supportPaintPath": half,
            "filamentSlots": ["Bambu PLA Basic", "Bambu PLA Matte"], "paintFacesPath": colour,
            "variableLayers": [[0, 0.2], [10, 0.12], [20, 0.28], [30, 0.28]]})
        xs = self.support_x(s)
        self.assertIsNotNone(xs)
        self.assertGreater(xs.min(), 12.0)
        g = gcode_scan(s["gcodePath"])
        self.assertGreaterEqual(g["tools"]["T1"], 1)
        self.assertTrue(all(x > 0 for x in s["filamentPerSlotG"]), s["filamentPerSlotG"])
        dz = np.round(np.diff(g["z"]), 3)
        self.assertGreater(len(set(dz.tolist())), 3)
        with zipfile.ZipFile(s["projectPath"]) as z:
            self.assertIn("Metadata/plate_1.gcode", z.namelist())

    @unittest.skipUnless(HAVE_BAMBU, "Bambu Studio not installed")
    def test_14_project_has_plate_gcode(self):
        s = self.slice("project", self.path("cube.stl"), {})
        self.assertTrue(os.path.isfile(s["projectPath"]))
        with zipfile.ZipFile(s["projectPath"]) as z:
            names = z.namelist()
            g = z.read("Metadata/plate_1.gcode").decode(errors="replace")
        self.assertIn("Metadata/plate_1.gcode", names)
        self.assertIn("; HEADER_BLOCK_START", g)
        self.assertNotIn("inputPath", s)  # plain STL path is unchanged
        # the project still opens in Bambu Studio (the CLI re-slices it)
        od = self.path("reslice")
        os.makedirs(od, exist_ok=True)
        p = subprocess.run([BAMBU, "--slice", "0", "--outputdir", od, s["projectPath"]], capture_output=True,
                           timeout=300)
        self.assertEqual(p.returncode, 0)
        self.assertTrue(os.path.isfile(os.path.join(od, "plate_1.gcode")))
        no = self.slice("noproject", self.path("cube.stl"), {}, exportProject=False)
        self.assertNotIn("projectPath", no)


if __name__ == "__main__":
    unittest.main(verbosity=2)
