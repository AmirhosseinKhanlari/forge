"""Tests for the maker generators (python/forge/makers.py), called in-process.

Run:  python/.venv/bin/python -I -m unittest discover -s tests/python -p 'test_makers.py' -v
"""
from __future__ import annotations

import math
import os
import re
import shutil
import sys
import tempfile
import time
import unittest

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "python"))
from forge import makers  # noqa: E402
from forge.common import ForgeError  # noqa: E402

STATS_KEYS = {"faces", "vertices", "bounds", "extents", "watertight", "bodies", "volumeCm3", "areaCm2"}
TIMINGS: list[tuple[str, float]] = []


def _load(path):
    import trimesh
    return trimesh.load(path, force="mesh")


def _manifold(m):
    import manifold3d as mf
    return mf.Manifold(mf.Mesh(vert_properties=np.asarray(m.vertices, np.float32),
                               tri_verts=np.asarray(m.faces, np.uint32)))


def _shapely(cs):
    import shapely
    geom = shapely.Polygon()
    for p in cs.to_polygons():
        if len(p) >= 3:
            geom = geom.symmetric_difference(shapely.Polygon(np.asarray(p, float)).buffer(0))
    return geom


def _section(man, z):
    return _shapely(man.slice(float(z)))


def _bodies(path):
    """Separate bodies of a mesh file, sorted along X, as manifolds."""
    parts = _load(path).split(only_watertight=True)
    parts = sorted(parts, key=lambda p: p.bounds[0, 0])
    return [_manifold(p) for p in parts]


