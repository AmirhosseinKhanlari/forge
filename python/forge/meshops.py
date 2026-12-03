"""Mesh editing ops: transform, layFlat, cut, symmetrize, repair, simplify, smooth, hollow,
boolean, primitive, splitBodies."""
from __future__ import annotations

import os

import numpy as np
import trimesh

from . import common
from .analysis import overhang_area
from .common import (ForgeError, axis_index, decimated, drop_and_center, ext_of, from_manifold, geometry,
                     in_path, load, num, out_dir, out_path, req, rotation_between, save, stats, to_manifold,
                     vec)

# ------------------------------------------------------------------ transform


def _apply_about_center(m: trimesh.Trimesh, mat: np.ndarray) -> np.ndarray:
    c = m.bounds.mean(axis=0)
    T = trimesh.transformations.translation_matrix(c)
    Ti = trimesh.transformations.translation_matrix(-c)
    full = T @ mat @ Ti
    m.apply_transform(full)
    return full


def _translate(m: trimesh.Trimesh, v) -> np.ndarray:
    m.apply_translation(v)
    return trimesh.transformations.translation_matrix(np.asarray(v, float))


def _seat(m: trimesh.Trimesh) -> np.ndarray:
    """drop_and_center that returns the 4x4 translation it applied."""
    b = m.bounds
    return _translate(m, [-(b[0, 0] + b[1, 0]) / 2.0, -(b[0, 1] + b[1, 1]) / 2.0, -b[0, 2]])


def matrix_list(M: np.ndarray) -> list:
    """Row-major 4x4 as nested lists (input -> output coordinates)."""
    return [[round(float(v), 9) + 0.0 for v in row] for row in np.asarray(M, float)]


def _scale_factor(m: trimesh.Trimesh, op: dict):
    ext = m.extents
    if "factor" in op:
        f = op["factor"]
        if isinstance(f, (list, tuple)):
            f = vec(f, 3, "factor")
            if np.any(f == 0):
                raise ForgeError("scale factor components must be non-zero")
            return f
        f = num(op, "factor", lo=1e-6)
        return np.array([f, f, f])
    if "toHeight" in op:
        h = num(op, "toHeight", lo=1e-6)
        if ext[2] <= 0:
            raise ForgeError("model has zero height")
        return np.full(3, h / ext[2])
    if "toLongest" in op:
        L = num(op, "toLongest", lo=1e-6)
        return np.full(3, L / max(ext))
    if "toSize" in op:
        size = vec(op["toSize"], 3, "toSize")
        uniform = op.get("uniform", True)
        valid = (size > 0) & (ext > 0)
        if not np.any(valid):
            raise ForgeError("toSize needs at least one positive dimension")
        ratios = np.where(valid, size / np.where(ext > 0, ext, 1), np.nan)
        if uniform:
            return np.full(3, np.nanmin(ratios))
        return np.where(valid, ratios, 1.0)
    raise ForgeError("scale op needs one of: factor, toHeight, toLongest, toSize")


