"""Print-quality ops: adaptive layer heights, FDM strength (fragile protrusions) and version comparison.

Every op takes the worker's ``args`` dict and returns a JSON-able dict whose keys match shared/types.ts
(AdaptiveLayersResult, StrengthResult, DiffResult). Units are mm, Z is up, the bed is z=0.
"""
from __future__ import annotations

import math
import os

import numpy as np
import trimesh
from scipy import sparse
from scipy.sparse import csgraph
from scipy.spatial import cKDTree

from . import common
from .common import ForgeError, geometry, in_path, load, num, req, vec
from .printcheck import _merged, _r, _v3, _vertex_areas, glb_position_count, thickness_field

# ------------------------------------------------------------------ op: adaptiveLayers

GRID_DZ = 0.02  # mm, resolution of the required-height field
FLAT_NZ = 0.995  # faces flatter than this are flat tops/bottoms: no stair-stepping to fix
COVER_FRAC = 0.10  # share of a z-band's surface that must need a finer layer before the band gets it
SLOPE_LIMIT = 0.22  # max |dh/dz| of the smoothed field -> adjacent layers differ by <= ~30 %
PROTECT_BAND = 3.0  # mm above/below a protected point printed at minH
REASONS = ("", "shallow slope", "small features", "protected detail")


def _protect_list(protect) -> list[tuple[np.ndarray, float]]:
    if not protect:
        return []
    if not isinstance(protect, list):
        raise ForgeError("'protect' must be a list of {point, radiusMm}")
    out = []
    for i, p in enumerate(protect):
        if not isinstance(p, dict):
            raise ForgeError(f"protect[{i}] must be an object")
        r = float(p.get("radiusMm", 5.0) or 5.0)
        if not (r > 0):
            raise ForgeError(f"protect[{i}].radiusMm must be > 0")
        out.append((vec(p.get("point"), 3, f"protect[{i}].point"), r))
    return out


def _required_field(g: trimesh.Trimesh, H: float, n: int, minH: float, maxH: float, cusp: float):
    """Per grid cell: the largest layer height every surface crossing the cell tolerates, plus a reason code."""
    tri_z = g.triangles[:, :, 2]
    zlo, zhi = tri_z.min(1), tri_z.max(1)
    nz = np.abs(g.face_normals[:, 2])
    area = g.area_faces
    ok = np.isfinite(nz) & (area > 0)
    slope = ok & (nz < FLAT_NZ)
    # cusp-height criterion: the stair step left by a layer of height h on a surface is h * |nz|
    allowed = np.clip(cusp / np.maximum(nz, 1e-6), minH, maxH)

    i0 = np.clip(np.floor(zlo / GRID_DZ).astype(np.int64), 0, n - 1)
    i1 = np.clip(np.ceil(zhi / GRID_DZ).astype(np.int64), 0, n)
    i1 = np.maximum(i1, i0 + 1)
    span = (i1 - i0).astype(float)

    def coverage(mask):
        """Face area per cell (each face spread evenly over the cells its z-range covers)."""
        d = np.zeros(n + 1)
        w = area[mask] / span[mask]
        np.add.at(d, i0[mask], w)
        np.add.at(d, i1[mask], -w)
        return np.cumsum(d)[:n]

    total = coverage(ok) + 1e-12
    req_h = np.full(n, maxH)
    reason = np.zeros(n, np.int8)
    # quantised levels, finest first; a level applies where enough of the surface needs it (noise-robust)
    levels = np.unique(np.round(np.linspace(minH, maxH, 21), 4))
    for L in levels[:-1][::-1]:
        m = slope & (allowed <= L + 1e-9)
        if not m.any():
            continue
        cov = coverage(m)
        hit = (cov >= COVER_FRAC * total) & (cov > 1e-3)
        req_h = np.where(hit, np.minimum(req_h, L), req_h)
    reason[req_h <= minH + 1e-6] = 1
    return req_h, reason


def _peaks(g: trimesh.Trimesh) -> np.ndarray:
    """Z of strict local surface extrema (tips of tines, ears, nose...): small features worth fine layers."""
    e = g.edges_unique
    z = g.vertices[:, 2]
    n = len(z)
    hi = np.full(n, -np.inf)
    lo = np.full(n, np.inf)
    np.maximum.at(hi, e[:, 0], z[e[:, 1]])
    np.maximum.at(hi, e[:, 1], z[e[:, 0]])
    np.minimum.at(lo, e[:, 0], z[e[:, 1]])
    np.minimum.at(lo, e[:, 1], z[e[:, 0]])
    eps = 1e-4
    ext = (z > hi + eps) | (z < lo - eps)
    # ignore the very bottom / top of the model: flat-ish caps there are not details
    return z[ext]


