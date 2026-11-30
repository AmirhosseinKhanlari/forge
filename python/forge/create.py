"""Creation generators: add-ons for existing models and parametric / image-based parts.

Ops (see OPS at the bottom):
  addon       - plinth | nameplate | keyring | wallmount | magnetBase on an existing model
  lithophane  - image -> lithophane (flat panel with frame + foot, curved arc, or closed cylinder)
  relief      - image (logo) -> bas-relief plaque, emboss or engrave, optional background removal
  thread      - ISO-like 60 degree bolt / nut / pair
  snapfit     - cantilever snap clip + matching socket (two files)
  hinge       - print-in-place hinge (one file, two bodies that never touch)
  template    - planter | lampshade | vase | keychain

Conventions: mm, Z up, outputs re-seated on the bed (z=0) and XY-centred. Every solid is built or combined
with manifold3d, so outputs are closed 2-manifolds; each result carries MeshStats (+ op-specific fields).
"""
from __future__ import annotations

import math
import os

import numpy as np
import shapely
import trimesh

from .assembly import _grid_points, _pole, _text_cs, _load_solid
from .common import ForgeError, from_manifold, in_path, num, out_path, save, stats, vec

try:
    import manifold3d as mf  # type: ignore
except Exception:  # pragma: no cover
    mf = None

SEG = 96
TRI_BUDGET = 800_000
SPLIT_SUFFIX = {"nut": "-nut", "socket": "-socket", "saucer": "-saucer"}


# ================================================================== small helpers

def _need():
    if mf is None:
        raise ForgeError("manifold3d is not installed; the generators need it")


def _ok(man, what: str):
    st = str(man.status())
    if not st.endswith("NoError") or man.is_empty():
        raise ForgeError(f"{what}: the geometry kernel produced an invalid solid ({st})")
    return man


def _from_arrays(V, F, what: str):
    """Closed, consistently wound triangle soup -> Manifold (global orientation fixed by signed volume)."""
    V = np.asarray(V, np.float64)
    F = np.asarray(F, np.int64)
    t = V[F]
    vol = float(np.einsum("ij,ij->i", t[:, 0], np.cross(t[:, 1], t[:, 2])).sum()) / 6.0
    if vol < 0:
        F = F[:, ::-1]
    mesh = mf.Mesh(vert_properties=np.ascontiguousarray(V, np.float32),
                   tri_verts=np.ascontiguousarray(F, np.uint32))
    return _ok(mf.Manifold(mesh), what)


def _grid_solid(top: np.ndarray, bot: np.ndarray, periodic: bool = False, what: str = "surface"):
    """Closed solid between two (ny, nx, 3) vertex grids with matching topology.

    Rows j run along the second parameter; columns i along the first (wrapped when periodic, giving a ring).
    """
    ny, nx, _ = top.shape
    N = ny * nx
    V = np.concatenate([top.reshape(-1, 3), bot.reshape(-1, 3)])
    idx = np.arange(N).reshape(ny, nx)
    if periodic:
        nxt = np.roll(idx, -1, axis=1)
        a, b, c, d = idx[:-1], nxt[:-1], nxt[1:], idx[1:]
    else:
        a, b, c, d = idx[:-1, :-1], idx[:-1, 1:], idx[1:, 1:], idx[1:, :-1]
    a, b, c, d = (x.ravel() for x in (a, b, c, d))
    top_f = np.concatenate([np.column_stack([a, b, c]), np.column_stack([a, c, d])])
    faces = [top_f, top_f[:, ::-1] + N]

    def strip(t_idx, reverse):
        p, q = t_idx[:-1], t_idx[1:]
        f = np.concatenate([np.column_stack([p + N, q + N, q]), np.column_stack([p + N, q, p])])
        return f[:, ::-1] if reverse else f

    r0, r1 = idx[0], idx[-1]
    if periodic:
        r0, r1 = np.append(r0, r0[0]), np.append(r1, r1[0])
    faces += [strip(r0, False), strip(r1, True)]
    if not periodic:
        faces += [strip(idx[:, 0], True), strip(idx[:, -1], False)]
    return _from_arrays(V, np.concatenate(faces), what)


def _prism(cs, z0: float, z1: float):
    return mf.Manifold.extrude(cs, float(z1 - z0)).translate([0.0, 0.0, float(z0)])


def _circle(r: float, x: float = 0.0, y: float = 0.0, seg: int = SEG):
    return mf.CrossSection.circle(float(r), seg).translate([float(x), float(y)])


def _rect(w: float, h: float, x: float = 0.0, y: float = 0.0, r: float = 0.0):
    """Centred rectangle (optionally with round corners of radius r)."""
    r = max(0.0, min(r, w / 2 - 0.01, h / 2 - 0.01))
    cs = mf.CrossSection.square([float(w - 2 * r), float(h - 2 * r)], True)
    if r > 0:
        cs = cs.offset(r, mf.JoinType.Round, 2.0, 48)
    return cs.translate([float(x), float(y)])


def _stadium(width: float, x0, y0, x1, y1):
    return mf.CrossSection.batch_hull([_circle(width / 2, x0, y0, 48), _circle(width / 2, x1, y1, 48)])


def _bbox(man):
    b = man.bounding_box()
    return np.array(b[:3]), np.array(b[3:])


def _seat(man, center: bool = True):
    lo, hi = _bbox(man)
    d = np.array([-(lo[0] + hi[0]) / 2 if center else 0.0, -(lo[1] + hi[1]) / 2 if center else 0.0, -lo[2]])
    return man.translate(d.tolist()), d


def _clean_mesh(man) -> trimesh.Trimesh:
    """Manifold -> Trimesh that stays watertight after a float32 save (boolean slivers become holes otherwise)."""
    from .common import geometry
    first = None
    for tol in (0.0, 1e-3, 1e-2):
        try:
            c = man.simplify(tol) if tol else man
            if tol and (not str(c.status()).endswith("NoError") or c.is_empty()
                        or abs(c.volume() - man.volume()) > 1e-3 * max(man.volume(), 1.0)):
                continue
        except Exception:
            continue
        m = from_manifold(c)
        if first is None:
            first = m
        rt = trimesh.Trimesh(vertices=m.vertices.astype(np.float32).astype(np.float64), faces=m.faces, process=False)
        if geometry(rt).is_watertight:
            return m
    return first


def _write(man, path: str, what: str, warnings: list[str], bodies_ok: int = 1) -> dict:
    m = _clean_mesh(man)
    if m is None or len(m.faces) == 0:
        raise ForgeError(f"{what}: generated an empty mesh")
    save(m, path)
    s = stats(m)
    if not s["watertight"]:
        warnings.append(f"{what}: output mesh is not watertight")
    if s["bodies"] > bodies_ok:
        warnings.append(f"{what}: output has {s['bodies']} separate bodies")
    return s


def _suffixed(path: str, suffix: str) -> str:
    base, ext = os.path.splitext(path)
    return f"{base}{suffix}{ext}"


def _choice(params: dict, key: str, options, default):
    v = params.get(key, default)
    if v not in options:
        raise ForgeError(f"'{key}' must be one of {', '.join(map(str, options))}, got {v!r}")
    return v


def _int(params: dict, key: str, default: int, lo: int, hi: int) -> int:
    return int(round(num(params, key, default, lo=lo, hi=hi)))


def _cs_to_shapely(cs):
    """CrossSection -> shapely geometry (even-odd over all contours)."""
    geom = None
    for p in cs.to_polygons():
        p = np.asarray(p, float)
        if len(p) < 3:
            continue
        poly = shapely.Polygon(p).buffer(0)
        geom = poly if geom is None else geom.symmetric_difference(poly)
    return geom if geom is not None else shapely.Polygon()


def _shapely_to_cs(geom):
    polys = []
    for p in shapely.get_parts(geom):
        if p.is_empty or p.area <= 1e-9:
            continue
        p = shapely.geometry.polygon.orient(p, 1.0)
        polys.append(np.asarray(p.exterior.coords, float)[:-1])
        polys.extend(np.asarray(h.coords, float)[:-1] for h in p.interiors)
    if not polys:
        raise ForgeError("empty outline")
    return mf.CrossSection(polys, mf.FillRule.Positive)


def _inside_frac(region, man) -> float:
    """Fraction of `region` that lies outside `man` (0 = fully inside)."""
    v = region.volume()
    if v <= 0:
        return 1.0
    return max(0.0, (region - man).volume()) / v


def _connected(cs, max_close: float = 16.0):
    """Make an outline a single piece (morphological closing, then convex hull as the last resort)."""
    if len(cs.decompose()) <= 1:
        return cs, 0.0
    for k in (1.0, 2.0, 4.0, 8.0, max_close):
        c2 = cs.offset(k, mf.JoinType.Round).offset(-k, mf.JoinType.Round)
        if len(c2.decompose()) <= 1:
            return c2, k
    return cs.hull(), -1.0


# ================================================================== images

def _load_image(path: str, raw: bool = False):
    """-> (luminance in [0,1] (h, w), alpha in [0,1] or None). Transparent pixels are composited on white
    (raw=True: luminance of the un-matted colour, for measuring inside an alpha mask)."""
    from PIL import Image, ImageOps
    try:
        im = Image.open(path)
        im = ImageOps.exif_transpose(im)
        im.load()
    except Exception as e:
        raise ForgeError(f"could not read image {os.path.basename(path)}: {e}")
    has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
    arr = np.asarray(im.convert("RGBA"), np.float64) / 255.0
    alpha = arr[..., 3]
    rgb = arr[..., :3] if raw else arr[..., :3] * alpha[..., None] + (1.0 - alpha[..., None])
    lum = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]
    if not has_alpha or alpha.min() > 0.98:
        alpha = None
    if lum.shape[0] < 2 or lum.shape[1] < 2:
        raise ForgeError("image is too small")
    return lum, alpha