def apply_ops(m: trimesh.Trimesh, ops: list, keep_position: bool = False,
              matrix_out: list | None = None) -> list[str]:
    """Apply transform ops in order. If matrix_out is a list, the composed 4x4 is appended to it."""
    applied = []
    acc = np.eye(4)
    if not isinstance(ops, list):
        raise ForgeError("'ops' must be a list of operation objects")
    for i, op in enumerate(ops):
        if not isinstance(op, dict) or "type" not in op:
            raise ForgeError(f"ops[{i}] must be an object with a 'type'")
        t = op["type"]
        if t == "scale":
            f = _scale_factor(m, op)
            S = np.diag([f[0], f[1], f[2], 1.0])
            acc = _apply_about_center(m, S) @ acc
            applied.append(f"scale {np.round(f, 5).tolist()}")
        elif t == "rotate":
            ax = axis_index(op.get("axis"), "axis")
            deg = num(op, "deg")
            R = trimesh.transformations.rotation_matrix(np.radians(deg), np.eye(3)[ax])
            acc = _apply_about_center(m, R) @ acc
            applied.append(f"rotate {op['axis']} {deg}")
        elif t == "translate":
            v = vec(op.get("vec"), 3, "vec")
            acc = _translate(m, v) @ acc
            applied.append(f"translate {v.tolist()}")
        elif t == "mirror":
            ax = axis_index(op.get("axis"), "axis")
            S = np.eye(4)
            S[ax, ax] = -1
            acc = _apply_about_center(m, S) @ acc  # trimesh flips winding for reflections
            applied.append(f"mirror {op['axis']}")
        elif t == "dropToBed":
            acc = _translate(m, [0, 0, -m.bounds[0, 2]]) @ acc
            applied.append("dropToBed")
        elif t == "center":
            b = m.bounds
            acc = _translate(m, [-(b[0, 0] + b[1, 0]) / 2, -(b[0, 1] + b[1, 1]) / 2, 0]) @ acc
            applied.append("center")
        elif t == "matrix":
            M = np.asarray(op.get("matrix"), float)
            if M.shape == (3, 3):
                M4 = np.eye(4)
                M4[:3, :3] = M
                M = M4
            if M.shape != (4, 4) or not np.all(np.isfinite(M)):
                raise ForgeError("matrix op needs a 3x3 or 4x4 matrix")
            m.apply_transform(M)
            acc = M @ acc
            applied.append("matrix")
        else:
            raise ForgeError(f"unknown transform type '{t}' (scale, rotate, translate, mirror, dropToBed, center, matrix)")
    if not keep_position:
        acc = _seat(m) @ acc
        applied.append("dropToBed+center")
    if matrix_out is not None:
        matrix_out.append(acc)
    return applied


def transform(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    m = load(src)
    pre = []
    M0 = np.eye(4)
    if args.get("zUpFromYUp"):
        # glTF convention is Y-up; Forge works Z-up. +90 deg about X maps +Y onto +Z.
        M0 = trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0])
        m.apply_transform(M0)
        pre.append("zUpFromYUp (+90 about X)")
    mats: list = []
    applied = pre + apply_ops(m, args.get("ops", []) or [], bool(args.get("keepPosition", False)), mats)
    save(m, dst, keep_visuals=True)
    s = stats(m)
    s["applied"] = applied
    s["matrix"] = matrix_list(mats[0] @ M0)
    return s


# ------------------------------------------------------------------ lay flat


def _rot3(M4) -> list:
    return np.round(np.asarray(M4)[:3, :3], 6).tolist()


def _support_score(work: trimesh.Trimesh, R: np.ndarray, angle: float = 45.0) -> dict:
    t = work.copy()
    t.apply_transform(R)
    zmin = t.bounds[0, 2]
    n = t.face_normals
    a = t.area_faces
    cz = t.triangles_center[:, 2] - zmin
    mask = (-n[:, 2] > np.sin(np.radians(angle))) & (cz >= 0.3)
    oh_area = float(a[mask].sum())
    support_vol = float((a[mask] * (-n[mask, 2]) * cz[mask]).sum())  # projected area x height
    height = float(t.extents[2])
    return {"overhangAreaMm2": round(oh_area, 2), "supportVolumeMm3": round(support_vol, 1),
            "height": round(height, 2), "score": round(support_vol + 0.01 * oh_area * height, 2)}


def _candidate_rotations(g: trimesh.Trimesh, n_stable: int = 18) -> list[tuple[str, np.ndarray]]:
    cands: list[tuple[str, np.ndarray]] = []
    try:
        hull = g.convex_hull
        tfs, probs = trimesh.poses.compute_stable_poses(hull, n_samples=1)
        for k, (tf, p) in enumerate(zip(tfs[:n_stable], probs[:n_stable])):
            R = np.eye(4)
            R[:3, :3] = tf[:3, :3]
            cands.append((f"stable#{k} p={p:.3f}", R))
    except Exception:
        pass
    for name, d in [("+Z down", [0, 0, 1]), ("-Z down", [0, 0, -1]), ("+X down", [1, 0, 0]),
                    ("-X down", [-1, 0, 0]), ("+Y down", [0, 1, 0]), ("-Y down", [0, -1, 0])]:
        cands.append((name, rotation_between(d, [0, 0, -1])))
    # de-duplicate by down-direction
    uniq, seen = [], []
    for name, R in cands:
        down = R[:3, :3].T @ np.array([0, 0, -1.0])
        if any(np.dot(down, s) > 0.999 for s in seen):
            continue
        seen.append(down)
        uniq.append((name, R))
    return uniq[:24]


