"""Facts about a set of support fins made by the support-fins tool (vendor/support-fins).

The fins are printed as part of the model, so the slicer reports them as model plastic, not support:
their weight and where they touch the part are measured here instead.
"""
from __future__ import annotations

import numpy as np
import trimesh

from .common import ForgeError, in_path

PLA_DENSITY = 1.24  # g/cm³; fins are thin walls, printed solid


def fins_info(a: dict) -> dict:
    """Volume, grams, pieces and protected-surface contacts of a fins STL.

    protect: [{point, normal, radiusMm}] in the same coordinates as the fins. A fin vertex within a
    protected area's radius (and within ``touchMm`` of its surface plane) means a tine or wall
    touches a surface the user wants clean.
    """
    path = in_path(a, "path")
    m = trimesh.load(path, force="mesh")  # merges the STL's duplicated vertices so pieces are whole
    if not isinstance(m, trimesh.Trimesh) or len(m.faces) == 0:
        raise ForgeError("the fins file has no triangles")
    pieces = m.split(only_watertight=False)
    # signed volume per piece; open pieces fall back to their convex hull (a slight over-estimate)
    vol = 0.0
    for p in pieces:
        try:
            vol += abs(float(p.volume)) if p.is_volume else abs(float(p.convex_hull.volume))
        except Exception:
            pass  # a degenerate sliver: no volume worth counting
    touch = float(a.get("touchMm", 1.0))
    # corners plus points spread over every face, so a large flat wall crossing an area is caught too
    pts, _ = trimesh.sample.sample_surface(m, min(40000, max(2000, len(m.faces) * 4)), seed=0)
    verts = np.vstack([np.asarray(m.vertices), pts])
    hits = []
    for i, q in enumerate(a.get("protect") or []):
        c = np.asarray(q["point"], dtype=float)
        n = np.asarray(q.get("normal") or [0, 0, 1], dtype=float)
        n = n / (np.linalg.norm(n) or 1.0)
        r = float(q.get("radiusMm", 5))
        d = verts - c
        along = d @ n
        radial = np.linalg.norm(d - np.outer(along, n), axis=1)
        near = (radial <= r) & (np.abs(along) <= touch)
        if near.any():
            hits.append({"index": i, "points": int(near.sum())})
    lo, hi = m.bounds
    return {
        "volumeCm3": round(vol / 1000.0, 3),
        "grams": round(vol / 1000.0 * PLA_DENSITY, 2),
        "pieces": len(pieces),
        "faces": int(len(m.faces)),
        "bounds": [[float(x) for x in lo], [float(x) for x in hi]],
        "protectedHits": hits,
    }


OPS = {"finsInfo": fins_info}