def _layers_from_field(field: np.ndarray, H: float, first: float, minH: float, maxH: float) -> list[tuple[float, float]]:
    """Walk up the model: each layer is the tallest h (<= 1.29 x the previous) whose z-span tolerates h.

    Near the top the remaining height is shared evenly between the last few layers (within the same ratio
    limits) so the print does not end in a thin sliver.
    """
    n = len(field)
    out = [(0.0, first)]
    z, prev = first, first
    while z < H - 1e-6:
        i = min(int(z / GRID_DZ), n - 1)
        hmax = max(minH, min(maxH, prev * 1.29))
        rest = H - z
        if rest <= 4 * hmax:
            seg = field[i:]
            done = False
            for n_top in range(1, 9):
                he = rest / n_top
                if he <= hmax + 1e-9 and he >= max(minH, prev / 1.29) - 1e-9 and seg.min() >= he - 1e-9:
                    out += [(z + q * he, he) for q in range(n_top)]
                    done = True
                    break
            if done:
                break
        h = hmax
        while h > minH + 1e-9:
            j = min(int(math.ceil((z + h) / GRID_DZ)), n)
            if field[i:max(j, i + 1)].min() >= h - 1e-9:
                break
            h = max(minH, h - 0.005)
        h = min(h, rest)
        out.append((z, h))
        prev = max(h, minH)
        z += h
    # no sliver at the top: fold a remainder thinner than minH into the layer below (split if too thick)
    if len(out) > 2 and out[-1][1] < minH - 1e-9:
        zl, hl = out.pop()
        zp, hp = out.pop()
        tot = hp + hl
        if tot <= maxH + 1e-9:
            out.append((zp, tot))
        else:
            out += [(zp, tot / 2), (zp + tot / 2, tot / 2)]
    return out


def _smooth_layers(layers: list[tuple[float, float]], ratio: float = 1.29) -> list[tuple[float, float]]:
    """Make sure a layer is never more than ``ratio`` times its upper neighbour (thin after thick)."""
    hs = [h for _, h in layers]
    for _ in range(4):
        changed = False
        for k in range(len(hs) - 2, 0, -1):
            if hs[k] > ratio * hs[k + 1] + 1e-9 and k + 1 < len(hs) - 1:
                hs[k] = ratio * hs[k + 1]
                changed = True
        if not changed:
            break
    out, z = [], 0.0
    for h in hs:
        out.append((z, h))
        z += h
    return out


