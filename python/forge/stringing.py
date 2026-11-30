"""Stringing risk from real Bambu G-code.

Strings ("spider webs") form when the nozzle travels across open air between separate parts of a
layer (antler tips, fingers, lettering) and molten plastic oozes out on the way. This module reads
the G-code, finds every travel move, measures how much of it crosses air (outside the plastic laid
on that layer), whether it was retracted first, and where the worst spots are.
"""
from __future__ import annotations

import math
import re

import numpy as np
import shapely
import shapely.affinity
from shapely.geometry import LineString, MultiLineString
from shapely.ops import unary_union

from .common import ForgeError

NUM = re.compile(r"([XYZEFIJ])(-?\d*\.?\d+)")


def _parse(path: str):
    """Yield per-layer extrusion segments and travel moves with their retraction state."""
    layers = []  # list of dict(z, ext=[(x0,y0,x1,y1)], travels=[(x0,y0,x1,y1,retracted)])
    cur = None
    x = y = 0.0
    z = 0.0
    rel_e = True
    retracted = False
    support = False
    header = {}
    with open(path, "r", errors="ignore") as fh:
        for line in fh:
            if line.startswith(";"):
                if line.startswith("; FEATURE:"):
                    support = "support" in line.lower()
                    continue
                if line.startswith("; Z_HEIGHT:"):
                    try:
                        z = float(line[11:])
                    except ValueError:
                        pass
                    cur = {"z": z, "ext": [], "sup": [], "travels": []}
                    layers.append(cur)
                elif "=" in line and len(header) < 400:
                    k, _, v = line[1:].partition("=")
                    header[k.strip()] = v.strip()
                continue
            c = line[:3]
            if c.startswith("M83"):
                rel_e = True
                continue
            if c.startswith("M82"):
                rel_e = False
                continue
            if not (c.startswith("G0") or c.startswith("G1") or c.startswith("G2") or c.startswith("G3")):
                continue
            body = line.split(";", 1)[0]
            d = {k: float(v) for k, v in NUM.findall(body[2:])}
            nx, ny = d.get("X", x), d.get("Y", y)
            e = d.get("E", 0.0) if rel_e else 0.0
            moved = (nx != x) or (ny != y)
            if not moved:
                if e < 0:
                    retracted = True
                elif e > 0:
                    retracted = False
                x, y = nx, ny
                continue
            if cur is None:
                cur = {"z": z, "ext": [], "sup": [], "travels": []}
                layers.append(cur)
            if e > 0:
                (cur["sup"] if support else cur["ext"]).append((x, y, nx, ny))
                retracted = False
            else:
                # travel (a wipe while retracting has e < 0 with movement: counts as retracted travel)
                if e < 0:
                    retracted = True
                cur["travels"].append((x, y, nx, ny, retracted))
            x, y = nx, ny
    return layers, header


def _header_num(header: dict, key: str):
    v = header.get(key)
    if v is None:
        return None
    try:
        return float(str(v).split(",")[0])
    except ValueError:
        return None


