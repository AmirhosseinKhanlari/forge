"""Printability analysis (PrintAnalysis)."""
from __future__ import annotations

import numpy as np
import shapely
import trimesh

from .common import (ForgeError, decimated, geometry, in_path, load, load_raw, num, stats, vec)

SLICE_FACES = 150_000


# ------------------------------------------------------------------ layer slicing

def layer_regions(g: trimesh.Trimesh, zs: np.ndarray):
    """Yield (z, shapely region or None) for each height (even-odd fill of the section loops)."""
    lines, transforms, _ = trimesh.intersections.mesh_multiplane(g, [0, 0, 0], [0, 0, 1], zs)
    for seg, tf, z in zip(lines, transforms, zs):
        if len(seg) == 0:
            yield float(z), None
            continue
        seg = np.asarray(seg, float)
        # plane frame for +Z normal is a pure translation, but apply it anyway for safety
        if not np.allclose(tf[:3, :3], np.eye(3)):
            pts = np.column_stack([seg.reshape(-1, 2), np.zeros(len(seg) * 2), np.ones(len(seg) * 2)])
            seg = (pts @ tf.T)[:, :2].reshape(-1, 2, 2)
        seg = np.round(seg, 4)
        polys = shapely.get_parts(shapely.polygonize(shapely.linestrings(seg)))
        region = None
        for p in polys:
            shell = shapely.Polygon(p.exterior)
            region = shell if region is None else region.symmetric_difference(shell)
        if region is not None and region.is_empty:
            region = None
        yield float(z), region


def section_area(g: trimesh.Trimesh, z: float) -> float:
    for _, reg in layer_regions(g, np.array([z])):
        return float(reg.area) if reg is not None else 0.0
    return 0.0


def floating_islands(g: trimesh.Trimesh, layer: float = 0.2, min_area: float = 0.01) -> list[dict]:
    """Polygons that start in mid-air: they don't touch the previous layer's region."""
    zmin, zmax = g.bounds[:, 2]
    zs = np.arange(zmin + layer / 2.0, zmax, layer)
    out = []
    prev = None
    first = True
    for z, reg in layer_regions(g, zs):
        if reg is None:
            prev = None
            continue
        if first:
            first = False
            prev = reg
            continue
        below = prev.buffer(0.01) if prev is not None else None
        for p in shapely.get_parts(reg):
            if p.area < min_area:
                continue
            if below is None or not p.intersects(below):
                c = p.centroid
                out.append({"z": round(z, 2), "xy": [round(c.x, 2), round(c.y, 2)],
                            "areaMm2": round(float(p.area), 3)})
        prev = reg
    return out


# ------------------------------------------------------------------ surface checks

def overhang_area(g: trimesh.Trimesh, angle_deg: float = 45.0, bed_skip: float = 0.3) -> tuple[float, float]:
    """(overhang area, total area). Faces whose downward normal is within (90-angle) deg of -Z."""
    n = g.face_normals
    areas = g.area_faces
    zmin = g.bounds[0, 2]
    cz = g.triangles_center[:, 2]
    thresh = np.sin(np.radians(angle_deg))  # -nz > cos(90-angle)
    mask = (-n[:, 2] > thresh) & (cz >= zmin + bed_skip)
    return float(areas[mask].sum()), float(areas.sum())


def defect_counts(path: str) -> dict:
    raw = load_raw(path)
    v = np.asarray(raw.vertices, float)
    f = np.asarray(raw.faces)
    tri = v[f]
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    deg_area = np.linalg.norm(cross, axis=1) < 1e-10
    deg_idx = (f[:, 0] == f[:, 1]) | (f[:, 1] == f[:, 2]) | (f[:, 0] == f[:, 2])
    degenerate = int((deg_area | deg_idx).sum())

    # topology counts on a position-merged copy that still contains the defects
    t = trimesh.Trimesh(vertices=v, faces=f, process=False)
    t.merge_vertices(merge_tex=True, merge_norm=True)
    ff = t.faces[~((t.faces[:, 0] == t.faces[:, 1]) | (t.faces[:, 1] == t.faces[:, 2]) |
                   (t.faces[:, 0] == t.faces[:, 2]))]
    edges = np.sort(np.vstack([ff[:, [0, 1]], ff[:, [1, 2]], ff[:, [2, 0]]]), axis=1)
    uniq, counts = np.unique(edges, axis=0, return_counts=True)
    boundary = uniq[counts == 1]
    nonmanifold = int((counts > 2).sum())
    holes = 0
    if len(boundary):
        holes = len(trimesh.graph.connected_components(boundary, min_len=1))
    # duplicate faces
    sf = np.sort(ff, axis=1)
    dup = int(len(sf) - len(np.unique(sf, axis=0)))
    return {"degenerateFaces": degenerate, "nonManifoldEdges": nonmanifold, "holes": int(holes),
            "boundaryEdges": int(len(boundary)), "duplicateFaces": dup}