def _resize(arr: np.ndarray, w: int, h: int) -> np.ndarray:
    from PIL import Image
    im = Image.fromarray(np.asarray(arr, np.float32), "F")
    # area averaging when shrinking, bilinear when enlarging: no ringing / overshoot at hard edges
    flt = Image.Resampling.BOX if (w < arr.shape[1] or h < arr.shape[0]) else Image.Resampling.BILINEAR
    return np.asarray(im.resize((int(w), int(h)), flt), np.float64)


def _gauss(a: np.ndarray, sigma: float = 1.0) -> np.ndarray:
    from scipy.ndimage import gaussian_filter
    return gaussian_filter(a, sigma, mode="nearest")


# ================================================================== lithophane

def lithophane(a: dict) -> dict:
    _need()
    img = in_path(a, "image")
    out = out_path(a)
    W = num(a, "widthMm", 100.0, lo=10, hi=1000)
    tmin = num(a, "minThicknessMm", 0.8, lo=0.2, hi=20)
    tmax = num(a, "maxThicknessMm", 3.2, lo=0.3, hi=30)
    if tmax < tmin + 0.2:
        raise ForgeError("maxThicknessMm must be at least 0.2 mm larger than minThicknessMm")
    shape = _choice(a, "shape", ("flat", "curved", "cylinder"), "flat")
    curve = num(a, "curveDeg", 120.0, lo=10, hi=340)
    frame = num(a, "frameMm", 3.0, lo=0, hi=50)
    invert = bool(a.get("invert", False))
    res = num(a, "resolutionMm", 0.2, lo=0.05, hi=2.0)
    gamma = num(a, "gamma", 1.0, lo=0.2, hi=5.0)
    upright = bool(a.get("upright", False))
    warnings: list[str] = []
    notes: list[str] = []
    cyl = shape == "cylinder"

    lum, _ = _load_image(img)
    ih, iw = lum.shape
    img_w = W if cyl else W - 2 * frame
    if img_w < 5:
        raise ForgeError("widthMm leaves no room for the image inside the frame")
    img_h = img_w * ih / iw
    Htot = img_h + 2 * frame
    if cyl and W / (2 * math.pi) <= tmax + 2:
        raise ForgeError("cylinder circumference (widthMm) is too small for the thickness")

    def counts(r):
        return (max(8, int(round(W / r))) if cyl else int(round(W / r)) + 1), int(round(Htot / r)) + 1

    nx, ny = counts(res)
    if 4 * nx * ny > TRI_BUDGET:
        res = res * math.sqrt(4 * nx * ny / TRI_BUDGET) * 1.01
        nx, ny = counts(res)
        notes.append(f"resolution coarsened to {res:.3f} mm to stay under {TRI_BUDGET // 1000}k triangles")
    us = np.arange(nx) * (W / nx) if cyl else np.linspace(0.0, W, nx)
    vs = np.linspace(0.0, Htot, ny)
    eps = 1e-9
    ix = np.ones(nx, bool) if cyl else (us >= frame - eps) & (us <= W - frame + eps)
    iy = (vs >= frame - eps) & (vs <= Htot - frame + eps)
    kx, ky = int(ix.sum()), int(iy.sum())
    if kx < 4 or ky < 4:
        raise ForgeError("image area is too small for the resolution")
    L = np.clip(_resize(lum, kx, ky), 0.0, 1.0) ** gamma
    if invert:
        L = 1.0 - L
    L = np.clip(_gauss(L, 1.0), 0.0, 1.0)
    T = np.full((ny, nx), tmax)
    T[np.ix_(iy, ix)] = (tmax - (tmax - tmin) * L)[::-1]  # dark -> thick; image row 0 is the top

    U, Vv = np.meshgrid(us, vs)
    if shape == "flat":
        top = np.stack([U - W / 2, T, Vv], -1)
        bot = np.stack([U - W / 2, np.zeros_like(T), Vv], -1)
    elif shape == "curved":
        R = W / math.radians(curve)
        th = (U - W / 2) / R
        top = np.stack([(R - T) * np.sin(th), R - (R - T) * np.cos(th), Vv], -1)
        bot = np.stack([R * np.sin(th), R - R * np.cos(th), Vv], -1)
    else:
        R = W / (2 * math.pi)
        th = 2 * math.pi * U / W
        top = np.stack([(R - T) * np.sin(th), -(R - T) * np.cos(th), Vv], -1)
        bot = np.stack([R * np.sin(th), -R * np.cos(th), Vv], -1)
    man = _grid_solid(top, bot, periodic=cyl, what="lithophane")

    orientation = "standing"
    if shape == "flat":
        if Htot > W and not upright:
            man = man.rotate([0.0, 90.0, 0.0])
            orientation = "standing on its long side (image turned 90 degrees)"
            notes.append("portrait image: printed on its long side for stability; set upright=true to keep it upright")
        lo, hi = _bbox(man)
        foot_d = max(10.0, 4 * tmax)
        foot_h = 2.0
        foot = mf.Manifold.cube([float(hi[0] - lo[0]), foot_d, foot_h]).translate(
            [float(lo[0]), float(tmax / 2 - foot_d / 2), float(lo[2])])
        man = man + foot
        notes.append(f"print standing up as generated; the {foot_d:.0f} mm foot keeps it stable on the bed")
    elif shape == "curved":
        notes.append("curved panel stands on its edge; light it from the concave (relief) side")
    else:
        notes.append("cylinder: relief faces inward; fits over a light source of diameter < "
                     f"{2 * (W / (2 * math.pi) - tmax):.1f} mm")
    notes.append("print with 100% infill (or enough walls to fill it), white PLA, 0.12-0.16 mm layers")
    man, _ = _seat(man)
    s = _write(man, out, "lithophane", warnings)
    if s["faces"] > TRI_BUDGET:
        warnings.append(f"lithophane has {s['faces']} triangles (budget {TRI_BUDGET})")
    res_out = {**s, "path": out, "paths": [out], "shape": shape, "widthMm": W, "heightMm": round(Htot, 3),
               "resolutionMm": round(res, 4), "grid": [nx, ny],
               "thicknessRangeMm": [round(float(T.min()), 3), round(float(T.max()), 3)],
               "orientation": orientation, "notes": notes, "warnings": warnings}
    if shape == "curved":
        res_out["radiusMm"] = round(W / math.radians(curve), 3)
    if cyl:
        res_out["diameterMm"] = round(W / math.pi, 3)
    return res_out


# ================================================================== relief

def _relief_build(image: str, W: float, depth: float, base: float, mode: str, remove_bg: bool, res: float,
                  margin: float, invert: bool, notes: list[str], warnings: list[str]):
    """-> (manifold, outline CrossSection, info). Not seated (image centre near origin, bottom at z=0)."""
    lum, alpha = _load_image(image, raw=True)
    if alpha is None:
        lum, _ = _load_image(image)
    ih, iw = lum.shape
    H = W * ih / iw
    pad = (margin + 1.0) if remove_bg else 0.0

    def counts(r):
        return int(round(W / r)) + 1, int(round(H / r)) + 1, int(math.ceil(pad / r))

    nx, ny, pc = counts(res)
    if 4 * (nx + 2 * pc) * (ny + 2 * pc) > 0.8 * TRI_BUDGET:
        res = res * math.sqrt(4 * (nx + 2 * pc) * (ny + 2 * pc) / (0.8 * TRI_BUDGET)) * 1.01
        nx, ny, pc = counts(res)
        notes.append(f"resolution coarsened to {res:.3f} mm to stay inside the triangle budget")
    L = np.clip(_resize(lum, nx, ny), 0, 1)[::-1]  # row j -> y = j*res (bottom-up)
    A = np.clip(_resize(alpha, nx, ny), 0, 1)[::-1] if alpha is not None else None
    method = "none"
    if remove_bg:
        if A is not None:
            mask = A > 0.5
            method = "alpha"
        else:
            from skimage.filters import threshold_otsu
            th = threshold_otsu(L) if L.max() - L.min() > 1e-3 else 0.5
            dark = L <= th
            border = np.concatenate([dark[0], dark[-1], dark[:, 0], dark[:, -1]])
            mask = ~dark if border.mean() > 0.5 else dark
            method = "otsu"
        from skimage.morphology import remove_small_holes, remove_small_objects
        try:
            mask = remove_small_objects(mask, max_size=4)
            mask = remove_small_holes(mask, max_size=4)
        except TypeError:  # older scikit-image
            mask = remove_small_objects(mask, 5)
            mask = remove_small_holes(mask, 5)
        if mask.sum() < 10:
            raise ForgeError("could not find a subject in the image (try removeBackground=false)")
        if mask.all():
            warnings.append("background removal found no background; using the whole image")
    else:
        mask = np.ones_like(L, bool)
    from scipy.ndimage import binary_erosion
    core = binary_erosion(mask, iterations=1)  # edge pixels mix with the background; measure the interior
    sub = L[core] if core.sum() >= 20 else L[mask]
    lo, hi = np.percentile(sub, [2, 98])
    flat = hi - lo < 0.08  # one-colour subject (typical logo): full height everywhere
    v = np.ones_like(L) if flat else np.clip((L - lo) / (hi - lo), 0, 1)
    if remove_bg:
        bg = L[~mask] if A is None else np.array([1.0])  # alpha: background counts as white
        if not flat and bg.size and sub.mean() < bg.mean():
            v = 1.0 - v  # dark ink on a light background: darkest = highest
        if invert and not flat:
            v = 1.0 - v
        h = depth * (0.4 + 0.6 * v) * mask
    else:
        h = depth * ((1.0 - v) if invert else v)  # bright = high
    h = np.clip(_gauss(h, 1.0), 0.0, depth)
    if pc:
        h = np.pad(h, pc)
        mask = np.pad(mask, pc)
    gy, gx = h.shape
    xs = (np.arange(gx) - pc) * res - W / 2
    ys = (np.arange(gy) - pc) * res - H / 2
    X, Y = np.meshgrid(xs, ys)
    Z = base + h if mode == "emboss" else base + depth - h
    top = np.stack([X, Y, Z], -1)
    bot = np.stack([X, Y, np.zeros_like(Z)], -1)
    hf = _grid_solid(top, bot, what="relief")

    if remove_bg:
        from skimage import measure
        mpad = np.pad(mask.astype(float), 1)
        polys = []
        for c in measure.find_contours(mpad, 0.5):
            if len(c) < 4:
                continue
            pts = np.column_stack([xs[0] + (c[:, 1] - 1) * res, ys[0] + (c[:, 0] - 1) * res])
            polys.append(pts)
        if not polys:
            raise ForgeError("could not trace the subject outline")
        outline = mf.CrossSection(polys, mf.FillRule.EvenOdd).offset(margin, mf.JoinType.Round).simplify(0.02)
        outline, closed = _connected(outline)
        if closed < 0:
            warnings.append("subject has separate pieces; the base plate uses their convex hull")
        elif closed > 0:
            notes.append(f"outline closed by {closed:g} mm so the plate is one piece")
    else:
        outline = _rect(W, H, 0, 0, min(2.0, W / 10, H / 10))
    man = hf ^ _prism(outline, -1.0, base + depth + 1.0)
    man = _ok(man.simplify(0.005), "relief")
    info = {"method": method, "subjectPct": round(100.0 * float(mask.sum()) / mask.size, 2),
            "resolutionMm": round(res, 4)}
    return man, outline, info


