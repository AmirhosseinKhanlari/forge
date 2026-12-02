"""Print-readiness ops: wall thickness, thickening, cleanup, stability, G-code analysis, orientation,
test bands and calibration pieces.

Every op takes the worker's ``args`` dict and returns a JSON-able dict whose keys match
shared/types.ts. Units are mm, Z is up, the bed is z=0 and models are XY-centred.
Ops that move the model return ``matrix``: the row-major 4x4 transform from input to output coordinates.
"""
from __future__ import annotations

import json
import math
import os
import struct

import numpy as np
import shapely
import trimesh
from scipy import sparse
from scipy.sparse import csgraph
from scipy.spatial import cKDTree

from . import common
from .common import (ForgeError, from_manifold, geometry, in_path, load, num, out_dir, out_path, req,
                     rotation_between, save, stats, to_manifold, vec)

THICK_CAP = 50.0
RAY_OFFSET = 0.01
MAX_TOOLPATH_SEGMENTS = 400_000

# ------------------------------------------------------------------ small helpers


def _r(x, nd: int = 3) -> float:
    return float(round(float(x), nd))


def _v3(p, nd: int = 3) -> list:
    return [_r(c, nd) for c in p]


def _translation(t) -> np.ndarray:
    M = np.eye(4)
    M[:3, 3] = np.asarray(t, float)
    return M


def _matrix(M) -> list:
    M = np.asarray(M, float)
    return [[round(float(v), 9) + 0.0 for v in row] for row in M]


def _seat(m: trimesh.Trimesh) -> np.ndarray:
    """Drop onto the bed and centre in XY; returns the 4x4 translation applied."""
    b = m.bounds
    t = np.array([-(b[0, 0] + b[1, 0]) / 2.0, -(b[0, 1] + b[1, 1]) / 2.0, -b[0, 2]])
    m.apply_translation(t)
    return _translation(t)


def _fresh(v, f) -> trimesh.Trimesh:
    return trimesh.Trimesh(vertices=np.asarray(v, np.float64), faces=np.asarray(f, np.int64), process=False)


def _vertex_graph(n: int, edges: np.ndarray) -> sparse.csr_matrix:
    e = np.asarray(edges, np.int64)
    rows = np.concatenate([e[:, 0], e[:, 1]])
    cols = np.concatenate([e[:, 1], e[:, 0]])
    A = sparse.csr_matrix((np.ones(len(rows), np.float64), (rows, cols)), shape=(n, n))
    A.data[:] = 1.0  # duplicate edges collapse to weight 1
    return A


def _neighbour_min(n: int, edges: np.ndarray, vals: np.ndarray) -> np.ndarray:
    out = np.full(n, np.inf)
    if len(edges):
        np.minimum.at(out, edges[:, 0], vals[edges[:, 1]])
        np.minimum.at(out, edges[:, 1], vals[edges[:, 0]])
    return out


def _mean_with_neighbours(A: sparse.csr_matrix, deg: np.ndarray, vals: np.ndarray) -> np.ndarray:
    return (A @ vals + vals) / (deg + 1.0)


def _vertex_areas(g: trimesh.Trimesh) -> np.ndarray:
    return np.bincount(g.faces.ravel(), weights=np.repeat(g.area_faces / 3.0, 3), minlength=len(g.vertices))


def _cluster_labels(pts: np.ndarray, radius: float = 2.0) -> np.ndarray:
    """Connected components of points closer than ~radius (grid-accelerated single linkage)."""
    if len(pts) == 0:
        return np.zeros(0, np.int64)
    cell = radius / 2.0
    keys = np.floor(np.asarray(pts, float) / cell).astype(np.int64)
    uk, inv = np.unique(keys, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    centers = (uk + 0.5) * cell
    pairs = cKDTree(centers).query_pairs(radius, output_type="ndarray")
    n = len(uk)
    G = sparse.coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(n, n)) if len(pairs) \
        else sparse.coo_matrix((n, n))
    _, lab = csgraph.connected_components(G, directed=False)
    return lab[inv]


# ------------------------------------------------------------------ fast multi-plane sections


def section_regions(g: trimesh.Trimesh, zs) -> list:
    """Even-odd filled cross-sections (shapely geometry or None) of ``g`` at each height in ``zs``."""
    v = np.asarray(g.vertices, float)
    f = np.asarray(g.faces, np.int64)
    vz = v[:, 2]
    fz = vz[f]
    fmin, fmax = fz.min(1), fz.max(1)
    order = np.argsort(fmin, kind="stable")
    fmin_s = fmin[order]
    E = np.stack([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]], axis=1)  # (F,3,2)
    E = np.sort(E, axis=2)  # canonical edge direction -> identical points from both faces
    out = []
    for z in np.asarray(zs, float):
        z = float(z) + 1.37e-6  # keep the plane off exact vertex heights
        k = int(np.searchsorted(fmin_s, z, side="right"))
        cand = order[:k]
        cand = cand[fmax[cand] > z]
        if len(cand) == 0:
            out.append(None)
            continue
        e = E[cand]  # (n,3,2)
        za, zb = vz[e[..., 0]], vz[e[..., 1]]
        cross = (za > z) != (zb > z)
        good = cross.sum(1) == 2
        if not good.any():
            out.append(None)
            continue
        e, za, zb, cross = e[good], za[good], zb[good], cross[good]
        t = np.where(cross, (z - za) / np.where(cross, zb - za, 1.0), 0.0)
        pa, pb = v[e[..., 0], :2], v[e[..., 1], :2]
        P = pa + t[..., None] * (pb - pa)  # (n,3,2)
        sel = np.argsort(~cross, axis=1, kind="stable")[:, :2]
        segs = np.take_along_axis(P, sel[..., None], axis=1)  # (n,2,2)
        lines = shapely.linestrings(segs)
        polys = shapely.get_parts(shapely.polygonize(lines))
        region = None
        for p in polys:
            shell = shapely.Polygon(p.exterior)
            region = shell if region is None else region.symmetric_difference(shell)
        if region is not None and region.is_empty:
            region = None
        out.append(region)
    return out


def _area_at(g: trimesh.Trimesh, z: float) -> float:
    r = section_regions(g, [z])[0]
    return float(r.area) if r is not None else 0.0


# ------------------------------------------------------------------ thickness core


def glb_position_count(path: str) -> int | None:
    """Sum of POSITION accessor counts over all mesh primitives of a .glb (None if not a GLB)."""
    with open(path, "rb") as fh:
        head = fh.read(20)
        if len(head) < 20 or head[:4] != b"glTF":
            return None
        jlen, jtype = struct.unpack("<II", head[12:20])
        if jtype != 0x4E4F534A:
            return None
        doc = json.loads(fh.read(jlen).decode("utf-8"))
    acc = doc.get("accessors", [])
    n = 0
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            i = (prim.get("attributes") or {}).get("POSITION")
            if i is not None:
                n += int(acc[i]["count"])
    return n


def _first_hit(g: trimesh.Trimesh, origins: np.ndarray, dirs: np.ndarray, cap: float, normals: np.ndarray | None = None) -> np.ndarray:
    """Distance to the opposite wall along each ray.

    With `normals` (outward face normals), only hits where the ray EXITS the solid count. On a
    self-intersecting mesh (an arm sunk slightly into a body, common in generated models) the first
    hit can be another part's surface being entered a hair away; counting that reported 0.01 mm
    "walls" everywhere and made thicken inflate the whole model.
    """
    d = np.full(len(origins), cap)
    if len(origins) == 0:
        return d
    if normals is None:
        _, ray, loc = g.ray.intersects_id(origins, dirs, multiple_hits=False, return_locations=True)
        if len(ray):
            d[ray] = np.minimum(np.linalg.norm(loc - origins[ray], axis=1) + RAY_OFFSET, cap)
        return d
    tri, ray, loc = g.ray.intersects_id(origins, dirs, multiple_hits=True, return_locations=True)
    if len(ray):
        exits = np.einsum("ij,ij->i", normals[tri], dirs[ray]) > 0.0
        ray, loc = ray[exits], loc[exits]
        dist = np.linalg.norm(loc - origins[ray], axis=1) + RAY_OFFSET
        np.minimum.at(d, ray, np.minimum(dist, cap))
    return d