def _png(path, w=160, h=120):
    from PIL import Image
    yy, xx = np.mgrid[0:h, 0:w]
    r = (np.sin(xx / 12.0) * 0.5 + 0.5) * 255
    g = yy / h * 255
    b = (((xx // 40) + (yy // 40)) % 2) * 220
    Image.fromarray(np.stack([r, g, b], -1).astype(np.uint8)).save(path)
    return path


class MakersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="forge_makers_")
        cls.img = _png(os.path.join(cls.dir, "photo.png"))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)
        if TIMINGS:
            print("\n  maker timings:")
            for name, t in TIMINGS:
                print(f"    {name:<44s} {t:6.2f} s")

    def p(self, name):
        return os.path.join(self.dir, name)

    def make(self, kind, name, _label=None, image=False, **params):
        out = self.p(name)
        a = {"kind": kind, "out": out, "params": params}
        if image:
            a["image"] = self.img
        t = time.time()
        r = makers.maker(a)
        TIMINGS.append((_label or f"{kind} {params}"[:44], time.time() - t))
        self.assertEqual(r["kind"], kind)
        self.assertEqual(r["path"], out)
        self.assertIn(out, r["paths"])
        for f in r["paths"]:
            self.assertTrue(os.path.isfile(f), f)
        self.assertIsInstance(r["notes"], list)
        self.assertTrue(r["notes"])
        self.assertIsInstance(r["warnings"], list)
        return r

    def assertSolid(self, r, bodies=1):
        self.assertTrue(STATS_KEYS <= set(r), r.keys())
        self.assertTrue(r["watertight"], r)
        self.assertEqual(r["bodies"], bodies, r)
        self.assertEqual(r["warnings"], [], r["warnings"])
        self.assertLess(r["faces"], 800_000)
        self.assertAlmostEqual(r["bounds"][0][2], 0.0, places=3)                 # on the bed
        self.assertAlmostEqual(r["bounds"][0][0], -r["bounds"][1][0], places=2)  # XY-centred
        self.assertAlmostEqual(r["bounds"][0][1], -r["bounds"][1][1], places=2)

    # ------------------------------------------------------------ defaults

    def test_00_every_kind_with_defaults(self):
        expect_bodies = {"flexiSnake": 16}
        for kind in makers.KINDS:
            img = kind in ("lightbox", "shadowbox")
            r = self.make(kind, f"default_{kind}.stl", f"{kind} (defaults)", image=img)
            self.assertSolid(r, expect_bodies.get(kind, 1))

    def test_01_errors(self):
        with self.assertRaises(ForgeError):
            makers.maker({"kind": "teapot", "out": self.p("x.stl")})
        with self.assertRaises(ForgeError):
            makers.maker({"kind": "gridfinityBin", "out": self.p("x.stl"), "params": {"unitsX": 9}})
        with self.assertRaises(ForgeError):
            makers.maker({"kind": "lightbox", "out": self.p("x.stl"), "params": {}})        # needs an image
        with self.assertRaises(ForgeError):
            makers.maker({"kind": "flexiSnake", "out": self.p("x.stl"), "params": {"segments": 40, "lengthMm": 100}})
        with self.assertRaises(ForgeError):
            makers.maker({"kind": "sign", "out": self.p("x.stl"), "params": {"holes": "middle"}})

    # ------------------------------------------------------------ gridfinity

    def test_02_gridfinity_bin_dimensions(self):
        r = self.make("gridfinityBin", "bin.stl", "gridfinity bin 2x1x6", unitsX=2, unitsY=1, heightUnits=6)
        self.assertSolid(r)
        self.assertAlmostEqual(r["extents"][0], 83.5, places=2)
        self.assertAlmostEqual(r["extents"][1], 41.5, places=2)
        self.assertGreater(r["lipMm"], 3.5)
        self.assertAlmostEqual(r["extents"][2], 42.0 + r["lipMm"], places=2)
        man = _manifold(_load(r["path"]))
        foot = _section(man, 0.05)
        self.assertEqual(len(foot.geoms) if hasattr(foot, "geoms") else 1, 2)     # one foot per cell
        b = foot.bounds
        inset = 2.95 - 0.05 + 0.02                                                 # 45 deg foot (+0.02 mm)
        self.assertAlmostEqual(b[2] - b[0], 83.5 - 2 * inset, delta=0.05)
        self.assertAlmostEqual(b[3] - b[1], 41.5 - 2 * inset, delta=0.05)
        wall = _section(man, 20.0)
        self.assertEqual(len(wall.interiors), 1)                                   # hollow, open bin
        self.assertAlmostEqual(wall.area, 83.5 * 41.5 - 81.1 * 39.1, delta=12)     # ~1.2 mm wall
        nolip = self.make("gridfinityBin", "bin_nolip.stl", "gridfinity bin no lip", lip=False)
        self.assertSolid(nolip)
        self.assertAlmostEqual(nolip["extents"][2], 42.0, places=2)

    def test_03_gridfinity_bin_options(self):
        r = self.make("gridfinityBin", "bin_opts.stl", "gridfinity bin 3x2 all options", unitsX=3, unitsY=2,
                      heightUnits=4, dividersX=2, dividersY=1, magnets=True, label=True, scoop=True)
        self.assertSolid(r)
        self.assertEqual(r["compartments"], [3, 2])
        man = _manifold(_load(r["path"]))
        bottom = _section(man, 1.0)
        holes = sum(len(g.interiors) for g in getattr(bottom, "geoms", [bottom]))
        self.assertEqual(holes, 6 * 4)                                             # magnet pockets
        mid = _section(man, 15.0)
        self.assertEqual(len(mid.interiors), 3 * 2)                                # compartments
        # every downward-facing surface steeper than 45 deg is a bridge: the 0.5 mm gaps between feet or
        # the magnet pocket ceilings
        m = _load(r["path"])
        n, c = m.face_normals, m.triangles_center
        over = (n[:, 2] < -0.72) & (c[:, 2] > 0.05)
        zs = set(np.round(c[over, 2], 2))
        self.assertTrue(zs <= {2.4, 4.75}, zs)

    def test_04_gridfinity_baseplate(self):
        r = self.make("gridfinityBaseplate", "plate.stl", "gridfinity baseplate 3x3")
        self.assertSolid(r)
        self.assertAlmostEqual(r["extents"][0], 126.0, places=2)
        self.assertAlmostEqual(r["extents"][1], 126.0, places=2)
        self.assertAlmostEqual(r["extents"][2], 4.55, places=2)
        man = _manifold(_load(r["path"]))
        self.assertEqual(len(_section(man, 1.0).interiors), 9)                     # open receptacles
        mg = self.make("gridfinityBaseplate", "plate_mag.stl", "gridfinity baseplate 2x2 magnets",
                       unitsX=2, unitsY=2, magnets=True)
        self.assertSolid(mg)
        self.assertAlmostEqual(mg["extents"][2], mg["pocketFloorMm"] + 4.55, places=2)
        sec = _section(_manifold(_load(mg["path"])), mg["pocketFloorMm"] - 1.0)
        self.assertEqual(len(sec.interiors), 4 * 4)                                # magnet pockets

    def test_05_bin_fits_baseplate_and_stacks(self):
        b = self.make("gridfinityBin", "fit_bin.stl", "fit: bin 2x1", unitsX=2, unitsY=1, heightUnits=3)
        bp = self.make("gridfinityBaseplate", "fit_plate.stl", "fit: baseplate 3x3", unitsX=3, unitsY=3)
        bpm = self.make("gridfinityBaseplate", "fit_plate_m.stl", "fit: baseplate 3x3 magnets", magnets=True)
        bin_m = _manifold(_load(b["path"]))
        # bin cells at x = +-21 -> move onto the plate cells x = 0 / 42, y = 0
        for plate, zb in ((bp, 0.0), (bpm, bpm["pocketFloorMm"])):
            pm = _manifold(_load(plate["path"]))
            for h in (0.05, 0.4, 0.8, 1.7, 2.55, 3.5, 4.4):
                foot = _section(bin_m, h)
                foot = __import__("shapely").affinity.translate(foot, 21.0, 0.0)
                wall = _section(pm, zb + h)
                self.assertFalse(foot.is_empty)
                self.assertGreaterEqual(foot.distance(wall), 0.2, (plate["path"], h, foot.distance(wall)))
                self.assertLess(foot.distance(wall), 0.5)                          # snug, not loose
        # a second bin stacks into the lip: its foot (bottom at the lip base) clears the lip everywhere
        H = 21.0
        for h in (0.05, 0.4, 1.7, 2.55, 3.5, b["lipMm"] - 0.05):
            foot = _section(bin_m, h)
            lip = _section(bin_m, H + h)
            self.assertGreaterEqual(foot.distance(lip), 0.2, (h, foot.distance(lip)))

    # ------------------------------------------------------------ desk organizer

    def test_06_desk_organizer(self):
        r = self.make("deskOrganizer", "org.stl", "desk organizer 160x100x45")
        self.assertSolid(r)
        for got, want in zip(r["extents"], (160, 100, 45)):
            self.assertAlmostEqual(got, want, places=2)
        man = _manifold(_load(r["path"]))
        self.assertEqual(len(_section(man, 20).interiors), 6)
        self.assertEqual(r["compartments"], 6)
        cups = self.make("deskOrganizer", "org_cups.stl", "desk organizer + 2 pen cups", penCups=2,
                         penCupHeightMm=95, columns=4, rows=1)
        self.assertSolid(cups)
        self.assertAlmostEqual(cups["extents"][2], 95, places=2)
        self.assertAlmostEqual(cups["extents"][1], 100, places=2)
        top = _section(_manifold(_load(cups["path"])), 70)
        self.assertEqual(len(top.geoms), 2)                                       # two tall cups
        self.assertTrue(all(len(g.interiors) == 1 for g in top.geoms))

    # ------------------------------------------------------------ sign

    def test_07_sign(self):
        r = self.make("sign", "sign.stl", "sign WORKSHOP")
        self.assertSolid(r)
        self.assertEqual(r["layerColors"], [{"zFrom": 0.0, "slot": 1}, {"zFrom": 3.0, "slot": 2}])
        self.assertAlmostEqual(r["extents"][0], 160, places=2)
        self.assertAlmostEqual(r["extents"][2], 3.0 + 1.6, places=2)
        man = _manifold(_load(r["path"]))
        raised = _section(man, 3.8)
        self.assertGreater(raised.area, 100)                                       # text + border
        self.assertLess(raised.area, 0.5 * _section(man, 1.5).area)
        two = self.make("sign", "sign2.stl", "sign 2 lines, corner holes, rect", text="HELLO\\nworld",
                        holes="corners", shape="rect", plateMm=4, textMm=1.2)
        self.assertSolid(two)
        self.assertEqual(two["layerColors"][1], {"zFrom": 4.0, "slot": 2})
        self.assertEqual(two["lines"], 2)
        self.assertGreater(two["extents"][1], r["extents"][1] * 1.3)               # auto height grows
        plate = _section(_manifold(_load(two["path"])), 1.0)
        self.assertEqual(len(plate.interiors), 4)
        oval = self.make("sign", "sign3.stl", "sign oval, top hole, fixed height", text="MAKER", shape="oval",
                         holes="top", heightMm=70, border=False)
        self.assertSolid(oval)
        self.assertAlmostEqual(oval["extents"][1], 70, places=2)
        self.assertEqual(len(_section(_manifold(_load(oval["path"])), 1.0).interiors), 1)

    # ------------------------------------------------------------ flexi snake

    def _check_snake(self, r, n, c):
        self.assertSolid(r, n)
        self.assertGreaterEqual(r["minGapMm"], c - 0.01)
        bodies = _bodies(r["path"])
        self.assertEqual(len(bodies), n)
        gaps = [bodies[i].min_gap(bodies[j], 3.0) for i in range(n) for j in range(i + 1, min(n, i + 3))]
        self.assertGreaterEqual(min(gaps), c - 0.01, min(gaps))
        return bodies

    def test_08_flexi_snake(self):
        r = self.make("flexiSnake", "snake.stl", "flexi snake 16 segments")
        bodies = self._check_snake(r, 16, 0.35)
        self.assertAlmostEqual(r["extents"][0], 180, delta=0.5)
        self.assertAlmostEqual(r["extents"][2], 10, places=2)
        self.assertLessEqual(r["extents"][1], 18 * 1.12 + 0.01)
        # captured: a segment cannot be lifted, dropped or pulled off its neighbour's pin ...
        A, B = bodies[5], bodies[6]
        for d in ([0, 0, 0.6], [0, 0, -0.5], [1.0, 0, 0], [0, 1.0, 0]):
            self.assertGreater((A ^ B.translate(d)).volume(), 0.01, d)
        # ... but swings side to side about the pin (pin axis = centre of A's pin top inside B's x range)
        m = _load(r["path"]).split(only_watertight=True)
        m = sorted(m, key=lambda q: q.bounds[0, 0])
        v = m[5].vertices
        top = v[(v[:, 2] > 9.99) & (v[:, 0] > m[6].bounds[0, 0])]
        cx, cy = top[:, 0].mean(), top[:, 1].mean()
        for ang in (-15, -8, 8, 15):
            Bt = B.translate([-cx, -cy, 0]).rotate([0, 0, ang]).translate([cx, cy, 0])
            self.assertLess((A ^ Bt).volume(), 1e-6, ang)
        wide = self.make("flexiSnake", "snake2.stl", "flexi snake 24 seg, c=0.5", segments=24, lengthMm=300,
                         clearanceMm=0.5, widthMm=22, heightMm=12)
        self._check_snake(wide, 24, 0.5)

    # ------------------------------------------------------------ lightbox

    def test_09_lightbox(self):
        r = self.make("lightbox", "lightbox.stl", "lightbox 100 x auto x 40", image=True)
        self.assertSolid(r)
        panel_path = self.p("lightbox-panel.stl")
        self.assertEqual(r["paths"], [r["path"], panel_path])
        self.assertEqual(r["panelPath"], panel_path)
        ps = r["panelStats"]
        self.assertTrue(ps["watertight"])
        self.assertEqual(ps["bodies"], 1)
        W, H, D = r["boxMm"]
        self.assertAlmostEqual(r["extents"][0], W, places=2)
        self.assertAlmostEqual(r["extents"][1], H, places=2)
        self.assertAlmostEqual(r["extents"][2], D, places=2)
        self.assertEqual((W, D), (100, 40))
        # auto height follows the 4:3 image: picture area (panel - 2 x 3 mm border) keeps the aspect
        Wp, Hp, T = r["panelMm"]
        self.assertAlmostEqual((Hp - 6) / (Wp - 6), 120 / 160, delta=0.01)
        # the panel (printed upright: X width, Y thickness, Z height) fits its slot with 0.3 mm every side
        self.assertAlmostEqual(ps["extents"][0], Wp, places=2)
        self.assertAlmostEqual(ps["extents"][1], T, places=2)
        self.assertAlmostEqual(ps["extents"][2], Hp, places=2)
        sw, st = r["slotMm"]
        self.assertAlmostEqual(sw - Wp, 0.6, places=3)
        self.assertAlmostEqual(st - T, 0.6, places=3)
        # slot in the box, measured: at the slot height the box section has a gap of the slot width
        box = _manifold(_load(r["path"]))
        sec = _section(box, D - 1.6 - 2.3 - st / 2)
        self.assertEqual(len(sec.interiors), 0)                                    # notch opens the top
        self.assertTrue(any("0.12 mm" in n and "100% infill" in n for n in r["notes"]))
        fixed = self.make("lightbox", "lightbox2.stl", "lightbox fixed height 120", image=True, heightMm=120,
                          depthMm=30)
        self.assertSolid(fixed)
        self.assertAlmostEqual(fixed["extents"][1], 120, places=2)

    # ------------------------------------------------------------ shadow box

    def test_10_shadowbox(self):
        r = self.make("shadowbox", "shadow.stl", "shadowbox 4 levels", image=True)
        self.assertSolid(r)
        lc = r["layerColors"]
        self.assertEqual(len(lc), 4)
        self.assertEqual([e["slot"] for e in lc], [1, 2, 3, 4])
        self.assertEqual([e["zFrom"] for e in lc], [0.0, 2.0, 2.8, 3.6])           # base 1.2 + k * 0.8
        self.assertEqual(len(r["slots"]), 4)
        self.assertTrue(all(re.fullmatch(r"#[0-9a-f]{6}", s) for s in r["slots"]))
        lum = [0.2126 * int(s[1:3], 16) + 0.7152 * int(s[3:5], 16) + 0.0722 * int(s[5:7], 16) for s in r["slots"]]
        self.assertEqual(lum, sorted(lum))                                         # darkest first
        self.assertAlmostEqual(r["extents"][0], 120, places=2)
        self.assertAlmostEqual(r["extents"][2], 1.2 + 4 * 0.8 + 1.0, places=2)    # frame above the relief
        man = _manifold(_load(r["path"]))
        areas = [_section(man, 1.2 + (k + 0.5) * 0.8).area for k in range(4)]
        self.assertTrue(all(areas[k] > areas[k + 1] for k in range(3)), areas)     # stepped relief
        self.assertAlmostEqual(sum(r["levelCoveragePct"]), 100.0, delta=0.1)
        inv = self.make("shadowbox", "shadow6.stl", "shadowbox 6 levels inverted", image=True, levels=6,
                        invert=True, stepMm=0.6, baseMm=1.0, frameMm=0)
        self.assertSolid(inv)
        self.assertEqual(len(inv["layerColors"]), 6)
        self.assertEqual(inv["layerColors"][1]["zFrom"], 1.6)
        lum = [0.2126 * int(s[1:3], 16) + 0.7152 * int(s[3:5], 16) + 0.0722 * int(s[5:7], 16) for s in inv["slots"]]
        self.assertEqual(lum, sorted(lum, reverse=True))                           # inverted: brightest lowest
        self.assertAlmostEqual(inv["extents"][2], 1.0 + 6 * 0.6, places=2)


if __name__ == "__main__":
    unittest.main()