def relief(a: dict) -> dict:
    _need()
    img = in_path(a, "image")
    out = out_path(a)
    W = num(a, "widthMm", 80.0, lo=5, hi=1000)
    depth = num(a, "depthMm", 4.0, lo=0.2, hi=50)
    base = num(a, "baseMm", 2.0, lo=0.4, hi=50)
    mode = _choice(a, "mode", ("emboss", "engrave"), "emboss")
    remove_bg = bool(a.get("removeBackground", True))
    res = num(a, "resolutionMm", 0.25, lo=0.05, hi=2)
    margin = num(a, "marginMm", 2.0, lo=0.5, hi=30)
    notes: list[str] = []
    warnings: list[str] = []
    man, _, info = _relief_build(img, W, depth, base, mode, remove_bg, res, margin, bool(a.get("invert", False)),
                                 notes, warnings)
    man, _ = _seat(man)
    s = _write(man, out, "relief", warnings)
    notes.append("print flat (base on the bed); a colour change at the base height highlights the relief")
    return {**s, "path": out, "paths": [out], "mode": mode, "removeBackground": remove_bg, **info,
            "notes": notes, "warnings": warnings}


# ================================================================== threads

def _thread_solid(R: float, P: float, z0: float, z1: float, offset: float = 0.0, steps: int = 96, per_pitch: int = 24,
                  tip_r: float | None = None):
    """Right-hand single-start external thread from z0 to z1 (flat ends), radii grown by `offset`.

    tip_r: 45 degree lead-in chamfer reaching radius tip_r at z1 (built into the surface, no boolean).
    """
    h = 0.61343 * P              # thread depth (17/24 H, H = 0.866 P)
    r_root = R - h
    fl = h * math.tan(math.radians(30)) / P   # flank axial length / P
    c0, c1 = 0.125, 0.125 + fl                # crest, descending flank
    c2 = 1.0 - fl                             # root ends, ascending flank starts
    th = np.arange(steps) * (2 * math.pi / steps)
    nz = max(2, int(math.ceil((z1 - z0) / (P / per_pitch))) + 1)
    zs = np.linspace(z0, z1, nz)
    Zg, Tg = np.meshgrid(zs, th, indexing="ij")
    ph = np.mod(Zg / P - Tg / (2 * math.pi), 1.0)
    r = np.where(ph < c0, R,
                 np.where(ph < c1, R - h * (ph - c0) / fl,
                          np.where(ph < c2, r_root, r_root + h * (ph - c2) / fl)))
    r = r + offset
    if tip_r is not None:
        r = np.minimum(r, tip_r + (z1 - Zg))
    pts = np.stack([r * np.cos(Tg), r * np.sin(Tg), Zg], -1).reshape(-1, 3)
    K = steps
    idx = np.arange(nz * K).reshape(nz, K)
    nxt = np.roll(idx, -1, axis=1)
    a, b, c, d = idx[:-1].ravel(), nxt[:-1].ravel(), nxt[1:].ravel(), idx[1:].ravel()
    side = np.concatenate([np.column_stack([a, b, c]), np.column_stack([a, c, d])])
    cb, ct = len(pts), len(pts) + 1
    V = np.vstack([pts, [[0, 0, z0], [0, 0, z1]]])
    r0, r1 = idx[0], idx[-1]
    bottom = np.column_stack([np.full(K, cb), np.roll(r0, -1), r0])
    top = np.column_stack([np.full(K, ct), r1, np.roll(r1, -1)])
    return _from_arrays(V, np.concatenate([side, bottom, top]), "thread"), r_root + offset


def _hex(af: float, z0: float, z1: float, chamfer_bottom: bool, chamfer_top: bool):
    rc = af / math.sqrt(3)
    hx = _prism(mf.CrossSection.circle(rc, 6), z0, z1)
    rf = 0.95 * af / 2
    t60 = math.tan(math.radians(60))
    a = min((rc - rf) / t60 + 0.2, (z1 - z0) / 2 - 0.05)
    big = rc + 2
    prof = [(0.0, z0)]
    prof += [(rf, z0), (rf + a * t60, z0 + a)] if chamfer_bottom else [(big, z0)]
    prof += [(rf + a * t60, z1 - a), (rf, z1)] if chamfer_top else [(big, z1)]
    prof += [(0.0, z1)]
    # chamfer cone: 30 degrees from the face plane, like a real nut
    cone = mf.Manifold.revolve(mf.CrossSection([np.array(prof)]), SEG)
    return hx ^ cone


def thread(a: dict) -> dict:
    _need()
    out = out_path(a)
    kind = _choice(a, "kind", ("bolt", "nut", "pair"), "bolt")
    d = num(a, "diameterMm", 10.0, lo=2, hi=200)
    P = num(a, "pitchMm", 1.5, lo=0.3, hi=20)
    L = num(a, "lengthMm", 20.0, lo=2, hi=500)
    c = num(a, "clearanceMm", 0.25, lo=0.0, hi=2.0)
    head = num(a, "headMm", round(0.65 * d, 2), lo=0.5, hi=200)
    af = num(a, "headAcrossFlatsMm", round(1.6 * d, 2), lo=d * 1.1, hi=500)
    nut_h = num(a, "nutHeightMm", round(0.8 * d, 2), lo=1, hi=200)
    nut_af = num(a, "nutAcrossFlatsMm", af, lo=d * 1.1, hi=500)
    warnings: list[str] = []
    notes: list[str] = []
    if P < 1.0:
        warnings.append(f"pitch {P} mm is below 1.0 mm; threads this fine print poorly with a 0.4 mm nozzle")
    if P > d / 3:
        warnings.append("pitch is very coarse for this diameter")
    if d < 5:
        warnings.append("threads under 5 mm diameter are fragile when printed")
    R = d / 2
    h = 0.61343 * P
    r_root = R - h
    if r_root <= 0.5:
        raise ForgeError("pitch too large for this diameter")
    paths: list[str] = []
    result: dict = {}

    bolt = None
    if kind in ("bolt", "pair"):
        shank, _ = _thread_solid(R, P, -0.3, L, tip_r=max(0.2, r_root - 0.4))
        hd = _hex(af, -head, 0.0, False, True)
        bolt = _ok(shank + hd, "bolt")
        notes.append("bolt: print head-down; 3+ walls make the thread strong")
    nut = None
    fit_gap = None
    if kind in ("nut", "pair"):
        tool, _ = _thread_solid(R, P, -P - 0.5, nut_h + P + 0.5, offset=c)
        r_minor_int = R - 0.54127 * P + c
        off_grid = 360.0 / 96 / 2 + 0.37  # keep revolved tools off the thread's angular stations
        tool = tool + mf.Manifold.cylinder(nut_h + 2 * P + 1, r_minor_int, r_minor_int, SEG).translate(
            [0, 0, -P - 0.5]).rotate([0.0, 0.0, off_grid])
        cs_depth = min(0.6 * P, nut_h / 4)
        sink = mf.Manifold.revolve(mf.CrossSection([np.array(
            [(0.0, -1.0), (R + c + cs_depth + 1.0, -1.0), (R + c, cs_depth), (0.0, cs_depth)])]), SEG)
        sink = sink.rotate([0.0, 0.0, off_grid])
        sink2 = sink.mirror([0, 0, 1]).translate([0, 0, nut_h])
        nut = _ok(_hex(nut_af, 0.0, nut_h, True, True) - tool - sink - sink2, "nut")
        if bolt is not None:
            # threads mesh when the nut sits a whole number of pitches up the bolt (same thread phase)
            k = max(1, int(math.floor((L - nut_h) / 2 / P)))
            seg_bolt = bolt ^ mf.Manifold.cylinder(nut_h, R + 2, R + 2, SEG).translate([0, 0, k * P])
            try:
                fit_gap = float(seg_bolt.min_gap(nut.translate([0, 0, k * P]), 2.0 * c + 1.0))
            except Exception:
                fit_gap = None
        notes.append("nut: print flat; the countersinks help the first thread start")

    if kind == "bolt":
        bolt, _ = _seat(bolt)
        result = _write(bolt, out, "bolt", warnings)
        paths = [out]
    elif kind == "nut":
        nut, _ = _seat(nut)
        result = _write(nut, out, "nut", warnings)
        paths = [out]
    else:
        bolt, _ = _seat(bolt)
        nut, _ = _seat(nut)
        nut_path = _suffixed(out, SPLIT_SUFFIX["nut"])
        result = _write(bolt, out, "bolt", warnings)
        result["nutStats"] = _write(nut, nut_path, "nut", warnings)
        result["nutPath"] = nut_path
        paths = [out, nut_path]
        if fit_gap is not None and fit_gap < 0.4 * c:
            warnings.append(f"bolt/nut flank gap is only {fit_gap:.2f} mm")
        notes.append(f"clearance {c:g} mm is radial; on the 60 degree flanks that leaves ~{c / 2:.2f} mm of play")
    return {**result, "path": out, "paths": paths, "kind": kind, "majorDiameterMm": round(d, 4),
            "minorDiameterMm": round(2 * r_root, 4), "pitchMm": P, "threadDepthMm": round(h, 4),
            "fitGapMm": None if fit_gap is None else round(fit_gap, 4), "notes": notes, "warnings": warnings}


