"""Assembly Studio: split a model into separately printable parts with automatic joints.

Ops (see OPS at the bottom):
  seams     - suggest good cut planes (necks, steps) from cross-section area sweeps
  split     - cut along planes, add connectors (dowel/peg/keyed/magnet/screw), engrave labels,
              write assembled + print-oriented STLs
  bedSplit  - minimal axis-aligned cuts so every piece fits the bed
  clearance - intersections / small gaps between assembled parts
  plates    - lay all parts (with counts) on one or more plates, slice and export a Bambu 3MF

Conventions: mm, Z up, bed at z=0. All booleans go through manifold3d.
Plane frame: for a cut with unit normal n, the "negative" side (opposite n) holds the first part of each
pair; it gets protruding pegs. Local frame axes (u, v, n), local z = signed distance along n.
"""
from __future__ import annotations

import glob
import json
import math
import os
import re
import time

import numpy as np
import shapely
import trimesh
from shapely import ops as shops

from . import slicer
from .common import (ForgeError, decimated, drop_and_center, from_manifold, geometry, in_path, load, num,
                     out_dir, rotation_between, save, stats, to_manifold, vec)
from .meshops import _candidate_rotations, _support_score, repair_mesh

try:
    import manifold3d as mf  # type: ignore
except Exception:  # pragma: no cover
    mf = None

WALL = 1.6          # minimum material around a connector at the cut face
MIN_FLOOR = 1.2     # material left beyond the bottom of a blind hole
MIN_SIDE = 0.8      # radial wall required deeper inside the part
HOLE_SLACK = 0.6    # extra depth per blind hole (glue / pin length tolerance)
OVERSHOOT = 0.5     # tools extend this far past the cut face (avoids coplanar booleans)
LABEL_DEPTH = 0.6
SLIVER_FRAC = 0.005
SEG = 48
SCREWS = {  # heat-set insert hole (part 1), clearance + head (part 2)
    "M2": {"insertD": 3.2, "insertDepth": 4.0, "clearD": 2.4, "headD": 4.0, "headH": 2.0},
    "M3": {"insertD": 4.0, "insertDepth": 5.7, "clearD": 3.4, "headD": 6.0, "headH": 3.0},
    "M4": {"insertD": 5.6, "insertDepth": 8.1, "clearD": 4.5, "headD": 8.0, "headH": 4.0},
}
SCREW_LENGTHS = [4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 25, 30, 35, 40]
DEFAULTS = {  # type -> (diameter, length)
    "dowel": (5.0, 20.0), "peg": (5.0, 16.0), "keyed": (6.0, 16.0), "magnet": (6.0, 3.0),
    "screw": (3.0, 10.0), "none": (0.0, 0.0),
}


def _need_manifold():
    if mf is None:
        raise ForgeError("manifold3d is not installed; Assembly Studio needs it")


# ------------------------------------------------------------------ geometry helpers


def _unit(v, name="normal") -> np.ndarray:
    v = np.asarray(v, float)
    n = float(np.linalg.norm(v))
    if n < 1e-9:
        raise ForgeError(f"'{name}' must be non-zero")
    return v / n


class Frame:
    """Orthonormal plane frame. local = R (p - o); rows of R are u, v, n."""

    def __init__(self, origin, normal):
        n = _unit(normal)
        if abs(n[2]) > 0.9:  # roughly horizontal plane: u along world X
            u = np.array([1.0, 0, 0]) - n * n[0]
            u /= np.linalg.norm(u)
            v = np.cross(n, u)
        else:  # vertical-ish plane: v as close to world up as possible (labels read upright)
            v = np.array([0, 0, 1.0]) - n * n[2]
            v /= np.linalg.norm(v)
            u = np.cross(v, n)
        self.o = np.asarray(origin, float)
        self.n = n
        self.R = np.vstack([u, v, n])

    def to_local(self) -> np.ndarray:
        return np.hstack([self.R, (-self.R @ self.o)[:, None]])

    def to_world(self) -> np.ndarray:
        return np.hstack([self.R.T, self.o[:, None]])

    def world(self, p) -> np.ndarray:
        p = np.asarray(p, float)
        if p.shape[-1] == 2:
            p = np.concatenate([p, np.zeros(p.shape[:-1] + (1,))], axis=-1)
        return p @ self.R + self.o

    def local(self, p) -> np.ndarray:
        return (np.asarray(p, float) - self.o) @ self.R.T


def _region(cs) -> shapely.Geometry:
    """manifold3d CrossSection -> shapely (Multi)Polygon (even-odd nesting of contours)."""
    region = None
    for c in cs.to_polygons():
        c = np.asarray(c, float)
        if len(c) < 3:
            continue
        p = shapely.Polygon(c)
        if not p.is_valid:
            p = p.buffer(0)
        if p.is_empty:
            continue
        region = p if region is None else region.symmetric_difference(p)
    if region is None or region.is_empty:
        return shapely.Polygon()
    return region


def _largest(geom):
    parts = list(shapely.get_parts(geom))
    return max(parts, key=lambda p: p.area) if parts else geom


def _pole(geom) -> tuple[np.ndarray, float]:
    """Pole of inaccessibility over all polygons of geom: (point, distance to boundary)."""
    best, bd = None, -1.0
    for p in shapely.get_parts(geom):
        if p.is_empty or p.area <= 0:
            continue
        try:
            q = shops.polylabel(p, tolerance=max(0.05, math.sqrt(p.area) / 200))
        except Exception:
            q = p.representative_point()
        d = p.exterior.distance(q)
        for h in p.interiors:
            d = min(d, h.distance(q))
        if d > bd:
            best, bd = q, d
    if best is None:
        return np.array(geom.representative_point().coords[0]), 0.0
    return np.array(best.coords[0]), float(bd)


def _rect_fits(a: float, b: float, A: float, B: float) -> bool:
    if (a <= A and b <= B) or (a <= B and b <= A):
        return True
    for deg in range(1, 90):  # diagonal placement
        t = math.radians(deg)
        c, s = math.cos(t), math.sin(t)
        if a * c + b * s <= A and a * s + b * c <= B:
            return True
    return False


def _dims_fit(dims, eff) -> bool:
    """Does a box with these dims fit the effective bed volume in some 90-degree orientation (+ diagonal XY)?"""
    d = list(dims)
    for k in range(3):  # which dim goes up
        h = d[k]
        a, b = [d[i] for i in range(3) if i != k]
        if h <= eff[2] and _rect_fits(a, b, eff[0], eff[1]):
            return True
    return False


def _mesh_fits(g: trimesh.Trimesh, eff) -> bool:
    if _dims_fit(g.extents, eff):
        return True
    try:
        return _dims_fit(g.bounding_box_oriented.primitive.extents, eff)
    except Exception:
        return False


def _load_solid(path: str, warnings: list[str], what: str = "model"):
    _need_manifold()
    g = geometry(load(path))
    if not g.is_watertight:
        g = repair_mesh(g)
        if not g.is_watertight:
            raise ForgeError(f"{what} ({os.path.basename(path)}) is not watertight and repair could not close it; "
                             "run 'repair' (or remesh) first")
        warnings.append(f"{what} was not watertight; it was repaired first")
    if g.volume < 0:
        g.invert()
    try:
        man = to_manifold(g)
    except ForgeError as e:
        g = repair_mesh(g)
        try:
            man = to_manifold(g)
        except ForgeError:
            raise ForgeError(f"{what} ({os.path.basename(path)}): {e}")
        warnings.append(f"{what} was not a clean manifold; it was repaired first")
    return g, man


def _bed(args, key="bed", default=(256.0, 256.0, 256.0)) -> np.ndarray:
    b = args.get(key)
    if b is None:
        return np.array(default, float)
    b = vec(b, 3, key)
    if np.any(b <= 0):
        raise ForgeError(f"'{key}' values must be positive")
    return b


# ------------------------------------------------------------------ seams


AXIS_WORDS = {"z": "Z (height)", "x": "X", "y": "Y", "major": "the model's length", "minor": "the model's width"}