def adaptive_layers(args: dict) -> dict:
    src = in_path(args, "path")
    minH = num(args, "minH", 0.08, 0.02, 1.0)
    maxH = num(args, "maxH", 0.28, 0.02, 1.0)
    if maxH < minH:
        raise ForgeError("maxH must be >= minH")
    quality = num(args, "quality", 0.5, 0.0, 1.0)
    first = num(args, "firstLayerMm", 0.2, 0.05, 1.0)
    baseline_h = num(args, "baselineHeight", 0.2, 0.02, 1.0)
    protect = _protect_list(args.get("protect"))

    g = common.decimated(geometry(load(src)), 150_000)
    z0 = float(g.bounds[0, 2])
    g.apply_translation([0, 0, -z0])
    H = float(g.bounds[1, 2])
    if H <= first:
        raise ForgeError(f"model is only {H:.2f} mm tall")
    n = int(math.ceil(H / GRID_DZ)) + 1
    # allowed cusp (stair-step) height: 0.2 mm at quality 0 ... 0.03 mm at quality 1
    cusp = 0.2 + (0.03 - 0.2) * quality
    req_h, reason = _required_field(g, H, n, minH, maxH, cusp)

    zc = (np.arange(n) + 0.5) * GRID_DZ
    # small features: strict local extrema of the surface, +-(1 mm) band, skipping the very top/bottom 0.5 mm
    pk = _peaks(g)
    pk = pk[(pk > 0.5) & (pk < H - 0.5)]
    if len(pk) and quality > 0:
        # many extrema in one band = texture noise on a scanned/AI mesh, not a detail: keep isolated ones
        hist = np.bincount(np.clip((pk / 1.0).astype(int), 0, int(H) + 1))
        pk = pk[hist[np.clip((pk / 1.0).astype(int), 0, len(hist) - 1)] <= 6]
        band = 0.6 + 0.8 * quality
        for z in pk:
            s = (zc >= z - band) & (zc <= z + band)
            small = s & (req_h > minH + 1e-6)
            reason[small] = 2
            req_h[s] = minH
    for pt, _r_unused in protect:
        pz = float(pt[2]) - z0
        s = (zc >= pz - PROTECT_BAND) & (zc <= pz + PROTECT_BAND)
        reason[s] = 3
        req_h[s] = minH

    # slope-limit the field so heights ramp instead of jumping
    sm = req_h.copy()
    step = SLOPE_LIMIT * GRID_DZ
    for i in range(1, n):
        if sm[i] > sm[i - 1] + step:
            sm[i] = sm[i - 1] + step
    for i in range(n - 2, -1, -1):
        if sm[i] > sm[i + 1] + step:
            sm[i] = sm[i + 1] + step

    layers = _smooth_layers(_layers_from_field(sm, H, first, minH, maxH))
    # compact profile: start (and end) of every run of equal height, last z = model height
    hs = np.round(np.array([h for _, h in layers]), 3)
    zs = np.array([z for z, _ in layers])
    prof: list[list[float]] = []
    k = 0
    while k < len(layers):
        j = k
        while j + 1 < len(layers) and hs[j + 1] == hs[k]:
            j += 1
        prof.append([_r(zs[k], 4), float(hs[k])])
        if j > k:
            prof.append([_r(zs[j], 4), float(hs[k])])
        k = j + 1
    if prof[-1][0] < H:
        prof.append([_r(H, 4), float(hs[-1])])

    # detail bands: merged z ranges printed at minH, labelled with their dominant reason
    bands = []
    fine = req_h <= minH + 1e-6
    if fine.any():
        idx = np.flatnonzero(fine)
        splits = np.flatnonzero(np.diff(idx) > 1)
        starts = np.concatenate([[idx[0]], idx[splits + 1]])
        ends = np.concatenate([idx[splits], [idx[-1]]])
        for a, b in zip(starts, ends):
            rs = reason[a:b + 1]
            code = int(rs.max()) if rs.max() == 3 else int(np.bincount(rs, minlength=4)[1:].argmax() + 1)
            zf, zt = a * GRID_DZ, (b + 1) * GRID_DZ
            if zt - zf < 0.1:
                continue
            if bands and zf - bands[-1]["zTo"] < 0.5 and bands[-1]["reason"] == REASONS[code]:
                bands[-1]["zTo"] = _r(min(zt, H), 2)
                continue
            bands.append({"zFrom": _r(zf, 2), "zTo": _r(min(zt, H), 2), "reason": REASONS[code]})

    n_layers = len(layers)
    baseline = int(math.ceil(H / baseline_h - 1e-9))
    return {
        "profile": prof,
        "layers": n_layers,
        "baselineLayers": baseline,
        "baselineHeight": baseline_h,
        "savedPct": _r(100.0 * (1.0 - n_layers / max(baseline, 1)), 1),
        "detailBands": bands,
        "heightMm": _r(H, 4),
        "minLayerMm": float(hs.min()),
        "maxLayerMm": float(hs.max()),
    }


# ------------------------------------------------------------------ op: strength

THIN_MM = 5.0
A_REF = math.pi * 2.5 ** 2  # cross-section of a 5 mm round pin


def _refined(g: trimesh.Trimesh, max_edge: float, max_faces: int = 250_000) -> trimesh.Trimesh:
    """Split long edges (coarse CAD meshes have no vertices along a pin) within a face budget."""
    el = g.edges_unique_length
    if len(el) == 0 or el.max() <= max_edge:
        return g
    est = float((g.area_faces / (0.433 * max_edge ** 2)).clip(1).sum())
    if est > max_faces:
        max_edge = max_edge * math.sqrt(est / max_faces)
        if el.max() <= max_edge:
            return g
    try:
        v, f = trimesh.remesh.subdivide_to_size(g.vertices, g.faces, max_edge=max_edge, max_iter=8)
        out = trimesh.Trimesh(v, f, process=False)
        out.merge_vertices()
        return out
    except Exception:  # noqa: BLE001
        return g