# ================================================================== snap-fit

def snapfit(a: dict) -> dict:
    _need()
    out = out_path(a)
    _choice(a, "kind", ("cantilever",), "cantilever")
    w = num(a, "widthMm", 8.0, lo=2, hi=100)
    L = num(a, "lengthMm", 12.0, lo=4, hi=200)
    t = num(a, "thicknessMm", 1.6, lo=0.6, hi=20)
    hook = num(a, "hookMm", 1.0, lo=0.3, hi=10)
    c = num(a, "clearanceMm", 0.2, lo=0.0, hi=2)
    wall = num(a, "wallMm", 2.0, lo=1.0, hi=20)
    base_len = num(a, "baseMm", 5.0, lo=1.5, hi=100)
    warnings: list[str] = []
    notes: list[str] = []
    if hook <= c:
        raise ForgeError("hookMm must be larger than clearanceMm or the clip cannot latch")
    hook_len = hook / math.tan(math.radians(30)) + 0.4  # 30 deg lead-in ramp + 0.4 mm flat
    if hook_len > 0.6 * L:
        raise ForgeError("beam too short for this hook (lengthMm should be > 3x the hook ramp)")
    ls = L - hook_len - 2 * c  # socket length (between the base face + c and the retention face - c)
    y0, y1 = -(hook + c) - wall, t + c + wall
    # male profile in XY, extruded along Z by the width (layers run along the beam = strong)
    xr = L - hook_len
    beam = mf.CrossSection([np.array([
        (-base_len, y0), (0.0, y0), (0.0, 0.0), (L, 0.0), (L, t), (xr + 0.4, t + hook), (xr, t + hook),
        (xr, t), (0.0, t), (0.0, y1), (-base_len, y1)])])
    beam = beam.offset(0.0)
    male = _prism(beam, 0.0, w)
    # stress relief fillet at the beam root
    fil = min(0.8, t / 2, hook)
    male = male + _prism(mf.CrossSection([np.array([(0.0, 0.0), (0.0, -fil), (fil, 0.0)])]), 0.0, w)
    male = _ok(male, "snap clip")
    # female socket (assembled frame): block x in [c, c+ls], slot for the beam + deflection room
    socket = (mf.Manifold.cube([ls, y1 - y0, w + 2 * c + 2 * wall]).translate([c, y0, -c - wall]) -
              mf.Manifold.cube([ls + 2, t + hook + 2 * c, w + 2 * c]).translate([c - 1, -(hook + c), -c]))
    socket = _ok(socket, "snap socket")
    gap = float(male.min_gap(socket, 5.0))
    strain = 1.5 * t * hook / (L * L) * 100.0
    if strain > 2.5:
        warnings.append(f"bending strain {strain:.1f}% is high for PLA (keep under ~2.5%); lengthen the beam or "
                        "reduce the hook/thickness")
    notes.append("print the clip flat as generated (beam along the bed); the socket stands with its slot vertical")
    # print orientation of the socket: slot axis (x) vertical
    socket_p = socket.rotate([0.0, -90.0, 0.0])
    male_s, _ = _seat(male)
    socket_s, _ = _seat(socket_p)
    sock_path = _suffixed(out, SPLIT_SUFFIX["socket"])
    s_m = _write(male_s, out, "snap clip", warnings)
    s_f = _write(socket_s, sock_path, "snap socket", warnings)
    return {**s_m, "path": out, "socketPath": sock_path, "paths": [out, sock_path], "socketStats": s_f,
            "assembledGapMm": round(gap, 4), "strainPct": round(strain, 3), "hookLengthMm": round(hook_len, 3),
            "socketLengthMm": round(ls, 3), "notes": notes, "warnings": warnings}


# ================================================================== hinge

def hinge(a: dict) -> dict:
    _need()
    out = out_path(a)
    L = num(a, "lengthMm", 30.0, lo=8, hi=500)
    W = num(a, "widthMm", 20.0, lo=8, hi=500)
    t = num(a, "thicknessMm", 3.0, lo=1.0, hi=30)
    pd = num(a, "pinDiameterMm", 3.0, lo=1.2, hi=50)
    c = num(a, "clearanceMm", 0.35, lo=0.15, hi=2.0)
    n = _int(a, "knuckles", 5, 3, 41)
    warnings: list[str] = []
    notes: list[str] = []
    r = pd / 2
    rk = max(t / 2, r + c + 1.6)
    zc = rk
    seg = L / n
    if seg < 2 * c + 1.5:
        raise ForgeError("too many knuckles for this length")
    if W / 2 < rk + c + 2.0:
        raise ForgeError(f"widthMm too small: each leaf needs at least {2 * (rk + c + 2):.1f} mm total width")
    n_seg = 64

    def knuckle(x0, x1, rad):
        return mf.Manifold.cylinder(float(x1 - x0), float(rad), float(rad), n_seg).rotate([0.0, 90.0, 0.0]) \
            .translate([float(x0), 0.0, float(zc)])

    def box(x0, x1, y0, y1, z0, z1):
        return mf.Manifold.cube([float(x1 - x0), float(y1 - y0), float(z1 - z0)]).translate(
            [float(x0), float(y0), float(z0)])

    A = [box(0, L, -W / 2, -(rk + c), 0, t), knuckle(-0.0, L, r)]
    B = [box(0, L, rk + c, W / 2, 0, t)]
    for i in range(n):
        x0, x1 = i * seg, (i + 1) * seg
        if i % 2 == 0:
            A.append(knuckle(x0, x1, rk))
            A.append(box(x0, x1, -(rk + c) - 0.5, 0.0, 0, t))
        else:
            k = knuckle(x0 + c, x1 - c, rk) - knuckle(x0 + c - 1, x1 - c + 1, r + c)
            B.append(k)
            B.append(box(x0 + c, x1 - c, 0.0, rk + c + 0.5, 0, t) - knuckle(x0 + c - 1, x1 - c + 1, r + c))
    leaf_a = _ok(mf.Manifold.batch_boolean(A, mf.OpType.Add), "hinge leaf A")
    leaf_b = _ok(mf.Manifold.batch_boolean(B, mf.OpType.Add), "hinge leaf B")
    gap = float(leaf_a.min_gap(leaf_b, 4 * c + 1))
    if gap < c * 0.98:
        warnings.append(f"minimum gap between the leaves is {gap:.3f} mm (< clearance {c} mm)")
    both = leaf_a + leaf_b
    both, _ = _seat(both)
    s = _write(both, out, "hinge", warnings, bodies_ok=2)
    if s["bodies"] != 2:
        warnings.append(f"hinge should have 2 separate bodies, found {s['bodies']}")
    notes.append("print flat as generated, no supports; break it free by flexing gently after printing")
    notes.append(f"knuckle outer diameter {2 * rk:.2f} mm, pin {pd:.2f} mm, gap {c:.2f} mm")
    return {**s, "path": out, "paths": [out], "minGapMm": round(gap, 4), "knuckleDiameterMm": round(2 * rk, 3),
            "knuckles": n, "notes": notes, "warnings": warnings}


# ================================================================== addons