def stringing_report(args: dict) -> dict:
    gcode = args.get("gcode")
    if not gcode:
        raise ForgeError("gcode is required")
    off = list(args.get("modelOffset") or [0, 0])
    ox, oy = float(off[0]), float(off[1])
    w = float(args.get("lineWidth", 0.42))
    min_air = float(args.get("minAirMm", 1.5))  # ignore tiny hops

    layers, header = _parse(gcode)
    if not layers:
        raise ForgeError("no layers found in the G-code")

    # "inside the part" = the model's real cross-section at this layer (holes included), plus
    # support plastic (strings over supports are removed with them). Falls back to the layer's own
    # plastic footprint with interior holes filled when no model is given.
    model = None
    if args.get("model"):
        import trimesh
        from .printcheck import section_regions

        model = trimesh.load(args["model"], force="mesh", process=False)
    zs = [L["z"] for L in layers]
    lh = np.diff(np.asarray([0.0] + zs)) if zs else np.array([])
    sections = section_regions(model, [z - max(0.04, h / 2) for z, h in zip(zs, lh)]) if model is not None else [None] * len(layers)

    # only travel that starts and ends near the part can leave a visible string on it
    # (parking, purge and wipe-tower moves are skipped)
    if model is not None:
        b = model.bounds
        bx0, by0, bx1, by1 = b[0][0] + ox - 8, b[0][1] + oy - 8, b[1][0] + ox + 8, b[1][1] + oy + 8
    else:
        allx = [c for L in layers for t in L["ext"] for c in (t[0], t[2])]
        ally = [c for L in layers for t in L["ext"] for c in (t[1], t[3])]
        bx0, by0, bx1, by1 = (min(allx) - 8, min(ally) - 8, max(allx) + 8, max(ally) + 8) if allx else (-1e9, -1e9, 1e9, 1e9)

    air_travels = 0
    air_mm = 0.0
    unretracted = 0
    many_islands = 0
    ends = []  # (x, y, z, airlen) for hotspot clustering
    per_layer = []
    for L, sec in zip(layers, sections):
        if not L["travels"] or (not L["ext"] and sec is None):
            continue
        if sec is not None:
            inside = shapely.affinity.translate(sec, ox, oy).buffer(w * 0.5)
        else:
            ext = np.asarray(L["ext"], dtype=float).reshape(-1, 2, 2)
            fp = shapely.buffer(shapely.multilinestrings(ext), w * 0.75)
            inside = unary_union([shapely.Polygon(p.exterior) for p in getattr(fp, "geoms", [fp])])
        if L["sup"]:
            sup = np.asarray(L["sup"], dtype=float).reshape(-1, 2, 2)
            inside = shapely.union(inside, shapely.buffer(shapely.multilinestrings(sup), w))
        n_islands = len(getattr(inside, "geoms", [inside]))
        if n_islands >= 4:
            many_islands += 1
        tr = np.asarray([t[:4] for t in L["travels"]], dtype=float)
        retr = np.asarray([t[4] for t in L["travels"]], dtype=bool)
        seg_len = np.hypot(tr[:, 2] - tr[:, 0], tr[:, 3] - tr[:, 1])
        near = (
            (tr[:, 0] >= bx0) & (tr[:, 0] <= bx1) & (tr[:, 1] >= by0) & (tr[:, 1] <= by1)
            & (tr[:, 2] >= bx0) & (tr[:, 2] <= bx1) & (tr[:, 3] >= by0) & (tr[:, 3] <= by1)
        )
        keep = (seg_len >= min_air) & near
        if not keep.any():
            per_layer.append(0)
            continue
        tr, retr = tr[keep], retr[keep]
        lines = shapely.linestrings(tr.reshape(-1, 2, 2))
        shapely.prepare(inside)
        outside_len = shapely.length(shapely.difference(lines, inside))
        hit = outside_len >= min_air
        n = int(hit.sum())
        air_travels += n
        air_mm += float(outside_len[hit].sum())
        unretracted += int((~retr[hit]).sum())
        for (x0, y0, x1, y1), a in zip(tr[hit], outside_len[hit]):
            ends.append((x1 - ox, y1 - oy, L["z"], float(a)))
        per_layer.append(n)

    n_layers = max(1, len(layers))
    per_layer_arr = np.asarray(per_layer or [0])
    busy_layers = int((per_layer_arr >= 4).sum())

    temp = _header_num(header, "nozzle_temperature")
    filament = header.get("filament_settings_id", "").strip('"') or header.get("filament_type", "")
    is_pla = "PLA" in (filament or "").upper() or "PLA" in header.get("filament_type", "").upper()

    # hotspots: cluster arrival points in 3D (3 mm), rank by air length
    hotspots = []
    if ends:
        pts = np.asarray(ends)
        key = np.floor(pts[:, :3] / np.array([3.0, 3.0, 4.0])).astype(np.int64)
        uniq, inv = np.unique(key, axis=0, return_inverse=True)
        sums = np.zeros(len(uniq))
        np.add.at(sums, inv.ravel(), pts[:, 3])
        counts = np.bincount(inv.ravel())
        order = np.argsort(-sums)[:10]
        # merge spatially close bins vertically: keep the strongest few distinct XY spots
        seen = []
        for i in order:
            m = inv.ravel() == i
            c = pts[m, :3].mean(axis=0)
            if any(math.hypot(c[0] - s[0], c[1] - s[1]) < 4 for s in seen):
                continue
            seen.append(c)
            n = int(counts[i])
            hotspots.append(
                {
                    "kind": "stringing",
                    "severity": "red" if n >= 40 else "amber",
                    "at": [round(float(c[0]), 2), round(float(c[1]), 2), round(float(c[2]), 2)],
                    "z": round(float(c[2]), 2),
                    "sizeMm": round(float(sums[i]), 1),
                    "message": f"{n} travels over air arrive here ({sums[i]:.0f} mm), strings likely",
                }
            )
            if len(hotspots) >= 6:
                break

    # risk score: share of layers that jump across air, plus temperature and unretracted travel
    frac_busy = busy_layers / n_layers
    score = 100.0
    score -= min(40, frac_busy * 80)
    score -= min(20, air_travels / 250)
    score -= min(15, unretracted / 10)
    if temp is not None and is_pla and temp > 215:
        score -= min(15, (temp - 215) * 2)
    score = max(0, round(score))
    risk = "high" if score < 55 else "medium" if score < 80 else "low"

    recs = []
    if risk != "low":
        recs.append("Dry the filament (50–55 °C for 6–8 h); damp filament is the most common cause of fine strings.")
        if temp is not None and is_pla and temp >= 215:
            recs.append(f"Lower the nozzle temperature from {temp:.0f} °C to about {max(195, temp - 10):.0f} °C.")
        recs.append("Turn on Avoid crossing walls so travel stays over the part.")
        if unretracted:
            recs.append(f"{unretracted} long travels have no retraction; enable wipe and slightly longer retraction.")
        recs.append("After printing, a quick pass with a heat gun removes remaining wisps.")

    return {
        "risk": risk,
        "score": int(score),
        "airTravels": int(air_travels),
        "airTravelMm": round(air_mm, 1),
        "unretracted": int(unretracted),
        "layers": int(n_layers),
        "busyLayers": busy_layers,
        "layersWithManyIslands": int(many_islands),
        **({"nozzleTempC": round(temp)} if temp is not None else {}),
        **({"filament": filament} if filament else {}),
        "hotspots": hotspots,
        "recommendations": recs,
    }


OPS = {"stringingReport": stringing_report}