def thickness_field(g: trimesh.Trimesh, cap: float = THICK_CAP):
    """Per-vertex and per-face local wall thickness of a position-merged mesh.

    Thickness is the distance to the opposite surface along the inward normal, measured from each
    vertex (vertex normal) and each face centroid (face normal). A vertex gets the smaller of its own
    ray and its thinnest incident face, which keeps coarse CAD-like meshes (few vertices, averaged
    corner normals) honest. Isolated one-face/one-vertex dips are removed and the field is then
    lightly min-smoothed over the vertex graph (it can only spread thinness, never erase it).
    """
    sign = -1.0 if float(g.volume) < 0 else 1.0  # inside-out meshes: flip
    nv, nf = len(g.vertices), len(g.faces)
    fn = g.face_normals * sign
    ok_f = np.isfinite(fn).all(1) & (np.linalg.norm(fn, axis=1) > 0.5)
    tf = np.full(nf, cap)
    c = g.triangles_center[ok_f]
    tf[ok_f] = _first_hit(g, c - fn[ok_f] * RAY_OFFSET, -fn[ok_f], cap)
    vn = g.vertex_normals * sign
    ok_v = np.isfinite(vn).all(1) & (np.linalg.norm(vn, axis=1) > 0.5)
    tv = np.full(nv, cap)
    tv[ok_v] = _first_hit(g, g.vertices[ok_v] - vn[ok_v] * RAY_OFFSET, -vn[ok_v], cap)

    # despike faces: a face thinner than all its neighbours is raised to its thinnest neighbour
    fa = g.face_adjacency
    nbf = _neighbour_min(nf, fa, tf)
    tf = np.maximum(tf, np.where(np.isfinite(nbf), nbf, tf))
    edges = g.edges_unique
    nbv = _neighbour_min(nv, edges, tv)
    tv = np.maximum(tv, np.where(np.isfinite(nbv), nbv, tv))

    tvf = np.full(nv, cap)
    np.minimum.at(tvf, g.faces.ravel(), np.repeat(tf, 3))
    t = np.minimum(tv, tvf)
    A = _vertex_graph(nv, edges)
    deg = np.asarray(A.sum(1)).ravel()
    t = np.minimum(t, _mean_with_neighbours(A, deg, t))
    return np.clip(t, 0.0, cap), tf, A, deg


def _merged(v: np.ndarray, f: np.ndarray):
    """Merge vertices by position. Returns (merged mesh, inverse map original->merged)."""
    uniq, inv = trimesh.grouping.unique_rows(np.asarray(v, float), digits=6)
    inv = np.asarray(inv).reshape(-1)
    fm = inv[np.asarray(f, np.int64)]
    nondeg = (fm[:, 0] != fm[:, 1]) & (fm[:, 1] != fm[:, 2]) & (fm[:, 0] != fm[:, 2])
    g = _fresh(np.asarray(v, float)[uniq], fm[nondeg])
    return g, inv


# ------------------------------------------------------------------ op: thickness


def thickness(args: dict) -> dict:
    src = in_path(args, "path")
    nozzle = num(args, "nozzleMm", 0.4, 0.05, 5.0)
    dst = req(args, "out", str)
    if not os.path.isabs(dst):
        raise ForgeError(f"'out' must be an absolute path, got {dst!r}")
    try:
        raw = trimesh.load(src, force="mesh", process=False)
    except Exception as e:
        raise ForgeError(f"could not read mesh {os.path.basename(src)}: {e}")
    if not isinstance(raw, trimesh.Trimesh) or len(raw.faces) == 0:
        raise ForgeError(f"{os.path.basename(src)} contains no triangles")
    n_raw = len(raw.vertices)
    if common.ext_of(src) == "glb":
        n_acc = glb_position_count(src)
        if n_acc is not None and n_acc != n_raw:
            raise ForgeError(f"vertex count mismatch: GLB accessors have {n_acc} vertices but the loaded mesh has "
                             f"{n_raw}; the file must be a single-primitive GLB written by Forge")
    g, inv = _merged(raw.vertices, raw.faces)
    if len(g.faces) == 0:
        raise ForgeError("mesh has no non-degenerate faces")
    t, _, A, _ = thickness_field(g)
    per_raw = t[inv].astype("<f4")
    os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
    tmp = dst + ".tmp"
    per_raw.tofile(tmp)
    os.replace(tmp, dst)

    va = _vertex_areas(g)
    total = float(va.sum()) or 1.0
    thin_t = 2.0 * nozzle
    thin = t < thin_t
    order = np.argsort(t)
    cum = np.cumsum(va[order])
    p5 = float(t[order[min(int(np.searchsorted(cum, 0.05 * cum[-1])), len(order) - 1)]]) if len(order) else 0.0

    regions = []
    if thin.any():
        Ac = A.tocoo()
        keep = thin[Ac.row] & thin[Ac.col]
        T = sparse.coo_matrix((np.ones(int(keep.sum())), (Ac.row[keep], Ac.col[keep])), shape=A.shape)
        _, lab = csgraph.connected_components(T, directed=False)
        ids = np.flatnonzero(thin)
        labs = lab[ids]
        u, li = np.unique(labs, return_inverse=True)
        w = va[ids] + 1e-12
        area = np.bincount(li, weights=va[ids], minlength=len(u))
        ws = np.bincount(li, weights=w, minlength=len(u))
        cen = np.stack([np.bincount(li, weights=w * g.vertices[ids, k], minlength=len(u)) for k in range(3)], 1)
        cen /= ws[:, None]
        mn = np.full(len(u), np.inf)
        np.minimum.at(mn, li, t[ids])
        for k in np.argsort(-area)[:10]:
            regions.append({"at": _v3(cen[k]), "minMm": _r(mn[k]), "areaMm2": _r(area[k], 2)})
    return {
        "binPath": dst,
        "vertexCount": int(n_raw),
        "minMm": _r(t.min()),
        "p5Mm": _r(p5),
        "thinPct": _r(100.0 * float(va[thin].sum()) / total, 2),
        # share of the surface thinner than one nozzle line: what can't be drawn even with Arachne walls
        "underLinePct": _r(100.0 * float(va[t < nozzle].sum()) / total, 2),
        "thinRegions": regions,
    }


# ------------------------------------------------------------------ op: thicken


def _refine_for(g: trimesh.Trimesh, target: float, notes: list) -> trimesh.Trimesh:
    try:
        man = to_manifold(g).refine_to_length(float(target))
        r = from_manifold(man)
        notes.append(f"refined mesh to ~{target:.2f} mm edges ({len(g.faces)} -> {len(r.faces)} faces)")
        return r
    except Exception as e:  # noqa: BLE001
        notes.append(f"refinement skipped ({str(e)[:80]})")
        return g


def thicken(args: dict) -> dict:
    from .meshops import repair_mesh

    src = in_path(args, "in")
    dst = out_path(args, "out")
    min_mm = num(args, "minMm", 1.2, 0.1, 20.0)
    num(args, "nozzleMm", 0.4, 0.05, 5.0)
    notes: list[str] = []
    g = geometry(load(src))
    if not g.is_watertight:
        g = repair_mesh(g)
        notes.append("mesh was not watertight; repaired first")
    if g.is_watertight and g.volume < 0:
        g.invert()
    g = _fresh(g.vertices, g.faces)
    t, tf, A, deg = thickness_field(g)
    before = float(t.min())
    if before < min_mm:
        thin_faces = np.flatnonzero((t[g.faces] < min_mm).any(1))
        el = np.linalg.norm(g.vertices[g.faces[thin_faces][:, [1, 2, 0]]] - g.vertices[g.faces[thin_faces]], axis=2)
        target = max(min_mm * 0.75, math.sqrt(float(g.area) / (0.433 * 600_000)))
        if len(el) and float(np.mean(el)) > 2.0 * target:
            g = _fresh(*_vf(_refine_for(g, target, notes)))
            t, tf, A, deg = thickness_field(g)

    v0 = g.vertices.copy()

    def deficit(mesh, tt):  # mm³-like: thin area weighted by how much thickness is missing
        return float((_vertex_areas(mesh) * np.clip(min_mm - tt, 0.0, None)).sum())

    def thin_area(mesh, tt):
        return float(_vertex_areas(mesh)[tt < min_mm].sum())

    start = deficit(g, t)
    thin_area0 = thin_area(g, t)
    best = (start, g, t, tf, A, deg, 0)
    moved = np.zeros(len(g.vertices))
    cur = (g, t, tf, A, deg)
    for k in range(3):
        g_, t_, tf_, A_, deg_ = cur
        need = np.clip(min_mm - t_, 0.0, None) / 2.0
        if need.max() < 0.01:
            break
        # displacement field: grow outward from the thin region with a smooth falloff
        d = need.copy()
        for _ in range(6):
            d = np.maximum(need, _mean_with_neighbours(A_, deg_, d) * 0.9)
        for _ in range(3):
            d = np.maximum(need * 0.9, _mean_with_neighbours(A_, deg_, d))
        # direction: area-weighted normal of incident thin faces (so a fin grows sideways, not up)
        fthin = (tf_ < min_mm).astype(float) * g_.area_faces
        inc = sparse.csr_matrix((np.repeat(fthin, 3), (g_.faces.ravel(), np.repeat(np.arange(len(g_.faces)), 3))),
                                shape=(len(g_.vertices), len(g_.faces)))
        dirs = inc @ g_.face_normals
        ln = np.linalg.norm(dirs, axis=1)
        vn = g_.vertex_normals
        dirs = np.where(ln[:, None] > 1e-9, dirs / np.maximum(ln, 1e-12)[:, None], vn)
        trial = _fresh(g_.vertices + dirs * d[:, None], g_.faces)
        tt, ttf, tA, tdeg = thickness_field(trial)
        moved += d
        cur = (trial, tt, ttf, tA, tdeg)
        dk = deficit(trial, tt)
        notes.append(f"pass {k + 1}: thickness deficit {dk:.1f} (start {start:.1f})")
        if dk < best[0]:
            best = (dk, trial, tt, ttf, tA, tdeg, k + 1)
    # Pushing walls outward can drive neighbouring details (fingers, hair, folds) into each other,
    # which creates new thin spots. Use the best pass, and only if it clearly helped.
    passes = best[6]
    if passes == 0 or best[0] > 0.6 * start:
        raise ForgeError(
            f"Thickening can't safely fix this model: its {thin_area0:.0f} mm² of thin areas sit next to other surfaces "
            f"(touching limbs, folds, close details), and pushing them outward creates new thin spots. Nothing was changed. "
            f"Re-slice with Arachne walls to keep thin details, or scale the model up.")
    g, t, tf, A, deg = best[1], best[2], best[3], best[4], best[5]
    thin_after = thin_area(g, t)
    after = float(t.min())
    save(g, dst)
    va = _vertex_areas(g)
    s = stats(g)
    s.update({
        "thickenedAreaMm2": _r(float(va[moved > 0.01].sum()), 2) if len(moved) == len(va) else None,
        "thinAreaBeforeMm2": _r(thin_area0, 1),
        "thinAreaAfterMm2": _r(thin_after, 1),
        "beforeMinMm": _r(before),
        "afterMinMm": _r(after),
        "maxDisplacementMm": _r(float(np.linalg.norm(g.vertices - v0, axis=1).max()) if len(v0) == len(g.vertices)
                                else float(moved.max())),
        "passes": passes,
        "notes": notes,
        "matrix": _matrix(np.eye(4)),
    })
    return s