def _footprint_frame(g: trimesh.Trimesh):
    """Hull of the XY projection and a local frame (centre, angle) aligned with its min-area rectangle."""
    from scipy.spatial import ConvexHull
    p2 = np.asarray(g.vertices[:, :2], float)
    try:
        hv = p2[ConvexHull(p2).vertices]
    except Exception:
        hv = p2
    hull = shapely.Polygon(hv) if len(hv) >= 3 else shapely.MultiPoint(hv).convex_hull
    with np.errstate(all="ignore"):
        rect = shapely.minimum_rotated_rectangle(hull)
    rc = np.asarray(rect.exterior.coords)[:4]
    e1, e2 = rc[1] - rc[0], rc[2] - rc[1]
    long_e = e1 if np.linalg.norm(e1) >= np.linalg.norm(e2) else e2
    ang = math.degrees(math.atan2(long_e[1], long_e[0]))
    while ang <= -90:
        ang += 180
    while ang > 90:
        ang -= 180
    bx0, by0, bx1, by1 = hull.bounds
    if rect.area > 0.9 * (bx1 - bx0) * (by1 - by0):  # not worth rotating
        ang = 0.0
    cen = np.asarray(rect.centroid.coords[0]) if ang != 0.0 else np.array([(bx0 + bx1) / 2, (by0 + by1) / 2])
    ca, sa = math.cos(math.radians(ang)), math.sin(math.radians(ang))
    loc = (hv - cen) @ np.array([[ca, -sa], [sa, ca]])  # world -> local (rotate by -ang)
    return hull, rect, cen, ang, loc


def _front_text(text: str, size: float, mode: str, front_y, zc: float, max_w: float, curved: bool,
                warnings: list[str]):
    """Text prism (engrave tool or emboss body) on a vertical front face y = front_y(x) (outward = -y)."""
    cs = _text_cs(text, size)
    x0, _, x1, _ = cs.bounds()
    if x1 - x0 > max_w:
        k = max_w / (x1 - x0)
        size *= k
        cs = _text_cs(text, size)
        warnings.append(f"text shrunk to {size:.1f} mm to fit the front face")
    if size < 2.5:
        warnings.append(f"text is only {size:.1f} mm tall; it may not be legible (increase heightMm)")
    if mode == "engrave":
        o0, T = -0.6, 1.1
    else:
        o0, T = -0.3, 1.1
    pr = mf.Manifold.extrude(cs, T)
    if curved:
        pr = pr.refine_to_length(0.5)

    def f(p):
        u, v, tt = p
        y, dy = front_y(u)
        k = math.sqrt(1.0 + dy * dy)
        return (u, y - (tt + o0) * k, zc + v)

    return pr.warp(f), size


def _addon_plinth(g, man, p, warnings):
    margin = num(p, "marginMm", 6.0, lo=0, hi=200)
    h = num(p, "heightMm", 6.0, lo=1.5, hi=200)
    ch = num(p, "chamferMm", 1.2, lo=0, hi=20)
    ch = min(ch, h / 3)
    shape = p.get("shape", "auto")
    text = p.get("text") or ""
    tmode = _choice(p, "textMode", ("engrave", "emboss"), "engrave")
    sink = 0.4
    e = min(0.4, h / 6)
    hull, rect, cen, ang, loc = _footprint_frame(g)
    lx0, ly0 = loc.min(0)
    lx1, ly1 = loc.max(0)
    lw, lh = lx1 - lx0, ly1 - ly0
    if shape == "auto":
        ratio = hull.area / max(rect.area, 1e-9)
        aspect = max(lw, lh) / max(min(lw, lh), 1e-9)
        shape = ("round" if ratio < 0.86 else "rect") if aspect < 1.2 else ("oval" if ratio < 0.86 else "rect")
    if shape not in ("round", "rect", "oval"):
        raise ForgeError("plinth shape must be 'round', 'rect', 'oval' or 'auto'")
    if shape == "round":
        circ = shapely.minimum_bounding_circle(hull)
        cen = np.asarray(circ.centroid.coords[0])
        rr = float(np.max(np.linalg.norm(np.asarray(hull.exterior.coords) - cen, axis=1))) + margin
        ang = 0.0
        cs = _circle(rr, seg=160)
        A = B = rr
        front = lambda u: (-math.sqrt(max(rr * rr - u * u, 1e-9)), u / math.sqrt(max(rr * rr - u * u, 1e-9)))  # noqa
        max_w = 1.3 * rr
        dims = [2 * rr, 2 * rr, h]
    else:
        lc = np.array([(lx0 + lx1) / 2, (ly0 + ly1) / 2])
        ca, sa = math.cos(math.radians(ang)), math.sin(math.radians(ang))
        cen = cen + np.array([[ca, -sa], [sa, ca]]) @ lc
        loc = loc - lc
        if shape == "rect":
            A, B = lw / 2 + margin, lh / 2 + margin
            rcorner = min(3.0, A / 3, B / 3)
            cs = _rect(2 * A, 2 * B, 0, 0, rcorner)
            front = lambda u: (-B, 0.0)  # noqa: E731
            max_w = 2 * (A - rcorner) - 2 * ch - 2
        else:
            s = float(np.max(np.sqrt((loc[:, 0] / max(lw / 2, 1e-6)) ** 2 + (loc[:, 1] / max(lh / 2, 1e-6)) ** 2)))
            A, B = s * lw / 2 + margin, s * lh / 2 + margin
            cs = _circle(1.0, seg=160).scale([A, B])
            front = lambda u: (-B * math.sqrt(max(1 - (u / A) ** 2, 1e-9)),  # noqa: E731
                               B * u / (A * A * math.sqrt(max(1 - (u / A) ** 2, 1e-9))))
            max_w = 1.3 * A
        dims = [2 * A, 2 * B, h]
    plinth = mf.Manifold.batch_hull([_prism(cs.offset(-e), 0, 0.01), _prism(cs, e, h - ch), _prism(cs.offset(-ch), h - 0.01, h)])
    text_info = None
    if text:
        band = (h - ch) - e
        size = num(p, "textSizeMm", min(6.0, band - 1.0), lo=1.0, hi=100)
        size = min(size, band - 1.0)
        if size <= 0.8:
            warnings.append("plinth is too low for text; text skipped")
        else:
            zc = e + band / 2
            tool, size = _front_text(str(text), size, tmode, front, zc, max_w, shape != "rect", warnings)
            plinth = plinth - tool if tmode == "engrave" else plinth + tool
            text_info = {"text": str(text), "mode": tmode, "sizeMm": round(size, 2),
                         "depthMm" if tmode == "engrave" else "heightMm": 0.6 if tmode == "engrave" else 0.8}
    plinth = plinth.rotate([0.0, 0.0, float(ang)]).translate([float(cen[0]), float(cen[1]), 0.0])
    model = man.translate([0.0, 0.0, h - sink])
    try:
        sec = man.slice(sink + 0.05).area()
    except Exception:
        sec = 0.0
    if sec < 10:
        warnings.append(f"model touches the plinth with only {sec:.1f} mm^2; consider flattening its base")
    res = model + plinth
    desc = f"{shape} plinth {dims[0]:.1f} x {dims[1]:.1f} x {h:.1f} mm (model sunk {sink} mm)"
    if text_info:
        desc += f" with {text_info['mode']}d text '{text_info['text']}'"
    return res, {"added": desc, "shape": shape, "plinthMm": [round(x, 3) for x in dims],
                 "text": text_info}, []


def _addon_nameplate(g, man, p, warnings):
    text = str(p.get("text") or "").strip()
    if not text:
        raise ForgeError("nameplate needs params.text")
    size = num(p, "heightMm", 6.0, lo=2, hi=100)
    pt = num(p, "plateThicknessMm", 2.4, lo=1.0, hi=30)
    th = num(p, "textHeightMm", 0.8, lo=0.3, hi=10)
    pad = num(p, "paddingMm", 3.0, lo=1, hi=50)
    position = _choice(p, "position", ("front", "below"), "front")
    txt = _text_cs(text, size)
    tx0, ty0, tx1, ty1 = txt.bounds()
    pw, ph = (tx1 - tx0) + 2 * pad, (ty1 - ty0) + 2 * pad
    lo, hi = _bbox(man)
    fx0, fy0, fx1, fy1 = lo[0], lo[1], hi[0], hi[1]
    sink = 0.4
    extra = []
    if position == "front":
        try:
            foot = _cs_to_shapely(man.slice(0.2))
        except Exception:
            foot = shapely.Polygon()
        band = shapely.box(-pw / 2, fy0 - 1, pw / 2, fy1 + 1)
        inter = foot.intersection(band) if not foot.is_empty else foot
        if inter.is_empty:
            warnings.append("model barely touches the bed near the front; nameplate placed below instead")
            position = "below"
        else:
            back = inter.bounds[1] + 2.0
            yc = back - ph / 2
            plate_cs = _rect(pw, ph, 0, yc, 2.0)
            ov = _cs_to_shapely(plate_cs).intersection(foot).area
            if ov < 4.0:
                warnings.append("only a small overlap with the model; nameplate placed below instead")
                position = "below"
            else:
                plate = _prism(plate_cs, 0, pt)
                letters = _prism(txt.translate([0.0, float(yc)]), pt - 0.2, pt + th)
                res = man + plate + letters
                return res, {"added": f"front nameplate {pw:.1f} x {ph:.1f} mm with raised '{text}'",
                             "plateMm": [round(pw, 2), round(ph, 2), pt], "position": "front",
                             "overlapMm2": round(ov, 2)}, extra
    m = 3.0
    x0, x1 = min(fx0 - m, -pw / 2), max(fx1 + m, pw / 2)
    y_front = fy0 - m - ph
    y1 = fy1 + m
    plate_cs = _rect(x1 - x0, y1 - y_front, (x0 + x1) / 2, (y_front + y1) / 2, 2.0)
    plate = _prism(plate_cs, 0, pt)
    letters = _prism(txt.translate([0.0, float(y_front + ph / 2)]), pt - 0.2, pt + th)
    res = man.translate([0.0, 0.0, pt - sink]) + plate + letters
    return res, {"added": f"base plate {x1 - x0:.1f} x {y1 - y_front:.1f} mm with raised '{text}' in front",
                 "plateMm": [round(x1 - x0, 2), round(y1 - y_front, 2), pt], "position": "below"}, extra