# ------------------------------------------------------------------ op

def analyze(args: dict) -> dict:
    path = in_path(args, "path")
    bed = vec(args.get("bed", [256, 256, 256]), 3, "bed")
    angle = num(args, "overhangAngle", 45.0, 0.0, 89.0)
    layer = num(args, "layer", 0.2, 0.02, 2.0)

    m = load(path)
    g = geometry(m)
    s = stats(g, already_geometry=True)
    ext = np.array(s["extents"])

    fits = bool(np.all(ext <= bed + 1e-6))
    fits_rotated = bool(ext[0] <= bed[1] and ext[1] <= bed[0] and ext[2] <= bed[2])

    oh, total = overhang_area(g, angle)
    overhang_pct = 100.0 * oh / total if total > 0 else 0.0

    work = decimated(g, SLICE_FACES)
    zmin = work.bounds[0, 2]
    bed_contact = section_area(work, zmin + 0.2) if s["extents"][2] > 0.2 else 0.0
    islands = floating_islands(work, layer) if s["extents"][2] > layer * 2 else []

    d = defect_counts(path)

    w: list[str] = []
    if not fits:
        msg = (f"Model is {ext[0]:.1f} x {ext[1]:.1f} x {ext[2]:.1f} mm, which does not fit the "
               f"{bed[0]:.0f} x {bed[1]:.0f} x {bed[2]:.0f} mm build volume")
        if fits_rotated:
            msg += " (it would fit if rotated 90 degrees about Z)"
        else:
            msg += "; scale it down or cut it into parts"
        w.append(msg + ".")
    if max(ext) < 5:
        w.append(f"Model is tiny (largest side {max(ext):.2f} mm). It may have been exported in metres or centimetres; consider scaling it up.")
    if not s["watertight"]:
        w.append(f"Mesh is not watertight ({d['holes']} hole(s), {d['nonManifoldEdges']} non-manifold edge(s)); slicers may fill or drop parts of it. Run repair.")
    if s["bodies"] > 1:
        w.append(f"Mesh has {s['bodies']} separate bodies; small loose pieces may print as debris or need their own supports.")
    if islands:
        zs = ", ".join(f"{i['z']:.1f}" for i in islands[:8])
        w.append(f"{len(islands)} floating region(s) start in mid-air (z = {zs} mm). They need supports or the model must be re-oriented, otherwise the slicer reports 'floating regions'.")
    if bed_contact < 50:
        w.append(f"Very small bed contact ({bed_contact:.1f} mm^2); the print may detach. Use a brim, lay it flat or add a base.")
    if overhang_pct > 15:
        w.append(f"{overhang_pct:.0f}% of the surface overhangs more than {angle:.0f} degrees; expect substantial supports.")
    if d["degenerateFaces"]:
        w.append(f"{d['degenerateFaces']} degenerate (zero-area) faces.")
    if s["bounds"][0][2] < -1e-3 or s["bounds"][0][2] > 1e-3:
        w.append(f"Model does not sit on the bed (min z = {s['bounds'][0][2]:.2f} mm); it will be dropped to the bed when sliced.")

    res = dict(s)
    res.update({
        "fitsBed": fits,
        "overhangAreaPct": round(overhang_pct, 2),
        "floatingIslands": islands,
        "degenerateFaces": d["degenerateFaces"],
        "nonManifoldEdges": d["nonManifoldEdges"],
        "holes": d["holes"],
        "bedContactMm2": round(bed_contact, 2),
        "warnings": w,
    })
    return res