def _vf(m: trimesh.Trimesh):
    return m.vertices, m.faces


# ------------------------------------------------------------------ op: cleanup


def cleanup(args: dict) -> dict:
    from .meshops import repair_mesh

    src = in_path(args, "in")
    dst = out_path(args, "out")
    fb = args.get("flattenBaseMm", "auto")
    if fb is None:
        fb = "auto"
    if not (fb == "auto" or isinstance(fb, (int, float)) and not isinstance(fb, bool)):
        raise ForgeError("'flattenBaseMm' must be 'auto' or a number of mm")
    if fb != "auto":
        fb = num(args, "flattenBaseMm", 0.0, 0.0, 50.0)
    min_pct = num(args, "minShellPct", 0.5, 0.0, 100.0)
    remove_internal = bool(args.get("removeInternal", True))
    smooth_it = int(num(args, "smoothIterations", 0, 0, 500))
    max_faces = int(num(args, "maxFaces", 400_000, 100))
    notes: list[str] = []

    g = geometry(load(src))
    shells = [p for p in g.split(only_watertight=False) if len(p.faces) > 0]
    removed_specks = removed_internal = 0
    if len(shells) > 1:
        def vol(p):
            if p.is_watertight:
                return abs(float(p.volume))
            try:
                return abs(float(p.convex_hull.volume))
            except Exception:  # noqa: BLE001
                return 0.0
        vols = np.array([vol(p) for p in shells])
        order = np.argsort(-vols)
        total = float(vols.sum()) or 1.0
        drop = np.zeros(len(shells), bool)
        kept_cavities = 0
        if remove_internal:
            bounds = np.array([p.bounds for p in shells])
            for ii, i in enumerate(order):
                if vols[i] < min_pct / 100.0 * total:
                    continue  # handled as a speck
                for j in order[:ii]:
                    if drop[j] or not shells[j].is_watertight:
                        continue
                    if np.any(bounds[i][0] < bounds[j][0] - 1e-6) or np.any(bounds[i][1] > bounds[j][1] + 1e-6):
                        continue
                    vv = shells[i].vertices
                    pts = vv[np.linspace(0, len(vv) - 1, min(64, len(vv))).astype(int)]
                    if bool(np.all(shells[j].contains(pts))):
                        if shells[i].is_watertight and float(shells[i].volume) < 0:
                            kept_cavities += 1  # inward-facing shell = a deliberate cavity
                        else:
                            drop[i] = True
                            removed_internal += 1
                        break
        biggest = int(order[0])
        for i in range(len(shells)):
            if not drop[i] and i != biggest and vols[i] < min_pct / 100.0 * total:
                drop[i] = True
                removed_specks += 1
        if kept_cavities:
            notes.append(f"kept {kept_cavities} inward-facing internal shell(s) (cavities)")
        if drop.any():
            g = trimesh.util.concatenate([shells[i] for i in range(len(shells)) if not drop[i]])
            g = _fresh(g.vertices, g.faces)
    if not g.is_watertight:
        g = repair_mesh(g)
        notes.append("mesh was not watertight; ran repair")

    zmin = float(g.bounds[0, 2])
    height = float(g.extents[2])
    contact_before = _area_at(g, zmin + 0.1) if height > 0.1 else 0.0
    cut_h = 0.0
    if fb == "auto":
        if height > 4.0:
            fp = _area_at(g, zmin + 2.0)
            target = min(max(50.0, 0.3 * fp), 0.8 * fp) if fp > 0 else 50.0
            if contact_before < target:
                hs = np.round(np.arange(0.1, 1.5001, 0.1), 2)
                areas = [r.area if r is not None else 0.0 for r in section_regions(g, zmin + hs)]
                hit = [h for h, a in zip(hs, areas) if a >= target]
                if hit:
                    cut_h = float(hit[0])
                elif areas[-1] > 1.5 * max(contact_before, 1e-6):
                    cut_h = 1.5
                    notes.append(f"bed contact still below {target:.0f} mm^2 after a 1.5 mm cut; add a brim")
                else:
                    notes.append("base flattening would not increase bed contact; skipped")
    elif fb > 0:
        cut_h = float(fb)
        if cut_h >= height:
            raise ForgeError(f"flattenBaseMm {cut_h} is not below the model height {height:.2f}")
    if cut_h > 0:
        zc = zmin + cut_h
        try:
            man = to_manifold(g).trim_by_plane([0.0, 0.0, 1.0], zc)
            if man.is_empty():
                raise ForgeError("empty")
            g = from_manifold(man)
        except ForgeError:
            s2 = g.slice_plane([0, 0, zc], [0, 0, 1], cap=True)
            if s2 is None or len(s2.faces) == 0:
                raise ForgeError("base flattening removed the whole model")
            g = s2
            notes.append("flattened with trimesh (mesh not manifold)")
    if smooth_it > 0:
        trimesh.smoothing.filter_taubin(g, iterations=smooth_it)
    decimated_from = None
    if len(g.faces) > max_faces:
        import fast_simplification
        decimated_from = int(len(g.faces))
        v, f = fast_simplification.simplify(np.asarray(g.vertices, np.float32), np.asarray(g.faces, np.int32),
                                            target_reduction=1.0 - max_faces / len(g.faces))
        g = trimesh.Trimesh(v.astype(np.float64), f, process=True)
    M = _seat(g)
    contact_after = _area_at(g, 0.1) if g.extents[2] > 0.1 else 0.0
    save(g, dst)
    s = stats(g)
    rep = {"removedShells": removed_specks, "removedInternalShells": removed_internal,
           "flattenedMm": _r(cut_h, 2), "contactBeforeMm2": _r(contact_before, 2),
           "contactAfterMm2": _r(contact_after, 2), "notes": notes}
    if decimated_from is not None:
        rep["decimatedFrom"] = decimated_from
    s["report"] = rep
    s["matrix"] = _matrix(M)
    return s


# ------------------------------------------------------------------ op: stability


