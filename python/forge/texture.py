"""Surface texture applicator: displaces a mesh's surface with a tileable pattern so it prints as real geometry.

Op (see OPS at the bottom):
  texture - knurl | hex | voronoi | woven | wood | bricks | stripes | noise | image

Pipeline: load -> merge vertices -> conforming edge-split refinement (only long edges are split, so the mesh stays a
closed 2-manifold with no T-junctions) -> smooth vertex normals -> per-vertex pattern value in [0, 1]
(2D patterns via triplanar or cylindrical projection, voronoi / noise / wood evaluated in 3D) -> region weight
field feathered over about one period -> displacement along the normal by weight * depth * value.
Units mm, Z up. The model is not moved; with skipBottom the bed contact stays flat and min z is unchanged.
"""
from __future__ import annotations

import math

import numpy as np
import trimesh

from .common import ForgeError, geometry, in_path, load, num, out_path, save, stats, vec

PATTERNS = ("knurl", "hex", "voronoi", "woven", "wood", "bricks", "stripes", "noise", "image")
PLANAR = {"knurl", "hex", "woven", "bricks", "stripes", "image"}
# samples per pattern period (target edge = scale / k), capped to [EDGE_MIN, EDGE_MAX]
DETAIL = {"knurl": 10, "hex": 12, "voronoi": 10, "woven": 12, "wood": 8, "bricks": 12, "stripes": 8,
          "noise": 6, "image": 14}
EDGE_MIN, EDGE_MAX = 0.12, 1.0
FACE_AREA_K = 0.3  # empirical (manifold3d refine_to_length): faces ~= area / (K * edge^2)


# ================================================================== small helpers

def _smoothstep(x):
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3.0 - 2.0 * x)


def _frac(x):
    return x - np.floor(x)


def _unit(v):
    n = np.linalg.norm(v, axis=1, keepdims=True)
    return v / np.maximum(n, 1e-12)


# ================================================================== refinement