def lay_flat(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    mode = args.get("mode", "stable")
    m = load(src)
    g = geometry(m)
    candidates = None
    if mode == "stable":
        hull = g.convex_hull
        tfs, probs = trimesh.poses.compute_stable_poses(hull, n_samples=1)
        if len(tfs) == 0:
            raise ForgeError("could not find a stable pose")
        R = np.eye(4)
        R[:3, :3] = tfs[0][:3, :3]
    elif mode == "largestFace":
        hull = g.convex_hull
        areas = hull.facets_area
        if len(areas) == 0:
            raise ForgeError("convex hull has no planar facets")
        k = int(np.argmax(areas))
        normal = hull.facets_normal[k]
        R = rotation_between(normal, [0, 0, -1])
    elif mode == "minSupport":
        angle = num(args, "overhangAngle", 45.0, 0, 89)
        work = decimated(g, 60_000)
        scored = []
        for name, Rc in _candidate_rotations(g):
            sc = _support_score(work, Rc, angle)
            scored.append({"name": name, "rotation": _rot3(Rc), **sc, "_R": Rc})
        scored.sort(key=lambda c: c["score"])
        R = scored[0]["_R"]
        candidates = [{k: v for k, v in c.items() if k != "_R"} for c in scored]
    else:
        raise ForgeError("mode must be 'stable', 'largestFace' or 'minSupport'")
    m.apply_transform(R)
    T = _seat(m)
    save(m, dst, keep_visuals=True)
    s = stats(m)
    s["rotation"] = _rot3(R)
    s["matrix"] = matrix_list(T @ R)
    if candidates is not None:
        s["candidates"] = candidates
    return s


# ------------------------------------------------------------------ cut


def _split_plane(g: trimesh.Trimesh, origin: np.ndarray, normal: np.ndarray, cap: bool):
    """Return (positive side, negative side) meshes and the method used."""
    if common.have_manifold() and cap:
        try:
            man = to_manifold(g)
            off = float(np.dot(origin, normal))
            pos, neg = man.split_by_plane(normal.tolist(), off)
            P = from_manifold(pos) if not pos.is_empty() else None
            N = from_manifold(neg) if not neg.is_empty() else None
            return P, N, "manifold3d"
        except ForgeError:
            pass
    P = g.slice_plane(origin, normal, cap=cap)
    N = g.slice_plane(origin, -normal, cap=cap)
    P = P if P is not None and len(P.faces) else None
    N = N if N is not None and len(N.faces) else None
    return P, N, "trimesh"


def cut(args: dict) -> dict:
    src = in_path(args, "in")
    od = out_dir(args, "outDir")
    origin = vec(args.get("origin"), 3, "origin")
    normal = vec(args.get("normal"), 3, "normal")
    if np.linalg.norm(normal) < 1e-9:
        raise ForgeError("normal must be non-zero")
    normal = normal / np.linalg.norm(normal)
    cap = bool(args.get("cap", True))
    lay = bool(args.get("layFlat", True))
    fmt = str(args.get("format", "stl")).lower()
    if fmt not in common.SAVE_EXTS:
        raise ForgeError(f"unsupported format '{fmt}'")
    stem = args.get("name") or os.path.splitext(os.path.basename(src))[0]

    g = geometry(load(src))
    P, N, method = _split_plane(g, origin, normal, cap)
    if P is None or N is None:
        raise ForgeError("the cutting plane does not intersect the model")
    parts = []
    for label, part, face_out in (("a", P, -normal), ("b", N, normal)):
        if lay:
            part.apply_transform(rotation_between(face_out, [0, 0, -1]))
            drop_and_center(part)
        p = os.path.join(od, f"{stem}_part_{label}.{fmt}")
        save(part, p)
        parts.append({"path": p, "stats": stats(part, already_geometry=False)})
    return {"parts": parts, "method": method}


# ------------------------------------------------------------------ symmetrize


def symmetrize(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    ax = axis_index(args.get("axis", "x"))
    keep = args.get("keep", "positive")
    if keep not in ("positive", "negative"):
        raise ForgeError("keep must be 'positive' or 'negative'")
    g = geometry(load(src))
    c = float(args["at"]) if args.get("at") is not None else float(g.bounds.mean(axis=0)[ax])
    n = np.zeros(3)
    n[ax] = 1.0 if keep == "positive" else -1.0
    method = "manifold3d"
    try:
        man = to_manifold(g)
        half = man.trim_by_plane(n.tolist(), float(c * n[ax]))
        if half.is_empty():
            raise ForgeError("nothing left on the kept side of the plane")
        mir = np.zeros(3)
        mir[ax] = 1.0
        other = half.translate([-c if i == ax else 0 for i in range(3)]).mirror(mir.tolist()) \
            .translate([c if i == ax else 0 for i in range(3)])
        from .create import _clean_mesh

        res = _clean_mesh(half + other) or from_manifold(half + other)
    except ForgeError as e:
        if "nothing left" in str(e):
            raise
        method = "trimesh (mesh was not manifold; halves concatenated, not unioned)"
        o = np.zeros(3)
        o[ax] = c
        half = g.slice_plane(o, n, cap=True)
        if half is None or len(half.faces) == 0:
            raise ForgeError("nothing left on the kept side of the plane")
        other = half.copy()
        S = np.eye(4)
        S[ax, ax] = -1
        S[ax, 3] = 2 * c
        other.apply_transform(S)
        res = trimesh.util.concatenate([half, other])
        res.merge_vertices()
    save(res, dst)
    s = stats(res)
    s["method"] = method
    s["plane"] = {"axis": "xyz"[ax], "at": round(c, 4)}
    return s


# ------------------------------------------------------------------ repair


def _counts(g: trimesh.Trimesh) -> dict:
    edges = g.edges_sorted
    _, counts = np.unique(edges, axis=0, return_counts=True)
    boundary = edges[trimesh.grouping.group_rows(edges, require_count=1)]
    holes = len(trimesh.graph.connected_components(boundary, min_len=1)) if len(boundary) else 0
    return {"faces": int(len(g.faces)), "vertices": int(len(g.vertices)), "watertight": bool(g.is_watertight),
            "bodies": common.body_count(g), "holes": int(holes), "nonManifoldEdges": int((counts > 2).sum()),
            "volumeCm3": round(abs(float(g.volume)) / 1000, 4)}


def _pymeshlab_repair(g: trimesh.Trimesh, steps: list[str]) -> trimesh.Trimesh:
    import pymeshlab
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(vertex_matrix=g.vertices, face_matrix=g.faces.astype(np.int32)))
    for name, kw in [("meshing_remove_duplicate_vertices", {}), ("meshing_remove_duplicate_faces", {}),
                     ("meshing_remove_null_faces", {}), ("meshing_repair_non_manifold_edges", {}),
                     ("meshing_repair_non_manifold_vertices", {}),
                     ("meshing_close_holes", {"maxholesize": 1000}),
                     ("meshing_re_orient_faces_coherently", {}),
                     ("meshing_remove_unreferenced_vertices", {})]:
        try:
            getattr(ms, name)(**kw)
            steps.append(f"pymeshlab {name}")
        except Exception as e:  # filter missing or failed
            steps.append(f"pymeshlab {name} skipped ({str(e)[:80]})")
    cm = ms.current_mesh()
    return trimesh.Trimesh(vertices=cm.vertex_matrix(), faces=cm.face_matrix(), process=True)


def _fan_fill_loops(g: trimesh.Trimesh, max_edges: int = 4000) -> int:
    """Close simple boundary loops (holes of any size up to max_edges edges) with a fan around their centroid.

    trimesh.repair.fill_holes only closes triangles and quads; photo scans and AI meshes often have larger
    holes. Each open directed edge (a, b) gets the face (b, a, centre), which matches the neighbour's winding.
    Loops that touch themselves (a boundary vertex used twice) are skipped. Edits g in place; returns loops closed.
    """
    f = g.faces
    directed = np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]])
    key = np.sort(directed, axis=1)
    _, inv, cnt = np.unique(key, axis=0, return_inverse=True, return_counts=True)
    open_e = directed[cnt[inv.reshape(-1)] == 1]
    if not len(open_e):
        return 0
    nxt: dict[int, int] = {}
    bad: set[int] = set()
    for a, b in open_e.tolist():
        if a in nxt:
            bad.add(a)
        nxt[a] = b
    seen: set[int] = set()
    verts = [g.vertices]
    faces = [f]
    nv = len(g.vertices)
    closed = 0
    for start in list(nxt):
        if start in seen or start in bad:
            continue
        loop = [start]
        cur = nxt[start]
        ok = True
        while cur != start:
            if cur in seen or cur in bad or cur not in nxt or len(loop) > max_edges:
                ok = False
                break
            loop.append(cur)
            cur = nxt[cur]
        seen.update(loop)
        if not ok or len(loop) < 3:
            continue
        c = g.vertices[loop].mean(axis=0)
        verts.append(c[None])
        ring = np.array(loop)
        faces.append(np.column_stack([np.roll(ring, -1), ring, np.full(len(ring), nv)]))
        nv += 1
        closed += 1
    if closed:
        g.vertices = np.vstack(verts)
        g.faces = np.vstack(faces)
    return closed