def _axes(g: trimesh.Trimesh, mode) -> list[tuple[str, np.ndarray]]:
    if mode in ("z", "Z"):
        return [("z", np.array([0, 0, 1.0]))]
    if mode == "xyz":
        return [("z", np.array([0, 0, 1.0])), ("x", np.array([1.0, 0, 0])), ("y", np.array([0, 1.0, 0]))]
    if mode != "auto":
        raise ForgeError("axes must be 'auto', 'z' or 'xyz'")
    # principal horizontal axes of the area-weighted XY distribution
    c = g.triangles_center[:, :2]
    w = g.area_faces
    mu = (c * w[:, None]).sum(0) / w.sum()
    d = c - mu
    cov = (d * w[:, None]).T @ d / w.sum()
    vals, vecs = np.linalg.eigh(cov)
    major = vecs[:, int(np.argmax(vals))]
    if abs(major[0]) >= abs(major[1]):
        major = major * np.sign(major[0] or 1)
    else:
        major = major * np.sign(major[1] or 1)
    minor = np.array([-major[1], major[0]])
    return [("z", np.array([0, 0, 1.0])), ("major", np.array([major[0], major[1], 0.0])),
            ("minor", np.array([minor[0], minor[1], 0.0]))]


def _sweep(man, normal, step=0.5, max_samples=1200):
    fr = Frame(np.zeros(3), normal)
    loc = man.transform(fr.to_local())
    bb = loc.bounding_box()
    lo, hi = bb[2], bb[5]
    ext = hi - lo
    step = max(step, ext / max_samples)
    hs = np.arange(lo + step / 2, hi, step)
    areas = np.array([loc.slice(float(h)).area() for h in hs])
    return fr, loc, hs, areas, step, (bb[0], bb[1], bb[3], bb[4]), (lo, hi)


def _seam_candidates(man, normal, axis: str, bed_eff, step=0.5) -> list[dict]:
    fr, loc, hs, A, step, xy, (lo, hi) = _sweep(man, normal, step)
    n = len(A)
    if n < 5 or A.max() <= 0:
        return []
    ext = hi - lo
    total = float(A.sum() * step)
    cum = np.cumsum(A) * step - A * step / 2
    amax = float(A.max())
    win = max(int(round(max(10.0, 0.25 * ext) / step)), 2)
    loc_w = max(int(round(1.0 / step)), 1)
    cross = (xy[2] - xy[0], xy[3] - xy[1])
    raw: list[dict] = []

    def frac(h):
        i = int(np.clip(np.searchsorted(hs, h), 0, n - 1))
        return float(cum[i] / total)

    # --- necks: local minima with clearly wider sections on both sides
    neck = np.zeros(n, bool)
    ratio = np.ones(n)
    for i in range(1, n - 1):
        a = A[i]
        if a <= 0:
            continue
        left = A[max(0, i - win):i].max()
        right = A[i + 1:i + 1 + win].max()
        ref = min(left, right)
        if a <= 0.85 * ref and a <= A[max(0, i - loc_w):i + loc_w + 1].min() * 1.02 + 1e-9:
            neck[i] = True
            ratio[i] = a / ref
    i = 0
    while i < n:
        if not neck[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and neck[j + 1]:
            j += 1
        k = (i + j) // 2  # middle of a constant-section plateau
        raw.append({"h": float(hs[k]), "kind": "neck", "s": 1.0 - float(ratio[i:j + 1].min()),
                    "area": float(A[k]), "ratioPct": 100 * float(ratio[k])})
        i = j + 1

    # --- steps: sharp area changes within 1 mm
    step_mask = np.zeros(n, bool)
    for i in range(1, n - 1):
        a0, a1 = A[i - 1], A[i + 1]
        small, big = min(a0, a1), max(a0, a1)
        if small > 0 and big / small >= 1.6:
            step_mask[i] = True
    i = 0
    while i < n:
        if not step_mask[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and step_mask[j + 1]:
            j += 1
        lo_i, hi_i = max(0, i - 1), min(n - 1, j + 1)
        seg = A[lo_i:hi_i + 1]
        with np.errstate(divide="ignore", invalid="ignore"):
            jumps = np.abs(np.diff(np.log(np.maximum(seg, 1e-9))))
        k = lo_i + int(np.argmax(jumps))
        a_lo, a_hi = A[k], A[k + 1]
        if min(a_lo, a_hi) > 0:
            # bisect the transition between samples k and k+1, then cut 0.3 mm into the small side
            x0, x1 = float(hs[k]), float(hs[k + 1])
            small_above = a_hi < a_lo
            for _ in range(7):
                xm = (x0 + x1) / 2
                am = loc.slice(xm).area()
                if abs(math.log(max(am, 1e-9) / max(a_lo, 1e-9))) < abs(math.log(max(am, 1e-9) / max(a_hi, 1e-9))):
                    x0 = xm
                else:
                    x1 = xm
            t = (x0 + x1) / 2
            h = t + 0.3 if small_above else t - 0.3
            small, big = min(a_lo, a_hi), max(a_lo, a_hi)
            raw.append({"h": h, "kind": "step", "s": 0.85 * (1 - small / big), "area": float(loc.slice(h).area()),
                        "smallAbove": small_above, "big": float(big), "small": float(small)})
        i = j + 1

    out = []
    for c in raw:
        f = frac(c["h"])
        if not (0.08 <= f <= 0.92) or c["area"] <= 0:
            continue
        cs = loc.slice(c["h"])
        comps = len(cs.decompose())
        reg = _region(cs)
        cen = np.array(reg.centroid.coords[0]) if not reg.is_empty else np.zeros(2)
        below, above = c["h"] - lo, hi - c["h"]
        fit = _dims_fit((cross[0], cross[1], below), bed_eff) and _dims_fit((cross[0], cross[1], above), bed_eff)
        g = 1 - c["area"] / amax
        single = 1.0 if comps == 1 else 0.4 / comps
        balance = min(f, 1 - f) / 0.5
        score = 0.45 * c["s"] + 0.2 * g + 0.15 * single + 0.1 * (1.0 if fit else 0.0) + 0.1 * balance
        words = AXIS_WORDS[axis]
        if c["kind"] == "neck":
            reason = (f"narrowest point of a neck along {words}, {c['area']:.0f} mm² section "
                      f"({c['ratioPct']:.0f}% of the wider sections either side)")
        else:
            if axis == "z":
                what = "top of the base step" if c["smallAbove"] else "underside of a wider section above (step)"
            else:
                what = f"where the model steps down in size along {words}"
            reason = f"{what}, section shrinks from {c['big']:.0f} to {c['small']:.0f} mm²"
        if comps > 1:
            reason += f"; the cut crosses {comps} separate islands"
        if not fit:
            reason += "; a piece would still be too big for the bed"
        origin = fr.world(np.array([cen[0], cen[1], c["h"]]))
        out.append({"origin": [round(float(x), 3) for x in origin], "normal": [round(float(x), 6) for x in normal],
                    "sectionAreaMm2": round(c["area"], 2), "score": round(float(score), 4), "reason": reason,
                    "axis": axis, "kind": c["kind"], "fractionBelow": round(f, 3), "islands": comps,
                    "_h": c["h"], "_ext": ext})
    # de-duplicate nearby candidates on this axis (keep the best)
    out.sort(key=lambda c: -c["score"])
    kept: list[dict] = []
    for c in out:
        if all(abs(c["_h"] - k["_h"]) > max(3.0, 0.03 * c["_ext"]) for k in kept):
            kept.append(c)
    return kept


def _public(c: dict) -> dict:
    return {k: v for k, v in c.items() if not k.startswith("_")}


def seams(args: dict) -> list[dict]:
    src = in_path(args, "path")
    count = int(num(args, "count", 8, 1, 100))
    mode = args.get("axes", "auto")
    bed = _bed(args)
    warnings: list[str] = []
    g, man = _load_solid(src, warnings)
    cands = []
    for name, nrm in _axes(g, mode):
        cands += _seam_candidates(man, nrm, name, bed)
    cands.sort(key=lambda c: -c["score"])
    return [_public(c) for c in cands[:count]]


# ------------------------------------------------------------------ text (labels)

_FONT5x7 = {
    "A": ".###. #...# #...# ##### #...# #...# #...#", "B": "####. #...# #...# ####. #...# #...# ####.",
    "C": ".###. #...# #.... #.... #.... #...# .###.", "D": "####. #...# #...# #...# #...# #...# ####.",
    "E": "##### #.... #.... ####. #.... #.... #####", "F": "##### #.... #.... ####. #.... #.... #....",
    "G": ".###. #...# #.... #.### #...# #...# .####", "H": "#...# #...# #...# ##### #...# #...# #...#",
    "I": ".###. ..#.. ..#.. ..#.. ..#.. ..#.. .###.", "J": "..### ...#. ...#. ...#. ...#. #..#. .##..",
    "K": "#...# #..#. #.#.. ##... #.#.. #..#. #...#", "L": "#.... #.... #.... #.... #.... #.... #####",
    "M": "#...# ##.## #.#.# #.#.# #...# #...# #...#", "N": "#...# #...# ##..# #.#.# #..## #...# #...#",
    "O": ".###. #...# #...# #...# #...# #...# .###.", "P": "####. #...# #...# ####. #.... #.... #....",
    "Q": ".###. #...# #...# #...# #.#.# #..#. .##.#", "R": "####. #...# #...# ####. #.#.. #..#. #...#",
    "S": ".#### #.... #.... .###. ....# ....# ####.", "T": "##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..",
    "U": "#...# #...# #...# #...# #...# #...# .###.", "V": "#...# #...# #...# #...# #...# .#.#. ..#..",
    "W": "#...# #...# #...# #.#.# #.#.# #.#.# .#.#.", "X": "#...# #...# .#.#. ..#.. .#.#. #...# #...#",
    "Y": "#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..", "Z": "##### ....# ...#. ..#.. .#... #.... #####",
    "0": ".###. #...# #..## #.#.# ##..# #...# .###.", "1": "..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.",
    "2": ".###. #...# ....# ...#. ..#.. .#... #####", "3": "##### ...#. ..#.. ...#. ....# #...# .###.",
    "4": "...#. ..##. .#.#. #..#. ##### ...#. ...#.", "5": "##### #.... ####. ....# ....# #...# .###.",
    "6": "..##. .#... #.... ####. #...# #...# .###.", "7": "##### ....# ...#. ..#.. .#... .#... .#...",
    "8": ".###. #...# #...# .###. #...# #...# .###.", "9": ".###. #...# #...# .#### ....# ...#. .##..",
}


def _text_contours_builtin(text: str) -> list[np.ndarray]:
    """Block font made of slightly overlapping squares (so diagonal pixels stay connected)."""
    out = []
    px, grow = 1.0, 0.06
    for ci, ch in enumerate(text.upper()):
        rows = _FONT5x7.get(ch)
        if rows is None:
            continue
        for r, row in enumerate(rows.split()):
            for c, cell in enumerate(row):
                if cell != "#":
                    continue
                x0 = ci * 6 * px + c * px - grow
                y0 = (6 - r) * px - grow
                x1, y1 = x0 + px + 2 * grow, y0 + px + 2 * grow
                out.append(np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]))
    return out


