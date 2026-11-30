"""Shared helpers: loading, saving, stats, manifold conversion and argument validation."""
from __future__ import annotations

import os
from typing import Any, Iterable

import numpy as np
import trimesh

try:  # optional heavy deps
    import manifold3d  # type: ignore
except Exception:  # pragma: no cover
    manifold3d = None

try:
    import pymeshlab  # type: ignore  # noqa: F401
    _HAVE_PYMESHLAB = True
except Exception:  # pragma: no cover
    _HAVE_PYMESHLAB = False


class ForgeError(Exception):
    """An error with a message meant for the user / agent."""


def have_manifold() -> bool:
    return manifold3d is not None


def have_pymeshlab() -> bool:
    return _HAVE_PYMESHLAB


MESH_EXTS = {"stl", "obj", "ply", "glb", "gltf", "3mf", "off"}
SAVE_EXTS = {"stl", "obj", "ply", "glb", "3mf", "off"}


# ------------------------------------------------------------------ arg validation

def req(args: dict, key: str, kind: type | tuple | None = None) -> Any:
    if key not in args or args[key] is None:
        raise ForgeError(f"missing required argument '{key}'")
    v = args[key]
    if kind is not None and not isinstance(v, kind):
        raise ForgeError(f"argument '{key}' has the wrong type ({type(v).__name__})")
    return v


def in_path(args: dict, key: str = "in") -> str:
    p = req(args, key, str)
    if not os.path.isabs(p):
        raise ForgeError(f"'{key}' must be an absolute path, got {p!r}")
    if not os.path.isfile(p):
        raise ForgeError(f"'{key}' file does not exist: {p}")
    return p


def out_path(args: dict, key: str = "out", exts: Iterable[str] = SAVE_EXTS) -> str:
    p = req(args, key, str)
    if not os.path.isabs(p):
        raise ForgeError(f"'{key}' must be an absolute path, got {p!r}")
    ext = ext_of(p)
    if ext not in set(exts):
        raise ForgeError(f"'{key}' has unsupported extension '.{ext}' (use one of: {', '.join(sorted(exts))})")
    os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
    return p


def out_dir(args: dict, key: str = "outDir") -> str:
    p = req(args, key, str)
    if not os.path.isabs(p):
        raise ForgeError(f"'{key}' must be an absolute path, got {p!r}")
    os.makedirs(p, exist_ok=True)
    return p


def num(args: dict, key: str, default: float | None = None, lo: float | None = None,
        hi: float | None = None) -> float:
    v = args.get(key, default)
    if v is None:
        raise ForgeError(f"missing required numeric argument '{key}'")
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise ForgeError(f"argument '{key}' must be a number, got {v!r}")
    if not np.isfinite(v):
        raise ForgeError(f"argument '{key}' must be finite")
    if lo is not None and v < lo:
        raise ForgeError(f"argument '{key}' must be >= {lo}, got {v}")
    if hi is not None and v > hi:
        raise ForgeError(f"argument '{key}' must be <= {hi}, got {v}")
    return v


def vec(v: Any, n: int = 3, name: str = "vector") -> np.ndarray:
    try:
        a = np.asarray(v, dtype=float).reshape(-1)
    except Exception:
        raise ForgeError(f"'{name}' must be a list of {n} numbers")
    if a.shape != (n,) or not np.all(np.isfinite(a)):
        raise ForgeError(f"'{name}' must be a list of {n} finite numbers, got {v!r}")
    return a


AXES = {"x": 0, "y": 1, "z": 2}


def axis_index(v: Any, name: str = "axis") -> int:
    if isinstance(v, str) and v.lower() in AXES:
        return AXES[v.lower()]
    raise ForgeError(f"'{name}' must be one of 'x', 'y', 'z', got {v!r}")


def ext_of(path: str) -> str:
    return os.path.splitext(path)[1].lower().lstrip(".")


# ------------------------------------------------------------------ load / save

def load(path: str) -> trimesh.Trimesh:
    """Load any mesh/scene file as a single Trimesh (scenes are concatenated). Keeps visuals."""
    if not os.path.isfile(path):
        raise ForgeError(f"file does not exist: {path}")
    ext = ext_of(path)
    if ext not in MESH_EXTS:
        raise ForgeError(f"unsupported mesh format '.{ext}' ({path})")
    try:
        m = trimesh.load(path, force="mesh", process=True)
    except Exception as e:
        raise ForgeError(f"could not read mesh {os.path.basename(path)}: {e}")
    if not isinstance(m, trimesh.Trimesh) or len(m.faces) == 0:
        raise ForgeError(f"{os.path.basename(path)} contains no triangles")
    return m


def load_raw(path: str) -> trimesh.Trimesh:
    """Load without any processing (for defect counting)."""
    try:
        m = trimesh.load(path, force="mesh", process=False)
    except Exception as e:
        raise ForgeError(f"could not read mesh {os.path.basename(path)}: {e}")
    if not isinstance(m, trimesh.Trimesh) or len(m.faces) == 0:
        raise ForgeError(f"{os.path.basename(path)} contains no triangles")
    return m