def _addon_keyring(g, man, p, warnings):
    od = num(p, "outerDiameterMm", 10.0, lo=3, hi=100)
    idm = num(p, "innerDiameterMm", 5.0, lo=1, hi=95)
    T = num(p, "thicknessMm", 3.0, lo=0.8, hi=50)
    ov = num(p, "overlapMm", 2.0, lo=2.0, hi=50)
    if idm >= od - 1.6:
        raise ForgeError("innerDiameterMm must be at least 1.6 mm smaller than outerDiameterMm")
    V = np.asarray(g.vertices)
    if p.get("at") is not None:
        at = vec(p["at"], 3, "at")
        cp, _, tri = trimesh.proximity.closest_point(g, at[None])
        pt = cp[0]
        n = np.asarray(g.face_normals[int(tri[0])], float)
    else:
        zt = V[:, 2].max()
        top = V[V[:, 2] >= zt - 0.3]
        pt = np.array([top[:, 0].mean(), top[:, 1].mean(), zt])
        n = np.array([0.0, 0.0, 1.0])
    n = n / max(np.linalg.norm(n), 1e-12)
    if abs(n[2]) > 0.7:
        xy = V[:, :2] - V[:, :2].mean(0)
        w, ev = np.linalg.eigh(xy.T @ xy)
        axis = np.array([ev[0, 0], ev[1, 0], 0.0])  # thin horizontal direction
    else:
        axis = np.cross(n, [0, 0, 1.0])
    axis /= np.linalg.norm(axis)
    e2 = n - axis * float(n @ axis)
    e2 /= np.linalg.norm(e2)
    e1 = np.cross(e2, axis)
    Rm = np.column_stack([e1, e2, axis])

    def place(center, solid):
        M = np.hstack([Rm, np.asarray(center, float)[:, None]])
        return solid.transform(M)

    ring_local = _prism(_circle(od / 2, seg=64) - _circle(idm / 2, seg=64), -T / 2, T / 2)
    hole_local = _prism(_circle(idm / 2, seg=64), -T / 2 - 1, T / 2 + 1)
    off = od / 2 - ov
    for _ in range(12):
        hole = place(pt + n * off, hole_local)
        if (hole ^ man).volume() < 0.01:
            break
        off += 0.5
    actual_ov = od / 2 - off
    if actual_ov < 2.0:
        warnings.append(f"keyring overlap reduced to {actual_ov:.1f} mm to keep the hole clear")
    ring = place(pt + n * off, ring_local)
    fused = (ring ^ man).volume()
    if fused <= 0.05:
        warnings.append("keyring loop does not fuse with the model")
    res = man + ring
    center = pt + n * off
    return res, {"added": f"keyring loop OD {od:g} / ID {idm:g} / {T:g} mm", "overlapMm": round(actual_ov, 3),
                 "fusedVolumeMm3": round(fused, 3), "at": [round(float(x), 3) for x in center],
                 "axis": [round(float(x), 4) for x in axis]}, [("at", None)]


SCREWS_KEYHOLE = {"M3": (7.0, 3.5), "M4": (8.0, 4.5)}


def _addon_wallmount(g, man, p, warnings):
    screw = _choice(p, "screw", tuple(SCREWS_KEYHOLE), "M3")
    head, shaft = SCREWS_KEYHOLE[screw]
    head = num(p, "headDiameterMm", head, lo=3, hi=30)
    shaft = num(p, "shaftDiameterMm", shaft, lo=1.5, hi=head - 1)
    lip = num(p, "lipMm", 2.0, lo=1.0, hi=10)
    hd = num(p, "headDepthMm", 3.0, lo=1.5, hi=10)
    slot = num(p, "slotLengthMm", head + 2.0, lo=head / 2, hi=60)
    floor = num(p, "floorMm", 1.2, lo=0.8, hi=10)
    lo, hi = _bbox(man)
    width = hi[0] - lo[0]
    count = _int(p, "count", 2 if width >= 60 else 1, 1, 4)
    D = lip + hd
    rh = head / 2
    outline = _circle(rh, seg=48) + _stadium(head, 0, 0, 0, slot)
    region_cs = outline.offset(floor, mf.JoinType.Round)
    rx0, ry0, rx1, ry1 = region_cs.bounds()
    yb = hi[1]

    def tf(x, z, y_back):  # local (u, v, t) -> world, t = depth into the back face
        return np.array([[1.0, 0, 0, x], [0, 0, -1.0, y_back], [0, 1.0, 0, z]])

    def feasible(x, z):
        samples = [(x + u, z + v) for u in (rx0 + 0.3, 0.0, rx1 - 0.3) for v in (ry0 + 0.3, slot / 2, ry1 - 0.3)]
        hits = []
        for sx, sz in samples:
            hs = man.ray_cast((sx, yb + 1.0, sz), (sx, lo[1] - 1.0, sz))
            if not hs:
                return None
            hp = hs[0]
            nrm = np.asarray(hp.normal, float)
            if nrm[1] < 0.8:
                return None
            hits.append(float(hp.position[1]))
        y_back = max(hits)
        spread = y_back - min(hits)
        if spread > 0.5:
            return None
        region = _prism(region_cs, spread, D + floor).transform(tf(x, z, y_back))
        if _inside_frac(region, man) > 0.002:
            return None
        return y_back

    z_top = hi[2] - (ry1 + 1.0)
    z_bot = lo[2] - ry0 + 1.0
    if z_top < z_bot:
        raise ForgeError("model is too small for a keyhole slot")
    zs = np.arange(z_top, z_bot - 1e-9, -2.0)
    zs = zs[: max(1, int(len(zs) * 0.75))]
    chosen = None
    if count == 1:
        xs = [0.0] + [s * k for k in np.arange(2.0, width / 2, 2.0) for s in (1, -1)]
        cx = (lo[0] + hi[0]) / 2
        for z in zs:
            for dx in xs:
                yb_ = feasible(cx + dx, z)
                if yb_ is not None:
                    chosen = [(cx + dx, z, yb_)]
                    break
            if chosen:
                break
    else:
        cx = (lo[0] + hi[0]) / 2
        half_max = width / 2 - rx1 - 1.0
        half_min = rx1 + floor + 2.0
        cand_half = np.arange(half_max, half_min - 1e-9, -2.0) if half_max >= half_min else []
        for z in zs:
            for hx in cand_half:
                xs = np.linspace(cx - hx, cx + hx, count)
                got = []
                for x in xs:
                    yb_ = feasible(x, z)
                    if yb_ is None:
                        break
                    got.append((x, z, yb_))
                if len(got) == count:
                    chosen = got
                    break
            if chosen:
                break
    if not chosen:
        raise ForgeError("no flat back area is thick enough for a keyhole "
                         f"(needs {D + floor:.1f} mm of material behind a flat +Y face); "
                         "flatten the back or thicken the model first")
    tools = []
    for x, z, y_back in chosen:
        M = tf(x, z, y_back)
        tools.append(_prism(_circle(rh, seg=48), -1.0, D).transform(M))
        tools.append(_prism(_stadium(shaft, 0, 0, 0, slot), -1.0, lip + 0.01).transform(M))
        tools.append(_prism(_stadium(head, 0, 0, 0, slot), lip, D).transform(M))
    res = man - mf.Manifold.batch_boolean(tools, mf.OpType.Add)
    holes = [{"at": [round(x, 3), round(y, 3), round(z, 3)], "screw": screw} for x, z, y in chosen]
    return res, {"added": f"{len(chosen)} keyhole slot(s) for {screw} screws on the back (+Y) face",
                 "keyholes": holes, "depthMm": round(D, 3), "slotLengthMm": round(slot, 3),
                 "headDiameterMm": head, "shaftDiameterMm": shaft}, [("keyholes", "at")]


def _addon_magnet(g, man, p, warnings):
    d = num(p, "diameterMm", 6.0, lo=1, hi=100)
    h = num(p, "depthMm", 3.0, lo=0.5, hi=50)
    n = _int(p, "count", 2, 1, 64)
    tol = num(p, "clearanceMm", 0.2, lo=0, hi=2)
    wall = num(p, "wallMm", 1.6, lo=0.8, hi=20)
    ceil_ = num(p, "ceilingMm", 1.0, lo=0.4, hi=20)
    D, H = d + tol, h + tol
    try:
        bottom = _cs_to_shapely(man.slice(0.05))
    except Exception:
        bottom = shapely.Polygon()
    if bottom.is_empty:
        raise ForgeError("model has no flat bottom face at z=0 for magnet pockets")
    allowed = bottom.buffer(-(D / 2 + wall))
    if allowed.is_empty:
        raise ForgeError(f"bottom face is too small for a {D:.1f} mm pocket with {wall} mm walls")

    def valid(pt):
        reg = _prism(_circle(D / 2 + wall, pt[0], pt[1], 48), 0.05, H + ceil_)
        return _inside_frac(reg, man) < 0.002

    spacing = D + wall
    chosen: list[np.ndarray] = []
    if n == 1:
        q, _ = _pole(allowed)
        if valid(q):
            chosen = [q]
    if not chosen:
        pts = _grid_points(allowed, target=1500)
        cen = np.array(allowed.centroid.coords[0])
        score = np.linalg.norm(pts - cen, axis=1) if n > 1 else -np.linalg.norm(pts - cen, axis=1)
        tries = 0
        while len(chosen) < n and tries < 60:
            k = int(np.argmax(score))
            if chosen and score[k] < spacing:
                break
            if score[k] == -np.inf:
                break
            tries += 1
            if valid(pts[k]):
                chosen.append(pts[k])
                dd = np.linalg.norm(pts - pts[k], axis=1)
                score = dd if len(chosen) == 1 else np.minimum(score, dd)
                for q in chosen:
                    score[np.linalg.norm(pts - q, axis=1) < 1e-9] = -np.inf
            else:
                score[k] = -np.inf
    if not chosen:
        raise ForgeError("no place on the bottom face has enough material for a magnet pocket")
    if len(chosen) < n:
        warnings.append(f"only {len(chosen)} of {n} magnet pockets fit with {wall} mm walls")
    tools = [_prism(_circle(D / 2, q[0], q[1], 64), -1.0, H) for q in chosen]
    res = man - mf.Manifold.batch_boolean(tools, mf.OpType.Add)
    pockets = [{"at": [round(float(q[0]), 3), round(float(q[1]), 3), 0.0], "diameterMm": round(D, 3),
                "depthMm": round(H, 3)} for q in chosen]
    return res, {"added": f"{len(chosen)} magnet pocket(s) {D:.1f} x {H:.1f} mm in the bottom face",
                 "pockets": pockets}, [("pockets", "at")]