def _text_cs(text: str, height: float):
    """CrossSection of the text, centred at the origin, cap height = height (mm)."""
    cs = None
    try:
        from matplotlib.font_manager import FontProperties
        from matplotlib.textpath import TextPath
        tp = TextPath((0, 0), text, size=10, prop=FontProperties(family="DejaVu Sans", weight="bold"))
        polys = [np.asarray(p, float)[:-1] for p in tp.to_polygons(closed_only=True) if len(p) >= 4]
        if polys:
            cs = mf.CrossSection(polys, mf.FillRule.EvenOdd)
    except Exception:
        cs = None
    if cs is None or cs.is_empty():
        cs = mf.CrossSection(_text_contours_builtin(text), mf.FillRule.Positive)
    x0, y0, x1, y1 = cs.bounds()
    s = height / max(y1 - y0, 1e-6)
    return cs.translate([-(x0 + x1) / 2, -(y0 + y1) / 2]).scale([s, s])


# ------------------------------------------------------------------ split


class _Part:
    def __init__(self, man, sides: dict[int, int]):
        self.man = man
        self.sides = dict(sides)  # cut index -> -1 (negative side) / +1 (positive side)
        self.add: list = []
        self.sub: list = []
        self.pegs_on: set[int] = set()  # cut faces carrying protruding features
        self.keep_out: dict[int, list] = {}  # cut index -> shapely circles occupied by connectors
        self.id = ""
        self.vol = float(man.volume())
        self._loc: dict[int, object] = {}
        self._sec: dict[tuple, object] = {}

    def local(self, ci: int, fr: Frame):
        if ci not in self._loc:
            self._loc[ci] = self.man.transform(fr.to_local())
        return self._loc[ci]

    def section(self, ci: int, fr: Frame, z: float):
        key = (ci, round(z, 3))
        if key not in self._sec:
            self._sec[key] = _region(self.local(ci, fr).slice(z))
        return self._sec[key]

    def face(self, ci: int, fr: Frame):
        return self.section(ci, fr, 0.01 * self.sides[ci])


def _parse_connector(spec) -> dict:
    spec = dict(spec or {"type": "dowel"})
    t = spec.get("type", "dowel")
    if t not in DEFAULTS:
        raise ForgeError(f"connector.type must be one of {', '.join(DEFAULTS)}")
    d0, l0 = DEFAULTS[t]
    c = {"type": t,
         "d": num(spec, "diameterMm", d0, 0, 100) if t != "none" else 0.0,
         "L": num(spec, "lengthMm", l0, 0, 500) if t != "none" else 0.0,
         "c": num(spec, "clearanceMm", 0.15, 0, 2),
         "count": spec.get("count", "auto"),
         "mh": num(spec, "magnetHeightMm", 3.0, 0.5, 50),
         "screw": spec.get("screw", "M3")}
    if c["count"] != "auto":
        try:
            c["count"] = int(c["count"])
        except (TypeError, ValueError):
            raise ForgeError("connector.count must be 'auto' or 1-4")
        if not 1 <= c["count"] <= 4:
            raise ForgeError("connector.count must be 'auto' or 1-4")
    if t == "screw" and c["screw"] not in SCREWS:
        raise ForgeError("connector.screw must be 'M2', 'M3' or 'M4'")
    if t in ("dowel", "peg", "keyed", "magnet") and c["d"] < 2:
        raise ForgeError("connector.diameterMm must be at least 2 mm")
    if t in ("dowel", "peg", "keyed") and c["L"] < 4:
        raise ForgeError("connector.lengthMm must be at least 4 mm")
    return c


def _hole_r(conn: dict, d: float) -> float:
    t = conn["type"]
    if t == "screw":
        s = SCREWS[conn["screw"]]
        return max(s["insertD"], s["clearD"]) / 2
    return d / 2 + conn["c"]


def _auto_count(inset, deff: float, keyed: bool) -> int:
    rect = inset.minimum_rotated_rectangle
    xy = np.asarray(rect.exterior.coords)[:4] if rect.geom_type == "Polygon" else np.zeros((4, 2))
    sides = sorted([np.linalg.norm(xy[1] - xy[0]), np.linalg.norm(xy[2] - xy[1])])
    short, long_ = sides[0], sides[1]
    if long_ < 1.2 * deff:
        return 1
    if keyed:
        return 2 if inset.area > 40 * deff * deff else 1
    if inset.area > 40 * deff * deff and long_ < 2.2 * max(short, 1e-6):
        return 3
    return 2


def _grid_points(geom, target=2500) -> np.ndarray:
    x0, y0, x1, y1 = geom.bounds
    s = max(0.2, math.sqrt(max(geom.area, 1e-6) / target))
    xs = np.arange(x0, x1 + s / 2, s)
    ys = np.arange(y0, y1 + s / 2, s)
    X, Y = np.meshgrid(xs, ys)
    X, Y = X.ravel(), Y.ravel()
    m = shapely.contains_xy(geom, X, Y)
    pts = np.column_stack([X[m], Y[m]])
    if len(pts) == 0:
        pts = np.array([geom.representative_point().coords[0]])
    return pts


def _pick_points(inset, n: int, spacing: float) -> list[np.ndarray] | None:
    if n == 1:
        return [_pole(inset)[0]]
    pts = _grid_points(inset)
    cen = np.array(inset.centroid.coords[0])
    sel = [pts[int(np.argmax(np.linalg.norm(pts - cen, axis=1)))]]
    d = np.linalg.norm(pts - sel[0], axis=1)
    for _ in range(n - 1):
        k = int(np.argmax(d))
        if d[k] < spacing:
            return None
        sel.append(pts[k])
        d = np.minimum(d, np.linalg.norm(pts - pts[k], axis=1))
    return sel