def stability(args: dict) -> dict:
    src = in_path(args, "path")
    bed = vec(args.get("bed", [256, 256, 256]), 3, "bed")
    g = geometry(load(src))
    if g.is_watertight and g.volume < 0:
        g.invert()
    com = np.asarray(g.center_mass if g.is_watertight else g.centroid, float)
    zmin = float(g.bounds[0, 2])
    height = float(g.extents[2])
    region = section_regions(g, [zmin + min(0.3, height / 2)])[0]
    contact = float(region.area) if region is not None else 0.0
    if region is not None and region.area > 0:
        hull = region.convex_hull
    else:
        pts = g.vertices[g.vertices[:, 2] <= zmin + 0.3][:, :2]
        hull = shapely.MultiPoint(pts).convex_hull if len(pts) else shapely.Point(com[:2])
    area = float(hull.area)
    P = shapely.Point(float(com[0]), float(com[1]))
    if area > 1e-9:
        margin = float(hull.exterior.distance(P)) * (1.0 if hull.contains(P) else -1.0)
    else:
        margin = -float(hull.distance(P))
    hb = height / math.sqrt(area) if area > 1e-6 else 999.0
    com_h = max(float(com[2] - zmin), 1e-6)
    tilt = math.degrees(math.atan2(margin, com_h))  # tilt needed before it tips (negative = already tips)

    # tipping: static margin as an angle. Nozzle bumps and part-cooling-fan forces act at the top of
    # the print; below ~5 deg a small lateral push or warped first layer is enough to topple it.
    if margin <= 0 or tilt < 5:
        tip = "high"
    elif tilt < 15:
        tip = "medium"
    else:
        tip = "low"
    # wobble: height / sqrt(base hull area) is a slenderness ratio. Above ~6 the top flexes under the
    # nozzle (ringing, layer shifts, knocked-off tips); 3-6 prints fine with care; small actual contact
    # (< 50 mm^2) makes the part peel off long before it bends.
    if hb > 6 or (height > 40 and contact < 30):
        wob = "high"
    elif hb > 3 or contact < 50:
        wob = "medium"
    else:
        wob = "low"
    recs: list[str] = []
    brim = int(min(10, max(3, round(2 + 1.5 * hb))))
    if contact < 50 or wob != "low" or tip != "low":
        recs.append(f"Add a brim about {brim} mm wide (bed contact is only {contact:.0f} mm^2).")
    if wob == "high":
        zs = max(15.0, round(min(height * 0.5, 3 * math.sqrt(max(area, 1.0))), 0))
        recs.append(f"Slow the outer walls and lower acceleration above z = {zs:.0f} mm (tall, slender part); "
                    "consider 'slow_down_for_layer_cooling' and a lower outer-wall speed.")
    if wob != "low" and height > 30:
        recs.append("Print a few of these at once or add a sacrificial 'ooze shield' tower so each layer gets "
                    "time to cool and the tip is not knocked over.")
    if tip == "high":
        if margin <= 0:
            recs.append("The centre of mass is outside the bed contact: re-orient (lay it on its largest flat side) "
                        "or let supports carry it.")
        else:
            recs.append("Low tipping margin: re-orient to a wider base, or add mouse ears / a temporary support "
                        "plate under the narrow side.")
    elif tip == "medium":
        recs.append("Moderate tipping margin: mouse ears (small discs at the outer corners of the base) help.")
    if contact < 15:
        recs.append("Bed contact is tiny; flatten the base (cleanup with flattenBaseMm) or add a raft.")
    if height > bed[2]:
        recs.append(f"The part is {height:.0f} mm tall, more than the {bed[2]:.0f} mm build height.")
    if not recs:
        recs.append("Stable as oriented; no special adhesion measures needed.")
    return {
        "com": _v3(com),
        "baseHullAreaMm2": _r(area, 2),
        "comMarginMm": _r(margin, 2),
        "heightToBase": _r(hb, 2),
        "tipRisk": tip,
        "wobbleRisk": wob,
        "recommendations": recs,
        "contactAreaMm2": _r(contact, 2),
        "tipAngleDeg": _r(tilt, 1),
    }


# ------------------------------------------------------------------ G-code parsing

FEATURE_TYPES = ["Outer wall", "Inner wall", "Overhang wall", "Sparse infill", "Internal solid infill",
                 "Top surface", "Bottom surface", "Support", "Support interface", "Bridge", "Other"]
# internal feature codes: 0-9 as FEATURE_TYPES, 10 gap infill, 11 floating vertical shell, 12 skirt/brim,
# 13 other, -1 custom/start/end code (not reported)
_FEATURE_CODES = {
    "outer wall": 0, "external perimeter": 0, "inner wall": 1, "perimeter": 1, "overhang wall": 2,
    "overhang perimeter": 2, "sparse infill": 3, "internal infill": 3, "internal solid infill": 4,
    "solid infill": 4, "top surface": 5, "top solid infill": 5, "ironing": 5, "bottom surface": 6,
    "support": 7, "support material": 7, "support transition": 7, "support interface": 8,
    "support material interface": 8, "bridge": 9, "internal bridge": 9, "bridge infill": 9,
    "gap infill": 10, "floating vertical shell": 11, "skirt": 12, "brim": 12, "skirt/brim": 12,
    "prime tower": 13, "wipe tower": 13, "custom": -1,
}
_OUT_TYPE = np.array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 10], np.int8)
SUPPORT_CODES = (7, 8)
MISSING_CODES = (0, 1, 2, 5, 6, 9, 10, 11)
AIR_CODES = (0, 1, 2, 5, 9)
MODEL_CODES = (0, 1, 2, 3, 4, 5, 6, 9, 10, 11)


def _feature_code(name: str) -> int:
    return _FEATURE_CODES.get(name.strip().lower(), 13)


def parse_toolpaths(path: str, arc_step: float = 0.5) -> dict:
    """One pass over a Bambu/Orca G-code file.

    Returns extrusion segments (printer coordinates) with their layer index and feature code, plus
    per-layer top Z, layer height and estimated time (sum of move length / feedrate, travel included).
    """
    segs: list = []
    app = segs.append
    layer_z: list[float] = []
    layer_h: list[float] = []
    layer_t: list[float] = []
    li = -1
    x = y = z = 0.0
    e_abs = 0.0
    rel_e = True
    absolute = True
    feed = 3000.0
    accel = 5000.0
    prev_dir = None
    code = -1
    t_acc = 0.0
    with open(path, "r", errors="replace") as fh:
        for line in fh:
            c0 = line[:1]
            if c0 == ";":
                if line.startswith("; FEATURE:"):
                    code = _feature_code(line[10:])
                elif line.startswith("; CHANGE_LAYER") or line.startswith(";LAYER_CHANGE") or \
                        line.startswith("; LAYER_CHANGE"):
                    if li >= 0:
                        layer_t[li] += t_acc
                    t_acc = 0.0
                    li += 1
                    layer_z.append(layer_z[-1] if layer_z else 0.0)
                    layer_h.append(0.0)
                    layer_t.append(0.0)
                elif line.startswith("; Z_HEIGHT:") or line.startswith(";Z:"):
                    if li >= 0:
                        try:
                            layer_z[li] = float(line.split(":", 1)[1])
                        except ValueError:
                            pass
                elif line.startswith("; LAYER_HEIGHT:") or line.startswith(";HEIGHT:"):
                    if li >= 0:
                        try:
                            layer_h[li] = float(line.split(":", 1)[1])
                        except ValueError:
                            pass
                elif line.startswith("; MACHINE_END_GCODE_START") or line.startswith("; EXECUTABLE_BLOCK_END"):
                    break
                continue
            if c0 == "M":
                if line.startswith("M83"):
                    rel_e = True
                elif line.startswith("M82"):
                    rel_e = False
                elif line.startswith("M204"):
                    for tok in line.split(";", 1)[0].split()[1:]:
                        if tok[0] in "SP":
                            try:
                                accel = max(float(tok[1:]), 1.0)
                            except ValueError:
                                pass
                continue
            if c0 != "G":
                continue
            c1 = line[1:2]
            if c1 not in "0123" or line[2:3] not in (" ", "\n", ";", ""):
                if line.startswith("G90"):
                    absolute = True
                elif line.startswith("G91"):
                    absolute = False
                elif line.startswith("G92"):
                    for tok in line.split(";", 1)[0].split()[1:]:
                        if tok[0] == "E":
                            try:
                                e_abs = float(tok[1:])
                            except ValueError:
                                pass
                continue
            nx, ny, nz = x, y, z
            de = 0.0
            ii = jj = None
            for tok in line.split(";", 1)[0].split()[1:]:
                k = tok[0]
                try:
                    val = float(tok[1:])
                except ValueError:
                    continue
                if k == "X":
                    nx = val if absolute else x + val
                elif k == "Y":
                    ny = val if absolute else y + val
                elif k == "Z":
                    nz = val if absolute else z + val
                elif k == "E":
                    if rel_e:
                        de = val
                    else:
                        de = val - e_abs
                        e_abs = val
                elif k == "F":
                    feed = val
                elif k == "I":
                    ii = val
                elif k == "J":
                    jj = val
            is_arc = c1 in "23" and (ii is not None or jj is not None)
            mdir = None
            if is_arc:
                cx, cy = x + (ii or 0.0), y + (jj or 0.0)
                r = math.hypot(x - cx, y - cy)
                a0 = math.atan2(y - cy, x - cx)
                a1 = math.atan2(ny - cy, nx - cx)
                if c1 == "2":
                    if a1 >= a0:
                        a1 -= 2 * math.pi
                elif a1 <= a0:
                    a1 += 2 * math.pi
                length = abs(a1 - a0) * r
            else:
                length = math.sqrt((nx - x) ** 2 + (ny - y) ** 2 + (nz - z) ** 2)
                if length > 0 and (nx != x or ny != y):
                    mdir = ((nx - x) / length, (ny - y) / length)
            if li >= 0 and feed > 0 and length > 0:
                # trapezoidal move time; the head keeps its speed through gentle bends (< ~25 deg) and
                # stops at sharper corners. Plain length/feedrate underestimates Bambu's time ~2x.
                vv = feed / 60.0
                if mdir is not None and prev_dir is not None and \
                        mdir[0] * prev_dir[0] + mdir[1] * prev_dir[1] > 0.9:
                    t_acc += length / vv
                elif length * accel >= vv * vv:
                    t_acc += length / vv + vv / accel
                else:
                    t_acc += 2.0 * math.sqrt(length / accel)
            prev_dir = mdir
            if de > 0 and li >= 0 and code >= 0 and (nx != x or ny != y):
                if is_arc:
                    n = max(2, int(length / arc_step) + 1)
                    px, py = x, y
                    for s in range(1, n + 1):
                        if s == n:
                            qx, qy = nx, ny
                        else:
                            a = a0 + (a1 - a0) * s / n
                            qx, qy = cx + r * math.cos(a), cy + r * math.sin(a)
                        app((px, py, qx, qy, li, code))
                        px, py = qx, qy
                else:
                    app((x, y, nx, ny, li, code))
            x, y, z = nx, ny, nz
    if li >= 0:
        layer_t[li] += t_acc
    arr = np.asarray(segs, dtype=np.float64).reshape(-1, 6)
    lz = np.asarray(layer_z, float)
    lh = np.asarray(layer_h, float)
    missing_h = lh <= 0
    if missing_h.any():
        dz = np.diff(np.concatenate([[0.0], lz]))
        lh[missing_h] = np.clip(dz[missing_h], 0.05, 1.0)
    return {"p0": arr[:, 0:2], "p1": arr[:, 2:4], "layer": arr[:, 4].astype(np.int64),
            "code": arr[:, 5].astype(np.int64), "layerZ": lz, "layerH": lh, "layerTime": np.asarray(layer_t, float)}