def _edges(F: np.ndarray, nV: int):
    """-> (unique edges (m, 2), face->edge ids (n, 3)); local edge k of a face is (f[k], f[k+1])."""
    e = np.stack([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]], axis=1).reshape(-1, 2)
    e.sort(axis=1)
    key = e[:, 0].astype(np.int64) * nV + e[:, 1]
    uk, inv = np.unique(key, return_inverse=True)
    eu = np.stack([uk // nV, uk % nV], axis=1)
    return eu, inv.reshape(-1, 3)


def _rot(a: np.ndarray, r: np.ndarray):
    idx = (r[:, None] + np.arange(3)[None, :]) % 3
    return np.take_along_axis(a, idx, axis=1)


def _refine_leb(V: np.ndarray, F: np.ndarray, L: float, max_faces: int, max_iter: int = 80):
    """Fallback refinement for meshes manifold3d rejects (open / non-manifold): conforming longest-edge
    bisection, splitting every edge longer than L at its midpoint until none is left. Every face with a split
    edge also splits its own longest edge (closure). Over-refines CAD needles, but never adds T-junctions.
    -> (V, F, ok). ok=False if the next pass would exceed max_faces (the last valid mesh is returned)."""
    for _ in range(max_iter):
        nV = len(V)
        eu, fe = _edges(F, nV)
        lens = np.linalg.norm(V[eu[:, 0]] - V[eu[:, 1]], axis=1)
        mark = lens > L
        if not mark.any():
            return V, F, True
        loc = np.argmax(lens[fe], axis=1)  # local index of each face's longest edge
        longest = fe[np.arange(len(F)), loc]
        for _ in range(200):  # closure
            need = mark[fe].any(axis=1) & ~mark[longest]
            if not need.any():
                break
            mark[longest[need]] = True
        m = mark[fe]
        cnt = m.sum(axis=1)
        if len(F) + int(cnt.sum()) > max_faces:
            return V, F, False
        mid = np.full(len(eu), -1, np.int64)
        mid[mark] = nV + np.arange(int(mark.sum()))
        V = np.vstack([V, 0.5 * (V[eu[mark, 0]] + V[eu[mark, 1]])])
        out = [F[cnt == 0]]
        s = cnt > 0
        f, e, mm = _rot(F[s], loc[s]), _rot(fe[s], loc[s]), _rot(m[s], loc[s])  # longest edge -> e0 (a, b)
        a, b, c = f[:, 0], f[:, 1], f[:, 2]
        mab = mid[e[:, 0]]
        m1, m2 = mm[:, 1], mm[:, 2]
        mbc, mca = mid[e[:, 1]], mid[e[:, 2]]
        # half (a, mab, c): split further at mca if edge c-a is marked
        t = ~m2
        out.append(np.stack([a[t], mab[t], c[t]], 1))
        t = m2
        out += [np.stack([a[t], mab[t], mca[t]], 1), np.stack([mab[t], c[t], mca[t]], 1)]
        # half (mab, b, c): split further at mbc if edge b-c is marked
        t = ~m1
        out.append(np.stack([mab[t], b[t], c[t]], 1))
        t = m1
        out += [np.stack([mab[t], b[t], mbc[t]], 1), np.stack([mab[t], mbc[t], c[t]], 1)]
        F = np.vstack(out)
    return V, F, True


def _refine(V: np.ndarray, F: np.ndarray, L: float, max_faces: int):
    """Split edges into pieces of about L (interior points keep the triangles well shaped).
    -> (V, F, ok, method). Uses manifold3d's refine_to_length when the mesh is a valid manifold."""
    try:
        import manifold3d as mf
        man = mf.Manifold(mf.Mesh(vert_properties=np.ascontiguousarray(V, np.float32),
                                  tri_verts=np.ascontiguousarray(F, np.uint32)))
        if str(man.status()).endswith("NoError") and not man.is_empty():
            mm = man.refine_to_length(float(L)).to_mesh()
            F2 = np.asarray(mm.tri_verts).astype(np.int64)
            if len(F2) > max_faces:
                return V, F, False, "manifold"
            return np.asarray(mm.vert_properties)[:, :3].astype(np.float64), F2, True, "manifold"
    except Exception:
        pass
    V2, F2, ok = _refine_leb(V, F, L, max_faces)
    return V2, F2, ok, "bisect"


def _estimate_faces(V: np.ndarray, F: np.ndarray, L: float) -> int:
    tri = V[F]
    area = 0.5 * np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
    return int(np.maximum(1.0, area / (FACE_AREA_K * L * L)).sum())


# ================================================================== normals

def _normals(V: np.ndarray, F: np.ndarray, eu: np.ndarray, smooth_iters: int = 2):
    """-> (unit face normals, angle-weighted vertex normals, smoothed vertex normals, face areas)."""
    tri = V[F]
    cr = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = 0.5 * np.linalg.norm(cr, axis=1)
    fn = _unit(cr)
    vn = np.zeros_like(V)
    for k in range(3):
        p, q, r = tri[:, k], tri[:, (k + 1) % 3], tri[:, (k + 2) % 3]
        e1, e2 = _unit(q - p), _unit(r - p)
        ang = np.arccos(np.clip(np.einsum("ij,ij->i", e1, e2), -1.0, 1.0))
        for c in range(3):
            vn[:, c] += np.bincount(F[:, k], weights=fn[:, c] * ang, minlength=len(V))
    vn = _unit(vn)
    from scipy.sparse import coo_matrix
    n = len(V)
    A = coo_matrix((np.ones(2 * len(eu)), (np.r_[eu[:, 0], eu[:, 1]], np.r_[eu[:, 1], eu[:, 0]])),
                   shape=(n, n)).tocsr()
    sn = vn.copy()
    for _ in range(smooth_iters):
        sn = _unit(sn + A @ sn)
    # never let smoothing turn a normal more than ~60 deg away from the true one
    bad = np.einsum("ij,ij->i", sn, vn) < 0.5
    sn[bad] = vn[bad]
    return fn, vn, sn, area


# ================================================================== 2D patterns (period 1 in u)

def _p_knurl(u, v):
    a, b = u + v, u - v
    g = lambda x: 1.0 - np.abs(2.0 * _frac(x) - 1.0)  # 0 on the groove lines, 1 halfway
    return np.minimum(g(a), g(b))


def _p_hex(u, v):
    s3 = math.sqrt(3.0)
    ax, ay = u - np.round(u), v - np.round(v / s3) * s3
    bu, bv = u - 0.5, v - s3 / 2.0
    bx, by = bu - np.round(bu), bv - np.round(bv / s3) * s3
    use_a = ax * ax + ay * ay <= bx * bx + by * by
    dx, dy = np.where(use_a, ax, bx), np.where(use_a, ay, by)
    hd = np.maximum(np.abs(dx), np.maximum(np.abs(0.5 * dx + s3 / 2 * dy), np.abs(-0.5 * dx + s3 / 2 * dy)))
    return _smoothstep((hd - 0.33) / 0.15)  # walls along the cell borders (hd = 0.5)


def _p_woven(u, v):
    cu, cv = u * 2.0, v * 2.0  # 2 x 2 cells per period
    i, j = np.floor(cu), np.floor(cv)
    fu, fv = cu - i, cv - j
    horiz = (i + j) % 2 == 0
    across = np.where(horiz, fv, fu)
    along = np.where(horiz, fu, fv)
    strand = np.sqrt(np.sin(np.pi * _frac(across * 2.0)))  # 2 rounded strands per cell
    dip = 0.55 + 0.45 * np.sin(np.pi * along)  # strands dive under at the cell ends
    return strand * dip


def _p_bricks(u, v):
    h = 0.4  # brick height (length = 1)
    row = np.floor(v / h)
    uu = u + 0.5 * (row % 2)
    fu, fv = _frac(uu), v / h - row
    d = np.minimum(np.minimum(fu, 1.0 - fu), np.minimum(fv, 1.0 - fv) * h)
    return _smoothstep((d - 0.035) / 0.06)


def _p_stripes(u, v):
    return 0.5 - 0.5 * np.cos(2.0 * np.pi * u)


class _Image:
    def __init__(self, path: str):
        from .create import _load_image  # lazy: create pulls in heavier modules
        lum, _ = _load_image(path)
        h, w = lum.shape
        if max(h, w) > 1024:  # plenty for a tile; keeps sampling cheap
            from .create import _resize
            k = 1024.0 / max(h, w)
            lum = _resize(lum, max(2, int(w * k)), max(2, int(h * k)))
        self.img = np.clip(lum, 0.0, 1.0)
        self.h, self.w = self.img.shape
        self.aspect = self.h / self.w  # tile height in periods (tile width = 1 period)

    def __call__(self, u, v):
        from scipy.ndimage import map_coordinates
        x = _frac(u) * self.w - 0.5
        y = (1.0 - _frac(v / self.aspect)) * self.h - 0.5  # image top up
        return map_coordinates(self.img, [y, x], order=1, mode="grid-wrap")


# ================================================================== 3D noise

_GRAD = np.array([[1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0], [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
                  [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]], float)


def _hash3(ix, iy, iz, seed: int):
    with np.errstate(over="ignore"):
        h = (ix.astype(np.uint64) * np.uint64(0x9E3779B1) ^ iy.astype(np.uint64) * np.uint64(0x85EBCA77)
             ^ iz.astype(np.uint64) * np.uint64(0xC2B2AE3D) ^ np.uint64((seed * 0x27D4EB2F) & 0xFFFFFFFF))
        h ^= h >> np.uint64(15)
        h *= np.uint64(0x2C1B3C6D)
        h ^= h >> np.uint64(12)
        h *= np.uint64(0x297A2D39)
        h ^= h >> np.uint64(15)
    return h


def _gnoise(p: np.ndarray, seed: int) -> np.ndarray:
    """Gradient (Perlin-style) noise in about [-1, 1]."""
    i0 = np.floor(p).astype(np.int64)
    f = p - i0
    w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
    out = np.zeros(len(p))
    for dx in (0, 1):
        wx = w[:, 0] if dx else 1.0 - w[:, 0]
        for dy in (0, 1):
            wy = w[:, 1] if dy else 1.0 - w[:, 1]
            for dz in (0, 1):
                wz = w[:, 2] if dz else 1.0 - w[:, 2]
                g = _GRAD[(_hash3(i0[:, 0] + dx, i0[:, 1] + dy, i0[:, 2] + dz, seed) % np.uint64(12)).astype(np.int64)]
                d = f - np.array([dx, dy, dz], float)
                out += wx * wy * wz * np.einsum("ij,ij->i", g, d)
    return out


def _fbm(p: np.ndarray, seed: int, octaves: int = 4) -> np.ndarray:
    out, amp, tot = np.zeros(len(p)), 1.0, 0.0
    for o in range(octaves):
        out += amp * _gnoise(p * (2.0 ** o), seed + 101 * o)
        tot += amp
        amp *= 0.5
    return out / tot


def _normalize(x: np.ndarray, lo_pct: float = 1.0, hi_pct: float = 99.0) -> np.ndarray:
    if len(x) == 0:
        return x
    lo, hi = np.percentile(x, [lo_pct, hi_pct])
    if hi - lo < 1e-12:
        return np.zeros_like(x)
    return np.clip((x - lo) / (hi - lo), 0.0, 1.0)


# ================================================================== projections

def _rot2(u, v, ang):
    c, s = math.cos(ang), math.sin(ang)
    return c * u - s * v, s * u + c * v


def _box_frame(fn: np.ndarray, area: np.ndarray):
    """Side faces' azimuth statistics -> (boxness in [0,1], frame angle)."""
    side = np.abs(fn[:, 2]) < 0.7
    if area[side].sum() <= 1e-9:
        return 1.0, 0.0
    phi = np.arctan2(fn[side, 1], fn[side, 0])
    z = (area[side] * np.exp(4j * phi)).sum() / area[side].sum()
    return float(abs(z)), float(np.angle(z) / 4.0)


def _eval_planar(fn2d, V, vn, idx, scale, ang, proj, center, frame, ncirc):
    """2D pattern at vertices idx. proj 'triplanar' (box frame rotated by `frame`) or 'cylindrical'."""
    P = V[idx] - center
    N = vn[idx]
    val = np.zeros(len(idx))
    wsum = np.zeros(len(idx))
    k = 6.0
    if proj == "triplanar":
        c, s = math.cos(-frame), math.sin(-frame)
        x, y = c * P[:, 0] - s * P[:, 1], s * P[:, 0] + c * P[:, 1]
        nx, ny = c * N[:, 0] - s * N[:, 1], s * N[:, 0] + c * N[:, 1]
        planes = [(np.abs(nx) ** k, np.where(nx >= 0, 1.0, -1.0) * y, P[:, 2]),
                  (np.abs(ny) ** k, np.where(ny >= 0, -1.0, 1.0) * x, P[:, 2]),
                  (np.abs(N[:, 2]) ** k, np.where(N[:, 2] >= 0, 1.0, -1.0) * x, y)]
        for w, u, v in planes:
            sel = w > 1e-3
            if sel.any():
                uu, vv = _rot2(u[sel] / scale, v[sel] / scale, ang)
                val[sel] += w[sel] * fn2d(uu, vv)
                wsum[sel] += w[sel]
    else:  # cylindrical sides (seamless: ncirc whole periods around) + planar caps
        th = np.mod(np.arctan2(P[:, 1], P[:, 0]), 2.0 * np.pi)
        u = th / (2.0 * np.pi) * ncirc
        v = P[:, 2] / scale
        hz = 1.0 - N[:, 2] ** 2
        ws = hz ** (k / 2.0)
        sel = ws > 1e-3
        if sel.any():
            uu, vv = _rot2(u[sel], v[sel], ang)
            f0 = fn2d(uu, vv)
            band = min(1.0, ncirc / 4.0)
            t = _smoothstep((u[sel] - (ncirc - band)) / band)
            if (t > 0).any():  # cross-fade into the wrapped copy so a rotated lattice has no seam
                uu2, vv2 = _rot2(u[sel] - ncirc, v[sel], ang)
                f0 = (1.0 - t) * f0 + t * fn2d(uu2, vv2)
            val[sel] += ws[sel] * f0
            wsum[sel] += ws[sel]
        wz = np.abs(N[:, 2]) ** k
        sel = wz > 1e-3
        if sel.any():
            uu, vv = _rot2(np.where(N[sel, 2] >= 0, 1.0, -1.0) * P[sel, 0] / scale, P[sel, 1] / scale, ang)
            val[sel] += wz[sel] * fn2d(uu, vv)
            wsum[sel] += wz[sel]
    return np.clip(val / np.maximum(wsum, 1e-12), 0.0, 1.0)


def _eval_voronoi(V, sn, idx, g_area, F, fn, scale, seed):
    """Cell walls raised: 1 at Voronoi borders (d2 - d1 = 0), 0 inside cells. Seeds scattered over the surface;
    seed normals enter the distance so cells do not leak through thin walls or round sharp edges."""
    from scipy.spatial import cKDTree
    rng = np.random.default_rng(seed)
    total = float(g_area.sum())
    n_seeds = int(np.clip(total / (scale * scale) * 1.15, 4, 400_000))
    cnt = min(3 * n_seeds, 1_200_000)
    fi = rng.choice(len(F), size=cnt, p=g_area / total)
    r1, r2 = rng.random(cnt), rng.random(cnt)
    flip = r1 + r2 > 1
    r1[flip], r2[flip] = 1 - r1[flip], 1 - r2[flip]
    tri = V[F[fi]]
    pts = tri[:, 0] + r1[:, None] * (tri[:, 1] - tri[:, 0]) + r2[:, None] * (tri[:, 2] - tri[:, 0])
    # Poisson-ish thinning (vectorised): keep a seed only if it has the highest random priority among the seeds
    # within 0.6 * scale, so kept seeds are never closer than that
    tree = cKDTree(pts)
    keep = np.ones(cnt, bool)
    pairs = tree.query_pairs(0.6 * scale, output_type="ndarray")
    if len(pairs):
        prio = rng.random(cnt)
        lose = np.where(prio[pairs[:, 0]] < prio[pairs[:, 1]], pairs[:, 0], pairs[:, 1])
        keep[lose] = False
    pts, nrm = pts[keep], fn[fi[keep]]
    lam = 0.6 * scale
    tree = cKDTree(np.hstack([pts, lam * nrm]))
    d, _ = tree.query(np.hstack([V[idx], lam * sn[idx]]), k=2, workers=-1)
    gap = d[:, 1] - d[:, 0]
    return 1.0 - _smoothstep(gap / (0.35 * scale)), int(len(pts))


def _eval_wood(V, idx, center, scale, seed):
    P = V[idx] - center
    r = np.hypot(P[:, 0], P[:, 1])
    q = np.stack([P[:, 0], P[:, 1], P[:, 2] * 0.15], 1)  # stretched along the trunk (Z)
    warp = _fbm(q / (3.0 * scale), seed, 3)
    t = r / scale + 1.6 * warp
    ring = (0.5 + 0.5 * np.cos(2.0 * np.pi * t)) ** 2  # narrow late-wood ridges
    fine = _fbm(np.stack([P[:, 0], P[:, 1], P[:, 2] * 0.1], 1) / (0.35 * scale), seed + 7, 2)
    return _normalize(0.85 * ring + 0.15 * fine, 0.5, 99.5)


def _eval_noise(V, idx, scale, seed):
    return _normalize(_fbm(V[idx] / scale, seed, 4), 1.0, 99.0)


# ================================================================== region weights

def _weights(V, F, fn, region, feather, zmin):
    """-> per-vertex weight in [0, 1] (0 = untouched), feathered over `feather` mm at region borders."""
    from scipy.spatial import cKDTree
    n = len(V)
    excl_f = np.zeros(len(F), bool)
    mode = region["mode"]
    if mode == "sides":
        excl_f |= np.abs(fn[:, 2]) >= 0.7
    if region["skipBottom"]:
        excl_f |= fn[:, 2] < -0.7
    if region["skipTop"]:
        excl_f |= fn[:, 2] > 0.7
    excl_v = np.zeros(n, bool)
    excl_v[F[excl_f].ravel()] = True
    if region["skipBottom"]:
        excl_v |= V[:, 2] < zmin + 0.6
    w = np.ones(n)
    if mode == "pins":
        wp = np.zeros(n)
        for p in region["pins"]:
            d = np.linalg.norm(V - p["point"], axis=1)
            fr = min(feather, 0.5 * p["radiusMm"])
            wp = np.maximum(wp, _smoothstep((p["radiusMm"] - d) / fr))
        w = wp
    w[excl_v] = 0.0
    live = np.flatnonzero(w > 0)
    if excl_v.any() and len(live):
        tree = cKDTree(V[excl_v])
        d, _ = tree.query(V[live], k=1, distance_upper_bound=feather * 1.01, workers=-1)
        d = np.where(np.isfinite(d), d, feather)
        w[live] *= _smoothstep(d / feather)
    return w


def _parse_region(a: dict) -> dict:
    r = a.get("region")
    if r is None:
        r = {}
    if not isinstance(r, dict):
        raise ForgeError("'region' must be an object like {mode: 'all' | 'sides' | 'pins', ...}")
    mode = r.get("mode", "all") or "all"
    if mode not in ("all", "sides", "pins"):
        raise ForgeError(f"region.mode must be one of all, sides, pins, got {mode!r}")
    pins = []
    if mode == "pins":
        raw = r.get("pins")
        if not isinstance(raw, list) or not raw:
            raise ForgeError("region.mode 'pins' needs a non-empty 'pins' list of {point: [x,y,z], radiusMm}")
        for i, p in enumerate(raw):
            if not isinstance(p, dict):
                raise ForgeError(f"region.pins[{i}] must be an object {{point, radiusMm}}")
            pins.append({"point": vec(p.get("point"), 3, f"region.pins[{i}].point"),
                         "radiusMm": num(p, "radiusMm", None, lo=0.5, hi=10_000)})
    return {"mode": mode, "pins": pins, "skipBottom": bool(r.get("skipBottom", True)),
            "skipTop": bool(r.get("skipTop", False))}


# ================================================================== feature-size guard

def _feature_limit(g0: trimesh.Trimesh, V, sn, idx, inward: bool, rng) -> float | None:
    """Small-percentile wall thickness (inward) or gap to other surfaces (outward) along the normal, sampled
    with rays against the original surface. None when nothing is in reach."""
    from .common import decimated
    if len(idx) == 0:
        return None
    pick = idx if len(idx) <= 1500 else rng.choice(idx, 1500, replace=False)
    d = -sn[pick] if inward else sn[pick]
    o = V[pick] + d * 1e-3
    tgt = decimated(g0, 20_000)
    try:
        locs, ri, ti = tgt.ray.intersects_location(o, d, multiple_hits=True)
    except Exception:
        return None
    if len(locs) == 0:
        return None
    dist = np.einsum("ij,ij->i", locs - o[ri], d[ri])
    facing = np.einsum("ij,ij->i", tgt.face_normals[ti], d[ri])
    # inward: the opposite wall is where the ray leaves the solid; outward: where it enters another part
    ok = (dist > 1e-4) & ((facing > 0.2) if inward else (facing < -0.2))
    best = np.full(len(pick), np.inf)
    np.minimum.at(best, ri[ok], dist[ok])
    p = float(np.sort(best)[int(0.03 * (len(best) - 1))])  # 3rd percentile (np.percentile chokes on inf)
    return p if np.isfinite(p) else None


# ================================================================== op

def texture(a: dict) -> dict:
    src = in_path(a, "in")
    out = out_path(a)
    pattern = a.get("pattern", "knurl")
    if pattern not in PATTERNS:
        raise ForgeError(f"'pattern' must be one of {', '.join(PATTERNS)}, got {pattern!r}")
    warnings: list[str] = []
    notes: list[str] = []

    def clamped(key, default, lo, hi):
        v = num(a, key, default)
        if v < lo or v > hi:
            warnings.append(f"{key} {v:g} clamped to {min(max(v, lo), hi):g}")
        return float(min(max(v, lo), hi))

    depth = clamped("depthMm", 0.6, 0.1, 3.0)
    scale = clamped("scaleMm", 4.0, 0.8, 50.0)
    ang = math.radians(num(a, "angleDeg", 0.0, lo=-3600, hi=3600))
    invert = bool(a.get("invert", False))
    max_faces = int(num(a, "maxFaces", 1_500_000, lo=1_000, hi=20_000_000))
    seed = int(num(a, "seed", 1, lo=0, hi=2**31 - 1))
    proj_req = a.get("projection", "auto") or "auto"
    if proj_req not in ("auto", "triplanar", "cylindrical"):
        raise ForgeError(f"'projection' must be one of auto, triplanar, cylindrical, got {proj_req!r}")
    region = _parse_region(a)
    image = _Image(in_path(a, "image")) if pattern == "image" else None

    # ---- load
    g = geometry(load(src))
    if not g.is_winding_consistent:
        trimesh.repair.fix_winding(g)
    if not g.is_watertight:
        warnings.append("input mesh is not watertight (open edges); textured it anyway, run 'repair' first "
                        "for a clean print")
    elif g.volume < 0:
        g.invert()  # normals must point outward: raised = away from the material
    if len(g.faces) > max_faces:
        try:
            import fast_simplification
            v2, f2 = fast_simplification.simplify(np.asarray(g.vertices, np.float32), np.asarray(g.faces, np.int32),
                                                  target_reduction=1.0 - 0.9 * max_faces / len(g.faces))
            d = geometry(trimesh.Trimesh(vertices=v2.astype(np.float64), faces=f2, process=True))
            if len(d.faces) and (d.is_watertight or not g.is_watertight):
                warnings.append(f"input has {len(g.faces):,} triangles, over the {max_faces:,} budget; "
                                f"decimated to {len(d.faces):,} first")
                g = d
            else:
                raise ValueError
        except Exception:
            warnings.append(f"input has {len(g.faces):,} triangles, over the {max_faces:,} budget; "
                            "textured without refining")
    g0 = g
    V0, F0 = np.asarray(g.vertices, np.float64), np.asarray(g.faces, np.int64)
    zmin = float(V0[:, 2].min())

    # ---- refine to the target edge, within the face budget
    L_want = float(np.clip(scale / DETAIL[pattern], EDGE_MIN, EDGE_MAX))
    L = L_want
    est = _estimate_faces(V0, F0, L)
    if est > 0.9 * max_faces:
        L = L * math.sqrt(est / (0.9 * max_faces))
    for _ in range(12):
        V, F, ok, method = _refine(V0, F0, L, max_faces)
        if ok:
            break
        L *= 1.25
    else:
        warnings.append("could not refine within the face budget; texture is coarse")
    if ok and L > L_want * 1.02 and len(F) < 0.75 * max_faces:  # the estimate was pessimistic: use the budget
        L2 = max(L_want, L * math.sqrt(len(F) / (0.92 * max_faces)))
        V2, F2, ok2, m2 = _refine(V0, F0, L2, max_faces)
        if ok2:
            V, F, L, method = V2, F2, L2, m2
    if L > L_want * 1.02:
        warnings.append(f"detail limited by maxFaces ({max_faces:,}): edge {L:.2f} mm instead of {L_want:.2f} mm")
    if L > scale / 3.0:
        warnings.append(f"edge length {L:.2f} mm is coarse for a {scale:g} mm pattern; it will look blurred or "
                        "aliased (raise maxFaces or scaleMm)")

    eu, _ = _edges(F, len(V))
    fn, vn, sn, farea = _normals(V, F, eu)
    elen = np.linalg.norm(V[eu[:, 0]] - V[eu[:, 1]], axis=1)

    # ---- region weights
    ext = V0.max(0) - V0.min(0)
    feather = float(max(0.5, min(scale, 0.25 * max(float(np.min(ext)), 1e-6))))
    w = _weights(V, F, fn, region, feather, zmin)
    idx = np.flatnonzero(w > 1e-6)
    if len(idx) == 0:
        warnings.append("the region selects no surface; output is the input (refined) unchanged")

    # ---- pattern values
    center = np.array([(V0[:, 0].min() + V0[:, 0].max()) / 2, (V0[:, 1].min() + V0[:, 1].max()) / 2, 0.0])
    val = np.zeros(len(V))
    proj = "3d"
    if len(idx):
        if pattern in PLANAR:
            fn0 = np.asarray(g0.face_normals)
            boxness, frame = _box_frame(fn0, np.asarray(g0.area_faces))
            side = np.abs(fn0[:, 2]) < 0.7
            ncirc = 1
            if proj_req == "auto":
                proj = "triplanar"
                if boxness < 0.5 and side.any():
                    rr = np.hypot(V0[:, 0] - center[0], V0[:, 1] - center[1])[g0.faces[side].ravel()]
                    if rr.mean() > 1e-6 and rr.std() / rr.mean() < 0.2:
                        proj = "cylindrical"
            else:
                proj = proj_req
            if proj == "cylindrical":
                sv = np.abs(vn[:, 2]) < 0.7
                rr = np.hypot(V[sv, 0] - center[0], V[sv, 1] - center[1]) if sv.any() else np.array([scale])
                R = float(np.median(rr))
                ncirc = max(1, int(round(2 * math.pi * R / scale)))
                notes.append(f"cylindrical projection around the vertical axis: {ncirc} seamless repeats around "
                             f"(period {2 * math.pi * R / ncirc:.2f} mm at r={R:.1f} mm)")
                frame = 0.0
                if abs(math.sin(ang)) > 1e-6:
                    notes.append("rotated pattern: the wrap seam (at +X) is cross-faded over one period")
            else:
                notes.append(f"triplanar projection (box frame at {math.degrees(frame):.0f} deg)")
            fn2d = {"knurl": _p_knurl, "hex": _p_hex, "woven": _p_woven, "bricks": _p_bricks,
                    "stripes": _p_stripes}.get(pattern, image)
            val[idx] = _eval_planar(fn2d, V, vn, idx, scale, ang, proj, center, frame, ncirc)
            if pattern == "image":
                notes.append(f"image tiled every {scale:g} mm (x {scale * image.aspect:.2f} mm tall); white = raised")
        elif pattern == "voronoi":
            val[idx], ns = _eval_voronoi(V, sn, idx, farea, F, fn, scale, seed)
            notes.append(f"{ns} voronoi cells; walls raised (invert carves them as grooves)")
        elif pattern == "wood":
            val[idx] = _eval_wood(V, idx, center, scale, seed)
        else:
            val[idx] = _eval_noise(V, idx, scale, seed)

    # ---- keep the displacement under ~0.45 x local wall thickness / gap
    rng = np.random.default_rng(seed)
    hot = idx[(w[idx] * val[idx]) > 0.3] if len(idx) else idx
    lim = _feature_limit(g0, V, sn, hot, invert, rng) if g0.is_watertight else None
    if lim is not None and 0.45 * lim < depth:
        new = max(0.1, 0.45 * lim)
        if new < depth - 1e-6:
            warnings.append(f"depth reduced from {depth:g} to {new:.2f} mm: "
                            f"{'walls' if invert else 'gaps between surfaces'} as thin as {lim:.2f} mm")
            depth = new

    # ---- displace
    disp = w * val * depth * (-1.0 if invert else 1.0)
    Vn = V + sn * disp[:, None]
    if region["skipBottom"]:
        Vn[:, 2] = np.maximum(Vn[:, 2], zmin)
    m = trimesh.Trimesh(vertices=Vn, faces=F, process=False)
    save(m, out)
    s = stats(m)
    if not s["watertight"]:
        warnings.append("output mesh is not watertight")
    face_w = w[F].mean(axis=1)
    pct = 100.0 * float(farea[face_w > 0.5].sum() / max(farea.sum(), 1e-12))
    moved = np.abs(disp)
    if invert:
        notes.append("pattern carved into the surface")
    if region["skipBottom"]:
        notes.append("bottom left flat for bed contact")
    if depth < 0.3:
        notes.append("shallow texture: print with 0.08-0.12 mm layers so it shows")
    return {**s, "path": out, "paths": [out], "pattern": pattern, "faces": int(s["faces"]),
            "edgeMm": round(float(np.median(elen)), 3), "maxEdgeMm": round(float(elen.max()), 3),
            "targetEdgeMm": round(L, 3), "depthMm": round(depth, 3), "scaleMm": round(scale, 3),
            "invert": invert, "projection": proj, "refine": method, "texturedAreaPct": round(pct, 1),
            "maxDisplacementMm": round(float(moved.max()) if len(moved) else 0.0, 3),
            "warnings": warnings, "notes": notes}


OPS = {"texture": texture}