def _jitter(sel: list[np.ndarray], inset, spacing: float, centre: np.ndarray) -> bool:
    """Move one connector so the pattern only fits one way round."""
    p = sel[-1]
    others = sel[:-1]
    dmin = min(np.linalg.norm(p - q) for q in others)
    axis = p - others[0]
    axis = axis / (np.linalg.norm(axis) or 1)
    perp = np.array([-axis[1], axis[0]])
    toc = (np.array(inset.centroid.coords[0]) - p)
    toc = toc / (np.linalg.norm(toc) or 1)
    for j in (np.clip(0.18 * dmin, 2.0, 6.0), np.clip(0.1 * dmin, 1.2, 3.0)):
        for dv in (perp, -perp, toc, -axis):
            q = p + j * dv
            if not shapely.contains_xy(inset, q[0], q[1]):
                continue
            if all(np.linalg.norm(q - o) >= spacing for o in others):
                sel[-1] = q
                return True
    return False


def _cyl(x, y, r, z0, z1):
    return mf.Manifold.cylinder(float(z1 - z0), float(r), float(r), SEG).translate([float(x), float(y), float(z0)])


def _revolved_pin(r: float, L: float, ch0: float, ch1: float):
    """Solid of revolution along +Z from 0 to L with chamfers ch0 (bottom) and ch1 (top)."""
    pts = [(0.0, 0.0), (r - ch0, 0.0), (r, ch0), (r, L - ch1), (r - ch1, L), (0.0, L)]
    pts = [p for i, p in enumerate(pts) if i == 0 or p != pts[i - 1]]
    return mf.Manifold.revolve(mf.CrossSection([np.array(pts)]), SEG)


def _chamfered_cyl(x, y, r, z0, z1, ch):
    """Cylinder from z0 to z1 with a chamfer at the z1 end."""
    ch = min(ch, (z1 - z0) / 3, r / 3)
    return _revolved_pin(float(r), float(z1 - z0), 0.0, ch).translate([float(x), float(y), float(z0)])


def _dshape(r: float, d: float, phi_deg: float):
    flat = 0.3 * d  # flat at 0.3 d from the axis
    circ = mf.CrossSection.circle(float(r), SEG)
    half = mf.CrossSection.square([float(r + 1 + flat), float(2 * r + 2)]).translate([float(-r - 1), float(-r - 1)])
    return (circ ^ half).rotate(float(phi_deg))


def _prism(cs, x, y, z0, z1, top_scale=1.0):
    return mf.Manifold.extrude(cs, float(z1 - z0), 0, 0.0, (top_scale, top_scale)).translate(
        [float(x), float(y), float(z0)])


def _depth_room(part: _Part, ci: int, fr: Frame, c2: np.ndarray, r: float, want: float, floor: float = MIN_FLOOR,
                side_wall: float = MIN_SIDE, step: float = 0.5) -> float:
    """Deepest blind hole (<= want) of radius r at c2 that keeps `floor` mm below its bottom and `side_wall` around it.

    Walks the part's cross-sections inward from the cut face (equivalent to a ray from the hole bottom along
    the cut normal, but also catches walls that thin out sideways).
    """
    side = part.sides[ci]
    circle = shapely.Point(c2).buffer(r + side_wall, 24)
    disc = shapely.Point(c2).buffer(r, 24)
    t, ok_until = step, 0.0
    limit = want + floor
    while t <= limit + 1e-9:
        reg = part.section(ci, fr, side * t)
        need = circle if t <= want else disc
        if reg.is_empty or not reg.contains(need):
            break
        ok_until = t
        t += step
    else:
        return want
    return min(want, ok_until - floor)


def _thickness(part: _Part, ci: int, fr: Frame, c2: np.ndarray, r: float, max_t: float = 300.0,
               step: float = 0.5) -> float:
    side = part.sides[ci]
    disc = shapely.Point(c2).buffer(r, 24)
    t = step
    while t <= max_t:
        reg = part.section(ci, fr, side * t)
        if reg.is_empty or not reg.contains(disc):
            return t
        t += step
    return max_t


def _flip(z0, z1, side):
    """Map a z-interval given for the negative side (material at z<0) onto the part's side."""
    return (z0, z1) if side < 0 else (-z1, -z0)


def _connectors_for_pair(a: _Part, b: _Part, ci: int, fr: Frame, shared, conn: dict, warnings: list[str],
                         notes: list[str], records: list[dict]) -> int:
    """Place connectors between a (negative side) and b (positive side). Returns number of dowel pins."""
    t = conn["type"]
    if t == "none":
        return 0
    label = f"cut {ci + 1} ({a.id}-{b.id})"
    # candidate sizes, largest first
    if t in ("dowel", "peg", "keyed"):
        sizes = [conn["d"]] + [s for s in (conn["d"] * 0.8, conn["d"] * 0.6, 3.0, 2.5, 2.0) if s < conn["d"] - 1e-6]
        sizes = sorted({round(s, 2) for s in sizes if s >= 2.0}, reverse=True)
    elif t == "screw":
        order = ["M4", "M3", "M2"]
        sizes = order[order.index(conn["screw"]):]
    else:
        sizes = [conn["d"]]
    keyed = t == "keyed"
    chosen = None
    for s in sizes:
        cc = dict(conn)
        if t == "screw":
            cc["screw"] = s
            d = SCREWS[s]["clearD"]
        else:
            d = float(s)
        rh = _hole_r(cc, d)
        inset = shared.buffer(-(rh + WALL))
        if inset.is_empty or inset.area <= 1e-6:
            continue
        deff = 2 * (rh + WALL)
        n = _auto_count(inset, deff, keyed) if conn["count"] == "auto" else int(conn["count"])
        sel = None
        while n >= 1:
            sel = _pick_points(inset, n, deff + 0.5)
            if sel is not None:
                break
            n -= 1
        if sel is None:
            continue
        if conn["count"] != "auto" and n < int(conn["count"]):
            warnings.append(f"{label}: only room for {n} of {conn['count']} connectors")
        chosen = (cc, d, rh, inset, sel)
        break
    if chosen is None:
        warnings.append(f"{label}: section too small for any {t} connector (even 2 mm); glue only")
        return 0
    cc, d, rh, inset, sel = chosen
    if (t == "screw" and cc["screw"] != conn["screw"]) or (t != "screw" and d < conn["d"] - 1e-6):
        size = cc["screw"] if t == "screw" else f"{d:g} mm"
        orig = conn["screw"] if t == "screw" else f"{conn['d']:g} mm"
        warnings.append(f"{label}: section too small for {orig} {t}; used {size} instead")
    if len(sel) >= 2 and not keyed:
        if not _jitter(sel, inset, 2 * (rh + WALL) + 0.5, np.array(shared.centroid.coords[0])):
            warnings.append(f"{label}: could not make the connector pattern asymmetric; mark the parts before gluing")
    cen = np.array(shared.centroid.coords[0])
    W = fr.to_world()
    pins = 0
    a_side, b_side = a.sides[ci], b.sides[ci]  # -1, +1
    for p in sel:
        x, y = float(p[0]), float(p[1])
        rec = {"at": [round(float(v), 3) for v in fr.world(p)], "normal": [round(float(v), 6) for v in fr.n],
               "type": t, "cut": ci, "parts": [a.id, b.id]}
        if t == "dowel":
            want = conn["L"] / 2 + HOLE_SLACK
            da = _depth_room(a, ci, fr, p, rh, want)
            db = _depth_room(b, ci, fr, p, rh, want)
            if da + db - 2 * HOLE_SLACK < 4.0:
                warnings.append(f"{label}: not enough material for a dowel at {rec['at']}; skipped")
                continue
            if da < want or db < want:
                warnings.append(f"{label}: dowel holes shortened to {da:.1f}/{db:.1f} mm to keep a wall")
            a.sub.append(_cyl(x, y, rh, *_flip(-da, OVERSHOOT, a_side)).transform(W))
            b.sub.append(_cyl(x, y, rh, *_flip(-db, OVERSHOOT, b_side)).transform(W))
            rec.update({"diameterMm": d, "depthMm": [round(da, 2), round(db, 2)],
                        "pinLengthMm": round(min(conn["L"], da + db - 2 * HOLE_SLACK), 2)})
            pins += 1
        elif t in ("peg", "keyed"):
            want = conn["L"] / 2 + HOLE_SLACK
            db = _depth_room(b, ci, fr, p, rh, want)
            h = min(conn["L"] / 2, db - HOLE_SLACK)
            if h < 2.0:
                warnings.append(f"{label}: not enough material for a {t} at {rec['at']}; skipped")
                continue
            if h < conn["L"] / 2 - 1e-6:
                warnings.append(f"{label}: {t} shortened to {h:.1f} mm to keep a wall in part {b.id}")
            if keyed:
                to_c = cen - p
                phi = math.degrees(math.atan2(to_c[1], to_c[0])) if np.linalg.norm(to_c) > 0.5 else 0.0
                prof = _dshape(d / 2, d, phi)
                ch = min(0.4, h / 4)
                peg = _prism(prof, x, y, -OVERSHOOT, h - ch + 0.01) + _prism(prof, x, y, h - ch, h,
                                                                              top_scale=(d / 2 - ch) / (d / 2))
                hole = _prism(prof.offset(conn["c"], mf.JoinType.Round), x, y, -OVERSHOOT, h + HOLE_SLACK)
                rec["flatAngleDeg"] = round(phi, 1)
            else:
                peg = _chamfered_cyl(x, y, d / 2, -OVERSHOOT, h, 0.4)
                hole = _cyl(x, y, rh, -OVERSHOOT, h + HOLE_SLACK)
            a.add.append(peg.transform(W))  # negative side: peg points along +n into b
            b.sub.append(hole.transform(W))
            a.pegs_on.add(ci)
            rec.update({"diameterMm": d, "heightMm": round(h, 2)})
        elif t == "magnet":
            want = conn["mh"] + 0.2
            da = _depth_room(a, ci, fr, p, rh, want)
            db = _depth_room(b, ci, fr, p, rh, want)
            if min(da, db) < want - 1e-6:
                warnings.append(f"{label}: not enough material for a {d:g}x{conn['mh']:g} magnet at {rec['at']}; skipped")
                continue
            a.sub.append(_cyl(x, y, rh, *_flip(-want, OVERSHOOT, a_side)).transform(W))
            b.sub.append(_cyl(x, y, rh, *_flip(-want, OVERSHOOT, b_side)).transform(W))
            rec.update({"diameterMm": d, "depthMm": round(want, 2)})
        elif t == "screw":
            s = SCREWS[cc["screw"]]
            ri, rc = s["insertD"] / 2, s["clearD"] / 2
            da = _depth_room(a, ci, fr, p, ri, s["insertDepth"])
            if da < s["insertDepth"] - 1e-6:
                warnings.append(f"{label}: not enough material for a {cc['screw']} insert at {rec['at']}; skipped")
                continue
            a.sub.append(_cyl(x, y, ri, *_flip(-s["insertDepth"], OVERSHOOT, a_side)).transform(W))
            T = _thickness(b, ci, fr, p, rc)
            if T < 25:
                b.sub.append(_cyl(x, y, rc, *_flip(-(T + 2), OVERSHOOT, b_side)).transform(W))
                cb = 0.0
                if T - s["headH"] >= 4:
                    cb = s["headH"] + 0.2
                    b.sub.append(_cyl(x, y, s["headD"] / 2 + 0.3, *_flip(-(T + 2), -(T - cb), b_side)).transform(W))
                grip = T - cb
                need = grip + s["insertDepth"] - 1.0
                L = next((x_ for x_ in SCREW_LENGTHS if x_ >= need - 1.5 and x_ <= need), None) or \
                    max([x_ for x_ in SCREW_LENGTHS if x_ <= need] or [SCREW_LENGTHS[0]])
                notes.append(f"{label}: {cc['screw']} screw ~{L} mm through part {b.id} "
                             f"({T:.0f} mm thick there{', counterbored' if cb else ''}) into a heat-set insert in part {a.id}")
                rec.update({"through": True, "screwLengthMm": L})
            else:
                depth = min(12.0, _depth_room(b, ci, fr, p, rc, 12.0))
                b.sub.append(_cyl(x, y, rc, *_flip(-depth, OVERSHOOT, b_side)).transform(W))
                notes.append(f"{label}: part {b.id} is {T:.0f} mm thick at the screw, so the {cc['screw']} clearance hole "
                             f"is only {depth:.0f} mm deep; drill through or use glue + the insert as a locating pin")
                rec.update({"through": False})
            rec.update({"diameterMm": s["clearD"], "screw": cc["screw"]})
        records.append(rec)
        r_keep = rh + 1.5
        circ = shapely.Point(p).buffer(r_keep, 16)
        a.keep_out.setdefault(ci, []).append(circ)
        b.keep_out.setdefault(ci, []).append(circ)
    return pins


