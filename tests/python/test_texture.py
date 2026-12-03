"""Tests for the surface texture applicator (python/forge/texture.py).

Run:  python/.venv/bin/python -I -m unittest discover -s tests/python -p 'test_texture.py' -v
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
import time
import unittest

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "python"))

import trimesh  # noqa: E402

from forge.common import ForgeError  # noqa: E402
from forge.texture import OPS, PATTERNS, texture  # noqa: E402

STATS_KEYS = {"faces", "vertices", "bounds", "extents", "watertight", "bodies", "volumeCm3", "areaCm2"}


def _load(path):
    return trimesh.load(path, force="mesh")


def _face_grid(m, half=20.0, cell=0.25):
    """Binned outward displacement of the +X face of a centred 2*half box (rows = z, cols = y)."""
    V = m.vertices
    sel = (V[:, 0] > half - 0.05) & (np.abs(V[:, 1]) < half - 4) & (V[:, 2] > 6) & (V[:, 2] < 2 * half - 4)
    y, z, d = V[sel, 1], V[sel, 2], V[sel, 0] - half
    ny, nz = int((2 * half - 8) / cell), int((2 * half - 10) / cell)
    iy = np.clip(((y + half - 4) / cell).astype(int), 0, ny - 1)
    iz = np.clip(((z - 6) / cell).astype(int), 0, nz - 1)
    s, c = np.zeros((nz, ny)), np.zeros((nz, ny))
    np.add.at(s, (iz, iy), d)
    np.add.at(c, (iz, iy), 1)
    with np.errstate(invalid="ignore"):
        return s / c


def _shift_corr(img, k):
    """Correlation between the grid and itself shifted by k columns (NaN cells ignored)."""
    a, b = img[:, :-k].ravel(), img[:, k:].ravel()
    ok = np.isfinite(a) & np.isfinite(b)
    return float(np.corrcoef(a[ok], b[ok])[0, 1])


class TextureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="forge_texture_")
        box = trimesh.creation.box([40, 40, 40])
        box.apply_translation([0, 0, 20])
        cls.box = cls.p("box.stl")
        box.export(cls.box)
        cls.box_vol = box.volume
        cyl = trimesh.creation.cylinder(radius=15, height=40, sections=64)
        cyl.apply_translation([0, 0, 20])
        cls.cyl = cls.p("cyl.stl")
        cyl.export(cls.cyl)
        cls.cyl_vol = cyl.volume
        from PIL import Image, ImageDraw
        im = Image.new("L", (64, 64), 0)
        d = ImageDraw.Draw(im)
        d.ellipse((12, 12, 52, 52), fill=255)
        cls.png = cls.p("dot.png")
        im.save(cls.png)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def p(cls, name):
        return os.path.join(cls.tmp, name)

    def run_op(self, **kw):
        a = {"in": self.box, "out": self.p("out.stl")}
        a.update(kw)
        if a.get("pattern") == "image" and "image" not in a:
            a["image"] = self.png
        return texture(a)

    # ------------------------------------------------------------------ every pattern

    def test_registered(self):
        self.assertIs(OPS["texture"], texture)

    def test_all_patterns_box_and_cylinder(self):
        for src, vol0, name in ((self.box, self.box_vol, "box"), (self.cyl, self.cyl_vol, "cyl")):
            for pat in PATTERNS:
                with self.subTest(shape=name, pattern=pat):
                    out = self.p(f"{name}_{pat}.stl")
                    t = time.time()
                    r = self.run_op(**{"in": src, "out": out, "pattern": pat, "maxFaces": 600_000})
                    dt = time.time() - t
                    self.assertLess(dt, 20.0)
                    self.assertTrue(STATS_KEYS <= set(r), r.keys())
                    for k in ("path", "pattern", "faces", "edgeMm", "texturedAreaPct", "warnings", "notes"):
                        self.assertIn(k, r)
                    self.assertEqual(r["path"], out)
                    self.assertEqual(r["pattern"], pat)
                    self.assertTrue(r["watertight"], r["warnings"])
                    self.assertEqual(r["bodies"], 1)
                    self.assertLessEqual(r["faces"], 600_000)
                    m = _load(out)
                    self.assertTrue(m.is_watertight, f"{name}/{pat} file not watertight")
                    self.assertEqual(len(m.faces), r["faces"])
                    # raised texture adds material, bottom stays on the bed
                    self.assertGreater(m.volume, vol0 * 1.002)
                    self.assertAlmostEqual(float(m.bounds[0][2]), 0.0, places=4)
                    self.assertGreater(r["texturedAreaPct"], 50.0)
                    self.assertGreater(r["maxDisplacementMm"], 0.4)
                    self.assertLessEqual(r["maxDisplacementMm"], 0.6 + 1e-6)
                    self.assertLess(r["edgeMm"], 1.0)

    # ------------------------------------------------------------------ bed contact

    def test_bottom_stays_flat(self):
        r = self.run_op(pattern="knurl", depthMm=1.0)
        m = _load(r["path"])
        self.assertAlmostEqual(float(m.bounds[0][2]), 0.0, places=5)
        down = m.face_normals[:, 2] < -0.999
        # the whole 40 x 40 bottom is still a flat face at z = 0
        self.assertAlmostEqual(float(m.area_faces[down].sum()), 1600.0, delta=1.0)
        self.assertLess(float(np.abs(m.vertices[m.faces[down]][..., 2]).max()), 1e-5)
        # nothing within 0.6 mm of the bed moved off the side walls
        low = m.vertices[:, 2] < 0.6
        self.assertLess(float(np.abs(m.vertices[low, :2]).max()), 20.0 + 1e-4)
        # ...while the walls higher up are textured
        hi = m.vertices[:, 2] > 10
        self.assertGreater(float(np.abs(m.vertices[hi, :2]).max()), 20.5)

    def test_skip_bottom_false_textures_bottom(self):
        r = self.run_op(pattern="knurl", region={"mode": "all", "skipBottom": False})
        m = _load(r["path"])
        self.assertLess(float(m.bounds[0][2]), -0.3)

    def test_skip_top(self):
        r = self.run_op(pattern="hex", region={"mode": "all", "skipTop": True})
        m = _load(r["path"])
        self.assertAlmostEqual(float(m.bounds[1][2]), 40.0, places=4)
        r2 = self.run_op(pattern="hex")
        self.assertGreater(r2["bounds"][1][2], 40.3)

    # ------------------------------------------------------------------ direction

    def test_invert_carves(self):
        up = self.run_op(pattern="voronoi", out=self.p("up.stl"))
        down = self.run_op(pattern="voronoi", invert=True, out=self.p("down.stl"))
        v0 = self.box_vol / 1000.0
        self.assertGreater(up["volumeCm3"], v0 + 0.5)
        self.assertLess(down["volumeCm3"], v0 - 0.5)
        self.assertTrue(down["watertight"])
        m = _load(down["path"])
        # carved: nothing sticks out of the original box
        self.assertLess(float(np.abs(m.vertices[:, :2]).max()), 20.0 + 1e-4)
        self.assertLess(float(m.bounds[1][2]), 40.0 + 1e-4)

    # ------------------------------------------------------------------ regions

    def test_pins_only_near_pin(self):
        pin, rad = np.array([20.0, 0.0, 20.0]), 8.0
        r = self.run_op(pattern="knurl", region={"mode": "pins", "pins": [{"point": pin.tolist(), "radiusMm": rad}]})
        m = _load(r["path"])
        V = m.vertices
        off_box = np.abs(np.maximum(np.abs(V[:, 0]), np.maximum(np.abs(V[:, 1]), np.abs(V[:, 2] - 20))) - 20)
        d = np.linalg.norm(V - pin, axis=1)
        self.assertLess(float(off_box[d > rad + 0.01].max()), 1e-4)  # untouched outside the sphere
        self.assertGreater(float(off_box[d < rad * 0.6].max()), 0.4)  # textured inside
        self.assertLess(r["texturedAreaPct"], 3.0)

    def test_sides_only(self):
        r = self.run_op(pattern="stripes", region={"mode": "sides"})
        m = _load(r["path"])
        self.assertAlmostEqual(float(m.bounds[1][2]), 40.0, places=4)  # top untouched
        up = m.face_normals[:, 2] > 0.999
        self.assertGreater(float(m.area_faces[up].sum()), 1000.0)  # most of the top still flat
        self.assertGreater(float(np.abs(m.vertices[:, 0]).max()), 20.4)
        self.assertLess(r["texturedAreaPct"], 66.7)

    def test_region_feathered(self):
        """No cliffs: displacement ramps up over about a period above the bed band."""
        r = self.run_op(pattern="stripes", angleDeg=90, depthMm=1.0)  # horizontal ribs on the side walls
        m = _load(r["path"])
        V = m.vertices
        side = (V[:, 0] > 19.99) & (np.abs(V[:, 1]) < 15)
        for z0, z1, lo, hi in ((0.0, 0.6, 0.0, 1e-4), (1.0, 2.5, 0.0, 0.6), (10.0, 30.0, 0.9, 1.01)):
            s = side & (V[:, 2] >= z0) & (V[:, 2] <= z1)
            mx = float((V[s, 0] - 20).max())
            self.assertGreaterEqual(mx, lo - 1e-6, (z0, z1, mx))
            self.assertLessEqual(mx, hi, (z0, z1, mx))

    # ------------------------------------------------------------------ the pattern is really there

    def test_regular_patterns_are_periodic(self):
        # rows along z, columns along y on the +X face; period = 4 mm = 16 cells of 0.25 mm
        for pat in ("knurl", "hex", "bricks", "stripes", "woven", "image"):
            with self.subTest(pattern=pat):
                r = self.run_op(pattern=pat, out=self.p(f"per_{pat}.stl"))
                g = _face_grid(_load(r["path"]))
                vals = g[np.isfinite(g)]
                self.assertGreater(vals.std(), 0.08, pat)  # not flat
                self.assertGreater(vals.max() - vals.min(), 0.45, pat)
                self.assertGreater(_shift_corr(g, 16), 0.85, pat)  # repeats every period
                if pat in ("stripes", "knurl", "image"):
                    self.assertLess(_shift_corr(g, 8), 0.3, pat)  # and differs at half a period

    def test_stripes_profile(self):
        r = self.run_op(pattern="stripes", depthMm=1.0, out=self.p("prof.stl"))
        g = _face_grid(_load(r["path"]))
        prof = np.nanmean(g, axis=0)  # average over z
        self.assertGreater(float(np.nanmax(prof)), 0.9)
        self.assertLess(float(np.nanmin(prof)), 0.1)
        # histogram: a smooth rib spends time at every height (not binary, not noise)
        h, _ = np.histogram(g[np.isfinite(g)], bins=5, range=(0, 1))
        self.assertTrue((h > 0.05 * h.sum()).all(), h)

    def test_noise_and_wood_are_irregular_but_smooth(self):
        for pat in ("noise", "wood", "voronoi"):
            with self.subTest(pattern=pat):
                r = self.run_op(pattern=pat, out=self.p(f"irr_{pat}.stl"))
                g = _face_grid(_load(r["path"]))
                vals = g[np.isfinite(g)]
                self.assertGreater(vals.std(), 0.05)
                # neighbouring cells (0.25 mm apart) are strongly correlated: smooth, not white noise
                self.assertGreater(_shift_corr(g, 1), 0.7)
        # voronoi: mostly flat cells with raised walls
        g = _face_grid(_load(self.p("irr_voronoi.stl")))
        vals = g[np.isfinite(g)]
        self.assertGreater(float(np.mean(vals < 0.1)), 0.3)
        self.assertGreater(float(np.mean(vals > 0.4)), 0.05)

    def test_cylinder_wraps_seamlessly(self):
        r = self.run_op(pattern="knurl", **{"in": self.cyl, "out": self.p("cyl_seam.stl")})
        self.assertEqual(r["projection"], "cylindrical")
        m = _load(r["path"])
        V = m.vertices
        rr = np.hypot(V[:, 0], V[:, 1])
        th = np.arctan2(V[:, 1], V[:, 0])
        band = (V[:, 2] > 8) & (V[:, 2] < 32) & (rr > 14.5)
        # the seam (theta = 0) looks like any other place: same displacement statistics
        near = band & (np.abs(th) < 0.15)
        away = band & (np.abs(th - 2.0) < 0.15)
        self.assertAlmostEqual(float(rr[near].mean()), float(rr[away].mean()), delta=0.05)
        self.assertAlmostEqual(float(rr[near].max()), float(rr[away].max()), delta=0.05)

    def test_angle_rotates_pattern(self):
        a = _face_grid(_load(self.run_op(pattern="stripes", out=self.p("a0.stl"))["path"]))
        b = _face_grid(_load(self.run_op(pattern="stripes", angleDeg=90, out=self.p("a90.stl"))["path"]))
        # 0 deg: ribs vary along y (columns), 90 deg: along z (rows)
        self.assertGreater(np.nanstd(np.nanmean(a, axis=0)), 3 * np.nanstd(np.nanmean(a, axis=1)))
        self.assertGreater(np.nanstd(np.nanmean(b, axis=1)), 3 * np.nanstd(np.nanmean(b, axis=0)))

    # ------------------------------------------------------------------ limits

    def test_max_faces_respected(self):
        r = self.run_op(pattern="hex", scaleMm=1.0, maxFaces=60_000)
        self.assertLessEqual(r["faces"], 60_000)
        self.assertTrue(r["watertight"])
        self.assertTrue(any("maxFaces" in w for w in r["warnings"]), r["warnings"])
        free = self.run_op(pattern="hex", scaleMm=1.0, out=self.p("free.stl"))
        self.assertGreater(free["faces"], r["faces"])
        self.assertLess(free["edgeMm"], r["edgeMm"])

    def test_args_clamped(self):
        r = self.run_op(pattern="noise", depthMm=9, scaleMm=0.1)
        self.assertEqual(r["depthMm"], 3.0)
        self.assertEqual(r["scaleMm"], 0.8)
        self.assertTrue(any("clamped" in w for w in r["warnings"]))

    def test_thin_wall_limits_carving(self):
        plate = trimesh.creation.box([50, 1.2, 30])
        plate.apply_translation([0, 0, 15])
        src = self.p("plate.stl")
        plate.export(src)
        r = self.run_op(pattern="knurl", invert=True, depthMm=1.0, **{"in": src, "out": self.p("plate_o.stl")})
        self.assertLessEqual(r["depthMm"], 0.55)
        self.assertTrue(any("depth reduced" in w for w in r["warnings"]))
        self.assertTrue(r["watertight"])
        self.assertGreater(r["volumeCm3"], 0.3 * plate.volume / 1000.0)

    def test_open_mesh_warns(self):
        o = trimesh.creation.box([30, 30, 30])
        o.apply_translation([0, 0, 15])
        o.update_faces(o.face_normals[:, 2] < 0.9)
        src = self.p("open.stl")
        o.export(src)
        r = self.run_op(pattern="knurl", **{"in": src, "out": self.p("open_o.stl")})
        self.assertTrue(any("not watertight" in w for w in r["warnings"]))
        self.assertGreater(r["faces"], 1000)

    def test_invalid_args(self):
        with self.assertRaises(ForgeError):
            self.run_op(pattern="plaid")
        with self.assertRaises(ForgeError):
            self.run_op(pattern="knurl", region={"mode": "top"})
        with self.assertRaises(ForgeError):
            self.run_op(pattern="knurl", region={"mode": "pins", "pins": []})
        with self.assertRaises(ForgeError):
            self.run_op(pattern="knurl", region={"mode": "pins", "pins": [{"point": [0, 0], "radiusMm": 3}]})
        with self.assertRaises(ForgeError):
            texture({"in": self.box, "out": self.p("x.stl"), "pattern": "image"})  # no image
        with self.assertRaises(ForgeError):
            self.run_op(pattern="knurl", out=self.p("x.xyz"))
        with self.assertRaises(ForgeError):
            self.run_op(pattern="knurl", depthMm="deep")
        with self.assertRaises(ForgeError):
            texture({"in": self.p("missing.stl"), "out": self.p("x.stl"), "pattern": "knurl"})


if __name__ == "__main__":
    unittest.main()