def repair_mesh(g: trimesh.Trimesh, keep_largest: bool = False, use_pymeshlab: bool = True,
                steps: list[str] | None = None) -> trimesh.Trimesh:
    steps = steps if steps is not None else []
    g = g.copy()
    g.merge_vertices(merge_tex=True, merge_norm=True)
    steps.append("merge vertices")
    n0 = len(g.faces)
    g.update_faces(g.nondegenerate_faces())
    g.update_faces(g.unique_faces())
    g.remove_unreferenced_vertices()
    steps.append(f"removed {n0 - len(g.faces)} degenerate/duplicate faces")
    if keep_largest:
        parts = g.split(only_watertight=False)
        if len(parts) > 1:
            parts = sorted(parts, key=lambda p: (abs(p.volume) if p.is_watertight else 0, p.area), reverse=True)
            g = parts[0]
            steps.append(f"kept largest of {len(parts)} bodies")
    trimesh.repair.fix_normals(g, multibody=True)
    steps.append("fixed winding/normals")
    if not g.is_watertight:
        trimesh.repair.fill_holes(g)
        steps.append("trimesh fill holes")
    if not g.is_watertight:
        n = _fan_fill_loops(g)
        if n:
            steps.append(f"closed {n} hole{'s' if n > 1 else ''} with fan patches")
    if not g.is_watertight and use_pymeshlab and common.have_pymeshlab():
        try:
            g = _pymeshlab_repair(g, steps)
            trimesh.repair.fix_normals(g, multibody=True)
        except Exception as e:
            steps.append(f"pymeshlab repair failed: {str(e)[:120]}")
    if g.is_watertight and g.volume < 0:
        g.invert()
        steps.append("inverted inside-out mesh")
    return g


