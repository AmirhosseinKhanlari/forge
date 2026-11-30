"""Minimal-support painting: decide, face by face, where support is truly needed.

Faces that point down at less than `angleDeg` from horizontal (plus regions that start in mid-air)
get ENFORCE (1); faces inside protected spheres get BLOCK (2), unless they genuinely need support,
which is reported as a conflict. The mask is a Uint8 per face in the input file's face order
(trimesh process=False), the same order the slicer uses when it writes painted supports.
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy import sparse
from scipy.sparse.csgraph import connected_components

from .common import ForgeError


def _face_adjacency_graph(m: trimesh.Trimesh) -> sparse.csr_matrix:
    adj = m.face_adjacency
    n = len(m.faces)
    if len(adj) == 0:
        return sparse.csr_matrix((n, n))
    data = np.ones(len(adj) * 2)
    rows = np.concatenate([adj[:, 0], adj[:, 1]])
    cols = np.concatenate([adj[:, 1], adj[:, 0]])
    return sparse.csr_matrix((data, (rows, cols)), shape=(n, n))


def support_mask(args: dict) -> dict:
    path = args.get("path")
    out = args.get("out")
    if not path or not out:
        raise ForgeError("path and out are required")
    angle = float(args.get("angleDeg", 45.0))  # from horizontal; flatter downward faces need support
    min_area = float(args.get("minRegionMm2", 1.0))
    grow = int(args.get("growRings", 1))
    protect = args.get("protect") or []

    raw = trimesh.load(path, force="mesh", process=False)
    n_faces = len(raw.faces)
    # adjacency needs merged vertices; merging keeps face order
    m = raw.copy()
    m.merge_vertices()
    normals = m.face_normals
    centers = m.triangles_center
    areas = m.area_faces
    zmin = float(m.bounds[0][2])

    nz = normals[:, 2]
    tilt_from_horizontal = np.degrees(np.arccos(np.clip(np.abs(nz), 0, 1)))
    needed = (nz < -1e-6) & (tilt_from_horizontal < angle) & (centers[:, 2] > zmin + 0.3)

    G = _face_adjacency_graph(m)
    # drop specks: needed regions smaller than min_area (a slicer bridges or ignores them)
    if needed.any():
        sub = G[needed][:, needed]
        ncomp, lab = connected_components(sub, directed=False)
        reg_area = np.bincount(lab, weights=areas[needed], minlength=ncomp)
        idx = np.nonzero(needed)[0]
        needed[idx[reg_area[lab] < min_area]] = False
    # grow by a few rings so enforcers cover the edges of each overhang
    enforce = needed.copy()
    for _ in range(max(0, grow)):
        if not enforce.any():
            break
        neighbour = np.asarray(G[enforce].sum(axis=0)).ravel() > 0
        # only grow onto faces that really face down (never onto vertical walls: supports there leave marks)
        enforce |= neighbour & (nz < -0.15) & (centers[:, 2] > zmin + 0.3)

    block = np.zeros(n_faces, bool)
    for r in protect:
        p = np.asarray(r.get("point"), float)
        rad = float(r.get("radiusMm", 10))
        block |= np.linalg.norm(centers - p, axis=1) <= rad
    conflict = block & needed

    mask = np.zeros(n_faces, np.uint8)
    mask[enforce & ~block] = 1
    mask[block] = 2
    with open(out, "wb") as fh:
        fh.write(mask.tobytes())

    # regions for the report
    regions = []
    if enforce.any():
        sub = G[enforce][:, enforce]
        ncomp, lab = connected_components(sub, directed=False)
        idx = np.nonzero(enforce)[0]
        reg_area = np.bincount(lab, weights=areas[idx], minlength=ncomp)
        for k in np.argsort(-reg_area)[:12]:
            sel = idx[lab == k]
            c = centers[sel].mean(axis=0)
            regions.append({"at": [round(float(v), 2) for v in c], "areaMm2": round(float(reg_area[k]), 1)})

    return {
        "path": out,
        "faces": int(n_faces),
        "enforcedFaces": int((mask == 1).sum()),
        "blockedFaces": int((mask == 2).sum()),
        "enforcedAreaMm2": round(float(areas[mask == 1].sum()), 1),
        "neededAreaMm2": round(float(areas[needed].sum()), 1),
        "conflictAreaMm2": round(float(areas[conflict].sum()), 1),
        "regions": regions,
    }


OPS = {"supportMask": support_mask}
