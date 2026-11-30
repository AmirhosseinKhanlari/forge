"""End-to-end tests for the creation generators (python/forge/create.py) through the worker.

Run:  python/.venv/bin/python -m unittest tests/python/test_create.py -v
"""
from __future__ import annotations

import json
import math
import os
import shutil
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
SETTINGS = {"layerHeight": 0.2, "supports": "none", "walls": 2, "infillPct": 15,
            "infillPattern": "grid", "filament": "Bambu PLA Basic"}
STATS_KEYS = {"faces", "vertices", "bounds", "extents", "watertight", "bodies", "volumeCm3", "areaCm2"}

TIMINGS: list[tuple[str, float]] = []


class Worker:
    def __init__(self):
        self.p = subprocess.Popen([PY if os.path.exists(PY) else sys.executable, "-I", WORKER],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  text=True, bufsize=1)
        self.n = 0

    def call(self, _op: str, _label: str | None = None, **args) -> dict:
        self.n += 1
        rid = f"c{self.n}"
        t = time.time()
        self.p.stdin.write(json.dumps({"id": rid, "op": _op, "args": args}) + "\n")
        self.p.stdin.flush()
        line = self.p.stdout.readline()
        if not line:
            raise RuntimeError("worker died")
        r = json.loads(line)  # every stdout line must be valid JSON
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


def _load(path):
    import trimesh
    return trimesh.load(path, force="mesh")


def _manifold(m):
    import manifold3d as mf
    return mf.Manifold(mf.Mesh(vert_properties=np.asarray(m.vertices, np.float32),
                               tri_verts=np.asarray(m.faces, np.uint32)))


def _section(path, z):
    """Shapely cross-section of a mesh file at height z (world XY)."""
    import shapely
    cs = _manifold(_load(path)).slice(float(z))
    geom = shapely.Polygon()
    for p in cs.to_polygons():
        if len(p) >= 3:
            geom = geom.symmetric_difference(shapely.Polygon(np.asarray(p)).buffer(0))
    return geom


def _thickness_y(mesh, x, z):
    """Material thickness along Y at (x, z) from ray probes (first entry to last exit)."""
    lo, hi = mesh.bounds
    o = np.array([[x, lo[1] - 5.0, z]])
    locs, _, _ = mesh.ray.intersects_location(o, np.array([[0.0, 1.0, 0.0]]))
    if len(locs) < 2:
        return 0.0
    return float(locs[:, 1].max() - locs[:, 1].min())


class CreateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from PIL import Image, ImageDraw
        cls.tmp = tempfile.mkdtemp(prefix="forge_create_")
        cls.w = Worker()
        # gradient: black (left) -> white (right), 200 x 100 px
        cls.grad = cls.p("gradient.png")
        Image.fromarray(np.tile(np.linspace(0, 255, 200), (100, 1)).astype(np.uint8), "L").save(cls.grad)
        # logo with alpha: a disc + a bar on a transparent background
        cls.logo = cls.p("logo.png")
        im = Image.new("RGBA", (200, 120), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        d.ellipse((20, 20, 100, 100), fill=(20, 40, 120, 255))
        d.rectangle((90, 50, 180, 70), fill=(20, 40, 120, 255))
        im.save(cls.logo)
        # same logo without alpha (black on white) -> Otsu
        cls.logo_rgb = cls.p("logo_rgb.png")
        im2 = Image.new("RGB", (200, 120), (255, 255, 255))
        d2 = ImageDraw.Draw(im2)
        d2.ellipse((20, 20, 100, 100), fill=(0, 0, 0))
        d2.rectangle((90, 50, 180, 70), fill=(60, 60, 60))
        im2.save(cls.logo_rgb)
        # models
        cls.box = cls.p("box.stl")  # 60 x 20 x 80 slab (flat back, flat bottom)
        cls.w.ok("primitive", out=cls.box, shape="box", size=[60, 20, 80], at=[0, 0, 40])
        cls.fig = cls.p("fig.stl")  # cylinder figure d24 x 40
        cls.w.ok("primitive", out=cls.fig, shape="cylinder", size=[24, 40], at=[0, 0, 20])
        cls.thin = cls.p("thin.stl")
        cls.w.ok("primitive", out=cls.thin, shape="box", size=[60, 4, 80], at=[0, 0, 40])

    @classmethod
    def tearDownClass(cls):
        cls.w.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)
        print("\nTimings:")
        for name, t in TIMINGS:
            print(f"  {name:<34s} {t:7.2f}s")

    @classmethod
    def p(cls, name):
        return os.path.join(cls.tmp, name)

    def assertSolid(self, s, bodies=1):
        self.assertTrue(STATS_KEYS <= set(s), s)
        self.assertTrue(s["watertight"], s)
        self.assertEqual(s["bodies"], bodies, s)
        self.assertGreater(s["volumeCm3"], 0)
        self.assertAlmostEqual(s["bounds"][0][2], 0.0, places=3)  # on the bed
        self.assertAlmostEqual(s["bounds"][0][0] + s["bounds"][1][0], 0.0, places=2)  # XY centred
        self.assertAlmostEqual(s["bounds"][0][1] + s["bounds"][1][1], 0.0, places=2)

    # ------------------------------------------------------------ lithophane

    def test_00_lithophane_flat(self):
        out = self.p("litho.stl")
        r = self.w.ok("lithophane", "lithophane flat 60mm", image=self.grad, out=out, widthMm=60,
                      resolutionMm=0.3, frameMm=3, minThicknessMm=0.8, maxThicknessMm=3.2)
        self.assertSolid(r)
        self.assertEqual(r["paths"], [out])
        img_h = (60 - 6) * 100 / 200
        self.assertAlmostEqual(r["extents"][0], 60.0, places=2)
        self.assertAlmostEqual(r["extents"][2], img_h + 6, places=2)  # standing up, long side on the bed
        lo, hi = r["thicknessRangeMm"]
        self.assertAlmostEqual(lo, 0.8, delta=0.05)
        self.assertAlmostEqual(hi, 3.2, delta=0.01)
        m = _load(out)
        self.assertTrue(m.is_watertight)
        zc = 3 + img_h / 2
        xs = np.linspace(-27 + 1.0, 27 - 1.0, 25)
        ts = np.array([_thickness_y(m, x, zc) for x in xs])
        self.assertTrue(np.all(ts >= 0.8 - 0.03) and np.all(ts <= 3.2 + 0.03), ts)
        self.assertGreater(ts[0], 3.0)    # dark side -> thick
        self.assertLess(ts[-1], 1.0)      # light side -> thin
        self.assertAlmostEqual(_thickness_y(m, 0.0, zc), 2.0, delta=0.15)  # mid grey
        self.assertTrue(np.all(np.diff(ts) < 0.05), ts)  # monotone with the gradient
        self.assertAlmostEqual(_thickness_y(m, -29.0, zc), 3.2, delta=0.03)  # frame = full thickness
        self.assertGreaterEqual(r["extents"][1], 10.0)  # the foot

    def test_01_lithophane_curved_cylinder(self):
        rc = self.w.ok("lithophane", "lithophane curved", image=self.grad, out=self.p("litho_c.stl"), widthMm=60,
                       shape="curved", curveDeg=120, resolutionMm=0.3)
        self.assertSolid(rc)
        R = 60 / math.radians(120)
        self.assertAlmostEqual(rc["radiusMm"], R, places=2)
        self.assertAlmostEqual(rc["extents"][0], 2 * R * math.sin(math.radians(60)), delta=0.1)
        cy = self.w.ok("lithophane", "lithophane cylinder", image=self.grad, out=self.p("litho_z.stl"),
                       widthMm=120, shape="cylinder", resolutionMm=0.3)
        self.assertSolid(cy)
        self.assertAlmostEqual(cy["diameterMm"], 120 / math.pi, places=2)
        self.assertAlmostEqual(cy["extents"][0], 120 / math.pi, delta=0.05)
        m = _load(self.p("litho_z.stl"))
        self.assertEqual(m.euler_number, 0)  # a closed ring (genus 1)

    def test_02_lithophane_budget(self):
        r = self.w.ok("lithophane", "lithophane 150mm @0.1 (budget)", image=self.grad, out=self.p("litho_big.stl"),
                      widthMm=150, resolutionMm=0.1)
        self.assertSolid(r)
        self.assertLessEqual(r["faces"], 800_000)
        self.assertGreater(r["resolutionMm"], 0.1)
        self.assertTrue(any("coarsened" in n for n in r["notes"]))

    # ------------------------------------------------------------ relief

    def test_03_relief(self):
        r = self.w.ok("relief", "relief alpha emboss", image=self.logo, out=self.p("relief.stl"), widthMm=60,
                      depthMm=4, baseMm=2)
        self.assertSolid(r)
        self.assertEqual(r["method"], "alpha")
        self.assertAlmostEqual(r["extents"][2], 6.0, delta=0.02)
        # logo spans 160 x 80 px of 200 px -> 48 x 24 mm, plus a 2 mm outline margin
        self.assertAlmostEqual(r["extents"][0], 48 + 4, delta=1.0)
        self.assertAlmostEqual(r["extents"][1], 24 + 4, delta=1.0)
        # the plate follows the silhouette: much less than the bounding block
        self.assertLess(r["volumeCm3"], 0.8 * r["extents"][0] * r["extents"][1] * 6 / 1000)
        e = self.w.ok("relief", "relief otsu engrave", image=self.logo_rgb, out=self.p("relief_e.stl"), widthMm=60,
                      depthMm=4, baseMm=2, mode="engrave")
        self.assertSolid(e)
        self.assertEqual(e["method"], "otsu")
        self.assertAlmostEqual(e["extents"][2], 6.0, delta=0.02)
        self.assertAlmostEqual(e["extents"][0], 52, delta=1.0)
        top = _section(self.p("relief_e.stl"), 5.9)  # the engraved subject is missing from the top
        mid = _section(self.p("relief_e.stl"), 1.0)
        self.assertLess(top.area, 0.8 * mid.area)
        f = self.w.ok("relief", "relief full image", image=self.grad, out=self.p("relief_r.stl"), widthMm=50,
                      removeBackground=False)
        self.assertSolid(f)
        self.assertAlmostEqual(f["extents"][0], 50, delta=0.05)
        self.assertAlmostEqual(f["extents"][1], 25, delta=0.05)

    # ------------------------------------------------------------ threads

    def test_04_thread_pair(self):
        import shapely
        out = self.p("m10.stl")
        r = self.w.ok("thread", "thread M10x1.5 pair", out=out, kind="pair", diameterMm=10, pitchMm=1.5,
                      lengthMm=20, clearanceMm=0.25)
        nut = self.p("m10-nut.stl")
        self.assertEqual(r["paths"], [out, nut])
        self.assertTrue(os.path.isfile(nut))
        self.assertSolid(r)
        self.assertSolid(r["nutStats"])
        head = 6.5
        self.assertAlmostEqual(r["extents"][2], 20 + head, delta=0.01)
        self.assertAlmostEqual(r["nutStats"]["extents"][1], 16.0, delta=0.01)  # across flats
        self.assertAlmostEqual(r["nutStats"]["extents"][2], 8.0, delta=0.01)
        self.assertGreater(r["fitGapMm"], 0.1)  # bolt and nut never touch when screwed together
        self.assertEqual(r["warnings"], [])
        # helical geometry: shank sections lie between minor and major circles and rotate with z
        R, rmin, P = 5.0, r["minorDiameterMm"] / 2, 1.5
        z1 = head + 8.0
        s1, s2 = _section(out, z1), _section(out, z1 + P / 4)
        for s in (s1, s2):
            self.assertGreater(s.area, math.pi * rmin ** 2 + 2)
            self.assertLess(s.area, math.pi * R ** 2 - 2)
            ring = np.asarray(s.exterior.coords)
            rad = np.linalg.norm(ring, axis=1)
            self.assertAlmostEqual(rad.max(), R, delta=0.05)
            self.assertAlmostEqual(rad.min(), rmin, delta=0.05)
        a1 = math.degrees(math.atan2(s1.centroid.y, s1.centroid.x))
        a2 = math.degrees(math.atan2(s2.centroid.y, s2.centroid.x))
        self.assertAlmostEqual((a2 - a1) % 360, 90.0, delta=6.0)  # right-hand: +90 deg per quarter pitch
        # nut bore: thread crests inside the major diameter
        ns = _section(nut, 4.0)
        bore = shapely.Polygon(ns.interiors[0])
        self.assertLess(bore.area, math.pi * (R + 0.25) ** 2)
        self.assertGreater(bore.area, math.pi * (rmin + 0.25) ** 2)
        # fine pitch warns
        b = self.w.ok("thread", "thread M6x0.8 bolt", out=self.p("m6.stl"), kind="bolt", diameterMm=6,
                      pitchMm=0.8, lengthMm=12)
        self.assertSolid(b)
        self.assertTrue(any("pitch" in x for x in b["warnings"]))

    # ------------------------------------------------------------ snap-fit, hinge

    def test_05_snapfit(self):
        out = self.p("clip.stl")
        r = self.w.ok("snapfit", "snapfit cantilever", out=out, widthMm=8, lengthMm=12, thicknessMm=1.6,
                      hookMm=1.0, clearanceMm=0.2)
        self.assertEqual(r["paths"], [out, self.p("clip-socket.stl")])
        self.assertSolid(r)
        self.assertSolid(r["socketStats"])
        self.assertAlmostEqual(r["extents"][0], 5 + 12, places=2)   # base + beam
        self.assertAlmostEqual(r["extents"][2], 8, places=2)        # width (printed flat)
        self.assertGreaterEqual(r["assembledGapMm"], 0.2 * 0.95)    # assembled clip never touches its socket
        self.assertLess(r["strainPct"], 2.5)

    def test_06_hinge(self):
        out = self.p("hinge.stl")
        r = self.w.ok("hinge", "hinge print-in-place", out=out, lengthMm=30, widthMm=20, thicknessMm=3,
                      pinDiameterMm=3, clearanceMm=0.35, knuckles=5)
        self.assertSolid(r, bodies=2)
        self.assertGreaterEqual(r["minGapMm"], 0.35 * 0.98)
        self.assertAlmostEqual(r["extents"][0], 30, places=2)
        self.assertAlmostEqual(r["extents"][1], 20, places=2)
        self.assertAlmostEqual(r["extents"][2], r["knuckleDiameterMm"], places=2)  # laid flat
        parts = _load(out).split(only_watertight=True)
        self.assertEqual(len(parts), 2)
        gap = _manifold(parts[0]).min_gap(_manifold(parts[1]), 2.0)
        self.assertGreaterEqual(gap, 0.35 * 0.98)

    # ------------------------------------------------------------ templates

    def test_07_planter(self):
        out = self.p("planter.stl")
        r = self.w.ok("template", "planter ribbed + saucer", kind="planter", out=out,
                      params={"topDiameterMm": 120, "bottomDiameterMm": 90, "heightMm": 100, "wallMm": 2.0,
                              "drainHoleMm": 10, "style": "ribbed", "segments": 24, "saucer": True})
        self.assertSolid(r)
        self.assertEqual(r["paths"], [out, self.p("planter-saucer.stl")])
        self.assertSolid(r["saucerStats"])
        self.assertAlmostEqual(r["extents"][2], 100, places=2)
        self.assertAlmostEqual(r["extents"][0], 120, delta=0.2)
        floor = _section(out, 1.5)
        self.assertEqual(len(floor.interiors), 1)  # drain hole
        wall = _section(out, 50)
        self.assertEqual(len(wall.interiors), 1)  # hollow pot
        f = self.w.ok("template", "planter faceted", kind="planter", out=self.p("planter_f.stl"),
                      params={"style": "faceted", "segments": 8, "drainHoleMm": 0})
        self.assertSolid(f)
        self.assertEqual(len(_section(self.p("planter_f.stl"), 1.5).interiors), 0)

    def test_08_lampshade(self):
        vols = {}
        for pat in ("plain", "waves", "voronoi"):
            r = self.w.ok("template", f"lampshade {pat}", kind="lampshade", out=self.p(f"shade_{pat}.stl"),
                          params={"shape": "cone", "heightMm": 120, "bottomDiameterMm": 140, "topDiameterMm": 90,
                                  "holder": "E27", "pattern": pat})
            self.assertSolid(r)
            self.assertAlmostEqual(r["extents"][2], 120, places=2)
            self.assertEqual(r["holeDiameterMm"], 42.0)
            vols[pat] = r["volumeCm3"]
        self.assertLess(vols["voronoi"], 0.8 * vols["plain"])
        ring = _section(self.p("shade_plain.stl"), 1.0)
        self.assertGreaterEqual(len(ring.interiors), 3)  # holder hole + gaps between the spokes
        v = self.w.ok("template", "lampshade vase mode", kind="lampshade", out=self.p("shade_vase.stl"),
                      params={"shape": "cylinder", "pattern": "plain", "vaseMode": True})
        self.assertSolid(v)
        self.assertTrue(any("vase" in n for n in v["notes"]))

    def test_09_vase(self):
        r = self.w.ok("template", "vase twisted (vase mode)", kind="vase", out=self.p("vase.stl"),
                      params={"heightMm": 150, "baseRadiusMm": 40, "twistDeg": 90, "lobes": 5})
        self.assertSolid(r)
        self.assertAlmostEqual(r["extents"][2], 150, places=2)
        self.assertEqual(len(_section(self.p("vase.stl"), 75).interiors), 0)  # solid for spiral vase mode
        h = self.w.ok("template", "vase hollow", kind="vase", out=self.p("vase_h.stl"),
                      params={"heightMm": 150, "baseRadiusMm": 40, "twistDeg": 90, "lobes": 5, "hollow": True})
        self.assertSolid(h)
        self.assertLess(h["volumeCm3"], 0.3 * r["volumeCm3"])

    def test_10_keychain(self):
        a = self.w.ok("template", "keychain text", kind="keychain", out=self.p("kc.stl"),
                      params={"text": "Forge", "fontSizeMm": 8, "textHeightMm": 1.2})
        self.assertSolid(a)
        self.assertAlmostEqual(a["extents"][2], 3.0 + 1.2, places=2)
        self.assertEqual(_load(self.p("kc.stl")).euler_number, 0)  # the ring hole
        b = self.w.ok("template", "keychain text (low letters)", kind="keychain", out=self.p("kc2.stl"),
                      params={"text": "Forge", "fontSizeMm": 8, "textHeightMm": 0.4})
        self.assertGreater(a["volumeCm3"] - b["volumeCm3"], 0.02)  # the raised text is real volume
        c = self.w.ok("template", "keychain from image", kind="keychain", out=self.p("kc3.stl"),
                      params={"image": self.logo, "widthMm": 40})
        self.assertSolid(c)
        self.assertLessEqual(_load(self.p("kc3.stl")).euler_number, 0)

    # ------------------------------------------------------------ addons

    def test_11_addon_plinth(self):
        plain = self.w.ok("addon", "addon plinth round", **{"in": self.fig, "out": self.p("pl0.stl"),
                                                             "kind": "plinth", "params": {}})
        self.assertSolid(plain)
        self.assertEqual(plain["shape"], "round")
        self.assertAlmostEqual(plain["extents"][0], 24 + 12, delta=0.1)
        self.assertAlmostEqual(plain["extents"][2], 40 + 6 - 0.4, places=2)
        txt = self.w.ok("addon", "addon plinth round + engraved text", **{
            "in": self.fig, "out": self.p("pl1.stl"), "kind": "plinth", "params": {"text": "HELLO"}})
        self.assertSolid(txt)
        self.assertEqual(txt["text"]["mode"], "engrave")
        self.assertLess(txt["volumeCm3"], plain["volumeCm3"] - 0.005)  # text removed material
        rect0 = self.w.ok("addon", "addon plinth rect", **{"in": self.box, "out": self.p("pl2.stl"), "kind": "plinth",
                                                            "params": {"shape": "rect"}})
        rect1 = self.w.ok("addon", "addon plinth rect + embossed text", **{
            "in": self.box, "out": self.p("pl3.stl"), "kind": "plinth",
            "params": {"shape": "rect", "text": "BOX", "textMode": "emboss"}})
        self.assertSolid(rect1)
        self.assertEqual(rect0["shape"], "rect")
        self.assertAlmostEqual(rect0["extents"][0], 72, delta=0.1)
        self.assertAlmostEqual(rect0["extents"][1], 32, delta=0.1)
        self.assertGreater(rect1["volumeCm3"], rect0["volumeCm3"] + 0.005)  # text added material
        self.assertAlmostEqual(rect1["extents"][1], 32 + 0.8, delta=0.05)  # embossed 0.8 on the front

    def test_12_addon_nameplate(self):
        fr = self.w.ok("addon", "addon nameplate front", **{"in": self.box, "out": self.p("np1.stl"),
                                                            "kind": "nameplate", "params": {"text": "Name"}})
        self.assertSolid(fr)
        self.assertEqual(fr["position"], "front")
        self.assertGreater(fr["extents"][1], 20 + 5)
        self.assertGreater(fr["volumeChangeCm3"], 0)
        bl = self.w.ok("addon", "addon nameplate below", **{"in": self.fig, "out": self.p("np2.stl"),
                                                            "kind": "nameplate",
                                                            "params": {"text": "Name", "position": "below"}})
        self.assertSolid(bl)
        self.assertEqual(bl["position"], "below")
        self.assertAlmostEqual(bl["extents"][2], 40 + 2.4 - 0.4, places=2)
        top = _section(self.p("np2.stl"), 2.4 + 0.4)  # raised letters + the model above the plate
        self.assertGreater(top.area, math.pi * 12 ** 2 + 5)

    def test_13_addon_keyring(self):
        r = self.w.ok("addon", "addon keyring top", **{"in": self.box, "out": self.p("kr.stl"), "kind": "keyring",
                                                       "params": {}})
        self.assertSolid(r)
        self.assertAlmostEqual(r["extents"][2], 80 + 10 - 2, places=2)  # >= 2 mm overlap
        self.assertGreaterEqual(r["overlapMm"], 2.0)
        self.assertGreater(r["fusedVolumeMm3"], 1)
        self.assertEqual(_load(self.p("kr.stl")).euler_number, 0)  # open loop
        s = self.w.ok("addon", "addon keyring at point", **{"in": self.box, "out": self.p("kr2.stl"),
                                                            "kind": "keyring", "params": {"at": [30, 0, 40]}})
        self.assertSolid(s)
        self.assertAlmostEqual(s["extents"][0], 60 + 8, places=2)
        self.assertAlmostEqual(abs(s["axis"][2]), 0.0, places=3)  # loop axis horizontal

    def test_14_addon_wallmount(self):
        r = self.w.ok("addon", "addon wallmount 2x M3", **{"in": self.box, "out": self.p("wm.stl"),
                                                           "kind": "wallmount", "params": {"screw": "M3"}})
        self.assertSolid(r)
        self.assertEqual(len(r["keyholes"]), 2)
        self.assertLess(r["volumeChangeCm3"], 0)
        m = _load(self.p("wm.stl"))
        x, y, z = r["keyholes"][0]["at"]
        self.assertAlmostEqual(y, 10.0, places=2)  # on the back face
        locs, _, _ = m.ray.intersects_location(np.array([[x, 20.0, z]]), np.array([[0.0, -1.0, 0.0]]))
        ys = sorted(locs[:, 1], reverse=True)
        self.assertAlmostEqual(ys[0], 10.0 - r["depthMm"], delta=0.05)  # pocket depth from the back
        self.assertAlmostEqual(ys[-1], -10.0, delta=0.01)  # front face intact (no break-through)
        bad = self.w.call("addon", "addon wallmount (too thin)", **{"in": self.thin, "out": self.p("wm2.stl"),
                                                                    "kind": "wallmount", "params": {}})
        self.assertFalse(bad["ok"])
        self.assertIn("thick", bad["error"])

    def test_15_addon_magnet(self):
        r = self.w.ok("addon", "addon magnet base 2x 6x3", **{"in": self.box, "out": self.p("mg.stl"),
                                                              "kind": "magnetBase", "params": {}})
        self.assertSolid(r)
        self.assertEqual(len(r["pockets"]), 2)
        want = 2 * math.pi * 3.1 ** 2 * 3.2 / 1000
        self.assertAlmostEqual(-r["volumeChangeCm3"], want, delta=0.01)
        for pk in r["pockets"]:
            x, y, _ = pk["at"]
            self.assertLessEqual(abs(x) + 3.1 + 1.6, 30 + 1e-6)  # >= 1.6 mm walls
            self.assertLessEqual(abs(y) + 3.1 + 1.6, 10 + 1e-6)
        sec = _section(self.p("mg.stl"), 1.0)
        self.assertEqual(len(sec.interiors), 2)

    def test_16_errors(self):
        r = self.w.call("addon", **{"in": self.box, "out": self.p("x.stl"), "kind": "bogus"})
        self.assertFalse(r["ok"])
        r = self.w.call("template", kind="teapot", out=self.p("x.stl"))
        self.assertFalse(r["ok"])
        r = self.w.call("lithophane", image=self.p("missing.png"), out=self.p("x.stl"))
        self.assertFalse(r["ok"])
        r = self.w.call("thread", out=self.p("x.stl"), diameterMm=3, pitchMm=3)
        self.assertFalse(r["ok"])
        self.assertEqual(self.w.ok("ping"), "pong")

    # ------------------------------------------------------------ slicing

    @unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
    def test_17_outputs_slice(self):
        hinge, bolt, kc = self.p("hinge_s.stl"), self.p("bolt_s.stl"), self.p("kc_s.stl")
        self.w.ok("hinge", out=hinge)
        self.w.ok("thread", out=bolt, kind="bolt", diameterMm=10, pitchMm=1.5, lengthMm=16)
        self.w.ok("template", kind="keychain", out=kc, params={"text": "Forge"})
        for path in (hinge, bolt, kc):
            name = os.path.basename(path)
            r = self.w.ok("slice", f"slice {name}", **{"in": path, "printerId": PRINTER,
                                                       "outDir": self.p("slice_" + name), "bambuStudio": BAMBU,
                                                       "settings": SETTINGS})
            self.assertTrue(r["ok"], r)
            self.assertGreater(r["layers"], 5)
            self.assertGreater(r["filamentG"], 0.1)
            self.assertTrue(os.path.isfile(r["gcodePath"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