def repair(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    from .analysis import defect_counts
    before_raw = defect_counts(src)
    g0 = geometry(load(src))
    before = _counts(g0)
    before.update({"degenerateFaces": before_raw["degenerateFaces"], "duplicateFaces": before_raw["duplicateFaces"]})
    steps: list[str] = []
    g = repair_mesh(g0, bool(args.get("keepLargest", False)), bool(args.get("pymeshlab", True)), steps)
    save(g, dst)
    after = _counts(g)
    after.update({"degenerateFaces": 0, "duplicateFaces": 0})
    return {"stats": stats(g), "report": {"before": before, "after": after, "steps": steps,
                                          "pymeshlab": common.have_pymeshlab()}}


# ------------------------------------------------------------------ simplify / smooth


def simplify(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    target = int(num(args, "targetFaces", lo=4))
    method = args.get("method", "fast")
    g = geometry(load(src))
    if target >= len(g.faces):
        res, used = g, "none (already below target)"
    elif method == "pymeshlab" and common.have_pymeshlab():
        import pymeshlab
        ms = pymeshlab.MeshSet()
        ms.add_mesh(pymeshlab.Mesh(vertex_matrix=g.vertices, face_matrix=g.faces.astype(np.int32)))
        ms.meshing_decimation_quadric_edge_collapse(targetfacenum=target, preservetopology=True,
                                                    preserveboundary=True, preservenormal=True)
        cm = ms.current_mesh()
        res, used = trimesh.Trimesh(cm.vertex_matrix(), cm.face_matrix(), process=True), "pymeshlab quadric"
    else:
        import fast_simplification
        v, f = fast_simplification.simplify(np.asarray(g.vertices, np.float32), np.asarray(g.faces, np.int32),
                                            target_reduction=1.0 - target / len(g.faces))
        res, used = trimesh.Trimesh(v.astype(np.float64), f, process=True), "fast_simplification"
    save(res, dst)
    s = stats(res)
    s["method"] = used
    return s


def smooth(args: dict) -> dict:
    src = in_path(args, "in")
    dst = out_path(args, "out")
    it = int(num(args, "iterations", 10, 1, 500))
    method = args.get("method", "taubin")
    g = geometry(load(src))
    if method == "taubin":
        trimesh.smoothing.filter_taubin(g, lamb=float(args.get("lamb", 0.5)), nu=float(args.get("nu", 0.53)),
                                        iterations=it)
    elif method == "laplacian":
        trimesh.smoothing.filter_laplacian(g, lamb=float(args.get("lamb", 0.5)), iterations=it,
                                           volume_constraint=True)
    elif method == "humphrey":
        trimesh.smoothing.filter_humphrey(g, alpha=float(args.get("alpha", 0.1)),
                                          beta=float(args.get("beta", 0.5)), iterations=it)
    else:
        raise ForgeError("method must be 'taubin', 'laplacian' or 'humphrey'")
    save(g, dst)
    return stats(g)


# ------------------------------------------------------------------ hollow


def hollow(args: dict) -> dict:
    from scipy import ndimage
    from skimage import measure

    src = in_path(args, "in")
    dst = out_path(args, "out")
    wall = num(args, "wallMm", 2.0, 0.4, 50)
    drain = num(args, "drainHoleMm", 0.0, 0.0, 50)
    max_vox = int(num(args, "maxVoxels", 24e6, 1e5, 2e8))
    g = geometry(load(src))
    if not g.is_watertight:
        g = repair_mesh(g)
        if not g.is_watertight:
            raise ForgeError("hollow needs a watertight mesh and repair could not close it")
    ext = g.extents
    pitch = num(args, "voxelMm", 0.4, 0.05, 10)
    pitch = max(pitch, float((np.prod(ext + 4 * wall) / max_vox) ** (1 / 3)))
    notes = []
    if pitch > wall / 2:
        notes.append(f"voxel size {pitch:.2f} mm is coarse relative to the {wall} mm wall")

    vg = g.voxelized(pitch).fill()
    occ = vg.matrix
    occ = np.pad(occ, 2)
    origin = vg.transform[:3, 3] - 2 * pitch  # centre of voxel [0,0,0] after padding
    dist = ndimage.distance_transform_edt(occ).astype(np.float32) * pitch
    if dist.max() <= wall + pitch:
        raise ForgeError(f"model is too thin to hollow with a {wall} mm wall (max thickness ~{2 * dist.max():.1f} mm)")
    dist = ndimage.gaussian_filter(dist, 0.6)
    verts, faces, _, _ = measure.marching_cubes(dist, level=wall, spacing=(pitch, pitch, pitch))
    inner = trimesh.Trimesh(verts + origin, faces, process=True)
    if inner.volume < 0:
        inner.invert()
    # drop tiny trapped cavities (thin limbs etc.); keep cavities >= max(500 mm^3, 5% of the largest)
    min_cavity = float(num(args, "minCavityMm3", 500.0, 0.0))
    comps = [c for c in inner.split(only_watertight=False) if len(c.faces) > 0]
    if len(comps) > 1:
        vols = [abs(float(c.volume)) for c in comps]
        keep_v = max(min_cavity, 0.05 * max(vols))
        kept = [c for c, v in zip(comps, vols) if v >= keep_v]
        if len(kept) < len(comps):
            notes.append(f"ignored {len(comps) - len(kept)} small cavity(ies) (left solid)")
        inner = trimesh.util.concatenate(kept) if kept else comps[int(np.argmax(vols))]
    cavities = len(inner.split(only_watertight=False)) if len(inner.faces) else 0
    if cavities > 1 and drain > 0:
        notes.append(f"{cavities} separate cavities; only the lowest gets a drain hole")
    inner_full = inner
    inner = decimated(inner, max(20_000, len(g.faces)))
    method = "manifold3d"
    try:
        outer_m = to_manifold(g)
        inner_m = to_manifold(inner)
        shell_m = outer_m - inner_m
        if drain > 0:
            # lowest cavity vertex whose point slightly above is really inside the cavity
            vs = inner_full.vertices[np.argsort(inner_full.vertices[:, 2])[:400]]
            probe = vs + [0, 0, max(0.6, drain / 4)]
            ijk = np.clip(np.round((probe - origin) / pitch).astype(int), 0, np.array(dist.shape) - 1)
            inside = dist[ijk[:, 0], ijk[:, 1], ijk[:, 2]] > wall  # inside the cavity per the distance field
            k = int(np.argmax(inside)) if inside.any() else 0
            cx, cy, zlow = vs[k]
            z0 = g.bounds[0, 2] - 1.0
            h = (zlow + drain / 2 + 1.0) - z0
            import manifold3d
            from .create import _clean_mesh

            def _pinches(t: trimesh.Trimesh) -> int:
                # edges shared by more than two faces: where the hole just grazes the cavity wall
                _, cnt = np.unique(t.edges_sorted, axis=0, return_counts=True)
                return int((cnt > 2).sum())

            best = None
            for dx, dy in ((0.0, 0.0), (0.13, 0.07), (-0.11, 0.17), (0.21, -0.09), (-0.19, -0.15)):
                cyl = manifold3d.Manifold.cylinder(h, drain / 2, drain / 2, 48).translate([cx + dx, cy + dy, z0])
                cand = _clean_mesh(shell_m - cyl) or from_manifold(shell_m - cyl)
                f32 = trimesh.Trimesh(vertices=cand.vertices.astype(np.float32).astype(np.float64), faces=cand.faces, process=False)
                score = _pinches(f32) + (0 if f32.is_watertight else 1000)
                if best is None or score < best[0]:
                    best = (score, cand, dx, dy)
                if score == 0:
                    break
            res = best[1]
            notes.append(f"drain hole {drain} mm at ({cx + best[2]:.1f}, {cy + best[3]:.1f})")
        else:
            # boolean slivers open up as holes in a float32 STL; clean them so the mesh stays watertight
            from .create import _clean_mesh

            res = _clean_mesh(shell_m) or from_manifold(shell_m)
    except ForgeError:
        method = "concatenate (inner surface inverted)"
        inv = inner.copy()
        inv.invert()
        res = trimesh.util.concatenate([g, inv])
        if drain > 0:
            notes.append("drain hole skipped (needs manifold3d and a manifold mesh)")
    save(res, dst)
    s = stats(res)
    vin = abs(float(inner.volume))
    s.update({"wallMm": wall, "voxelMm": round(pitch, 3), "innerVolumeCm3": round(vin / 1000, 3),
              "savedPct": round(100 * vin / abs(g.volume), 1) if g.volume else 0.0,
              "cavities": cavities, "method": method, "notes": notes})
    return s


# ------------------------------------------------------------------ boolean / primitive / split


def boolean(args: dict) -> dict:
    a = in_path(args, "a")
    b = in_path(args, "b")
    dst = out_path(args, "out")
    op = args.get("op", "union")
    try:
        A = to_manifold(geometry(load(a)))
    except ForgeError as e:
        raise ForgeError(f"mesh 'a': {e}")
    try:
        B = to_manifold(geometry(load(b)))
    except ForgeError as e:
        raise ForgeError(f"mesh 'b': {e}")
    if op == "union":
        R = A + B
    elif op == "difference":
        R = A - B
    elif op == "intersection":
        R = A ^ B
    else:
        raise ForgeError("op must be 'union', 'difference' or 'intersection'")
    if R.is_empty():
        raise ForgeError(f"{op} result is empty")
    from .create import _clean_mesh

    res = _clean_mesh(R) or from_manifold(R)
    save(res, dst)
    return stats(res)


def make_primitive(shape: str, size, at) -> trimesh.Trimesh:
    size = np.atleast_1d(np.asarray(size, float))
    if not np.all(np.isfinite(size)) or np.any(size <= 0):
        raise ForgeError("size values must be positive numbers")
    at = vec(at, 3, "at")
    if shape == "box":
        if size.size == 1:
            size = np.repeat(size, 3)
        if size.size != 3:
            raise ForgeError("box size is [x, y, z]")
        m = trimesh.creation.box(extents=size)
    elif shape == "cylinder":
        if size.size != 2:
            raise ForgeError("cylinder size is [diameter, height]")
        m = trimesh.creation.cylinder(radius=size[0] / 2, height=size[1], sections=64)
    elif shape == "sphere":
        m = trimesh.creation.icosphere(subdivisions=4, radius=size[0] / 2)
    elif shape == "cone":
        if size.size not in (2, 3):
            raise ForgeError("cone size is [bottomDiameter, height] or [bottomDiameter, height, topDiameter]")
        top = size[2] / 2 if size.size == 3 else 0.0
        if top > 0:
            import manifold3d
            m = from_manifold(manifold3d.Manifold.cylinder(size[1], size[0] / 2, top, 64, True))
        else:
            m = trimesh.creation.cone(radius=size[0] / 2, height=size[1], sections=64)
            m.apply_translation([0, 0, -size[1] / 2])
    else:
        raise ForgeError("shape must be 'box', 'cylinder', 'sphere' or 'cone'")
    m.apply_translation(at - m.bounds.mean(axis=0))
    return m


def primitive(args: dict) -> dict:
    dst = out_path(args, "out")
    shape = req(args, "shape", str)
    m = make_primitive(shape, req(args, "size"), args.get("at", [0, 0, 0]))
    save(m, dst)
    return stats(m)


def split_bodies(args: dict) -> dict:
    src = in_path(args, "in")
    od = out_dir(args, "outDir")
    fmt = str(args.get("format", "stl")).lower()
    max_parts = int(num(args, "maxParts", 100, 1, 1000))
    min_faces = int(num(args, "minFaces", 1, 1))
    stem = os.path.splitext(os.path.basename(src))[0]
    g = geometry(load(src))
    parts = [p for p in g.split(only_watertight=False) if len(p.faces) >= min_faces]
    parts.sort(key=lambda p: (abs(p.volume) if p.is_watertight else 0, p.area), reverse=True)
    out = []
    for i, p in enumerate(parts[:max_parts]):
        path = os.path.join(od, f"{stem}_body{i + 1:02d}.{fmt}")
        save(p, path)
        out.append({"path": path, "stats": stats(p, already_geometry=True)})
    return {"parts": out, "total": len(parts), "truncated": len(parts) > max_parts}


__all__ = ["transform", "lay_flat", "cut", "symmetrize", "repair", "simplify", "smooth", "hollow", "boolean",
           "primitive", "split_bodies", "apply_ops", "repair_mesh", "make_primitive", "ext_of", "overhang_area"]
