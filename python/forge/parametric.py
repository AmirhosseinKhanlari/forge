"""Parametric parts: Python CAD scripts with named dimensions, rebuilt whenever a dimension changes.

AI mesh generators make organic shapes; brackets, boxes, adapters and anything that must fit something else
need exact dimensions. A parametric part is a short script:

    PARAMS = {
        "width":  {"default": 40, "min": 10, "max": 200, "unit": "mm", "label": "Width"},
        "holes":  {"default": 2, "min": 0, "max": 6, "step": 1, "label": "Screw holes"},
        "screw":  {"default": "M3", "options": ["M3", "M4", "M5"], "label": "Screw"},
        "rounded": {"default": True, "label": "Rounded corners"},
    }

    def build(p):
        plate = cad.rounded_box(p.width, 20, 4, r=3 if p.rounded else 0)
        for x in cad.spread(p.holes, p.width - 10):
            plate -= cad.screw_hole(p.screw, depth=4).translate([x, 0, 4])
        return plate

``build`` returns a manifold3d Manifold (or a list of them, or a trimesh). Units are mm, Z up; Forge puts the
result on the bed. ``cad`` (below) holds the helpers; ``mf`` is manifold3d, plus ``np`` and ``math``.

Ops:
  parametricBuild    {code, params?, out} -> mesh + resolved params + the PARAMS schema
  parametricTemplates {}                 -> the built-in library (id, title, description, params schema, code)
"""
from __future__ import annotations

import contextlib
import io
import math
import traceback
import types

import numpy as np

from .common import ForgeError, out_path
from .partlib import TEMPLATES

try:
    import manifold3d as mf  # type: ignore
except Exception:  # pragma: no cover
    mf = None

SEG = 72
# clearance holes (ISO 273 medium) and head sizes for counterbores / countersinks
SCREWS = {
    "M2": {"hole": 2.4, "head": 4.0, "headH": 2.0, "nut": 4.0, "insert": 3.2},
    "M2.5": {"hole": 2.9, "head": 5.0, "headH": 2.5, "nut": 5.0, "insert": 3.6},
    "M3": {"hole": 3.4, "head": 6.0, "headH": 3.0, "nut": 5.5, "insert": 4.0},
    "M4": {"hole": 4.5, "head": 7.5, "headH": 4.0, "nut": 7.0, "insert": 5.6},
    "M5": {"hole": 5.5, "head": 9.0, "headH": 5.0, "nut": 8.0, "insert": 6.4},
    "M6": {"hole": 6.6, "head": 11.0, "headH": 6.0, "nut": 10.0, "insert": 8.0},
}


def _need():
    if mf is None:
        raise ForgeError("manifold3d is not installed; parametric parts need it")


# ------------------------------------------------------------------ the cad helper namespace

def _cs_circle(r, segments=None):
    return mf.CrossSection.circle(float(r), int(segments or SEG))


def _cs_rect(x, y, center=True):
    cs = mf.CrossSection.square([float(x), float(y)])
    return cs.translate([-x / 2, -y / 2]) if center else cs


def _cs_rounded_rect(x, y, r, center=True):
    r = max(0.0, min(float(r), x / 2 - 1e-3, y / 2 - 1e-3))
    if r <= 1e-3:
        return _cs_rect(x, y, center)
    cs = mf.CrossSection.square([x - 2 * r, y - 2 * r]).translate([r, r]).offset(r, mf.JoinType.Round, 2.0, SEG)
    return cs.translate([-x / 2, -y / 2]) if center else cs


def _box(x, y, z, center="xy"):
    m = mf.Manifold.cube([float(x), float(y), float(z)])
    c = str(center or "")
    return m.translate([-x / 2 if "x" in c else 0.0, -y / 2 if "y" in c else 0.0, -z / 2 if "z" in c else 0.0])


def _cylinder(h, r=None, d=None, r2=None, d2=None, center=False, segments=None):
    r = float(r if r is not None else (d or 0) / 2)
    r2 = float(r2 if r2 is not None else (d2 / 2 if d2 is not None else r))
    if r <= 0 and r2 <= 0:
        raise ForgeError("cylinder needs a radius")
    return mf.Manifold.cylinder(float(h), r, r2, int(segments or SEG), bool(center))


def _sphere(r, segments=None):
    return mf.Manifold.sphere(float(r), int(segments or SEG))


def _rounded_box(x, y, z, r=2.0, center="xy"):
    m = mf.Manifold.extrude(_cs_rounded_rect(x, y, r, center=True), float(z))
    c = str(center or "")
    return m.translate([0.0 if "x" in c else x / 2, 0.0 if "y" in c else y / 2, -z / 2 if "z" in c else 0.0])


def _extrude(cs, h, twist=0.0, scale=1.0, divisions=0):
    sc = [scale, scale] if not isinstance(scale, (list, tuple)) else list(scale)
    return mf.Manifold.extrude(cs, float(h), int(divisions), float(twist), sc)