def _label_part(part: _Part, frames: list[Frame], warnings: list[str], height: float = 5.0) -> bool:
    best = None
    for ci in part.sides:
        reg = part.face(ci, frames[ci])
        if not reg.is_empty and (best is None or reg.area > best[1].area):
            best = (ci, reg)
    if best is None:
        return False
    ci, reg = best
    fr = frames[ci]
    free = reg.buffer(-1.0)
    ko = part.keep_out.get(ci)
    if ko:
        free = free.difference(shapely.union_all(ko))
    side = part.sides[ci]
    for h in (height, 4.0, 3.0):
        cs = _text_cs(part.id, h)
        x0, y0, x1, y1 = cs.bounds()
        rad = 0.5 * math.hypot(x1 - x0, y1 - y0) + 0.3
        room = free.buffer(-rad)
        if room.is_empty or room.area <= 0:
            continue
        p, _ = _pole(room)
        if side > 0:  # viewed from the negative side -> mirror so it reads correctly
            cs = cs.scale([-1.0, 1.0])
        z0, z1 = _flip(-LABEL_DEPTH, OVERSHOOT, side)
        tool = _prism(cs, p[0], p[1], z0, z1).transform(fr.to_world())
        part.sub.append(tool)
        return True
    warnings.append(f"part {part.id}: no room on the cut face for a label")
    return False


def _pin_mesh(d: float, L: float) -> trimesh.Trimesh:
    """Dowel pin printed LYING on its side (axis along X): layers then run along the pin, so it is strong in
    shear (a standing pin snaps between layers). A 0.3 mm flat on the underside keeps it from rolling and gives
    first-layer adhesion; the 0.4 mm end chamfers help it enter the holes."""
    r = d / 2
    ch = min(0.4, r / 3, L / 6)
    pin = _revolved_pin(r, L, ch, ch).rotate([0, 90, 0])  # axis along X
    pin = pin.trim_by_plane([0, 0, 1], float(-r + 0.3))  # keep z >= -r + 0.3
    m = from_manifold(pin)
    drop_and_center(m)
    return m