ADDONS = {"plinth": _addon_plinth, "nameplate": _addon_nameplate, "keyring": _addon_keyring,
          "wallmount": _addon_wallmount, "magnetBase": _addon_magnet}


def addon(a: dict) -> dict:
    _need()
    src = in_path(a, "in")
    out = out_path(a)
    kind = a.get("kind")
    if kind not in ADDONS:
        raise ForgeError(f"'kind' must be one of {', '.join(ADDONS)}, got {kind!r}")
    params = a.get("params") or {}
    if not isinstance(params, dict):
        raise ForgeError("'params' must be an object")
    warnings: list[str] = []
    g, man = _load_solid(src, warnings)
    man, d = _seat(man)
    g = g.copy()
    g.apply_translation(d)
    vol0 = man.volume()
    res, info, shift_keys = ADDONS[kind](g, man, params, warnings)
    res = _ok(res, kind)
    res, d2 = _seat(res)
    for key, sub in shift_keys:  # report positions in output coordinates
        items = info.get(key)
        if items is None:
            continue
        if sub is None:
            info[key] = [round(float(x + dd), 3) for x, dd in zip(items, d2)]
        else:
            for it in items:
                it[sub] = [round(float(x + dd), 3) for x, dd in zip(it[sub], d2)]
    s = _write(res, out, kind, warnings)
    return {**s, "path": out, "paths": [out], "kind": kind, **info,
            "volumeChangeCm3": round((res.volume() - vol0) / 1000.0, 4), "warnings": warnings}


# ================================================================== templates

def _ring_shell(K: int, zs: np.ndarray, r_in, r_out, what: str):
    """Closed tube between radius functions r_in(theta, z) and r_out(theta, z) (arrays (nz, K))."""
    th = np.arange(K) * (2 * math.pi / K)
    Zg, Tg = np.meshgrid(zs, th, indexing="ij")
    ro, ri = r_out(Tg, Zg), r_in(Tg, Zg)
    top = np.stack([ro * np.cos(Tg), ro * np.sin(Tg), Zg], -1)
    bot = np.stack([ri * np.cos(Tg), ri * np.sin(Tg), Zg], -1)
    return _grid_solid(top, bot, periodic=True, what=what)


def _tpl_planter(p, out, warnings, notes):
    dt = num(p, "topDiameterMm", 120.0, lo=20, hi=400)
    db = num(p, "bottomDiameterMm", 90.0, lo=20, hi=400)
    H = num(p, "heightMm", 100.0, lo=15, hi=400)
    wall = num(p, "wallMm", 2.0, lo=0.8, hi=20)
    floor = num(p, "bottomMm", 3.0, lo=0.8, hi=30)
    drain = num(p, "drainHoleMm", 10.0, lo=0, hi=100)
    style = _choice(p, "style", ("smooth", "ribbed", "faceted"), "smooth")
    nseg = _int(p, "segments", 8 if style == "faceted" else 24, 3, 200)
    saucer = bool(p.get("saucer", False))
    rb, rt = db / 2, dt / 2
    k = rt / rb
    alpha = math.atan2(abs(rt - rb), H)
    wall_h = wall / math.cos(alpha)
    if style == "smooth":
        cs = _circle(rb, seg=180)
        inner_join = mf.JoinType.Round
    elif style == "faceted":
        cs = mf.CrossSection.circle(rb, nseg)
        inner_join = mf.JoinType.Miter
    else:
        amp = num(p, "ribDepthMm", 1.5, lo=0.3, hi=10)
        th = np.linspace(0, 2 * math.pi, max(360, nseg * 16), endpoint=False)
        r = rb - amp / 2 + (amp / 2) * np.cos(nseg * th)
        cs = mf.CrossSection([np.column_stack([r * np.cos(th), r * np.sin(th)])])
        inner_join = mf.JoinType.Round
    outer = mf.Manifold.extrude(cs, H, max(1, int(H / 10)), 0.0, (k, k))
    s = lambda z: 1 + (k - 1) * z / H  # noqa: E731
    in0 = cs.scale([s(floor), s(floor)]).offset(-wall_h, inner_join)
    q = (rb * s(H + 1) - wall_h) / (rb * s(floor) - wall_h)
    inner = mf.Manifold.extrude(in0, H + 1 - floor, 0, 0.0, (q, q)).translate([0, 0, floor])
    pot = outer - inner
    if drain > 0:
        if drain / 2 > rb * s(floor) - wall_h - 2:
            raise ForgeError("drain hole is larger than the floor")
        pot = pot - mf.Manifold.cylinder(floor + 2, drain / 2, drain / 2, 64).translate([0, 0, -1])
    pot, _ = _seat(_ok(pot, "planter"))
    s_main = _write(pot, out, "planter", warnings)
    paths = [out]
    extra = {}
    if saucer:
        sr = max(rb, rb) + 8 + 2.0
        sh = num(p, "saucerHeightMm", 15.0, lo=5, hi=60)
        dish = mf.Manifold.cylinder(sh, sr, sr, 180) - mf.Manifold.cylinder(sh, sr - 2.0, sr - 2.0, 180).translate(
            [0, 0, 2.0])
        dish, _ = _seat(_ok(dish, "saucer"))
        sp = _suffixed(out, SPLIT_SUFFIX["saucer"])
        extra["saucerStats"] = _write(dish, sp, "saucer", warnings)
        extra["saucerPath"] = sp
        paths.append(sp)
    notes.append(f"{style} planter, wall {wall} mm, floor {floor} mm" + (f", {drain:g} mm drain hole" if drain else ""))
    return s_main, paths, extra


HOLDERS = {"E14": 29.0, "E27": 42.0, "LED": 56.0}