def _sample_segments(p0: np.ndarray, p1: np.ndarray, step: float):
    """Points every <= step along each segment. Returns (points, segment index, length weight)."""
    d = p1 - p0
    L = np.hypot(d[:, 0], d[:, 1])
    n = np.maximum(1, np.ceil(L / step)).astype(np.int64)
    idx = np.repeat(np.arange(len(p0)), n)
    start = np.repeat(np.cumsum(n) - n, n)
    k = np.arange(int(n.sum())) - start
    t = (k + 0.5) / n[idx]
    pts = p0[idx] + t[:, None] * d[idx]
    return pts, idx, (L / n)[idx]


def _downsample_toolpaths(p0, p1, z, typ, layer, max_n=MAX_TOOLPATH_SEGMENTS) -> np.ndarray:
    n = len(p0)
    if n == 0:
        return np.zeros((0, 6), np.float32)
    d = p1 - p0
    L = np.hypot(d[:, 0], d[:, 1])
    h = d / np.maximum(L, 1e-12)[:, None]
    join = np.zeros(n, bool)
    join[1:] = (np.all(p0[1:] == p1[:-1], axis=1) & (typ[1:] == typ[:-1]) & (layer[1:] == layer[:-1])
                & ((h[1:] * h[:-1]).sum(1) > math.cos(math.radians(0.5))))
    start = ~join
    rid = np.cumsum(start) - 1
    first = np.flatnonzero(start)
    pos = np.arange(n) - first[rid]
    start |= (pos % 16 == 0)  # bound accumulated drift along gentle curves
    first = np.flatnonzero(start)
    last = np.r_[first[1:] - 1, n - 1]
    out = np.column_stack([p0[first], p1[last], z[first], typ[first]]).astype(np.float64)
    lay = layer[first]
    if len(out) > max_n:
        keep = np.ones(len(out), bool)
        infill = np.isin(out[:, 5], (3, 4))
        budget_other = int((~infill).sum())
        if budget_other < max_n:
            frac = (max_n - budget_other) / max(int(infill.sum()), 1)
            sel = np.flatnonzero(infill)
            keep[sel] = _uniform_keep(lay[sel], frac)
        else:
            keep = _uniform_keep(lay, max_n / len(out))
        out = out[keep][:max_n]
    return out.astype(np.float32)


def _uniform_keep(layers: np.ndarray, frac: float) -> np.ndarray:
    """Keep ~frac of the items of every layer, evenly spaced within the layer."""
    if frac >= 1:
        return np.ones(len(layers), bool)
    order = np.argsort(layers, kind="stable")
    ls = layers[order]
    first = np.r_[0, np.flatnonzero(np.diff(ls)) + 1]
    grp = np.repeat(np.arange(len(first)), np.diff(np.r_[first, len(ls)]))
    i = np.arange(len(ls)) - first[grp]
    k = np.floor((i + 1) * frac) > np.floor(i * frac)
    out = np.zeros(len(layers), bool)
    out[order] = k
    return out


def _clusters_to_issues(kind: str, pts: np.ndarray, weight: np.ndarray, layer: np.ndarray, extra: dict,
                        min_total: float, red_fn, msg_fn, radius: float = 2.0) -> list[dict]:
    if len(pts) == 0:
        return []
    lab = _cluster_labels(pts, radius)
    out = []
    for c in np.unique(lab):
        m = lab == c
        w = weight[m]
        tot = float(w.sum())
        if tot <= min_total:
            continue
        P = pts[m]
        at = (P * w[:, None]).sum(0) / max(tot, 1e-12)
        lays = np.unique(layer[m])
        runs = np.split(lays, np.flatnonzero(np.diff(lays) != 1) + 1)
        span = max(len(r) for r in runs)
        info = {"total": tot, "pts": P, "mask": m, "layers": lays, "consecutive": span,
                **{k: v[m] for k, v in extra.items()}}
        out.append({"kind": kind, "severity": "red" if red_fn(info) else "amber", "at": _v3(at, 2),
                    "z": _r(at[2], 2), "sizeMm": _r(msg_fn.size(info), 2), "message": msg_fn(info, at),
                    "_score": tot})
    out.sort(key=lambda d: (d["severity"] != "red", -d["_score"]))
    for d in out:
        d.pop("_score")
    return out


class _MissingMsg:
    @staticmethod
    def size(info):
        b = info["bounds"]
        lo = b[:, :2].min(0)
        hi = b[:, 2:].max(0)
        z = info["pts"][:, 2]
        diag = math.sqrt(float(((hi - lo) ** 2).sum()) + float(z.max() - z.min()) ** 2)
        return max(diag, 2 * math.sqrt(float(info["area"].max()) / math.pi))

    def __call__(self, info, at):
        z = info["pts"][:, 2]
        whole = bool(info["whole"].any())
        where = f"near ({at[0]:.1f}, {at[1]:.1f}) at z {z.min():.1f}-{z.max():.1f} mm"
        if whole:
            return (f"A thin part {where} gets no toolpath over {len(info['layers'])} sampled layer(s) "
                    f"(~{info['total']:.1f} mm² each): the slicer leaves it out. Arachne walls keep parts down to ~0.1 mm; "
                    "otherwise thicken it or scale the model up.")
        if info["consecutive"] < 2:
            return (f"Fine surface detail {where} is smoothed over in one layer (~{info['total']:.1f} mm²). Cosmetic: "
                    "finer than the nozzle and layer height can reproduce.")
        return (f"The outer surface {where} is left out over {len(info['layers'])} sampled layers (~{info['total']:.1f} mm² each): "
                "it is thinner than the nozzle can draw. Arachne walls, a smaller nozzle or scaling up keep it.")


class _AirMsg:
    @staticmethod
    def size(info):
        return info["total"]

    def __call__(self, info, at):
        z = info["pts"][:, 2]
        return (f"{info['total']:.1f} mm of extrusion printed onto nothing near ({at[0]:.1f}, {at[1]:.1f}) at "
                f"z {z.min():.1f}-{z.max():.1f} mm over {len(info['layers'])} layer(s). Add supports there or "
                "re-orient the model.")


