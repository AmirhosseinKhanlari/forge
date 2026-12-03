"""Tests for the photo -> filament painting generator and the TD test card (python/forge/filamentpaint.py).

Run:  python/.venv/bin/python -I -m unittest discover -s tests/python -p 'test_filamentpaint.py' -v
"""
from __future__ import annotations

import math
import os
import shutil
import sys
import tempfile
import time
import unittest

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "python"))

from forge import filamentpaint as fp  # noqa: E402
from forge.common import ForgeError  # noqa: E402

STATS_KEYS = {"faces", "vertices", "bounds", "extents", "watertight", "bodies", "volumeCm3", "areaCm2"}
TIMINGS: list[tuple[str, float]] = []
BWR = [{"slot": 4, "color": "#ffffff", "td": 3.0, "name": "White"},
       {"slot": 2, "color": "#000000", "td": 0.6, "name": "Black"},
       {"slot": 3, "color": "#d01818", "td": 1.5, "name": "Red"}]


def _load(path):
    import trimesh
    return trimesh.load(path, force="mesh")


def _top_z(mesh, pts):
    """Highest surface z above each (x, y) from downward rays."""
    o = np.array([[x, y, 50.0] for x, y in pts])
    d = np.tile([0.0, 0.0, -1.0], (len(o), 1))
    locs, ray_idx, _ = mesh.ray.intersects_location(o, d, multiple_hits=False)
    z = np.full(len(o), np.nan)
    z[ray_idx] = locs[:, 2]
    return z


def run(label, fn, **args):
    t = time.time()
    r = fn(args)
    TIMINGS.append((label, time.time() - t))
    return r


class FilamentPaintTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from PIL import Image
        cls.tmp = tempfile.mkdtemp(prefix="forge_fpaint_")
        # horizontal grey gradient black (left) -> white (right), 200 x 100 px
        cls.grad = cls.p("gradient.png")
        Image.fromarray(np.tile(np.linspace(0, 255, 200), (100, 1)).astype(np.uint8), "L").save(cls.grad)
        # smooth tinted "photo" with a hard black patch, 400 x 300 px
        yy, xx = np.mgrid[0:300, 0:400] / 300.0
        g = 0.5 + 0.35 * np.sin(xx * 5) * np.cos(yy * 4)
        g = np.clip(g + 0.3 * np.exp(-((xx - 0.7) ** 2 + (yy - 0.5) ** 2) * 20) - 0.3 * (xx < 0.3) * (yy > 0.6), 0, 1)
        cls.photo = cls.p("photo.png")
        Image.fromarray((np.stack([g, g ** 1.3, g ** 0.8 * 0.9], -1) * 255).astype(np.uint8)).save(cls.photo)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)
        print("\nTimings:")
        for name, t in TIMINGS:
            print(f"  {name:<34s} {t:7.2f}s")

    @classmethod
    def p(cls, name):
        return os.path.join(cls.tmp, name)

    def assertSolid(self, s):
        self.assertTrue(STATS_KEYS <= set(s), s)
        self.assertTrue(s["watertight"], s)
        self.assertEqual(s["bodies"], 1, s)
        self.assertAlmostEqual(s["bounds"][0][2], 0.0, places=4)

    def assertChanges(self, r, layer, first):
        ch = r["changes"]
        self.assertEqual(ch[0]["zFrom"], 0.0)
        self.assertEqual(len(ch) - 1, r["swaps"])
        zs = [c["zFrom"] for c in ch]
        self.assertEqual(zs, sorted(zs))
        self.assertEqual(len(set(zs)), len(zs), zs)
        for z in zs[1:]:
            k = (z - first) / layer
            self.assertAlmostEqual(k, round(k), delta=1e-4, msg=f"zFrom {z} is off the layer grid")
            self.assertGreaterEqual(z, r["baseMm"] - 1e-6)
            self.assertLess(z, r["heightMm"])
        k = (r["heightMm"] - first) / layer
        self.assertAlmostEqual(k, round(k), delta=1e-4)
        self.assertEqual(int(round(k)) + 1, r["layers"])
        self.assertEqual(len({c["slot"] for c in ch}), len(ch))
        for c in ch:
            self.assertTrue({"zFrom", "slot", "color", "name"} <= set(c), c)

    # ------------------------------------------------------------------ filamentPaint

    def test_gradient_monotonic_bw(self):
        out = self.p("grad.stl")
        r = run("filamentPaint gradient", fp.filament_paint, image=self.grad, out=out,
                previewOut=self.p("grad.png"), widthMm=80)
        self.assertSolid(r)
        self.assertEqual([f["name"] for f in r["filaments"]], ["Black", "White"])
        self.assertAlmostEqual(r["extents"][0], 80.0, delta=1e-3)
        self.assertAlmostEqual(r["extents"][1], 40.0, delta=0.3)
        self.assertChanges(r, 0.08, 0.2)
        m = _load(out)
        xs = np.linspace(-38, 38, 20)
        z = _top_z(m, [(x, 0.0) for x in xs])
        self.assertFalse(np.isnan(z).any(), z)
        self.assertTrue(np.all(np.diff(z) >= -0.08 - 1e-6), z)  # never drops by more than one layer
        self.assertGreater(z[-1] - z[0], 1.5, z)
        self.assertGreaterEqual(z.min(), 0.6 - 1e-4)  # base everywhere
        self.assertLessEqual(z.max(), r["maxMm"] + 1e-4)
        # preview gets brighter left -> right too
        from PIL import Image
        pv = np.asarray(Image.open(r["previewPath"]).convert("L"), float)
        cols = pv.mean(0)
        self.assertGreater(cols[-5:].mean(), cols[:5].mean() + 100)
        self.assertTrue(any("face-up" in n for n in r["notes"]))
        self.assertTrue(any("100% infill" in n for n in r["notes"]))
        self.assertTrue(any("0.08" in n and "0.2" in n for n in r["notes"]))

    def test_photo_beats_naive_and_preview(self):
        out = self.p("photo.stl")
        prev = self.p("photo-prev.png")
        r = run("filamentPaint photo 100 mm", fp.filament_paint, image=self.photo, out=out, previewOut=prev)
        TIMINGS.append((f"  deltaE {r['deltaE']} vs naive {r['deltaENaive']}", 0.0))
        self.assertSolid(r)
        self.assertLess(r["deltaE"], r["deltaENaive"] * 0.8, r)
        self.assertLessEqual(r["extents"][0], 100.0 + 1e-3)
        self.assertAlmostEqual(r["extents"][0], 100.0, delta=1e-3)
        self.assertLess(r["faces"], 800_000)
        self.assertLessEqual(r["heightMm"], 4.0 + 1e-6)
        self.assertChanges(r, 0.08, 0.2)
        from PIL import Image
        im = Image.open(prev)
        self.assertEqual(r["previewPath"], prev)
        self.assertAlmostEqual(im.size[0] / im.size[1], 400 / 300, delta=0.02)
        self.assertGreaterEqual(im.size[0], r["grid"][0])
        # the preview's mean matches the target's to within a few levels (no global brightness shift)
        pv = np.asarray(im.convert("L"), float).mean()
        tg = np.asarray(Image.open(self.photo).convert("L"), float).mean()
        self.assertLess(abs(pv - tg), 25)

    def test_three_filaments_auto_order_and_border(self):
        out = self.p("bwr.stl")
        r = run("filamentPaint 3 filaments + border", fp.filament_paint, image=self.photo, out=out,
                previewOut=self.p("bwr.png"), widthMm=60, filaments=BWR, border=3, layerMm=0.1, firstLayerMm=0.16)
        self.assertSolid(r)
        self.assertEqual([f["name"] for f in r["filaments"]], ["Black", "Red", "White"])
        self.assertEqual([c["slot"] for c in r["changes"]], [2, 3, 4][:len(r["changes"])])
        self.assertChanges(r, 0.1, 0.16)
        # frame at full height
        m = _load(out)
        lo, hi = m.bounds
        z = _top_z(m, [(lo[0] + 1.0, 0.0), (hi[0] - 1.0, 0.0), (0.0, lo[1] + 1.0), (0.0, hi[1] - 1.0)])
        np.testing.assert_allclose(z, r["heightMm"], atol=1e-3)
        # given order is kept
        r2 = run("filamentPaint order=given", fp.filament_paint, image=self.photo, out=self.p("given.stl"),
                 previewOut=self.p("given.png"), widthMm=40, filaments=BWR, order="given")
        self.assertEqual([f["name"] for f in r2["filaments"]], ["White", "Black", "Red"])
        self.assertTrue(r2["watertight"])

    def test_large_print_runtime_and_budget(self):
        t = time.time()
        r = run("filamentPaint 250 mm, 3 filaments", fp.filament_paint, image=self.photo, out=self.p("big.stl"),
                previewOut=self.p("big.png"), widthMm=250, filaments=BWR, resMm=0.1)
        self.assertLess(time.time() - t, 10.0)
        self.assertLessEqual(max(r["grid"]), 600)
        self.assertLess(r["faces"], 800_000)
        self.assertTrue(r["watertight"])
        self.assertTrue(any("coarsened" in n for n in r["notes"]))

    def test_bad_inputs(self):
        base = {"image": self.grad, "out": self.p("bad.stl"), "previewOut": self.p("bad.png")}
        bad = [
            {"image": None},
            {"image": "relative.png"},
            {"image": self.p("missing.png")},
            {"widthMm": 300},
            {"widthMm": 5},
            {"layerMm": 0},
            {"order": "random"},
            {"filaments": [{"slot": 1, "color": "#000000", "td": 0.6}]},
            {"filaments": "black,white"},
            {"filaments": [{"slot": 1, "color": "black", "td": 0.6}, {"slot": 2, "color": "#fff", "td": 4}]},
            {"filaments": [{"slot": 1, "color": "#000000", "td": -1}, {"slot": 2, "color": "#ffffff", "td": 4}]},
            {"filaments": [{"slot": 1, "color": "#000000"}, {"slot": 2, "color": "#ffffff", "td": 4}]},
            {"filaments": [{"slot": 1, "color": "#000000", "td": 0.6}, {"slot": 1, "color": "#ffffff", "td": 4}]},
            {"filaments": [{"slot": 0, "color": "#000000", "td": 0.6}, {"slot": 2, "color": "#ffffff", "td": 4}]},
            {"filaments": [{"slot": i + 1, "color": "#808080", "td": 1} for i in range(9)]},
            {"maxMm": 0.7, "filaments": BWR},
            {"previewOut": "rel.png"},
            {"previewOut": self.p("x.jpg")},
            {"out": self.p("bad.xyz")},
            {"border": 30},
        ]
        for extra in bad:
            with self.subTest(extra=extra):
                with self.assertRaises(ForgeError):
                    fp.filament_paint({**base, **extra})
        from PIL import Image
        tiny = self.p("tiny.png")
        Image.new("L", (1, 1)).save(tiny)
        with self.assertRaises(ForgeError):
            fp.filament_paint({**base, "image": tiny})

    # ------------------------------------------------------------------ tdTestCard

    def test_td_card(self):
        out = self.p("card.stl")
        r = run("tdTestCard default", fp.td_test_card, out=out)
        self.assertSolid(r)
        expect = [round(0.2 * (i + 1), 4) for i in range(16)]
        self.assertEqual(r["steps"], expect)
        self.assertIn("TD is the thinnest step", r["howToRead"])
        cols, rows = r["grid"]
        S = r["stepSizeMm"]
        pitch = r["sizeMm"][1] / rows
        m = _load(out)
        lo, hi = m.bounds
        self.assertAlmostEqual(hi[2], 3.2, places=3)
        pts = []
        for i in range(len(expect)):
            rr, cc = divmod(i, cols)
            pts.append((lo[0] + cc * S + S / 2, hi[1] - rr * pitch - S / 2))
        z = _top_z(m, pts)
        np.testing.assert_allclose(z, expect, atol=1e-3)
        # labels sit on the tab strip (1 mm + 0.4 mm text), never on a step
        tab = _top_z(m, [(lo[0] + c * S + S / 2, hi[1] - S - (pitch - S) / 2) for c in range(cols)])
        self.assertTrue(np.all(tab >= 1.0 - 1e-3), tab)
        self.assertTrue(np.all(tab <= 1.4 + 1e-3), tab)

        r2 = run("tdTestCard 0.1 x 1.2", fp.td_test_card, out=self.p("card2.stl"), stepMm=0.1, maxMm=1.2, perRow=12)
        self.assertSolid(r2)
        self.assertEqual(r2["steps"], [round(0.1 * (i + 1), 4) for i in range(12)])
        self.assertEqual(r2["grid"], [12, 1])

    def test_td_card_bad_inputs(self):
        for extra in ({"stepMm": 0}, {"maxMm": 0.01}, {"stepMm": 0.04, "maxMm": 10}, {"out": "rel.stl"}, {}):
            with self.subTest(extra=extra):
                args = {"out": self.p("cbad.stl"), **extra}
                if extra == {}:
                    args.pop("out")
                with self.assertRaises(ForgeError):
                    fp.td_test_card(args)


if __name__ == "__main__":
    unittest.main()