def _tpl_lampshade(p, out, warnings, notes):
    form = _choice(p, "shape", ("cylinder", "cone"), "cone")
    H = num(p, "heightMm", 120.0, lo=30, hi=400)
    d_big = num(p, "bottomDiameterMm", 140.0, lo=40, hi=400)
    d_small = num(p, "topDiameterMm", 90.0 if form == "cone" else d_big, lo=30, hi=400)
    if form == "cylinder":
        d_small = d_big
    wall = num(p, "wallMm", 1.2, lo=0.6, hi=10)
    holder = _choice(p, "holder", tuple(HOLDERS) + ("none",), "E27")
    pattern = _choice(p, "pattern", ("plain", "waves", "voronoi"), "plain")
    vase = bool(p.get("vaseMode", False))
    hole_d = num(p, "holeDiameterMm", HOLDERS.get(holder, 0.0), lo=0, hi=300)
    ring_t = num(p, "ringThicknessMm", 3.0, lo=1.2, hi=10)
    r0, r1 = d_small / 2, d_big / 2  # z = 0 is the holder end (printed on the bed)
    ro = lambda z: r0 + (r1 - r0) * z / H  # noqa: E731
    alpha = math.atan2(abs(r1 - r0), H)
    wn = wall / math.cos(alpha)
    paths = [out]
    if vase and pattern == "plain":
        cs = _circle(r0, seg=180)
        shade = mf.Manifold.extrude(cs, H, 0, 0.0, (r1 / r0, r1 / r0))
        notes.append("vaseMode: solid body; slice with spiral vase mode on (no holder ring possible)")
    else:
        amp = num(p, "waveAmplitudeMm", 2.0, lo=0.2, hi=10) if pattern == "waves" else 0.0
        nw = _int(p, "waves", 12, 2, 60)
        lam = num(p, "waveLengthMm", H / 1.5, lo=5, hi=1000)
        z_fade0 = ring_t + 2.0

        def disp(T, Z):
            if amp == 0:
                return 0.0 * T
            f = np.clip((Z - z_fade0) / 8.0, 0, 1) * np.clip((H - Z) / 6.0, 0, 1)
            return amp * f * np.sin(nw * T + 2 * math.pi * Z / lam)

        zs = np.linspace(0, H, 2 if amp == 0 else max(3, int(H / 0.8)))
        K = 240 if amp == 0 else max(360, nw * 24)
        shade = _ring_shell(K, zs, lambda T, Z: ro(Z) - wn + disp(T, Z), lambda T, Z: ro(Z) + disp(T, Z), "lampshade")
        if pattern == "voronoi":
            strut = num(p, "strutMm", 3.0, lo=1.2, hi=20)
            cell = num(p, "cellMm", 16.0, lo=6, hi=100)
            rref = (r0 + r1) / 2 - wn / 2
            C = 2 * math.pi * rref
            z_lo, z_hi = ring_t + 8.0, H - 8.0
            if z_hi - z_lo < cell:
                raise ForgeError("lampshade too short for a voronoi pattern")
            rng = np.random.default_rng(int(p.get("seed", 7)))
            nseed = max(6, int(C * (z_hi - z_lo) / (cell * cell)))
            sp = np.column_stack([rng.uniform(0, C, nseed), rng.uniform(z_lo - cell / 2, z_hi + cell / 2, nseed)])
            allp = np.vstack([sp + [dx, 0] for dx in (-C, 0, C)])
            vor = shapely.voronoi_polygons(shapely.MultiPoint(allp), extend_to=shapely.box(-2 * C, -H, 3 * C, 2 * H))
            band = shapely.box(-2 * C, z_lo, 3 * C, z_hi)
            holes = []
            for cellp in shapely.get_parts(vor):
                cx = cellp.centroid.x
                if not (0 <= cx < C):
                    continue
                q = cellp.buffer(-strut / 2, join_style="round").intersection(band)
                if q.is_empty or q.area < 8:
                    continue
                holes.append(q.simplify(0.2))
            if not holes:
                raise ForgeError("voronoi pattern produced no openings")
            hcs = _shapely_to_cs(shapely.union_all(holes))
            tool = mf.Manifold.extrude(hcs, wn + 4.0).refine_to_length(2.0)

            def wf(pt):
                u, z, tt = pt
                th_ = u / rref
                rho = ro(z) - wn - 2.0 + tt
                return (rho * math.cos(th_), rho * math.sin(th_), z)

            shade = shade - tool.warp(wf)
            notes.append(f"voronoi: {len(holes)} openings, struts {strut} mm")
        if holder != "none" and hole_d > 0:
            ring_r_out = hole_d / 2 + 5.0
            if ring_r_out > r0 - wn - 6:
                raise ForgeError(f"the {holder} holder ring does not fit inside a {d_small:.0f} mm opening")
            ring = _prism(_circle(ring_r_out, seg=128) - _circle(hole_d / 2, seg=128), 0, ring_t)
            spokes = [_prism(_rect(r0 - wn / 2 - ring_r_out + 2.0, 5.0, (ring_r_out - 2.0 + r0 - wn / 2) / 2, 0), 0, ring_t)
                      .rotate([0, 0, float(k * 120)]) for k in range(3)]
            shade = shade + ring + mf.Manifold.batch_boolean(spokes, mf.OpType.Add)
            notes.append(f"{holder} holder ring (hole {hole_d:g} mm) with 3 spokes; printed holder-end down, "
                         "hang it the other way up")
        if pattern == "plain":
            notes.append("plain single wall: for spiral vase mode use vaseMode=true (no holder ring)")
    shade, _ = _seat(_ok(shade, "lampshade"))
    s = _write(shade, out, "lampshade", warnings)
    if wall < 1.0:
        warnings.append("walls under 1.0 mm are fragile")
    return s, paths, {"holeDiameterMm": hole_d if holder != "none" else None}


def _tpl_vase(p, out, warnings, notes):
    H = num(p, "heightMm", 150.0, lo=20, hi=400)
    R = num(p, "baseRadiusMm", 40.0, lo=10, hi=200)
    twist = num(p, "twistDeg", 90.0, lo=-720, hi=720)
    lobes = _int(p, "lobes", 5, 0, 24)
    depth = num(p, "lobeDepthMm", min(6.0, R / 4), lo=0, hi=R / 2)
    top = num(p, "topScale", 1.2, lo=0.3, hi=3)
    hollow = bool(p.get("hollow", False))
    th = np.linspace(0, 2 * math.pi, 360, endpoint=False)
    r = R + (depth * np.cos(lobes * th) if lobes else 0.0)
    cs = mf.CrossSection([np.column_stack([r * np.cos(th), r * np.sin(th)])])
    vase = mf.Manifold.extrude(cs, H, max(1, int(H / 1.0)), twist, (top, top))
    if hollow:
        wall = num(p, "wallMm", 1.6, lo=0.8, hi=10)
        floor = num(p, "bottomMm", 1.6, lo=0.8, hi=10)
        k = (H + 1.0) / H  # same linear twist/scale law, one mm taller so the top is open
        inner = mf.Manifold.extrude(cs.offset(-wall, mf.JoinType.Round), H + 1.0, max(1, int(H / 1.0)),
                                    twist * k, (1 + (top - 1) * k, 1 + (top - 1) * k))
        big = 4 * R * max(1.0, top)
        inner = inner ^ mf.Manifold.cube([big, big, H + 2]).translate([-big / 2, -big / 2, floor])
        vase = vase - inner
        notes.append("hollow vase (no vase mode needed)")
    else:
        notes.append("solid body designed for spiral vase mode: enable 'Spiral vase' in the slicer "
                     "(single wall, solid bottom layers)")
    vase, _ = _seat(_ok(vase, "vase"))
    s = _write(vase, out, "vase", warnings)
    return s, [out], {}


def _ring_tab(cs, hole_d: float, wall: float, side: str = "left"):
    """Add a ring tab with a hole at the outline's topmost ('top') or leftmost ('left') point.

    -> (outline with tab, hole CrossSection). The hole sits fully outside the original outline.
    """
    if side not in ("top", "left"):
        raise ForgeError("ringSide must be 'top' or 'left'")
    geom = _cs_to_shapely(cs)
    ring = np.vstack([np.asarray(shapely.segmentize(pg.exterior, 0.5).coords)
                      for pg in shapely.get_parts(geom) if not pg.is_empty])
    rh = hole_d / 2
    rt = rh + wall
    if side == "top":
        k = int(np.argmax(ring[:, 1] - 1e-6 * np.abs(ring[:, 0] - ring[:, 0].mean())))
        px, py = ring[k]
        cx, cy = px, py + rh + 1.0
        ax, ay = px, py - 2.0
    else:
        k = int(np.argmin(ring[:, 0] + 1e-6 * np.abs(ring[:, 1] - ring[:, 1].mean())))
        px, py = ring[k]
        cx, cy = px - rh - 1.0, py
        ax, ay = px + 2.0, py
    tab = mf.CrossSection.batch_hull([_circle(rt, cx, cy, 64), _circle(min(rt * 0.8, 3.0), ax, ay, 48)])
    full = cs + tab
    if len(full.decompose()) > len(cs.decompose()):
        full = (cs + tab).hull()
    return full, _circle(rh, cx, cy, 64)


def _tpl_keychain(p, out, warnings, notes):
    hole_d = num(p, "holeDiameterMm", 4.5, lo=2, hi=20)
    ring_wall = num(p, "ringWallMm", 2.5, lo=1.2, hi=10)
    if p.get("image"):
        img = in_path(p, "image")
        W = num(p, "widthMm", 40.0, lo=10, hi=300)
        depth = num(p, "depthMm", 1.5, lo=0.3, hi=10)
        base = num(p, "baseMm", 2.5, lo=1.0, hi=10)
        man, outline, info = _relief_build(img, W, depth, base, "emboss", True, num(p, "resolutionMm", 0.2, lo=0.05, hi=2),
                                           num(p, "marginMm", 2.0, lo=0.5, hi=20), bool(p.get("invert", False)),
                                           notes, warnings)
        full, hole = _ring_tab(outline, hole_d, ring_wall, p.get("ringSide", "top"))
        man = man + _prism(full, 0, base)
        man = man - _prism(hole, -1, base + depth + 2)
        extra = {"fromImage": True, **info}
    else:
        text = str(p.get("text") or "").strip()
        if not text:
            raise ForgeError("keychain needs params.text or params.image")
        size = num(p, "fontSizeMm", 8.0, lo=3, hi=60)
        plate_t = num(p, "plateThicknessMm", 3.0, lo=1.0, hi=20)
        text_h = num(p, "textHeightMm", 1.2, lo=0.4, hi=10)
        pad = num(p, "paddingMm", 2.5, lo=1.0, hi=20)
        txt = _text_cs(text, size)
        outline, _ = _connected(txt.offset(pad, mf.JoinType.Round))
        full, hole = _ring_tab(outline, hole_d, ring_wall, p.get("ringSide", "left"))
        man = _prism(full, 0, plate_t) + _prism(txt, plate_t - 0.2, plate_t + text_h)
        man = man - _prism(hole, -1, plate_t + text_h + 1)
        extra = {"fromImage": False, "text": text, "fontSizeMm": size}
    man, _ = _seat(_ok(man, "keychain"))
    s = _write(man, out, "keychain", warnings)
    notes.append("print flat; switch filament at the plate top for two-colour text")
    return s, [out], extra


TEMPLATES = {"planter": _tpl_planter, "lampshade": _tpl_lampshade, "vase": _tpl_vase, "keychain": _tpl_keychain}


def template(a: dict) -> dict:
    _need()
    kind = a.get("kind")
    if kind not in TEMPLATES:
        raise ForgeError(f"'kind' must be one of {', '.join(TEMPLATES)}, got {kind!r}")
    out = out_path(a)
    params = a.get("params") or {}
    if not isinstance(params, dict):
        raise ForgeError("'params' must be an object")
    warnings: list[str] = []
    notes: list[str] = []
    s, paths, extra = TEMPLATES[kind](params, out, warnings, notes)
    return {**s, "path": out, "paths": paths, "kind": kind, **extra, "notes": notes, "warnings": warnings}


OPS = {
    "addon": addon,
    "lithophane": lithophane,
    "relief": relief,
    "thread": thread,
    "snapfit": snapfit,
    "hinge": hinge,
    "template": template,
}