def fragile_components(g: trimesh.Trimesh, nozzle: float = 0.4, thin_mm: float = THIN_MM) -> list[dict]:
    """Slender protrusions of ``g`` (position-merged): thin, locally elongated parts.

    Thin vertices (wall thickness < ``thin_mm``) are projected half a thickness inwards onto the medial axis;
    a pin's medial points form a line, so a local PCA of them gives the pin's direction. Neighbouring thin
    vertices with the same direction class (vertical / tilted / flat) form one component.
    Each component: centroid, unit axis, length, thickness (median = diameter), slenderness and
    weight = slenderness / (cross-section / A_REF), so that fragility = weight * (axis . up)^2.
    """
    g = _refined(g, 1.0)
    t, _, A, _ = thickness_field(g, cap=4 * thin_mm)
    thin = t < thin_mm
    if thin.sum() < 8:
        return []
    ids = np.flatnonzero(thin)
    sign = -1.0 if float(g.volume) < 0 else 1.0
    vn = g.vertex_normals[ids] * sign
    M = g.vertices[ids] - vn * (t[ids, None] / 2.0)  # medial-axis samples
    # voxel-downsample the medial cloud so a neighbourhood spans millimetres, not one dense ring
    vox = 0.4
    key = np.floor(M / vox).astype(np.int64)
    _, rep, vinv = np.unique(key, axis=0, return_index=True, return_inverse=True)
    vinv = np.asarray(vinv).reshape(-1)
    cnt = np.bincount(vinv)
    D = np.stack([np.bincount(vinv, weights=M[:, j]) for j in range(3)], 1) / cnt[:, None]
    tD = np.bincount(vinv, weights=t[ids]) / cnt
    k = min(64, len(D))
    rad = np.maximum(1.5 * tD, 1.5)
    dist, nb = cKDTree(D).query(D, k=k)
    dist = dist.reshape(len(D), k)
    nb = nb.reshape(len(D), k)
    w = (dist <= rad[:, None]).astype(float)
    Q = D[nb]
    ws = w.sum(1, keepdims=True)
    mu = (Q * w[:, :, None]).sum(1) / ws
    X = (Q - mu[:, None, :]) * np.sqrt(w)[:, :, None]
    C = np.einsum("mki,mkj->mij", X, X) / ws[:, :, None]
    ev, evec = np.linalg.eigh(C)
    axis = evec[:, :, 2][vinv]
    elong = (ev[:, 2] / np.maximum(ev[:, 1], 1e-9))[vinv]
    ws = ws[vinv]
    vert = np.abs(axis[:, 2])
    cls = np.where(vert > 0.7, 2, np.where(vert > 0.35, 1, 0))
    good = (elong >= 4.0) & (ws[:, 0] >= 6)

    Ac = A.tocoo()
    pos = -np.ones(len(g.vertices), np.int64)
    pos[ids] = np.arange(len(ids))
    a_, b_ = pos[Ac.row], pos[Ac.col]
    keep = (a_ >= 0) & (b_ >= 0)
    a_, b_ = a_[keep], b_[keep]
    keep = good[a_] & good[b_] & (cls[a_] == cls[b_])
    T = sparse.coo_matrix((np.ones(int(keep.sum())), (a_[keep], b_[keep])), shape=(len(ids), len(ids)))
    nc, lab = csgraph.connected_components(T, directed=False)
    va = _vertex_areas(g)[ids]
    sizes = np.bincount(lab[good], minlength=nc)
    out = []
    for c in np.flatnonzero(sizes >= 12):
        m = np.flatnonzero((lab == c) & good)
        pts = M[m]
        cen = np.average(g.vertices[ids[m]], axis=0, weights=va[m] + 1e-12)
        mc = pts.mean(0)
        _, _, vt = np.linalg.svd(pts - mc, full_matrices=False)
        ax = vt[0] / np.linalg.norm(vt[0])
        if ax[2] < 0:
            ax = -ax
        proj = (pts - mc) @ ax
        length = float(np.percentile(proj, 99) - np.percentile(proj, 1))
        thick = max(float(np.median(t[ids[m]])), nozzle)
        if length < 2.0 * thick or length < 3.0:
            continue
        slender = length / thick
        area = math.pi * (thick / 2.0) ** 2
        out.append({"centroid": cen, "axis": ax, "lengthMm": length, "thicknessMm": thick,
                    "slenderness": slender, "weight": slender / max(area / A_REF, 0.05),
                    "areaMm2": float(va[m].sum())})
    out.sort(key=lambda c: -c["weight"])
    return out[:40]