def _revolve(cs, degrees=360.0, segments=None):
    return mf.Manifold.revolve(cs, int(segments or SEG), float(degrees))


def _polygon(points):
    return mf.CrossSection([np.asarray(points, float)], mf.FillRule.Positive)


def _text(s, size=8.0):
    from .assembly import _text_cs
    return _text_cs(str(s), float(size))


def _union(*parts):
    items = [p for p in _flat(parts) if p is not None]
    if not items:
        raise ForgeError("union of nothing")
    return mf.Manifold.batch_boolean(items, mf.OpType.Add) if len(items) > 1 else items[0]


def _difference(a, *cut):
    items = [p for p in _flat(cut) if p is not None]
    return a - _union(*items) if items else a


def _intersection(*parts):
    items = [p for p in _flat(parts) if p is not None]
    return mf.Manifold.batch_boolean(items, mf.OpType.Intersect) if len(items) > 1 else items[0]


def _hull(*parts):
    return mf.Manifold.batch_hull([p for p in _flat(parts) if p is not None])


def _flat(parts):
    for p in parts:
        if isinstance(p, (list, tuple)):
            yield from _flat(p)
        else:
            yield p


def _screw(size):
    s = SCREWS.get(str(size))
    if not s:
        raise ForgeError(f"unknown screw size {size!r}; use one of {', '.join(SCREWS)}")
    return s


def _screw_hole(size="M3", depth=10.0, head="none", extra=0.0):
    """A hole to subtract, pointing down from z = 0 (its top) to z = -depth: clearance + optional head recess.

    head: 'none' | 'counterbore' (cylindrical recess for a socket head) | 'countersink' (90° cone for flat heads)
          | 'nut' (hexagonal nut trap at the bottom) | 'insert' (heat-set insert hole instead of clearance).
    """
    s = _screw(size)
    depth = float(depth)
    d = s["insert"] if head == "insert" else s["hole"]
    hole = _cylinder(depth + 0.2 + extra, d=d).translate([0, 0, -depth - 0.1])
    if head == "counterbore":
        hole = hole + _cylinder(s["headH"] + 0.2, d=s["head"] + 0.4).translate([0, 0, -s["headH"]])
    elif head == "countersink":
        r = s["head"] / 2 + 0.2
        hole = hole + mf.Manifold.cylinder(r, r, 0.0, SEG).translate([0, 0, -r]) + _cylinder(0.3, r=r)
    elif head == "nut":
        hexs = mf.Manifold.cylinder(s["headH"], s["nut"] / math.sqrt(3) + 0.15, s["nut"] / math.sqrt(3) + 0.15, 6)
        hole = hole + hexs.translate([0, 0, -depth - 0.01])
    return hole


def _spread(n, length):
    """n evenly spaced positions centred on 0 across ``length`` (n = 1 -> [0])."""
    n = int(n)
    if n <= 0:
        return []
    if n == 1:
        return [0.0]
    return [(-length / 2 + i * length / (n - 1)) for i in range(n)]


def _grid(solid, nx, ny, dx, dy):
    return _union([solid.translate([(i - (nx - 1) / 2) * dx, (j - (ny - 1) / 2) * dy, 0]) for i in range(int(nx)) for j in range(int(ny))])


def _polar(solid, n, radius=0.0, start=0.0):
    return _union([solid.translate([radius, 0, 0]).rotate([0, 0, start + 360.0 * i / int(n)]) for i in range(int(n))])


def _chamfer_box(x, y, z, c=1.0, center="xy"):
    """A box with every edge chamfered by c (hull of three slightly shrunken boxes)."""
    c = max(0.0, min(float(c), x / 2 - 1e-3, y / 2 - 1e-3, z / 2 - 1e-3))
    if c <= 1e-3:
        return _box(x, y, z, center)
    parts = [_box(x - 2 * c, y - 2 * c, z, "xy"), _box(x, y - 2 * c, z - 2 * c, "xy").translate([0, 0, c]),
             _box(x - 2 * c, y, z - 2 * c, "xy").translate([0, 0, c])]
    m = mf.Manifold.batch_hull(parts)
    cc = str(center or "")
    return m.translate([0.0 if "x" in cc else x / 2, 0.0 if "y" in cc else y / 2, -z / 2 if "z" in cc else 0.0])


CAD = types.SimpleNamespace(
    box=_box, cylinder=_cylinder, sphere=_sphere, rounded_box=_rounded_box, chamfer_box=_chamfer_box,
    extrude=_extrude, revolve=_revolve, hull=_hull, union=_union, difference=_difference, intersection=_intersection,
    circle=_cs_circle, rect=_cs_rect, rounded_rect=_cs_rounded_rect, polygon=_polygon, text=_text,
    screw_hole=_screw_hole, screws=SCREWS, spread=_spread, grid=_grid, polar=_polar,
)


# ------------------------------------------------------------------ params