def _orient_for_print(part: _Part, mesh: trimesh.Trimesh, frames: list[Frame], lay: bool,
                      notes: list[str]) -> trimesh.Trimesh:
    m = mesh.copy()
    if not lay:
        return drop_and_center(m)
    # cut faces (no protruding pegs), largest first
    faces = []
    for ci in part.sides:
        if ci in part.pegs_on:
            continue
        reg = part.face(ci, frames[ci])
        if reg.is_empty:
            continue
        faces.append((reg.area, ci, reg))
    faces.sort(key=lambda f: -f[0])
    # score poses on the part without its holes/labels: small hole ceilings are bridged, not supported
    # (pegs are kept: they must not end up hanging sideways or on the bed)
    base = from_manifold(mf.Manifold.batch_boolean([part.man] + part.add, mf.OpType.Add) if part.add else part.man)
    work = decimated(base, 60_000)
    best_R, best_sc, best_key, best_name = None, None, None, ""
    for name, Rc in _candidate_rotations(work):
        r = _support_score(work, Rc)
        key = (r["score"], r["height"])  # ties (no overhangs): lowest pose
        if best_key is None or key < best_key:
            best_R, best_sc, best_key, best_name = Rc, r["score"], key, name
    chosen = None
    for area, ci, reg in faces:
        fr = frames[ci]
        outward = -part.sides[ci] * fr.n
        R = rotation_between(outward, [0, 0, -1])
        com = fr.local(base.center_mass)[:2]
        if not reg.convex_hull.buffer(0.01).contains(shapely.Point(com)):
            continue  # would tip over
        sc = _support_score(work, R)["score"]
        if best_sc is None or sc <= 1.25 * best_sc + 50:
            chosen = R
            break
        notes.append(f"part {part.id}: printed in the lowest-support pose ({best_name}) instead of cut face down")
        break
    if chosen is None:
        chosen = best_R if best_R is not None else np.eye(4)
    m.apply_transform(chosen)
    # rotate about Z so the footprint's minimum-area rectangle is axis aligned
    try:
        hull = shapely.MultiPoint(m.vertices[:, :2][::max(1, len(m.vertices) // 20000)]).convex_hull
        rect = hull.minimum_rotated_rectangle
        xy = np.asarray(rect.exterior.coords)[:4]
        e = xy[1] - xy[0]
        ang = math.atan2(e[1], e[0])
        m.apply_transform(trimesh.transformations.rotation_matrix(-ang, [0, 0, 1]))
        if m.extents[1] > m.extents[0]:
            m.apply_transform(trimesh.transformations.rotation_matrix(math.pi / 2, [0, 0, 1]))
    except Exception:
        pass
    return drop_and_center(m)


def _validate(m: trimesh.Trimesh, what: str, warnings: list[str], bodies_ok: int = 1) -> dict:
    s = stats(m, already_geometry=True)
    if not s["watertight"]:
        warnings.append(f"{what}: output mesh is not watertight")
    if s["bodies"] > bodies_ok:
        warnings.append(f"{what}: output has {s['bodies']} separate bodies (a connector or label may cut through)")
    if s["volumeCm3"] <= 0:
        warnings.append(f"{what}: output has no volume")
    return s


def _part_ids(n: int) -> list[str]:
    out = []
    for i in range(n):
        out.append(chr(65 + i) if i < 26 else f"{chr(65 + i % 26)}{i // 26}")
    return out


def _position_word(dvec: np.ndarray) -> str:
    if np.linalg.norm(dvec) < 1e-9:
        return "middle"
    words = [("right", "left"), ("back", "front"), ("top", "bottom")]
    order = np.argsort(-np.abs(dvec))
    k, k2 = int(order[0]), int(order[1])
    out = words[k][0 if dvec[k] > 0 else 1]
    if abs(dvec[k2]) > 0.4:
        out += " " + words[k2][0 if dvec[k2] > 0 else 1]
    return out


def split(args: dict) -> dict:
    _need_manifold()
    t0 = time.time()
    src = in_path(args, "in")
    od = out_dir(args, "outDir")
    cuts_in = args.get("cuts")
    if not isinstance(cuts_in, list) or not cuts_in:
        raise ForgeError("'cuts' must be a non-empty list of {origin, normal}")
    frames = []
    for i, c in enumerate(cuts_in):
        if not isinstance(c, dict):
            raise ForgeError(f"cuts[{i}] must be an object with origin and normal")
        frames.append(Frame(vec(c.get("origin"), 3, f"cuts[{i}].origin"), _unit(vec(c.get("normal"), 3,
                                                                                   f"cuts[{i}].normal"))))
    conn = _parse_connector(args.get("connector"))
    do_label = bool(args.get("label", True))
    lay = bool(args.get("layFlat", True))
    bed = _bed(args)
    explode_mm = num(args, "explodeMm", 25.0, 0, 10000)
    warnings: list[str] = []
    notes: list[str] = []

    g, man = _load_solid(src, warnings)
    total = float(man.volume())
    parts = []
    for comp in man.decompose():
        if comp.volume() < SLIVER_FRAC * total:
            warnings.append(f"ignored a tiny separate body ({comp.volume():.1f} mm³)")
            continue
        parts.append(_Part(comp, {}))

    # ---- sequential cuts
    for ci, fr in enumerate(frames):
        off = float(np.dot(fr.n, fr.o))
        nxt, hit = [], False
        for p in parts:
            pos, neg = p.man.split_by_plane(fr.n.tolist(), off)
            if pos.is_empty() or neg.is_empty() or min(pos.volume(), neg.volume()) < 1e-6:
                nxt.append(p)
                continue
            hit = True
            for side, piece in ((-1, neg), (1, pos)):
                for comp in piece.decompose():
                    v = comp.volume()
                    if v < SLIVER_FRAC * total:
                        warnings.append(f"cut {ci + 1}: ignored a sliver of {v:.1f} mm³ "
                                        f"({100 * v / total:.2f}% of the model)")
                        continue
                    nxt.append(_Part(comp, {**p.sides, ci: side}))
        if not hit:
            warnings.append(f"cut {ci + 1} does not intersect the model")
        parts = nxt
    if len(parts) < 2:
        raise ForgeError("the cuts do not split the model into separate parts")

    # ---- ids (bottom to top, then x, then y)
    cms = {}
    for p in parts:
        cms[id(p)] = from_manifold(p.man).center_mass
    parts.sort(key=lambda p: (round(cms[id(p)][2], 1), round(cms[id(p)][0], 1), round(cms[id(p)][1], 1)))
    for p, pid in zip(parts, _part_ids(len(parts))):
        p.id = pid

    # ---- connectors per cut and pair
    records: list[dict] = []
    pins = 0
    for ci, fr in enumerate(frames):
        negs = [p for p in parts if p.sides.get(ci) == -1]
        poss = [p for p in parts if p.sides.get(ci) == 1]
        for a in negs:
            fa = a.face(ci, fr)
            if fa.is_empty:
                continue
            for b in poss:
                fb = b.face(ci, fr)
                if fb.is_empty or not fa.intersects(fb):
                    continue
                shared = fa.intersection(fb)
                if shared.area < 1.0:
                    continue
                pins += _connectors_for_pair(a, b, ci, fr, shared, conn, warnings, notes, records)

    if do_label:
        for p in parts:
            _label_part(p, frames, warnings)

    # ---- booleans, outputs
    adir = os.path.join(od, "assembled")
    pdir = os.path.join(od, "print")
    os.makedirs(adir, exist_ok=True)
    os.makedirs(pdir, exist_ok=True)
    meshes = {}
    for p in parts:
        res = p.man
        if p.add:
            res = mf.Manifold.batch_boolean([res] + p.add, mf.OpType.Add)
        if p.sub:
            res = mf.Manifold.batch_boolean([res] + p.sub, mf.OpType.Subtract)
        if res.is_empty():
            raise ForgeError(f"part {p.id} became empty after adding connectors")
        meshes[p.id] = from_manifold(res)

    vols = {p.id: abs(float(meshes[p.id].volume)) for p in parts}
    cm_all = sum(meshes[p.id].center_mass * vols[p.id] for p in parts) / sum(vols.values())
    size = float(np.linalg.norm(g.extents))
    dirs = {}
    for p in parts:
        d = meshes[p.id].center_mass - cm_all
        if np.linalg.norm(d) < 0.05 * size:  # middle part: move away from its cut faces (sum may cancel -> stays)
            d = sum(p.sides[ci] * frames[ci].n for ci in p.sides)
        nrm = float(np.linalg.norm(d))
        dirs[p.id] = d / nrm if nrm > 1e-6 else np.zeros(3)
    out_parts = []
    eff = bed - 4.0  # 2 mm margin each side
    for p in parts:
        m = meshes[p.id]
        dvec = dirs[p.id]
        if np.linalg.norm(dvec) > 0:
            proj_self = float(np.dot(m.center_mass - cm_all, dvec))
            tol = 0.02 * size
            rank = sum(1 for q in parts
                       if tol < float(np.dot(meshes[q.id].center_mass - cm_all, dvec)) <= proj_self + 1e-9)
            rank = max(rank, 1)
        else:
            rank = 0
        explode = dvec * explode_mm * rank
        apath = os.path.join(adir, f"part_{p.id}.stl")
        save(m, apath)
        pm = _orient_for_print(p, m, frames, lay, notes)
        ppath = os.path.join(pdir, f"part_{p.id}.stl")
        save(pm, ppath)
        s = _validate(pm, f"part {p.id}", warnings)
        fits = bool(np.all(pm.extents <= eff + 1e-6))
        if not fits:
            warnings.append(f"part {p.id} ({pm.extents[0]:.0f} x {pm.extents[1]:.0f} x {pm.extents[2]:.0f} mm) "
                            f"does not fit the {bed[0]:.0f} x {bed[1]:.0f} x {bed[2]:.0f} mm bed")
        out_parts.append({"id": p.id, "name": f"Part {p.id} ({_position_word(dvec)})", "kind": "part",
                          "assembledPath": apath, "printPath": ppath, "count": 1,
                          "explode": [round(float(v), 3) for v in explode], "stats": s, "fitsBed": fits})

    if pins:
        dowels = [r for r in records if r["type"] == "dowel"]
        L = min(r["pinLengthMm"] for r in dowels)
        dpin = min(r["diameterMm"] for r in dowels)
        if L < conn["L"] - 1e-6:
            warnings.append(f"dowel pins shortened to {L:.1f} mm so they fit the shallowest holes")
        if len({r["diameterMm"] for r in dowels}) > 1:
            warnings.append("dowels of different diameters were needed; pins are made at the smallest diameter "
                            f"({dpin:g} mm); larger holes will be loose")
        pm = _pin_mesh(dpin, L)
        ppath = os.path.join(pdir, "pin.stl")
        save(pm, ppath)
        s = _validate(pm, "pin", warnings)
        out_parts.append({"id": "pin", "name": f"Dowel pin {dpin:g} x {L:g} mm", "kind": "pin",
                          "assembledPath": ppath, "printPath": ppath, "count": pins, "explode": [0.0, 0.0, 0.0],
                          "stats": s, "fitsBed": bool(np.all(pm.extents <= eff))})
    result = {"parts": out_parts, "connectors": records, "warnings": warnings,
              "seconds": round(time.time() - t0, 2)}
    if notes:
        result["notes"] = list(dict.fromkeys(notes))
    return result


# ------------------------------------------------------------------ bedSplit


def bed_split(args: dict) -> dict:
    _need_manifold()
    src = in_path(args, "in")
    bed = _bed(args)
    margin = num(args, "margin", 5.0, 0, 100)
    eff = bed - margin
    if np.any(eff <= 0):
        raise ForgeError("margin is larger than the bed")
    warnings: list[str] = []
    g, man = _load_solid(src, warnings)
    ext = g.extents
    lo = g.bounds[0]
    if _mesh_fits(g, eff):
        return {"cuts": [], "reason": (f"The model ({ext[0]:.0f} x {ext[1]:.0f} x {ext[2]:.0f} mm) already fits the "
                                       f"{bed[0]:.0f} x {bed[1]:.0f} x {bed[2]:.0f} mm bed; no cuts needed."),
                "pieces": 1}
    axes = [np.eye(3)[k] for k in range(3)]
    seam_cache: dict[int, list[dict]] = {}

    def seams_on(k):
        if k not in seam_cache:
            seam_cache[k] = _seam_candidates(man, axes[k], "xyz"[k], eff)
        return seam_cache[k]

    combos = []
    for kx in range(1, 7):
        for ky in range(1, 7):
            for kz in range(1, 9):
                n = kx * ky * kz
                if n < 2 or n > 48:
                    continue
                combos.append((n, (kx - 1) + (ky - 1) + (kz - 1), kx + ky, (kx, ky, kz)))
    tall = ext[2] > eff[2]
    combos.sort(key=lambda c: (c[0], c[1], c[2] if tall else -c[3][2]))

    def positions(k, cnt, snap):
        if cnt == 1:
            return [], []
        slab = ext[k] / cnt
        pos, why = [], []
        for j in range(1, cnt):
            p = lo[k] + ext[k] * j / cnt
            w = "even split"
            if snap:
                near = [s for s in seams_on(k) if abs(s["_h"] - p) <= 0.15 * slab and s["score"] >= 0.4]
                if near:
                    best = max(near, key=lambda s: s["score"])
                    p = best["_h"]
                    w = best["reason"].split(",")[0]
            pos.append(p)
            why.append(w)
        return pos, why

    def pieces_fit(cut_planes) -> bool:
        pcs = [man]
        for k, p in cut_planes:
            nxt = []
            for m in pcs:
                a, b = m.split_by_plane(axes[k].tolist(), float(p))
                nxt += [x for x in (a, b) if not x.is_empty()]
            pcs = nxt
        for m in pcs:
            for comp in m.decompose():
                if comp.volume() < 1e-3:
                    continue
                if not _mesh_fits(from_manifold(comp), eff):
                    return False
        return True

    for n, _, _, ks in combos:
        for snap in (True, False):
            planes, whys = [], []
            slab_dims = []
            for k in range(3):
                pos, why = positions(k, ks[k], snap)
                planes += [(k, p) for p in pos]
                whys += [(k, p, w) for p, w in zip(pos, why)]
                edges = [lo[k]] + pos + [lo[k] + ext[k]]
                slab_dims.append(max(np.diff(edges)))
            ok = _dims_fit(slab_dims, eff)
            if not ok and n <= 12:
                ok = pieces_fit(planes)
            if ok:
                cuts = []
                for k, p in planes:
                    o = g.bounds.mean(axis=0).copy()
                    o[k] = p
                    cuts.append({"origin": [round(float(v), 3) for v in o],
                                 "normal": [float(v) for v in axes[k]]})
                parts_txt = "; ".join(f"{'xyz'[k].upper()} = {p:.1f} mm ({w})" for k, p, w in whys)
                over = [f"{'XYZ'[k]} {ext[k]:.0f} mm" for k in range(3) if ext[k] > eff[k]]
                reason = (f"The model is {ext[0]:.0f} x {ext[1]:.0f} x {ext[2]:.0f} mm"
                          + (f" ({', '.join(over)} over the limit)" if over else "")
                          + f"; usable bed is {eff[0]:.0f} x {eff[1]:.0f} x {eff[2]:.0f} mm. "
                          f"{len(cuts)} cut{'s' if len(cuts) != 1 else ''} into {n} pieces: {parts_txt}.")
                if not (slab_dims[2] <= eff[2] and _rect_fits(slab_dims[0], slab_dims[1], eff[0], eff[1])):
                    reason += " Some pieces must be turned on their side or placed diagonally to fit."
                out = {"cuts": cuts, "reason": reason, "pieces": n}
                if warnings:
                    out["warnings"] = warnings
                return out
    raise ForgeError(f"could not find axis-aligned cuts (up to 48 pieces) that fit the "
                     f"{bed[0]:.0f} x {bed[1]:.0f} x {bed[2]:.0f} mm bed")


# ------------------------------------------------------------------ clearance


def clearance(args: dict) -> dict:
    _need_manifold()
    paths = args.get("paths")
    if not isinstance(paths, list) or len(paths) < 2:
        raise ForgeError("'paths' must be a list of at least two mesh paths")
    min_gap = num(args, "minGapMm", 0.3, 0, 100)
    search = max(4 * min_gap, 2.0)
    warnings: list[str] = []
    mans, boxes = [], []
    for i, p in enumerate(paths):
        if not isinstance(p, str) or not os.path.isabs(p) or not os.path.isfile(p):
            raise ForgeError(f"paths[{i}] must be an existing absolute path, got {p!r}")
        g, m = _load_solid(p, warnings, what=os.path.basename(p))
        mans.append(m)
        boxes.append(g.bounds)
    pairs = []
    ok = True
    for i in range(len(mans)):
        for j in range(i + 1, len(mans)):
            bi, bj = boxes[i], boxes[j]
            sep = np.maximum(0, np.maximum(bi[0] - bj[1], bj[0] - bi[1]))
            if np.linalg.norm(sep) > search:
                continue
            inter = mans[i] ^ mans[j]
            ov = 0.0 if inter.is_empty() else float(inter.volume())
            intersecting = ov > 1e-3
            gap = 0.0 if intersecting else float(mans[i].min_gap(mans[j], search))
            if gap >= search - 1e-9:
                continue
            touching = (not intersecting) and gap < 0.01
            too_close = (not intersecting) and (not touching) and gap < min_gap
            pair = {"a": i, "b": j, "minGapMm": round(gap, 4), "intersecting": intersecting,
                    "touching": touching, "tooClose": too_close}
            if intersecting:
                pair["overlapMm3"] = round(ov, 3)
            if intersecting or too_close:
                ok = False
            pairs.append(pair)
    out = {"pairs": pairs, "ok": ok}
    if warnings:
        out["warnings"] = warnings
    return out


# ------------------------------------------------------------------ plates


def _shelf_pack(fps: list[tuple[float, float]], W: float, H: float, gap: float) -> int:
    """Rough plate count with shelf packing of XY footprints (largest first)."""
    items = sorted(fps, key=lambda f: -max(f))
    plates = []  # each: list of shelves [y, height, x_used]
    for w, h in items:
        w, h = (max(w, h), min(w, h)) if max(w, h) <= W else (w, h)
        placed = False
        for shelves in plates:
            for sh in shelves:
                if h <= sh[1] and sh[2] + w <= W:
                    sh[2] += w + gap
                    placed = True
                    break
            if placed:
                break
            top = (shelves[-1][0] + shelves[-1][1] + gap) if shelves else 0.0
            if top + h <= H and w <= W:
                shelves.append([top, h, w + gap])
                placed = True
                break
        if not placed:
            plates.append([[0.0, h, w + gap]])
    return max(1, len(plates))


def plates(args: dict) -> dict:
    items = args.get("parts")
    if not isinstance(items, list) or not items:
        raise ForgeError("'parts' must be a non-empty list of {path, count, name}")
    printer_id = args.get("printerId")
    if not isinstance(printer_id, str) or not printer_id:
        raise ForgeError("missing required argument 'printerId'")
    od = out_dir(args, "outDir")
    exe = args.get("bambuStudio") or slicer.DEFAULT_BAMBU
    if not os.path.isfile(exe):
        raise ForgeError(f"Bambu Studio not found at {exe}")
    res = args.get("bambuResources") or os.path.normpath(os.path.join(os.path.dirname(exe), "..", "Resources"))
    if not os.path.isdir(res):
        res = slicer.DEFAULT_RESOURCES
    settings = args.get("settings") or {}
    if not isinstance(settings, dict):
        raise ForgeError("'settings' must be an object")
    timeout = int(args.get("timeout", 1800))
    t0 = time.time()
    warnings: list[str] = []

    midx = slicer.index(res, "machine")
    if printer_id not in midx:
        raise ForgeError(f"unknown printer '{printer_id}'")
    machine = slicer.flatten(res, "machine", printer_id)
    layer = float(settings.get("layerHeight", 0.2))
    proc_name = slicer.pick_process(res, machine, layer)
    fil_name = slicer.pick_filament(res, machine, str(settings.get("filament") or "Bambu PLA Basic"))
    proc0 = slicer.flatten(res, "process", proc_name)  # pristine presets, to mark what Forge changed
    machine0 = dict(machine)
    proc = slicer.apply_settings(dict(proc0), settings)
    for k, v in (settings.get("overrides") or {}).items():
        proc[str(k)] = str(v)
    fil = slicer.flatten(res, "filament", fil_name)
    fil0 = dict(fil)
    plate = slicer.choose_plate(fil, args.get("plateType") or settings.get("plateType"))
    if plate:
        proc["curr_bed_type"] = plate
    for prof in (machine, proc, fil):
        prof.pop("inherits", None)
        prof["from"] = "system"
    mpath, ppath, fpath = (os.path.join(od, n) for n in ("machine.json", "process.json", "filament.json"))
    for p, d in ((mpath, machine), (ppath, proc), (fpath, fil)):
        with open(p, "w") as f:
            json.dump(d, f, indent=1)
    x0, y0, x1, y1 = slicer._bed_from_area(machine.get("printable_area"))
    bw, bh = x1 - x0, y1 - y0
    bz = float(slicer._first(machine.get("printable_height"), 250))

    # write each part once (on the bed, XY-centred); repeat its path `count` times on the command line
    stl_args, expected, fps, names = [], 0, [], []
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            raise ForgeError(f"parts[{i}] must be an object")
        src = in_path(it, "path")
        cnt = int(num(it, "count", 1, 1, 500))
        name = str(it.get("name") or os.path.splitext(os.path.basename(src))[0])
        g = geometry(load(src))
        drop_and_center(g)
        e = g.extents
        if not (_rect_fits(e[0], e[1], bw, bh) and e[2] <= bz):
            raise ForgeError(f"part '{name}' ({e[0]:.1f} x {e[1]:.1f} x {e[2]:.1f} mm) does not fit the "
                             f"{bw:.0f} x {bh:.0f} x {bz:.0f} mm build volume")
        stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", name).strip("_") or f"part{i + 1}"
        stl = os.path.join(od, f"{i + 1:02d}_{stem}.stl")
        save(g, stl)
        stl_args += [stl] * cnt
        expected += cnt
        fps += [(float(e[0]), float(e[1]))] * cnt
        names.append(name)
    est_plates = _shelf_pack(fps, bw, bh, 6.0)

    for old in glob.glob(os.path.join(od, "plate_*.gcode")) + [os.path.join(od, "result.json")]:
        try:
            os.remove(old)
        except OSError:
            pass
    proj = os.path.join(od, "assembly.3mf")
    if os.path.exists(proj):
        os.remove(proj)
    cmd = [exe, "--arrange", "1", "--orient", "0", "--load-settings", f"{mpath};{ppath}",
           "--load-filaments", fpath, "--slice", "0", "--export-3mf", os.path.basename(proj), "--outputdir", od, *stl_args]
    rc, log = slicer._run(cmd, os.path.join(od, "plates.log"), timeout, od)
    log = "$ " + " ".join(cmd) + f"\n{log}[exit {rc}]\n"
    if rc == -999:
        raise ForgeError(f"Bambu Studio timed out after {timeout}s")
    rj = {}
    if os.path.isfile(os.path.join(od, "result.json")):
        try:
            with open(os.path.join(od, "result.json")) as f:
                rj = json.load(f)
        except Exception:
            rj = {}
    gcodes = sorted(glob.glob(os.path.join(od, "plate_*.gcode")),
                    key=lambda p: int(re.search(r"plate_(\d+)", p).group(1)))
    es = rj.get("error_string")
    if rc != 0 or not gcodes:
        tail = "\n".join(log.splitlines()[-30:])
        raise ForgeError(f"Bambu Studio slicing failed (exit {rc}): {es or ''}\n{tail}")
    sliced = rj.get("sliced_plates") or []
    for pl in sliced:
        if pl.get("warning_message"):
            warnings.append(f"plate {pl.get('id')}: {pl['warning_message']}")
    # verify every instance landed on a plate, inside the printable area
    placed = 0
    for pl in sliced:
        for ob in pl.get("objects") or []:
            placed += 1
            bb = ob.get("bbox") or {}
            try:
                bx, by, w_, d_ = float(bb["x"]), float(bb["y"]), float(bb["width"]), float(bb["depth"])
                if bx < x0 - 0.5 or by < y0 - 0.5 or bx + w_ > x1 + 0.5 or by + d_ > y1 + 0.5:
                    warnings.append(f"plate {pl.get('id')}: {ob.get('name')} extends past the printable area")
            except (KeyError, TypeError, ValueError):
                pass
    if sliced and placed != expected:
        warnings.append(f"{expected - placed} of {expected} parts were not placed on a plate")
    total_s, total_g, per_plate = 0, 0.0, []
    for gp in gcodes:
        pg = slicer.parse_gcode(gp)
        total_s += int(pg["timeSeconds"])
        total_g += float(pg["filamentG"] or 0.0)
        per_plate.append({"gcodePath": gp, "timeSeconds": int(pg["timeSeconds"]), "timeText": pg["timeText"],
                          "filamentG": round(float(pg["filamentG"] or 0.0), 2), "layers": int(pg["layers"])})
    if sliced:
        for pp, pl in zip(per_plate, sliced):
            pp["objects"] = len(pl.get("objects") or [])
    if not os.path.isfile(proj):
        warnings.append("project .3mf export failed")
    else:
        from .projectfile import mark_project_settings, verify_project_settings
        intended = {k: v for k, v in proc.items() if k not in proc0 or not slicer._same_value(v, proc0[k])}
        try:
            mark_project_settings(proj, proc0, [fil0], machine0, intended)
            problems = verify_project_settings(proj, intended, proc0, plate)
        except Exception as e:  # noqa: BLE001
            problems = [f"could not check the project file: {e}"]
        if problems:
            warnings.append("Bambu Studio would not keep these settings when opening the project: " + "; ".join(problems[:5]))
    if len(gcodes) > est_plates:
        warnings.append(f"Bambu Studio used {len(gcodes)} plates (simple packing estimate: {est_plates})")
    h, rem = divmod(total_s, 3600)
    m_, s_ = divmod(rem, 60)
    time_text = (f"{h}h {m_}m" if h else f"{m_}m {s_}s")
    lines = log.strip().splitlines()
    out = {"projectPath": proj if os.path.isfile(proj) else None, "gcodePath": gcodes[0] if len(gcodes) == 1 else None,
           "gcodePaths": gcodes, "timeSeconds": total_s, "timeText": time_text, "filamentG": round(total_g, 2),
           "plates": len(gcodes), "perPlate": per_plate, "instances": expected, "placed": placed,
           "warnings": warnings, "log": "\n".join(lines[-60:]),
           "profiles": {"machine": printer_id, "process": proc_name, "filament": fil_name},
           "seconds": round(time.time() - t0, 1)}
    return out


OPS = {
    "seams": seams,
    "split": split,
    "bedSplit": bed_split,
    "clearance": clearance,
    "plates": plates,
}