def fragility(components: list[dict], up=(0.0, 0.0, 1.0)) -> np.ndarray:
    """Fragility per component for the given up direction (in the components' coordinates)."""
    if not components:
        return np.zeros(0)
    upv = np.asarray(up, float)
    upv = upv / np.linalg.norm(upv)
    ax = np.array([c["axis"] for c in components])
    w = np.array([c["weight"] for c in components])
    return w * np.abs(ax @ upv) ** 2


def strength(args: dict) -> dict:
    src = in_path(args, "path")
    nozzle = num(args, "nozzleMm", 0.4, 0.05, 5.0)
    g = common.decimated(geometry(load(src)), 80_000)
    comps = fragile_components(g, nozzle)
    fr = fragility(comps)
    issues, notes = [], []
    for c, f in zip(comps, fr):
        vert = abs(float(c["axis"][2]))
        if f < 2.0 or c["slenderness"] < 2.5:
            continue
        sev = "red" if (f >= 6.0 and c["thicknessMm"] < 4.0) else "amber"
        how = "vertical" if vert > 0.85 else "steep"
        kind = "pin" if c["lengthMm"] < 12 else "protrusion"
        issues.append({
            "kind": "fragile", "severity": sev, "at": _v3(c["centroid"]), "z": _r(c["centroid"][2], 2),
            "sizeMm": _r(c["thicknessMm"], 2),
            "message": (f"thin {how} {kind} ({c['thicknessMm']:.1f} mm thick, {c['lengthMm']:.0f} mm long), "
                        f"layers run across it; {'likely to snap' if sev == 'red' else 'may snap under load'}"),
            "fragility": _r(f, 2),
        })
    total = float(sum(max(0.0, f - 1.0) for f in fr))
    score = int(round(100.0 / (1.0 + total / 15.0)))
    n_flat = sum(1 for c, f in zip(comps, fr) if f < 2.0 and c["slenderness"] >= 2.5)
    if issues:
        notes.append("Layers are the weak direction in FDM: lay slender parts flat or tilt them so the layer lines "
                     "run along their length, or thicken them.")
    if n_flat:
        notes.append(f"{n_flat} slender part(s) lie mostly flat, which is the strong orientation.")
    if not comps:
        notes.append("No slender protrusions found.")
    return {"fragile": issues[:20], "score": score, "notes": notes}


# ------------------------------------------------------------------ op: compare


def _closest_dist(tri: np.ndarray, p: np.ndarray) -> np.ndarray:
    """Exact point-triangle distances, vectorised (Ericson, Real-Time Collision Detection 5.1.5)."""
    a, b, c = tri[:, 0], tri[:, 1], tri[:, 2]
    ab, ac, ap = b - a, c - a, p - a
    d1 = np.einsum("ij,ij->i", ab, ap)
    d2 = np.einsum("ij,ij->i", ac, ap)
    bp = p - b
    d3 = np.einsum("ij,ij->i", ab, bp)
    d4 = np.einsum("ij,ij->i", ac, bp)
    cp = p - c
    d5 = np.einsum("ij,ij->i", ab, cp)
    d6 = np.einsum("ij,ij->i", ac, cp)
    va = d3 * d6 - d5 * d4
    vb = d5 * d2 - d1 * d6
    vc = d1 * d4 - d3 * d2
    denom = va + vb + vc
    denom = np.where(np.abs(denom) < 1e-30, 1e-30, denom)
    v = vb / denom
    w = vc / denom
    q = a + ab * v[:, None] + ac * w[:, None]  # interior
    # edge / vertex regions
    with np.errstate(divide="ignore", invalid="ignore"):
        m = (vc <= 0) & (d1 >= 0) & (d3 <= 0)
        t = np.clip(d1 / np.where(d1 - d3 == 0, 1, d1 - d3), 0, 1)
        q = np.where(m[:, None], a + ab * t[:, None], q)
        m2 = (vb <= 0) & (d2 >= 0) & (d6 <= 0)
        t = np.clip(d2 / np.where(d2 - d6 == 0, 1, d2 - d6), 0, 1)
        q = np.where(m2[:, None], a + ac * t[:, None], q)
        m3 = (va <= 0) & ((d4 - d3) >= 0) & ((d5 - d6) >= 0)
        t = np.clip((d4 - d3) / np.where((d4 - d3) + (d5 - d6) == 0, 1, (d4 - d3) + (d5 - d6)), 0, 1)
        q = np.where(m3[:, None], b + (c - b) * t[:, None], q)
    q = np.where(((d1 <= 0) & (d2 <= 0))[:, None], a, q)
    q = np.where(((d3 >= 0) & (d4 <= d3))[:, None], b, q)
    q = np.where(((d6 >= 0) & (d5 <= d6))[:, None], c, q)
    return np.linalg.norm(p - q, axis=1)