def _on_fins(fins_path, pts2: np.ndarray, z: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """Which sample points (model plastic only) lie on the support fins mesh."""
    out = np.zeros(len(pts2), bool)
    if not fins_path or not os.path.isfile(fins_path):
        return out
    fm = trimesh.load(fins_path, force="mesh")
    if not isinstance(fm, trimesh.Trimesh) or len(fm.faces) == 0:
        return out
    n = int(min(2_000_000, max(20_000, fm.area / 0.02)))  # ~0.15 mm apart over the fin surfaces
    fp, _ = trimesh.sample.sample_surface(fm, n, seed=0)
    cand = np.flatnonzero(mask)
    if not len(cand):
        return out
    d, _ = cKDTree(fp).query(np.column_stack([pts2[cand], z[cand]]), k=1, distance_upper_bound=0.6)
    out[cand[np.isfinite(d)]] = True
    return out


def gcode_report(args: dict) -> dict:
    gpath = in_path(args, "gcode")
    mpath = in_path(args, "model")
    od = out_dir(args, "outDir")
    off = np.asarray(req(args, "modelOffset", (list, tuple)), float).reshape(-1)
    if off.shape not in ((2,), (3,)) or not np.all(np.isfinite(off)):
        raise ForgeError("'modelOffset' must be [x, y] or [x, y, z]")
    ox, oy = float(off[0]), float(off[1])
    oz = float(off[2]) if len(off) == 3 else 0.0
    w = num(args, "lineWidth", 0.42, 0.1, 2.0)
    num(args, "nozzleMm", 0.4, 0.05, 5.0)

    P = parse_toolpaths(gpath)
    nl = len(P["layerZ"])
    if nl == 0:
        raise ForgeError("no layers found in the G-code (expected '; CHANGE_LAYER' / '; Z_HEIGHT:' markers)")
    shift = np.array([ox, oy])
    p0 = P["p0"] - shift
    p1 = P["p1"] - shift
    lay = P["layer"]
    code = P["code"]
    lz = P["layerZ"] - oz
    lh = P["layerH"]
    zseg = lz[lay]
    typ = _OUT_TYPE[np.clip(code, 0, 13)]

    # ---- toolpaths for the viewer
    tp = _downsample_toolpaths(p0, p1, zseg, typ, lay)
    tpath = os.path.join(od, "toolpaths.bin")
    np.ascontiguousarray(tp, dtype="<f4").tofile(tpath + ".tmp")
    os.replace(tpath + ".tmp", tpath)

    # ---- dense samples (sorted by layer) used by the air and support checks
    order = np.argsort(lay, kind="stable")
    pts, sidx, swt = _sample_segments(p0[order], p1[order], 0.25)
    s_lay = lay[order][sidx]
    s_code = code[order][sidx]
    s_sup = np.isin(s_code, SUPPORT_CODES)
    s_mod = np.isin(s_code, MODEL_CODES)
    lay_start = np.searchsorted(s_lay, np.arange(nl + 1))
    # Support fins (args.fins, an STL in model coordinates) print as model plastic, but they carry the
    # part like support: the part's underside sits a designed gap above their tops. Plastic printed on
    # the fins counts as support for the layers above.
    s_fin = _on_fins(args.get("fins"), pts, lz[s_lay], s_mod)
    s_carry = s_sup | s_fin

    def layer_pts(lo_z, hi_z, mask):
        """Sample points of layers with lo_z <= z <= hi_z restricted to mask."""
        a = int(np.searchsorted(lz, lo_z, side="left"))
        b = int(np.searchsorted(lz, hi_z, side="right"))
        if b <= a:
            return np.zeros((0, 2))
        s, e = lay_start[a], lay_start[b]
        return pts[s:e][mask[s:e]]

    has_ext = np.bincount(lay, minlength=nl) > 0
    first_z = float(lz[np.argmax(has_ext)]) if has_ext.any() else float(lz[0])
    lz_sorted = bool(np.all(np.diff(lz) >= -1e-9))
    if not lz_sorted:  # extremely unusual; fall back to a sorted view
        raise ForgeError("layer heights in the G-code are not monotonic; cannot analyse")

    # ---- air: extrusions that have nothing underneath
    # A line counts as carried when, in the layer below, there is model within r_steep (a steep but
    # printable overhang edge: up to ~0.9 mm of step per layer still prints with at most a slight
    # droop on a well-cooled printer), or support within r_sup (support lines are spaced apart on
    # purpose and the layer above bridges between them).
    r_steep = 2.2 * w
    r_sup = 3.0
    r_cur = w + 0.13
    air_pts, air_w, air_l = [], [], []
    for L in range(nl):
        if not has_ext[L] or lz[L] <= first_z + 1e-6:
            continue
        s, e = lay_start[L], lay_start[L + 1]
        cm = np.isin(s_code[s:e], AIR_CODES)
        if not cm.any():
            continue
        q = pts[s:e][cm]
        h = lh[L]
        below_m = layer_pts(lz[L] - h - 0.06, lz[L] - 0.01, s_mod)
        below_s = layer_pts(lz[L] - h - 0.6, lz[L] - 0.01, s_carry)
        bad = np.ones(len(q), bool)
        if len(below_m):
            d, _ = cKDTree(below_m).query(q, k=1, distance_upper_bound=r_steep)
            bad &= ~np.isfinite(d)
        if bad.any() and len(below_s):
            d, _ = cKDTree(below_s).query(q[bad], k=1, distance_upper_bound=r_sup)
            sub = np.flatnonzero(bad)
            bad[sub[np.isfinite(d)]] = False
        cur = pts[s:e][s_carry[s:e]]
        if bad.any() and len(cur):
            d, _ = cKDTree(cur).query(q[bad], k=1, distance_upper_bound=r_cur)
            sub = np.flatnonzero(bad)
            bad[sub[np.isfinite(d)]] = False
        qseg = sidx[s:e][cm]
        isb = s_code[s:e][cm] == 9
        fb = bad & isb
        if fb.any():
            # bridges are meant to span air: only a contiguous unsupported run > 15 mm along one line counts
            start = fb.copy()
            start[1:] &= ~(fb[:-1] & (qseg[1:] == qseg[:-1]))
            rid = np.cumsum(start) - 1
            ids = np.flatnonzero(fb)
            run_len = np.bincount(rid[ids], weights=swt[s:e][cm][ids])
            bad[ids[run_len[rid[ids]] <= 15.0]] = False
        if not bad.any():
            continue
        qi = np.flatnonzero(cm)[bad]
        air_pts.append(np.column_stack([q[bad], np.full(int(bad.sum()), lz[L])]))
        air_w.append(swt[s:e][qi])
        air_l.append(np.full(int(bad.sum()), L))
    air: list[dict] = []
    if air_pts:
        AP = np.vstack(air_pts)
        AW = np.concatenate(air_w)
        AL = np.concatenate(air_l)
        # a few millimetres of droop is cosmetic; red means a sustained run that will sag or tangle
        air = _clusters_to_issues("air", AP, AW, AL, {}, 5.0,
                                  lambda i: (i["total"] > 20 and i["consecutive"] >= 3) or i["total"] > 50, _AirMsg())

    # ---- missing: model surface that no wall/skin toolpath covers
    g = geometry(load(mpath))
    chosen, last = [], -1e9
    for L in range(nl):
        if not has_ext[L]:
            continue
        zm = lz[L] - lh[L] / 2.0
        if zm < first_z + 0.25 or lz[L] - last < 0.6 - 1e-6:
            continue
        chosen.append(L)
        last = lz[L]
    seg_order_lay = lay[order]
    seg_start = np.searchsorted(seg_order_lay, np.arange(nl + 1))
    p0o, p1o, codeo = p0[order], p1[order], code[order]
    band_w = 1.5 * w
    miss_rows = []  # x, y, z, area, whole, minx, miny, maxx, maxy, sampled-layer index (consecutive = adjacent samples)
    sections = section_regions(g, [lz[L] - lh[L] / 2.0 for L in chosen]) if chosen else []
    for k_s, (L, sec) in enumerate(zip(chosen, sections)):
        if sec is None or sec.area < 0.4:
            continue
        zm = lz[L] - lh[L] / 2.0
        s, e = seg_start[L], seg_start[L + 1]
        cm = np.isin(codeo[s:e], MISSING_CODES)
        sec = shapely.make_valid(sec) if not sec.is_valid else sec
        if cm.any():
            segs = np.stack([p0o[s:e][cm], p1o[s:e][cm]], axis=1)
            paths = shapely.buffer(shapely.multilinestrings(segs), w / 2.0, quad_segs=2)
        else:
            paths = shapely.Polygon()
        parts = shapely.get_parts(sec)
        # features narrower than ~0.2 mm everywhere can't be drawn by any 0.4 mm nozzle and don't matter
        islands = [p for p in parts if p.area > 0.4 and not p.intersects(paths) and not p.buffer(-0.1, quad_segs=2).is_empty]
        for p in islands:
            c = p.centroid
            b = p.bounds
            miss_rows.append((c.x, c.y, zm, p.area, 1.0, *b, k_s))
        rest = sec.difference(shapely.union_all(islands)) if islands else sec
        if rest.is_empty:
            continue
        band = rest.difference(rest.buffer(-band_w, quad_segs=2))
        gap = band.difference(paths) if not paths.is_empty else band
        # opening by 0.1 mm drops hairline slivers (outline smoothing, arc fitting, sub-line relief):
        # only a gap at least ~0.2 mm wide is surface the printer really leaves out
        gap = gap.buffer(-0.1, quad_segs=2).buffer(0.1, quad_segs=2) if not gap.is_empty else gap
        for p in shapely.get_parts(gap):
            a = p.area
            if a > 0.4:
                c = p.centroid
                miss_rows.append((c.x, c.y, zm, a, 0.0, *p.bounds, k_s))
    missing: list[dict] = []
    if miss_rows:
        M = np.asarray(miss_rows, float)
        missing = _clusters_to_issues(
            "missing", M[:, 0:3], M[:, 3], M[:, 9].astype(np.int64),
            {"area": M[:, 3], "whole": M[:, 4] > 0, "bounds": M[:, 5:9]}, 0.4,
            # red: a real loss that spans several sampled layers (≥ ~1.2 mm of height), not a one-layer blip
            lambda i: i["consecutive"] >= 2 and (bool(i["whole"].any()) and float(i["area"].max()) > 1.0 or float(i["area"].max()) > 4.0),
            _MissingMsg())

    # ---- small layers (overheating tips): time from one model layer to the next, so interleaved
    # support-only layers (tree supports with their own layer height) count as cooling time
    lt = P["layerTime"]
    has_model = np.bincount(lay[np.isin(code, MODEL_CODES)], minlength=nl) > 0
    mod_idx = np.flatnonzero(has_model)
    cyc = np.add.reduceat(lt, mod_idx) if len(mod_idx) else np.zeros(0)
    cand = [(float(t), int(L)) for t, L in zip(cyc, mod_idx) if t < 6.0]
    cand.sort()
    small = sorted(cand[:50], key=lambda t: t[1])
    small_layers = [{"z": _r(lz[L], 3), "seconds": _r(t, 2)} for t, L in small]

    # ---- support contacts
    contacts = []
    sp_mask = s_sup
    if sp_mask.any():
        for L in range(nl):
            s, e = lay_start[L], lay_start[L + 1]
            sm = sp_mask[s:e]
            if not sm.any():
                continue
            q = pts[s:e][sm][::4]  # ~1 mm spacing
            qc = s_code[s:e][sm][::4]
            above_m = layer_pts(lz[L] + 0.01, lz[L] + 0.7, s_mod)
            if len(above_m):
                d, _ = cKDTree(above_m).query(q, k=1, distance_upper_bound=1.5 * w)
                hit = np.isfinite(d)
                same_m = pts[s:e][s_mod[s:e]]
                if hit.any() and len(same_m):
                    # support standing beside a wall is as close to the model in its own layer as to the
                    # layer above; support under the model is much closer to the model above
                    d0, _ = cKDTree(same_m).query(q[hit], k=1, distance_upper_bound=3.0)
                    sub = np.flatnonzero(hit)
                    hit[sub[~(d[hit] < np.minimum(d0, 3.0) - 0.2)]] = False
                if hit.any() and (qc[hit] == 7).any():
                    above_s = layer_pts(lz[L] + 0.01, lz[L] + 0.45, sp_mask)
                    if len(above_s):
                        ds, _ = cKDTree(above_s).query(q, k=1, distance_upper_bound=w)
                        hit &= (qc == 8) | ~np.isfinite(ds)
                if hit.any():
                    contacts.append(np.column_stack([q[hit], np.full(int(hit.sum()), lz[L])]))
            if lz[L] > first_z + 1e-6:
                below_m = layer_pts(lz[L] - 0.7, lz[L] - 0.01, s_mod)
                if len(below_m):
                    d, _ = cKDTree(below_m).query(q, k=1, distance_upper_bound=w)
                    hit = np.isfinite(d)
                    if hit.any():
                        below_s = layer_pts(lz[L] - lh[L] - 0.06, lz[L] - 0.01, sp_mask)
                        if len(below_s):
                            ds, _ = cKDTree(below_s).query(q[hit], k=1, distance_upper_bound=w)
                            sub = np.flatnonzero(hit)
                            hit[sub[np.isfinite(ds)]] = False
                        if hit.any():
                            contacts.append(np.column_stack([q[hit], np.full(int(hit.sum()), lz[L] - lh[L])]))
    if contacts:
        C = np.vstack(contacts)
        if len(C) > 2000:
            C = C[np.linspace(0, len(C) - 1, 2000).astype(np.int64)]
        support_contacts = [_v3(c, 3) for c in C]
    else:
        support_contacts = []

    # ---- what really holds the print down: the first layer's extruded footprint (model, supports, brim)
    first_layer_area = 0.0
    if has_ext.any():
        L0 = int(np.argmax(has_ext))
        m0 = (lay == L0) & np.isin(code, MODEL_CODES + SUPPORT_CODES + (12,))
        first_layer_area = float(np.linalg.norm(p1[m0] - p0[m0], axis=1).sum() * w)

    return {
        "toolpathsPath": tpath,
        "layerCount": int(nl),
        "firstLayerAreaMm2": _r(first_layer_area, 1),
        "missing": missing,
        "air": air,
        "smallLayers": small_layers,
        "supportContacts": support_contacts,
        "featureTypes": list(FEATURE_TYPES),
        "toolpathSegments": int(len(tp)),
    }


# ------------------------------------------------------------------ op: orient


def _fibonacci_sphere(n: int) -> np.ndarray:
    i = np.arange(n) + 0.5
    phi = np.arccos(1 - 2 * i / n)
    th = np.pi * (1 + 5 ** 0.5) * i
    return np.column_stack([np.cos(th) * np.sin(phi), np.sin(th) * np.sin(phi), np.cos(phi)])


def _protect_mask(g: trimesh.Trimesh, protect) -> np.ndarray:
    mask = np.zeros(len(g.faces), bool)
    if not protect:
        return mask
    if not isinstance(protect, list):
        raise ForgeError("'protect' must be a list of {point, normal, radiusMm}")
    c = g.triangles_center
    fn = g.face_normals
    for i, p in enumerate(protect):
        if not isinstance(p, dict):
            raise ForgeError(f"protect[{i}] must be an object")
        pt = vec(p.get("point"), 3, f"protect[{i}].point")
        r = float(p.get("radiusMm", 5.0))
        if not (r > 0):
            raise ForgeError(f"protect[{i}].radiusMm must be > 0")
        m = np.linalg.norm(c - pt, axis=1) <= r
        if p.get("normal") is not None:
            n = vec(p.get("normal"), 3, f"protect[{i}].normal")
            if np.linalg.norm(n) > 1e-9:
                m &= fn @ (n / np.linalg.norm(n)) > -0.2
        mask |= m
    return mask


def orient(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    angle = num(args, "overhangAngle", 45.0, 0.0, 89.0)
    n_fib = int(num(args, "candidates", 60, 0, 2000))
    protect = args.get("protect") or []
    weights = args.get("weights") or {}
    if not isinstance(weights, dict):
        raise ForgeError("'weights' must be an object, e.g. {\"strength\": 0.5}")
    w_strength = float(weights.get("strength") or 0.0)
    if not (0.0 <= w_strength <= 1.0):
        raise ForgeError("weights.strength must be between 0 and 1")
    m = load(src)
    g = geometry(m)
    work = common.decimated(g, 60_000)

    rots: list[np.ndarray] = []
    try:
        tfs, _ = trimesh.poses.compute_stable_poses(g.convex_hull, n_samples=1)
        for tf in tfs[:20]:
            R = np.eye(4)
            R[:3, :3] = tf[:3, :3]
            rots.append(R)
    except Exception:  # noqa: BLE001
        pass
    downs = np.vstack([np.eye(3), -np.eye(3), _fibonacci_sphere(n_fib)]) if n_fib else np.vstack([np.eye(3), -np.eye(3)])
    for d in downs:
        rots.append(rotation_between(d, [0, 0, -1]))
    rots.insert(0, np.eye(4))  # current pose
    uniq, seen = [], []
    for R in rots:
        down = R[:3, :3].T @ np.array([0, 0, -1.0])
        if any(float(np.dot(down, s)) > 0.9995 for s in seen):
            continue
        seen.append(down)
        uniq.append(R)
    Rz = np.array([R[2, :3] for R in uniq])  # (C,3): z row of each rotation

    def score_all(mesh, prot_mask):
        nz = mesh.face_normals @ Rz.T  # (F,C)
        cz = mesh.triangles_center @ Rz.T
        hv = mesh.convex_hull.vertices @ Rz.T if len(mesh.vertices) > 3 else mesh.vertices @ Rz.T
        zmin = hv.min(0)
        height = hv.max(0) - zmin
        low = cz - zmin[None, :] < 0.3
        oh = (-nz > math.sin(math.radians(angle))) & ~low
        a = mesh.area_faces
        oh_area = a @ oh
        prot = (a * prot_mask) @ oh
        contact = a @ (low & (-nz > 0.985))  # flat faces resting on the bed
        return oh_area, prot, height, contact

    pw = _protect_mask(work, protect)
    oh, prot, height, contact = score_all(work, pw)
    total_area = float(work.area)
    maxdim = float(np.max(work.extents)) or 1.0
    # overhang + heavily weighted protected overhang + small height penalty + a penalty for poses that
    # balance on an edge/corner (little flat bed contact; the overhang metric alone loves those)
    want_contact = min(50.0, 0.02 * total_area)
    score = (oh + 20.0 * prot + 0.01 * total_area * height / maxdim
             + 0.1 * total_area * np.clip(1.0 - contact / max(want_contact, 1e-9), 0.0, 1.0))
    frag = None
    if w_strength > 0:
        # slender protrusions are found once; each pose re-scores how vertical (= weak) they stand
        from . import quality
        comps = quality.fragile_components(work)
        if comps:
            ax = np.array([c["axis"] for c in comps])
            wt = np.array([c["weight"] for c in comps])
            frag = ((Rz @ ax.T) ** 2) @ wt  # (C,)
            score = score + w_strength * 0.5 * total_area * frag / (float(frag.max()) + 5.0)
    order = np.argsort(score)
    best = int(order[0])
    R = uniq[best]
    m.apply_transform(R)
    T = _seat(m)
    M = T @ R
    save(m, dst, keep_visuals=True)
    # report the chosen pose on the full-resolution geometry (protect mask in original coordinates)
    pf = _protect_mask(g, protect)
    gf = g.copy()
    gf.apply_transform(M)
    n_ = gf.face_normals
    cz = gf.triangles_center[:, 2]
    ohm = (-n_[:, 2] > math.sin(math.radians(angle))) & (cz - gf.bounds[0, 2] >= 0.3)
    oh_full = float(gf.area_faces[ohm].sum())
    prot_full = float(gf.area_faces[ohm & pf].sum())
    s = stats(gf, already_geometry=True)
    s.update({
        "rotation": np.round(R[:3, :3], 6).tolist(),
        "matrix": _matrix(M),
        "overhangAreaMm2": _r(oh_full, 2),
        "protectedOverhangMm2": _r(prot_full, 2),
        "feasible": bool(prot_full < 1.0),
        "candidates": [{"rotation": np.round(uniq[i][:3, :3], 6).tolist(), "overhangAreaMm2": _r(oh[i], 2),
                        "protectedOverhangMm2": _r(prot[i], 2), "height": _r(height[i], 2),
                        "bedContactMm2": _r(contact[i], 2),
                        "score": _r(score[i], 2),
                        **({"fragility": _r(frag[i], 2)} if frag is not None else {})} for i in order[:8]],
    })
    if frag is not None:
        s["fragility"] = _r(frag[best], 2)
    return s


# ------------------------------------------------------------------ op: band


def band(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    z0 = num(args, "zFrom")
    z1 = num(args, "zTo")
    if z1 <= z0:
        raise ForgeError("'zTo' must be greater than 'zFrom'")
    g = geometry(load(src))
    lo, hi = g.bounds[:, 2]
    if z1 <= lo or z0 >= hi:
        raise ForgeError(f"band {z0}-{z1} mm does not overlap the model (z {lo:.2f}-{hi:.2f} mm)")
    method = "manifold3d"
    try:
        man = to_manifold(g)
        if z0 > lo:
            man = man.trim_by_plane([0.0, 0.0, 1.0], float(z0))
        if z1 < hi:
            man = man.trim_by_plane([0.0, 0.0, -1.0], -float(z1))
        if man.is_empty():
            raise ForgeError("band is empty")
        res = from_manifold(man)
    except ForgeError as e:
        if "band is empty" in str(e):
            raise
        method = "trimesh"
        res = g
        if z0 > lo:
            res = res.slice_plane([0, 0, z0], [0, 0, 1], cap=True)
        if res is not None and len(res.faces) and z1 < hi:
            res = res.slice_plane([0, 0, z1], [0, 0, -1], cap=True)
        if res is None or len(res.faces) == 0:
            raise ForgeError("band is empty")
    M = _seat(res)
    save(res, dst)
    s = stats(res)
    s["matrix"] = _matrix(M)
    s["method"] = method
    return s


# ------------------------------------------------------------------ op: calibrationModel


def _cube(x0, y0, z0, x1, y1, z1):
    import manifold3d as m3
    return m3.Manifold.cube([x1 - x0, y1 - y0, z1 - z0]).translate([x0, y0, z0])


def _union(parts):
    import manifold3d as m3
    return m3.Manifold.batch_boolean(list(parts), m3.OpType.Add) if len(parts) > 1 else parts[0]


def _notches(x_center, y_edge, count, inward, depth=1.2, width=0.5, pitch=1.0, z1=10.0):
    """Little cut-out slots in a plate edge (count = label). inward: +1 cuts toward +y, -1 toward -y."""
    out = []
    x0 = x_center - (count * pitch - (pitch - width)) / 2.0
    for k in range(count):
        xa = x0 + k * pitch
        ya, yb = (y_edge - 0.1, y_edge + depth) if inward > 0 else (y_edge - depth, y_edge + 0.1)
        out.append(_cube(xa, ya, -1, xa + width, yb, z1))
    return out


def _calib_overhang(nozzle):
    import manifold3d as m3
    angles = [20, 30, 40, 50, 60, 70]
    seg, gap, H, reach, z0 = 7.0, 1.0, 13.0, 4.0, 2.0
    length = len(angles) * seg + (len(angles) - 1) * gap
    parts = [_cube(0, -8, 0, length, 0, 1.2), _cube(0, -2.4, 0, length, 0, H)]
    for k, a in enumerate(angles):
        rise = reach * math.tan(math.radians(a))
        cs = m3.CrossSection([[[0.0, z0], [reach, z0 + rise], [reach, H], [0.0, H]]])
        wedge = cs.extrude(seg)  # (u=y, v=z, w=x)
        wedge = wedge.transform([[0, 0, 1, k * (seg + gap)], [1, 0, 0, 0], [0, 1, 0, 0]])
        parts.append(wedge)
    body = _union(parts)
    cuts = []
    for k in range(len(angles)):
        cuts += _notches(k * (seg + gap) + seg / 2, -8.0, k + 1, +1, depth=1.5)
    body = body - _union(cuts)
    desc = ("Overhang fin: six 7 mm wedges hanging off a vertical spine with undersides at 20, 30, 40, 50, 60 "
            "and 70 degrees from horizontal (left to right). The base plate has 1-6 notches in front of each "
            "wedge (1 notch = 20 deg ... 6 notches = 70 deg).")
    how = ("Print without supports. Look at the underside of each wedge: find the shallowest angle whose "
           "underside is still smooth (no drooping, curling or stringy loops). Report that angle as maxOverhangDeg "
           "(count the notches: angle = 10 x notches + 10).")
    return body, desc, how


def _calib_tolerance(nozzle):
    import manifold3d as m3
    clear = [0.1, 0.15, 0.2, 0.25, 0.3, 0.4]
    pin_d, pitch, plate_t, pin_h = 5.0, 9.0, 3.0, 5.0
    length = len(clear) * pitch + 3.0
    plate = _cube(0, -6, 0, length, 6, plate_t)
    holes, pins = [], []
    for k, c in enumerate(clear):
        x = 3.0 + pitch / 2 + k * pitch - 1.5
        holes.append(m3.Manifold.cylinder(plate_t + 2, pin_d / 2 + c, -1.0, 64).translate([x, 0, -1]))
        pins.append(m3.Manifold.cylinder(pin_h, pin_d / 2, -1.0, 64).translate([x, 0, 0]))
    body = plate - _union(holes)
    cuts = []
    for k in range(len(clear)):
        x = 3.0 + pitch / 2 + k * pitch - 1.5
        cuts += _notches(x, 6.0, k + 1, -1, depth=1.2)
    body = body - _union(cuts)
    body = _union([body] + pins)
    desc = ("Tolerance plate: six 5 mm pins printed inside holes with 0.10, 0.15, 0.20, 0.25, 0.30 and 0.40 mm "
            "clearance per side (left to right; 1-6 notches on the plate edge next to each hole).")
    how = ("After printing, push each pin out with a finger or a pen (no tools/hammering). Report the smallest "
           "clearance whose pin comes out freely as clearanceMm (notches: 1=0.10, 2=0.15, 3=0.20, 4=0.25, 5=0.30, "
           "6=0.40 mm).")
    return body, desc, how


def _calib_minfeature(nozzle):
    sizes = [0.4, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0]
    pitch, h = 5.0, 6.0
    length = len(sizes) * pitch + 2.0
    parts = [_cube(0, 0, 0, length, 16, 1.0)]
    for k, s in enumerate(sizes):
        x = 1.0 + pitch / 2 + k * pitch
        parts.append(_cube(x - s / 2, 3.0 - s / 2, 0, x + s / 2, 3.0 + s / 2, 1.0 + h))  # square pin
        parts.append(_cube(x - s / 2, 8.0, 0, x + s / 2, 14.0, 1.0 + h))  # wall
    body = _union(parts)
    body = body - _cube(-0.1, -0.1, -1, 1.5, 1.5, 3)  # corner notch marks the 0.4 mm end
    desc = ("Minimum feature plate: square pins (front row) and 6 mm long walls (back row) of 0.4, 0.6, 0.8, 1.0, "
            "1.2, 1.5 and 2.0 mm, smallest at the notched corner.")
    how = ("Count from the notched corner (0.4, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0 mm). Report the thinnest pin or "
           "wall that printed complete and straight to full height as minFeatureMm.")
    return body, desc, how


def _calib_bridge(nozzle):
    spans = [10, 20, 30, 40, 50]
    pw, depth, ph, deck, pitch = 3.0, 5.0, 5.0, 0.8, 8.0
    parts = []
    for k, sp in enumerate(spans):
        y0 = k * pitch
        x0 = -(sp / 2 + pw)
        x1 = sp / 2 + pw
        parts.append(_cube(x0, y0, 0, x1, y0 + depth, 0.6))  # thin floor strip ties the pillars together
        parts.append(_cube(x0, y0, 0, x0 + pw, y0 + depth, ph))
        parts.append(_cube(x1 - pw, y0, 0, x1, y0 + depth, ph))
        parts.append(_cube(x0, y0, ph, x1, y0 + depth, ph + deck))
    body = _union(parts)
    desc = "Bridge test: five bridges spanning 10, 20, 30, 40 and 50 mm between pillars (shortest at the front)."
    how = ("Print without supports. Look under each bridge: report the longest span whose deck is flat with no "
           "strands sagging more than ~1 mm as maxBridgeMm.")
    return body, desc, how


_CALIB = {"overhang": _calib_overhang, "tolerance": _calib_tolerance, "minFeature": _calib_minfeature,
          "bridge": _calib_bridge}


def calibration_model(args: dict) -> dict:
    kind = req(args, "kind", str)
    if kind not in _CALIB:
        raise ForgeError(f"'kind' must be one of {', '.join(_CALIB)}")
    dst = out_path(args, "out")
    nozzle = num(args, "nozzleMm", 0.4, 0.1, 2.0)
    if not common.have_manifold():
        raise ForgeError("manifold3d is required to build calibration models")
    body, desc, how = _CALIB[kind](nozzle)
    m = from_manifold(body)
    _seat(m)
    save(m, dst)
    s = stats(m)
    s.update({"description": desc, "howToRead": how, "kind": kind})
    return s


OPS = {
    "thickness": thickness,
    "thicken": thicken,
    "cleanup": cleanup,
    "stability": stability,
    "gcodeReport": gcode_report,
    "orient": orient,
    "band": band,
    "calibrationModel": calibration_model,
}