def geometry(m: trimesh.Trimesh) -> trimesh.Trimesh:
    """Geometry-only copy with vertices merged purely by position.

    Textured meshes duplicate vertices along UV seams, which makes them look open/multi-body;
    every topology-sensitive op works on this copy instead.
    """
    g = trimesh.Trimesh(vertices=np.asarray(m.vertices, dtype=np.float64).copy(),
                        faces=np.asarray(m.faces).copy(), process=False)
    g.merge_vertices(merge_tex=True, merge_norm=True)
    # Drop only faces that reuse a vertex. Zero-area slivers with three distinct vertices are part of
    # a closed surface; deleting them (nondegenerate_faces) opened holes in watertight models and
    # made every check report "not watertight".
    f = g.faces
    g.update_faces((f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 0] != f[:, 2]))
    g.remove_unreferenced_vertices()
    return g


def save(m: trimesh.Trimesh, path: str, keep_visuals: bool = False) -> str:
    """Save by extension. Visuals are only written for .glb and only when keep_visuals."""
    ext = ext_of(path)
    if ext not in SAVE_EXTS:
        raise ForgeError(f"cannot save to '.{ext}' (supported: {', '.join(sorted(SAVE_EXTS))})")
    if len(m.faces) == 0:
        raise ForgeError("refusing to save an empty mesh")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    if ext == "glb" and keep_visuals:
        out = m
    else:
        out = trimesh.Trimesh(vertices=m.vertices, faces=m.faces, process=False)
    tmp = path + ".tmp." + ext
    try:
        out.export(tmp, file_type=ext)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return path


# ------------------------------------------------------------------ stats

def _r(x: float, nd: int = 4) -> float:
    return float(round(float(x), nd))


def body_count(g: trimesh.Trimesh) -> int:
    if len(g.faces) == 0:
        return 0
    try:
        labels = trimesh.graph.connected_component_labels(g.face_adjacency, node_count=len(g.faces))
        return int(labels.max() + 1)
    except Exception:
        return int(g.body_count)


def stats(m: trimesh.Trimesh, already_geometry: bool = False) -> dict:
    g = m if already_geometry else geometry(m)
    b = g.bounds
    wt = bool(g.is_watertight)
    vol = abs(float(g.volume)) if wt else abs(float(g.volume))
    return {
        "faces": int(len(g.faces)),
        "vertices": int(len(g.vertices)),
        "bounds": [[_r(v) for v in b[0]], [_r(v) for v in b[1]]],
        "extents": [_r(v) for v in (b[1] - b[0])],
        "watertight": wt,
        "bodies": body_count(g),
        "volumeCm3": _r(vol / 1000.0),
        "areaCm2": _r(float(g.area) / 100.0),
    }


def info(path_or_mesh) -> dict:
    m = load(path_or_mesh) if isinstance(path_or_mesh, str) else path_or_mesh
    return stats(m)


# ------------------------------------------------------------------ manifold3d bridge

def to_manifold(m: trimesh.Trimesh, strict: bool = True):
    if manifold3d is None:
        raise ForgeError("manifold3d is not installed; this operation needs it")
    g = m if getattr(m, "_forge_geometry", False) else geometry(m)
    mesh = manifold3d.Mesh(vert_properties=np.ascontiguousarray(g.vertices, dtype=np.float32),
                           tri_verts=np.ascontiguousarray(g.faces, dtype=np.uint32))
    man = manifold3d.Manifold(mesh)
    status = man.status()
    ok = str(status).endswith("NoError")
    if strict and (not ok or man.is_empty()):
        raise ForgeError(
            f"mesh is not a closed 2-manifold ({status}); run 'repair' first")
    return man


def from_manifold(man) -> trimesh.Trimesh:
    mm = man.to_mesh()
    v = np.asarray(mm.vert_properties)[:, :3].astype(np.float64)
    f = np.asarray(mm.tri_verts).astype(np.int64)
    out = trimesh.Trimesh(vertices=v, faces=f, process=True)
    return out


def drop_and_center(m: trimesh.Trimesh) -> trimesh.Trimesh:
    b = m.bounds
    m.apply_translation([-(b[0, 0] + b[1, 0]) / 2.0, -(b[0, 1] + b[1, 1]) / 2.0, -b[0, 2]])
    return m


def rotation_between(a, b) -> np.ndarray:
    """4x4 rotation taking unit vector a onto unit vector b."""
    a = np.asarray(a, float) / np.linalg.norm(a)
    b = np.asarray(b, float) / np.linalg.norm(b)
    c = float(np.dot(a, b))
    if c > 1 - 1e-12:
        return np.eye(4)
    if c < -1 + 1e-12:
        # 180 deg about any axis perpendicular to a
        perp = np.cross(a, [1, 0, 0])
        if np.linalg.norm(perp) < 1e-6:
            perp = np.cross(a, [0, 1, 0])
        return trimesh.transformations.rotation_matrix(np.pi, perp / np.linalg.norm(perp))
    axis = np.cross(a, b)
    ang = np.arccos(np.clip(c, -1, 1))
    return trimesh.transformations.rotation_matrix(ang, axis / np.linalg.norm(axis))


def decimated(g: trimesh.Trimesh, target: int) -> trimesh.Trimesh:
    """Fast decimated working copy (geometry only) for analysis."""
    if len(g.faces) <= target:
        return g
    try:
        import fast_simplification
        v, f = fast_simplification.simplify(np.asarray(g.vertices, np.float32),
                                            np.asarray(g.faces, np.int32),
                                            target_reduction=1.0 - target / len(g.faces))
        d = trimesh.Trimesh(vertices=v.astype(np.float64), faces=f, process=True)
        if len(d.faces) > 0:
            return d
    except Exception:
        pass
    return g