def surface_distance(A: trimesh.Trimesh, pts: np.ndarray, k: int = 10, chunk: int = 200_000) -> np.ndarray:
    """Unsigned distance from each point to the surface of A (exact against the k nearest-centroid faces)."""
    tris = A.triangles
    # faces much larger than their neighbours: also index their vertices' faces via a subdivided copy
    tree = cKDTree(A.triangles_center)
    out = np.empty(len(pts))
    k = min(k, len(tris))
    for s in range(0, len(pts), chunk):
        p = pts[s:s + chunk]
        _, idx = tree.query(p, k=k)
        idx = np.atleast_2d(idx).reshape(len(p), k)
        best = np.full(len(p), np.inf)
        for j in range(k):
            best = np.minimum(best, _closest_dist(tris[idx[:, j]], p))
        out[s:s + chunk] = best
    return out


def _even_faces(g: trimesh.Trimesh, max_edge: float) -> trimesh.Trimesh:
    """Split very long triangles so nearest-centroid lookup always finds the closest face."""
    if len(g.faces) == 0:
        return g
    el = g.edges_unique_length
    if el.max() <= max_edge or len(g.faces) > 2_000_000:
        return g
    try:
        v, f = trimesh.remesh.subdivide_to_size(g.vertices, g.faces, max_edge=max_edge, max_iter=6)
        return trimesh.Trimesh(v, f, process=False)
    except Exception:  # noqa: BLE001
        return g


def compare(args: dict) -> dict:
    a_path = in_path(args, "a")
    b_path = in_path(args, "b")
    dst = req(args, "out", str)
    if not os.path.isabs(dst):
        raise ForgeError(f"'out' must be an absolute path, got {dst!r}")
    try:
        raw = trimesh.load(b_path, force="mesh", process=False)
    except Exception as e:
        raise ForgeError(f"could not read mesh {os.path.basename(b_path)}: {e}")
    if not isinstance(raw, trimesh.Trimesh) or len(raw.faces) == 0:
        raise ForgeError(f"{os.path.basename(b_path)} contains no triangles")
    n_raw = len(raw.vertices)
    if common.ext_of(b_path) == "glb":
        n_acc = glb_position_count(b_path)
        if n_acc is not None and n_acc != n_raw:
            raise ForgeError(f"vertex count mismatch: GLB accessors have {n_acc} vertices but the loaded mesh has "
                             f"{n_raw}; the file must be a single-primitive GLB written by Forge")
    ga = geometry(load(a_path))
    gb, inv = _merged(raw.vertices, raw.faces)
    # median edge of A sets the split size of over-long faces (keeps the k-nearest-centroid search exact)
    med = float(np.median(ga.edges_unique_length)) if len(ga.edges_unique) else 1.0
    ga_q = _even_faces(ga, max(4.0 * med, 0.5))
    d_m = surface_distance(ga_q, gb.vertices)
    d = d_m[inv].astype("<f4")
    os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
    tmp = dst + ".tmp"
    d.tofile(tmp)
    os.replace(tmp, dst)

    va = _vertex_areas(gb)
    tot = float(va.sum()) or 1.0
    vol_a = abs(float(ga.volume))
    vol_b = abs(float(gb.volume))
    return {
        "binPath": dst,
        "vertexCount": int(n_raw),
        "maxMm": _r(d_m.max() if len(d_m) else 0.0),
        "meanMm": _r(float((d_m * va).sum() / tot)),
        "changedAreaPct": _r(100.0 * float(va[d_m > 0.1].sum()) / tot, 2),
        "volumeChangeCm3": _r((vol_b - vol_a) / 1000.0, 4),
    }


OPS = {
    "adaptiveLayers": adaptive_layers,
    "strength": strength,
    "compare": compare,
}