def _schema(raw) -> list[dict]:
    """PARAMS as a dict (name -> spec) or a list of specs with 'name' -> a normalised list."""
    if isinstance(raw, dict):
        items = [{"name": k, **(v if isinstance(v, dict) else {"default": v})} for k, v in raw.items()]
    elif isinstance(raw, (list, tuple)):
        items = [dict(x) for x in raw]
    else:
        raise ForgeError("PARAMS must be a dict of name -> {default, min, max, ...}")
    out = []
    for it in items:
        name = it.get("name")
        if not isinstance(name, str) or not name.isidentifier():
            raise ForgeError(f"parameter name {name!r} must be a Python identifier")
        if "default" not in it:
            raise ForgeError(f"parameter {name} needs a default")
        d = it["default"]
        kind = "bool" if isinstance(d, bool) else "choice" if it.get("options") else "number" if isinstance(d, (int, float)) else "text"
        spec = {"name": name, "label": str(it.get("label") or name.replace("_", " ").capitalize()), "type": kind, "default": d}
        for k in ("min", "max", "step", "unit", "options", "help"):
            if it.get(k) is not None:
                spec[k] = it[k]
        if kind == "number" and "step" not in spec:
            spec["step"] = 1 if isinstance(d, int) and not isinstance(d, bool) else 0.5
        out.append(spec)
    return out


def _resolve(schema: list[dict], given: dict) -> dict:
    vals = {}
    for s in schema:
        v = given.get(s["name"], s["default"]) if isinstance(given, dict) else s["default"]
        if s["type"] == "number":
            try:
                v = float(v)
            except (TypeError, ValueError):
                v = float(s["default"])
            if s.get("min") is not None:
                v = max(float(s["min"]), v)
            if s.get("max") is not None:
                v = min(float(s["max"]), v)
            if isinstance(s["default"], int) and float(s.get("step", 1)).is_integer():
                v = int(round(v))
        elif s["type"] == "bool":
            v = v if isinstance(v, bool) else str(v).lower() in ("1", "true", "yes", "on")
        elif s["type"] == "choice":
            v = v if v in s["options"] else s["default"]
        else:
            v = str(v)
        vals[s["name"]] = v
    return vals


class _P(dict):
    """Parameters readable as p.width and p['width']."""

    def __getattr__(self, k):
        try:
            return self[k]
        except KeyError:
            raise AttributeError(f"no parameter '{k}'")


def _exec(code: str) -> dict:
    _need()
    ns = {"__name__": "__forge_part__", "cad": CAD, "mf": mf, "manifold3d": mf, "np": np, "numpy": np, "math": math}
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            exec(compile(code, "<part>", "exec"), ns)
    except Exception as e:  # noqa: BLE001
        raise ForgeError(f"the part script failed: {type(e).__name__}: {e}\n{_tb()}")
    if not callable(ns.get("build")):
        raise ForgeError("the part script must define build(p)")
    return ns


def _tb() -> str:
    lines = [l for l in traceback.format_exc().splitlines() if "<part>" in l or not l.startswith("  File")]
    return "\n".join(lines[-6:])


def _to_manifold(res):
    import trimesh
    from .common import to_manifold
    if isinstance(res, (list, tuple)):
        parts = [_to_manifold(r) for r in res]
        return _union(parts)
    if mf is not None and isinstance(res, mf.Manifold):
        return res
    if isinstance(res, mf.CrossSection):
        raise ForgeError("build(p) returned a 2D shape; extrude it (cad.extrude(shape, height))")
    if isinstance(res, trimesh.Trimesh):
        return to_manifold(res)
    raise ForgeError(f"build(p) must return a manifold3d Manifold, a list of them, or a trimesh; got {type(res).__name__}")


def parametric_build(a: dict) -> dict:
    from .create import _ok, _seat, _write
    code = a.get("code")
    if not isinstance(code, str) or not code.strip():
        raise ForgeError("missing 'code' (the part script)")
    out = out_path(a)
    ns = _exec(code)
    schema = _schema(ns.get("PARAMS") or {})
    vals = _resolve(schema, a.get("params") or {})
    try:
        res = ns["build"](_P(vals))
    except ForgeError:
        raise
    except Exception as e:  # noqa: BLE001
        raise ForgeError(f"build(p) failed: {type(e).__name__}: {e}\n{_tb()}")
    man = _to_manifold(res)
    if man.is_empty():
        raise ForgeError("build(p) produced an empty solid (a cut removed everything, e.g. a hole wider than the part)")
    man = _ok(man, "parametric part")
    man, _ = _seat(man)
    warnings: list[str] = []
    s = _write(man, out, "parametric part", warnings, bodies_ok=int(a.get("bodies", 4)))
    return {**s, "path": out, "params": vals, "schema": schema, "warnings": warnings}


def parametric_templates(a: dict) -> list[dict]:
    out = []
    for tid, t in TEMPLATES.items():
        ns = _exec(t["code"])
        out.append({"id": tid, "title": t["title"], "description": t["description"],
                    "schema": _schema(ns.get("PARAMS") or {}), "code": t["code"]})
    return out


OPS = {"parametricBuild": parametric_build, "parametricTemplates": parametric_templates}
