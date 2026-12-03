"""Maker generators: ready-to-print "popular" objects (the kind of thing a maker library offers).

One op (see OPS at the bottom):
  maker  - kind = gridfinityBin | gridfinityBaseplate | deskOrganizer | sign | flexiSnake | lightbox | shadowbox

  maker({"kind": K, "out": "/abs/x.stl", "params": {...}, "image"?: "/abs/img.png"})
    -> {**MeshStats, "path", "paths", "kind", "notes", "warnings", **extra}

Conventions follow create.py: mm, Z up, outputs seated on the bed (z=0) and XY-centred, every solid built with
manifold3d (closed 2-manifolds). Multi-colour kinds return `layerColors`: [{"zFrom": mm, "slot": n}, ...] meaning
"from this height up, print with AMS slot n".
"""
from __future__ import annotations

import math

import numpy as np
import shapely
import shapely.affinity

from .assembly import _text_cs
from .common import ForgeError, in_path, num, out_path
from .create import (TRI_BUDGET, _choice, _circle, _cs_to_shapely, _gauss, _grid_solid, _int, _load_image, _need,
                     _ok, _prism, _rect, _resize, _seat, _shapely_to_cs, _suffixed, _write)

try:
    import manifold3d as mf  # type: ignore
except Exception:  # pragma: no cover
    mf = None

SQ2 = math.sqrt(2.0)


# ================================================================== small helpers

def _loft(levels):
    """Convex hull through (z, CrossSection) levels (each level convex) -> Manifold."""
    pts = []
    for z, cs in levels:
        for poly in cs.to_polygons():
            p = np.asarray(poly, float)
            pts.append(np.column_stack([p, np.full(len(p), float(z))]))
    return mf.Manifold.hull_points(np.vstack(pts))


def _loft_stack(levels):
    """Stack of convex lofts between consecutive (z, CrossSection) levels: follows profiles that are not
    convex overall (e.g. 45 deg / vertical / 45 deg)."""
    segs = [_loft([levels[i], levels[i + 1]]) for i in range(len(levels) - 1) if levels[i + 1][0] > levels[i][0]]
    return _union(segs)


def _union(parts):
    parts = [p for p in parts if p is not None and not p.is_empty()]
    if not parts:
        return None
    return parts[0] if len(parts) == 1 else mf.Manifold.batch_boolean(parts, mf.OpType.Add)


def _yz_prism(cs, x0: float, x1: float):
    """Extrude a CrossSection drawn in the (y, z) plane along X from x0 to x1."""
    pr = mf.Manifold.extrude(cs, float(x1 - x0))
    return pr.transform(np.array([[0.0, 0.0, 1.0, float(x0)], [1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0]]))


def _poly(pts):
    return mf.CrossSection([np.asarray(pts, float)], mf.FillRule.Positive)


def _hexcol(rgb) -> str:
    r, g, b = (int(round(255 * min(1.0, max(0.0, float(v))))) for v in rgb)
    return f"#{r:02x}{g:02x}{b:02x}"


def _load_rgb(path: str) -> np.ndarray:
    """RGB in [0,1] (h, w, 3), transparency composited on white, EXIF orientation applied."""
    from PIL import Image, ImageOps
    im = ImageOps.exif_transpose(Image.open(path))
    arr = np.asarray(im.convert("RGBA"), np.float64) / 255.0
    a = arr[..., 3:4]
    return arr[..., :3] * a + (1.0 - a)


def _crop_to_aspect(arr: np.ndarray, aspect: float) -> np.ndarray:
    """Centre-crop a (h, w, ...) array to width/height = aspect."""
    h, w = arr.shape[:2]
    if w / h > aspect:
        nw = max(2, int(round(h * aspect)))
        x0 = (w - nw) // 2
        return arr[:, x0:x0 + nw]
    nh = max(2, int(round(w / aspect)))
    y0 = (h - nh) // 2
    return arr[y0:y0 + nh]


def _min_gap_bodies(bodies, search: float) -> float:
    """Smallest gap between any two bodies (pairs whose boxes are farther apart than `search` are skipped)."""
    best = search
    boxes = [np.array(b.bounding_box()) for b in bodies]
    for i in range(len(bodies)):
        for j in range(i + 1, len(bodies)):
            lo = np.maximum(boxes[i][:3], boxes[j][:3])
            hi = np.minimum(boxes[i][3:], boxes[j][3:])
            if np.any(lo - hi > search):
                continue
            best = min(best, float(bodies[i].min_gap(bodies[j], search)))
    return best


# ================================================================== Gridfinity

GF_PITCH = 42.0
GF_UNIT_H = 7.0
GF_CLEAR = 0.25            # per side: bin outer = 42 * n - 0.5
GF_R_BIN = 3.75            # bin outer corner radius
GF_R_PLATE = 4.0           # baseplate outer / pocket top corner radius
GF_FOOT = (0.8, 1.8, 2.15)       # bin foot from the bottom: 45 deg, vertical, 45 deg  (4.75 mm)
GF_POCKET = (0.7, 1.8, 2.15)     # baseplate receptacle from the bottom                (4.65 mm)
GF_LIP_FLAT = 0.4          # flat top of the stacking lip (instead of a knife edge)
GF_PLATE_FLAT = 0.1        # baseplate rim/ridges end in a 0.1 mm flat instead of a knife edge
GF_MAGNET = (6.5, 2.4)     # pocket diameter x depth (6 x 2 mm magnets)
GF_MAGNET_OFF = 13.0


def _gf_rr(w: float, d: float, r: float, inset: float, x: float = 0.0, y: float = 0.0):
    """Rounded rectangle w x d (corner r) shrunk by `inset` (negative grows) -- an exact offset of the outline."""
    return _rect(w - 2 * inset, d - 2 * inset, x, y, max(0.05, r - inset))


def _gf_foot(cx: float, cy: float, top_extra: float = 0.3, eps: float = 0.02):
    """One foot, 0.02 mm inside the bin wall (its top runs on into the body without coincident faces)."""
    a, b, c = GF_FOOT
    s = GF_PITCH - 2 * GF_CLEAR
    h = a + b + c
    lv = [(0.0, a + c), (a, c), (a + b, c), (h, 0.0), (h + top_extra, 0.0)]
    return _loft_stack([(z, _gf_rr(s, s, GF_R_BIN, d + eps, cx, cy)) for z, d in lv])


def _gf_cells(nx: int, ny: int):
    return [((i - (nx - 1) / 2) * GF_PITCH, (j - (ny - 1) / 2) * GF_PITCH) for i in range(nx) for j in range(ny)]


def _gridfinity_bin(p, a, out, warnings, notes):
    nx = _int(p, "unitsX", 2, 1, 8)
    ny = _int(p, "unitsY", 1, 1, 8)
    hu = _int(p, "heightUnits", 6, 2, 20)
    dxn = _int(p, "dividersX", 0, 0, 4 * nx)
    dyn = _int(p, "dividersY", 0, 0, 4 * ny)
    magnets = bool(p.get("magnets", False))
    lip = bool(p.get("lip", True))
    label = bool(p.get("label", False))
    scoop = bool(p.get("scoop", False))
    wall = num(p, "wallMm", 1.2, lo=0.8, hi=2.4)
    floor_t = num(p, "floorMm", 1.2, lo=0.8, hi=5.0)

    Wo, Do = nx * GF_PITCH - 2 * GF_CLEAR, ny * GF_PITCH - 2 * GF_CLEAR
    foot_h = sum(GF_FOOT)
    H = GF_UNIT_H * hu
    la, lb, lc = GF_POCKET                     # the lip is the baseplate receptacle, truncated at the top
    lip_d = la + lc - GF_CLEAR                 # 2.6: lip inset at its base (relative to the bin outer wall)
    lip_h = (la + lb + lc - GF_CLEAR) - GF_LIP_FLAT if lip else 0.0   # 4.4 - flat
    top = H + lip_h
    z_floor = foot_h + floor_t
    if z_floor > H - 3:
        raise ForgeError("bin is too low for its floor")

    outer = _gf_rr(Wo, Do, GF_R_BIN, 0.0)
    body = _prism(outer, foot_h, top)
    feet = [_gf_foot(cx, cy) for cx, cy in _gf_cells(nx, ny)]
    solid = _union([body] + feet)

    def ins(d):
        return _gf_rr(Wo, Do, GF_R_BIN, d)

    cav = [_prism(ins(wall), z_floor, (H - (lip_d - wall)) if lip else top + 1.0)]
    if lip:
        # 45 deg support from the wall up to the lip base, then the receptacle profile (0.7 / 1.8 / 1.9 at 45)
        z0 = H - (lip_d - wall)
        cav.append(_loft([(z0, ins(wall)), (H, ins(lip_d))]))
        cav.append(_loft([(H, ins(lip_d)), (H + la, ins(lip_d - la))]))
        cav.append(_prism(ins(lip_d - la), H + la, H + la + lb))
        z5 = H + la + lb
        cav.append(_loft([(z5, ins(lip_d - la)), (top, ins(GF_LIP_FLAT))]))
        cav.append(_prism(ins(GF_LIP_FLAT), top - 0.01, top + 1.0))
    solid = solid - _union(cav)

    # inside features stay below where a stacked bin's foot can reach (it sinks ~0.35 mm into the lip)
    z_in = H - 0.6
    xi0, xi1 = -Wo / 2 + wall, Wo / 2 - wall
    yi0, yi1 = -Do / 2 + wall, Do / 2 - wall
    feats = []
    for k in range(1, dxn + 1):
        x = xi0 + (xi1 - xi0) * k / (dxn + 1)
        feats.append(_prism(_rect(wall, Do - wall, x, 0.0), z_floor - 0.2, z_in))
    for k in range(1, dyn + 1):
        y = yi0 + (yi1 - yi0) * k / (dyn + 1)
        feats.append(_prism(_rect(Wo - wall, wall, 0.0, y), z_floor - 0.2, z_in))
    extra = {}
    if label:
        Ld = min(12.0, 0.4 * (yi1 - yi0))
        t = 1.2
        e = wall / 2
        prof = _poly([(yi1 - Ld, z_in - t), (yi1 + e, z_in - t - Ld - e), (yi1 + e, z_in), (yi1 - Ld, z_in)])
        feats.append(_yz_prism(prof, xi0 - e, xi1 + e))
        extra["labelShelfMm"] = round(Ld, 2)
    if scoop:
        comp_d = (yi1 - yi0 - dyn * wall) / (dyn + 1)
        Rs = min(15.0, 0.5 * (z_in - z_floor), 0.45 * comp_d)
        if Rs >= 2.0:
            e = wall / 2
            sq = _poly([(yi0 - e, z_floor - e), (yi0 + Rs, z_floor - e), (yi0 + Rs, z_floor + Rs), (yi0 - e, z_floor + Rs)])
            prof = sq - _circle(Rs, yi0 + Rs, z_floor + Rs, 96)
            feats.append(_yz_prism(prof, xi0 - e, xi1 + e))
            extra["scoopRadiusMm"] = round(Rs, 2)
        else:
            warnings.append("bin too small for a scoop; scoop skipped")
    if feats:
        solid = solid + (_union(feats) ^ _prism(outer, 0.0, top))
    if magnets:
        md, mh = GF_MAGNET
        holes = [_prism(_circle(md / 2, cx + sx * GF_MAGNET_OFF, cy + sy * GF_MAGNET_OFF, 64), -1.0, mh)
                 for cx, cy in _gf_cells(nx, ny) for sx in (-1, 1) for sy in (-1, 1)]
        solid = solid - _union(holes)
    solid, _ = _seat(_ok(solid, "gridfinity bin"))
    s = _write(solid, out, "gridfinity bin", warnings)
    notes.append(f"Gridfinity bin {nx}x{ny}x{hu}u: {Wo:.1f} x {Do:.1f} mm, {H:.0f} mm + {lip_h:.1f} mm stacking lip"
                 if lip else f"Gridfinity bin {nx}x{ny}x{hu}u: {Wo:.1f} x {Do:.1f} x {H:.0f} mm (no lip)")
    notes.append("print feet-down as generated, no supports; 0.2 mm layers, 2-3 walls, 15% infill")
    if magnets:
        notes.append("magnet pockets 6.5 x 2.4 mm under each foot corner: press-fit 6 x 2 mm magnets (dab of glue)")
    return s, [out], {"unitsMm": [round(Wo, 3), round(Do, 3)], "heightMm": round(top, 3), "lipMm": round(lip_h, 3),
                      "compartments": [dxn + 1, dyn + 1], **extra}


def _gridfinity_baseplate(p, a, out, warnings, notes):
    nx = _int(p, "unitsX", 3, 1, 8)
    ny = _int(p, "unitsY", 3, 1, 8)
    magnets = bool(p.get("magnets", False))
    W, D = nx * GF_PITCH, ny * GF_PITCH
    pa, pb, pc = GF_POCKET
    ph = pa + pb + pc
    zb = GF_MAGNET[1] + 0.8 if magnets else 0.0     # magnet plates get a floor under the receptacles
    ztop = zb + ph - GF_PLATE_FLAT
    plate = _prism(_gf_rr(W, D, GF_R_PLATE, 0.0), 0.0, ztop)
    s = GF_PITCH
    tools = []
    for cx, cy in _gf_cells(nx, ny):
        lv = [(zb, pa + pc), (zb + pa, pc), (zb + pa + pb, pc), (zb + ph, 0.0), (zb + ph + 1.0, -1.0)]
        if not magnets:
            lv = [(-1.0, pa + pc)] + lv
        tools.append(_loft_stack([(z, _gf_rr(s, s, GF_R_PLATE, d, cx, cy)) for z, d in lv]))
        if magnets:
            md, mh = GF_MAGNET
            for sx in (-1, 1):
                for sy in (-1, 1):
                    tools.append(_prism(_circle(md / 2, cx + sx * GF_MAGNET_OFF, cy + sy * GF_MAGNET_OFF, 64),
                                        zb - mh, zb + 0.5))
    plate = plate - _union(tools)
    plate, _ = _seat(_ok(plate, "gridfinity baseplate"))
    s_ = _write(plate, out, "gridfinity baseplate", warnings)
    notes.append(f"Gridfinity baseplate {nx}x{ny}: {W:.0f} x {D:.0f} x {ztop:.2f} mm"
                 + (" with 6.5 x 2.4 mm magnet pockets" if magnets else " (open frame, lightest)"))
    notes.append("print flat as generated, no supports; plates tile edge to edge on the 42 mm grid")
    return s_, [out], {"unitsMm": [W, D], "heightMm": round(ztop, 3), "pocketFloorMm": round(zb, 3)}


# ================================================================== desk organizer

def _desk_organizer(p, a, out, warnings, notes):
    W = num(p, "widthMm", 160.0, lo=40, hi=400)
    D = num(p, "depthMm", 100.0, lo=30, hi=400)
    H = num(p, "heightMm", 45.0, lo=10, hi=200)
    cols = _int(p, "columns", 3, 1, 12)
    rows = _int(p, "rows", 2, 1, 12)
    wall = num(p, "wallMm", 1.6, lo=0.8, hi=6)
    corner = num(p, "cornerMm", 6.0, lo=0, hi=40)
    n_cups = _int(p, "penCups", 0, 0, 8)
    floor_t = max(1.2, wall)
    outline = _rect(W, D, 0, 0, corner)
    body = _prism(outline, 0.0, H)
    y_back = D / 2 - wall
    extra: dict = {}
    cups = bores = band = None
    if n_cups:
        Rc = num(p, "penCupDiameterMm", 2 * min(W / (2 * n_cups) - 0.3, 0.3 * D, 22.0), lo=12, hi=120) / 2
        if 2 * Rc * n_cups > W - 0.6 or 2 * Rc > 0.6 * D:
            raise ForgeError("pen cups do not fit: use fewer or smaller cups (penCupDiameterMm)")
        Hc = num(p, "penCupHeightMm", max(H + 45.0, 90.0), lo=H, hi=300)
        yc = D / 2 - Rc - 0.2
        xs = [(i - (n_cups - 1) / 2) * (W / n_cups) for i in range(n_cups)]
        cups = _union([_prism(_circle(Rc, x, yc, 96), 0.0, Hc) for x in xs])
        bores = _union([_prism(_circle(Rc - wall, x, yc, 96), floor_t, Hc + 1.0) for x in xs])
        y_back = yc - Rc - wall                     # compartments end here
        # leftover space between the cups becomes extra pockets (thin cusps removed)
        bx0, bx1, by0, by1 = -W / 2 + wall, W / 2 - wall, y_back + wall, D / 2 - wall
        band_cs = mf.CrossSection.square([bx1 - bx0, by1 - by0], True).translate([(bx0 + bx1) / 2, (by0 + by1) / 2])
        for x in xs:
            band_cs = band_cs - _circle(Rc, x, yc, 96)
        band_cs = band_cs.offset(-2.0, mf.JoinType.Round).offset(2.0, mf.JoinType.Round)
        band_cs = band_cs ^ outline.offset(-wall, mf.JoinType.Round)
        if not band_cs.is_empty() and band_cs.area() > 20:
            band = _prism(band_cs, floor_t, H + 1.0)
        extra.update({"penCupDiameterMm": round(2 * Rc, 2), "penCupHeightMm": round(Hc, 2)})
    iw = W - 2 * wall
    idp = y_back - (-D / 2 + wall)
    cw = (iw - (cols - 1) * wall) / cols
    ch = (idp - (rows - 1) * wall) / rows
    if cw < 8 or ch < 8:
        raise ForgeError(f"compartments would be only {cw:.1f} x {ch:.1f} mm; use fewer columns/rows or a bigger tray")
    rin = max(0.5, min(corner - wall, cw / 2 - 0.1, ch / 2 - 0.1, 8.0))
    cells = []
    for i in range(cols):
        for j in range(rows):
            x = -W / 2 + wall + cw / 2 + i * (cw + wall)
            y = -D / 2 + wall + ch / 2 + j * (ch + wall)
            cells.append(_prism(_rect(cw, ch, x, y, rin), floor_t, H + 1.0))
    tray = body - _union(cells + ([band] if band is not None else []))
    if cups is not None:
        tray = (tray + cups) - bores
    tray, _ = _seat(_ok(tray, "desk organizer"))
    s = _write(tray, out, "desk organizer", warnings)
    notes.append(f"{cols} x {rows} compartments of {cw:.1f} x {ch:.1f} mm, walls {wall:g} mm, floor {floor_t:g} mm"
                 + (f", {n_cups} pen cup(s)" if n_cups else ""))
    notes.append("print as generated (open side up), no supports; 2-3 walls, 10-15% infill")
    return s, [out], {"compartmentMm": [round(cw, 2), round(ch, 2)], "compartments": cols * rows, **extra}


# ================================================================== sign

_CAP_RATIO: list[float] = []


def _cap_ratio() -> float:
    """Cap height of 'H' as a fraction of the '|' glyph extent (used to normalise every text line alike)."""
    if not _CAP_RATIO:
        pieces = _text_cs("H |", 1.0).decompose()
        k = 0.73
        if len(pieces) >= 2:
            b = min(pieces, key=lambda c: c.bounds()[0]).bounds()
            k = float(b[3] - b[1])
        _CAP_RATIO.append(k)
    return _CAP_RATIO[0]


def _line_cs(line: str, cap: float):
    """One text line with cap height `cap`, x-centred, on a baseline shared by all lines (y centre = '|' centre)."""
    k = _cap_ratio()
    cs = _text_cs(line + " |", cap / k)
    pieces = cs.decompose()
    x0, y0, x1, y1 = cs.bounds()
    if len(pieces) >= 2:
        bar = max(pieces, key=lambda c: c.bounds()[2])
        b = bar.bounds()
        if (b[3] - b[1]) > 0.9 * (y1 - y0) and (b[2] - b[0]) < 0.3 * (y1 - y0):
            rest = [c for c in pieces if c is not bar]
            cs = rest[0] if len(rest) == 1 else mf.CrossSection.batch_boolean(rest, mf.OpType.Add)
            x0, _, x1, _ = cs.bounds()
            return cs.translate([-(x0 + x1) / 2, 0.0])
    cs = _text_cs(line, cap)  # fallback font without '|': per-line normalisation
    return cs


def _text_block(lines: list[str], cap: float):
    pitch = 1.5 * cap
    parts = []
    for i, ln in enumerate(lines):
        if not ln.strip():
            continue
        parts.append(_line_cs(ln, cap).translate([0.0, -i * pitch]))
    if not parts:
        raise ForgeError("sign text is empty")
    cs = parts[0] if len(parts) == 1 else mf.CrossSection.batch_boolean(parts, mf.OpType.Add)
    x0, y0, x1, y1 = cs.bounds()
    return cs.translate([-(x0 + x1) / 2, -(y0 + y1) / 2])


def _sign(p, a, out, warnings, notes):
    text = str(p.get("text", "WORKSHOP")).replace("\\n", "\n")
    lines = [ln.strip() for ln in text.split("\n")]
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    if not lines:
        raise ForgeError("sign needs params.text")
    W = num(p, "widthMm", 160.0, lo=30, hi=600)
    Hin = num(p, "heightMm", 0.0, lo=0, hi=600)
    pt = num(p, "plateMm", 3.0, lo=1.0, hi=20)
    th = num(p, "textMm", 1.6, lo=0.4, hi=10)
    border = bool(p.get("border", True))
    holes = _choice(p, "holes", ("none", "top", "corners"), "none")
    shape = _choice(p, "shape", ("rect", "rounded", "oval"), "rounded")
    tsize = num(p, "textSizeMm", 0.0, lo=0, hi=300)
    hole_d = num(p, "holeDiameterMm", 4.5, lo=2, hi=12)
    sink_d = hole_d + 4.0

    bi = max(2.5, 0.02 * W) if border else 0.0          # border inset from the edge
    bw = min(5.0, max(1.6, 0.018 * W)) if border else 0.0
    pad = max(4.0, 0.03 * W)
    m_in = bi + bw + pad                                 # text margin to the edge
    ce = (bi + bw + 2.0 + sink_d / 2) if border else (3.0 + sink_d / 2)   # hole centre from the edge
    hole_keep = ce + sink_d / 2 + 2.0                    # text keeps this far from an edge holding holes
    ref = _text_block(lines, 1.0)
    bx0, by0, bx1, by1 = ref.bounds()
    bw1, bh1 = bx1 - bx0, by1 - by0
    mx = hole_keep if (holes == "corners" and shape != "oval") else m_in
    if shape == "oval" and holes == "corners":
        mx = hole_keep
    mt = hole_keep if holes == "top" else m_in
    mb = m_in
    if shape == "oval":
        cap = tsize or max(3.0, 2 * ((W / 2 - mx) / SQ2) / bw1)
    else:
        cap = tsize or max(3.0, (W - 2 * mx) / bw1)
    cap = min(cap, 0.45 * W)
    if Hin > 0:
        H = Hin
    elif shape == "oval":
        H = 2 * SQ2 * (cap * bh1 / 2) + 2 * m_in + (mt - m_in)
    else:
        H = cap * bh1 + mt + mb
    H = max(H, 2 * ce + 4.0 if holes == "corners" else 12.0)

    if shape == "rect":
        outline = _rect(W, H, 0, 0, 1.0)
    elif shape == "rounded":
        outline = _rect(W, H, 0, 0, min(10.0, 0.15 * min(W, H)))
    else:
        outline = _circle(1.0, seg=240).scale([W / 2, H / 2])
    if holes == "top":
        hole_pts = [(0.0, H / 2 - ce)]
    elif holes == "corners":
        hole_pts = ([(-(W / 2 - ce), 0.0), (W / 2 - ce, 0.0)] if shape == "oval" else
                    [(sx * (W / 2 - ce), sy * (H / 2 - ce)) for sx in (-1, 1) for sy in (-1, 1)])
    else:
        hole_pts = []
    allowed = _cs_to_shapely(outline.offset(-m_in, mf.JoinType.Round))
    for hx, hy in hole_pts:
        allowed = allowed.difference(shapely.Point(hx, hy).buffer(sink_d / 2 + 2.0))
    yc = -(mt - mb) / 2 if holes == "top" and shape != "oval" else (-(hole_keep - m_in) / 2 if holes == "top" else 0.0)
    cap0 = cap
    ok = False
    for _ in range(60):
        blk_w, blk_h = bw1 * cap, bh1 * cap
        if allowed.contains(shapely.box(-blk_w / 2, yc - blk_h / 2, blk_w / 2, yc + blk_h / 2)):
            ok = True
            break
        cap *= 0.96
    if not ok:
        raise ForgeError("the text does not fit on the sign; make it wider/taller or shorten the text")
    if tsize and cap < 0.99 * cap0:
        warnings.append(f"text shrunk from {cap0:.1f} to {cap:.1f} mm to fit the sign")
    if cap < 4.0:
        warnings.append(f"text is only {cap:.1f} mm tall; it may be hard to read")
    txt = _text_block(lines, cap).translate([0.0, yc])

    man = _prism(outline, 0.0, pt) + _prism(txt, pt - 0.2, pt + th)
    if border:
        ring = outline.offset(-bi, mf.JoinType.Round) - outline.offset(-(bi + bw), mf.JoinType.Round)
        man = man + _prism(ring, pt - 0.2, pt + th)
    if hole_pts:
        tools = []
        for hx, hy in hole_pts:
            tools.append(_prism(_circle(hole_d / 2, hx, hy, 64), -1.0, pt + 1.0))
            depth = (sink_d - hole_d) / 2
            tools.append(mf.Manifold.cylinder(depth + 1.0, hole_d / 2, sink_d / 2 + 1.0, 64)
                         .translate([hx, hy, pt - depth]))
        man = man - _union(tools)
    man, _ = _seat(_ok(man, "sign"))
    s = _write(man, out, "sign", warnings)
    notes.append(f"{shape} sign {W:.0f} x {H:.1f} mm, text {cap:.1f} mm cap height"
                 + (", raised border" if border else "") + (f", {len(hole_pts)} countersunk hole(s)" if hole_pts else ""))
    notes.append(f"print flat; AMS swaps to slot 2 at z = {pt:g} mm so the text and border come out in a second colour")
    return s, [out], {"layerColors": [{"zFrom": 0.0, "slot": 1}, {"zFrom": round(pt, 3), "slot": 2}],
                      "textSizeMm": round(cap, 3), "signMm": [round(W, 3), round(H, 3)], "lines": len(lines),
                      "holes": [[round(x, 3), round(y, 3)] for x, y in hole_pts]}


# ================================================================== flexi snake

def _flexi_snake(p, a, out, warnings, notes):
    n = _int(p, "segments", 16, 6, 40)
    L = num(p, "lengthMm", 180.0, lo=60, hi=1000)
    c = num(p, "clearanceMm", 0.35, lo=0.15, hi=1.0)
    w = num(p, "widthMm", 18.0, lo=8, hi=80)
    h = num(p, "heightMm", 10.0, lo=5, hi=40)
    theta = math.radians(num(p, "maxAngleDeg", 20.0, lo=5, hi=40))
    th_body = theta + math.radians(4.0)          # bodies collide only after the pin's slot stops the joint
    SEG = 96
    circ = 1.0 / math.cos(math.pi / SEG)          # cutting tools circumscribe their nominal circle

    tip = 1.2                                      # tail tip radius
    P = (L - tip) / (n + 1.4)                      # joint pitch: head 1.8 P, tail 1.6 P (+ tip) -> total L
    s_min = (0.8 + c * SQ2 + 1.0) / 0.6            # smallest joint that keeps a 1 mm ring wall
    if w / 2 < s_min:
        raise ForgeError(f"widthMm too small for the joints (needs >= {2 * s_min:.1f} mm)")
    i_t = max(1, int(round(0.45 * n)))
    widths = [1.12 * w]
    for i in range(1, n):
        f = 0.0 if i < i_t else (i - i_t + 1) / max(1, n - i_t)
        widths.append(max(w * (1.0 - 0.42 * f), 2 * s_min + 0.2))
    X = [j * P for j in range(n - 1)]
    joints = []
    for j in range(n - 1):
        s = min(widths[j + 1] / 2, P / 2.05, 7.0)
        if s < s_min:
            raise ForgeError(f"lengthMm too short for {n} segments (each joint needs ~{2.05 * s_min:.1f} mm)")
        rp = 0.4 * s
        k = max(0.8, 0.2 * s)
        g = ((max(widths[j], widths[j + 1]) / 2) * math.sin(th_body) + c) / math.cos(th_body) + 0.1
        joints.append({"R": s, "rp": rp, "k": k, "rt": rp + k + c * SQ2, "wa": 1.5 * rp, "g": g,
                       "arm": max(s + c, g) + 1.0})
    ah = 0.35 * h                                  # arm height (bed level)
    if h - joints[0]["k"] - (ah + c) < 1.5:
        raise ForgeError("heightMm too small for the joints")
    for j in range(1, n - 1):
        jp, jn = joints[j - 1], joints[j]
        room = P - jp["rt"] - (jn["R"] + c)
        if room < 0.8 or P - jn["arm"] - (jp["rp"] + 2 * c) < 0.5 or P - jn["g"] < 2.0:
            raise ForgeError(f"lengthMm too short for {n} segments; use fewer segments or a longer snake")

    def pin(j):
        J = joints[j]
        prof = _poly([(0.0, 0.0), (J["rp"], 0.0), (J["rp"], h - J["k"]), (J["rp"] + J["k"], h), (0.0, h)])
        pn = mf.Manifold.revolve(prof, SEG).translate([X[j], 0.0, 0.0])
        arm = _prism(_rect(J["arm"], J["wa"], X[j] - J["arm"] / 2, 0.0), 0.0, ah)
        return pn + arm

    def socket_tool(j):
        J = joints[j]
        rp, k = J["rp"], J["k"]
        z1 = h - k + c - c * SQ2
        prof = _poly([(0.0, -1.0), (rp + c, -1.0), (rp + c, z1), (rp + k + c * SQ2 + 1.0, h + 1.0), (0.0, h + 1.0)])
        hole = mf.Manifold.revolve(prof, SEG).scale([circ, circ, 1.0])
        # slot swept by the arm (+-theta) under the ring, with clearance c around and above it
        arm = shapely.box(-(J["R"] + 2.0), -J["wa"] / 2, 0.0, J["wa"] / 2)
        angs = np.linspace(-math.degrees(theta), math.degrees(theta), 2 * int(math.ceil(math.degrees(theta))) + 1)
        sweep = shapely.union_all([shapely.affinity.rotate(arm, float(t), origin=(0, 0)) for t in angs] +
                                  [shapely.Point(0, 0).buffer(rp, quad_segs=32)])
        slot = _prism(_shapely_to_cs(sweep.buffer(c * circ, quad_segs=32)), -1.0, ah + c)
        return (hole + slot).translate([X[j], 0.0, 0.0])

    bodies = []
    eyes_at = None
    for i in range(n):
        wi = widths[i]
        if i == 0:
            J = joints[0]
            hl = 1.8 * P - J["g"]
            xr = X[0] - J["g"]
            ell = _circle(1.0, seg=160).scale([hl, wi / 2]).translate([xr, 0.0])
            outline = ell ^ _rect(hl + 1.0, wi + 2.0, xr - (hl + 1.0) / 2, 0.0)
            eyes_at = (xr - 0.62 * hl, 0.24 * wi, max(0.9, 0.075 * wi))
        elif i == n - 1:
            Jp = joints[i - 1]
            outline = mf.CrossSection.batch_hull([
                _circle(Jp["R"], X[i - 1], 0.0, SEG),
                _rect(0.02, wi, X[i - 1] + 0.01, 0.0),
                _circle(tip, X[i - 1] + 1.6 * P, 0.0, 32)])
        else:
            Jp, Jn = joints[i - 1], joints[i]
            x0, x1 = X[i - 1], X[i] - Jn["g"]
            rc = min(2.5, wi / 5, (x1 - x0) / 3)
            outline = _rect(x1 - x0, wi, (x0 + x1) / 2, 0.0, rc) + _circle(Jp["R"], X[i - 1], 0.0, SEG)
        if i < n - 1:
            outline = outline - _circle((joints[i]["R"] + c) * circ, X[i], 0.0, SEG)
        body = _prism(outline, 0.0, h)
        if i > 0:
            body = body - socket_tool(i - 1)
        if i < n - 1:
            body = body + pin(i)
        if i == 0 and eyes_at:
            ex, ey, er = eyes_at
            body = body - _union([_prism(_circle(er, ex, sy * ey, 48), h - 0.8, h + 1.0) for sy in (-1, 1)])
        bodies.append(_ok(body, f"snake segment {i + 1}"))
    gap = _min_gap_bodies(bodies, 4 * c + 2.0)
    if gap < c - 0.01:
        warnings.append(f"minimum gap between segments is {gap:.3f} mm (< clearance {c:g} mm)")
    snake = _ok(mf.Manifold.batch_boolean(bodies, mf.OpType.Add), "flexi snake")
    snake, _ = _seat(snake)
    s = _write(snake, out, "flexi snake", warnings, bodies_ok=n)
    if s["bodies"] != n:
        warnings.append(f"snake should have {n} separate segments, found {s['bodies']}")
    notes.append(f"print-in-place: {n} segments joined by captured cone-head pins, {c:g} mm clearance, "
                 f"+-{math.degrees(theta):.0f} deg per joint")
    notes.append("print flat as generated, no supports, 0.2 mm layers; then flex every joint gently to break it free")
    return s, [out], {"segments": n, "pitchMm": round(P, 3), "minGapMm": round(gap, 4),
                      "maxAngleDeg": round(math.degrees(theta), 2)}


# ================================================================== lithophane light box

def _litho_panel(lum, Wp, Hp, fr, tmin, tmax, res, invert, notes):
    """Flat lithophane panel standing upright: X = width, Y = thickness (relief on +Y), Z = height. Border of
    full thickness `fr` all round (it slides into the frame's grooves)."""
    def counts(r):
        return int(round(Wp / r)) + 1, int(round(Hp / r)) + 1

    nx, ny = counts(res)
    if 4 * nx * ny > 0.9 * TRI_BUDGET:
        res = res * math.sqrt(4 * nx * ny / (0.9 * TRI_BUDGET)) * 1.01
        nx, ny = counts(res)
        notes.append(f"panel resolution coarsened to {res:.3f} mm to stay inside the triangle budget")
    us = np.linspace(0.0, Wp, nx)
    vs = np.linspace(0.0, Hp, ny)
    eps = 1e-9
    ix = (us >= fr - eps) & (us <= Wp - fr + eps)
    iy = (vs >= fr - eps) & (vs <= Hp - fr + eps)
    kx, ky = int(ix.sum()), int(iy.sum())
    if kx < 4 or ky < 4:
        raise ForgeError("panel image area is too small")
    img = _crop_to_aspect(lum, (Wp - 2 * fr) / (Hp - 2 * fr))
    Lm = np.clip(_resize(img, kx, ky), 0.0, 1.0)
    if invert:
        Lm = 1.0 - Lm
    Lm = np.clip(_gauss(Lm, 1.0), 0.0, 1.0)
    T = np.full((ny, nx), tmax)
    T[np.ix_(iy, ix)] = (tmax - (tmax - tmin) * Lm)[::-1]
    # printed upright: thickness may grow by at most 45 degrees going up (no steep overhang under thick rows,
    # e.g. where the image meets the top border)
    dz = Hp / (ny - 1)
    for j in range(1, ny):
        np.minimum(T[j], T[j - 1] + dz, out=T[j])
    U, V = np.meshgrid(us, vs)
    top = np.stack([U - Wp / 2, T, V], -1)
    bot = np.stack([U - Wp / 2, np.zeros_like(T), V], -1)
    return _grid_solid(top, bot, what="lithophane panel"), res


def _lightbox(p, a, out, warnings, notes):
    img = in_path(a, "image")
    W = num(p, "widthMm", 100.0, lo=40, hi=300)
    Hin = num(p, "heightMm", 0.0, lo=0, hi=300)
    D = num(p, "depthMm", 40.0, lo=20, hi=200)
    tmin = num(p, "minThicknessMm", 0.8, lo=0.4, hi=5)
    tmax = num(p, "maxThicknessMm", 3.2, lo=1.0, hi=8)
    if tmax < tmin + 0.4:
        raise ForgeError("maxThicknessMm must be at least 0.4 mm larger than minThicknessMm")
    res = num(p, "resolutionMm", 0.2, lo=0.08, hi=1.0)
    invert = bool(p.get("invert", False))
    cl = 0.3                       # panel clearance in its slot (every side)
    wt = 4.0                       # side / bottom / top wall
    gd = 2.0 + cl                  # groove depth: the panel border sits 2 mm deep
    bw = 3.0                       # back wall
    lip = 1.6                      # front lip in front of the groove (plus the 45 deg groove roof)
    fr = 3.0                       # full-thickness border of the panel
    lum, _ = _load_image(img)
    ih, iw = lum.shape
    Wp = W - 2 * wt + 2 * (gd - cl)
    if Hin > 0:
        H = Hin
        Hp = H - wt + gd
    else:
        img_w = Wp - 2 * fr
        Hp = img_w * ih / iw + 2 * fr
        H = Hp + wt - gd
    if H < 40 or H > 300:
        raise ForgeError(f"light box height {H:.0f} mm is out of range (40-300 mm); set heightMm")
    if D < tmax + 2 * cl + gd + lip + bw + 10:
        raise ForgeError("depthMm is too small for the panel slot and the LEDs")

    # ---- box, built in print orientation: back on the bed (z = 0), front opening up, use-"up" = +Y
    outer = _rect(W, H, 0.0, H / 2, 3.0)
    box = _prism(outer, 0.0, D)
    inner = _rect(W - 2 * wt, H - 2 * wt, 0.0, H / 2, 1.0)
    tools = [_prism(inner, bw, D + 1.0)]
    zp1 = D - lip - gd             # front face of the panel slot
    tg = tmax + 2 * cl
    zp0 = zp1 - tg
    gx = Wp / 2 + cl
    g_lo = wt - gd
    groove = mf.CrossSection.square([2 * gx, H + 1.0 - g_lo]).translate([-gx, g_lo])
    inner_ext = mf.CrossSection.square([W - 2 * wt, H + 1.0 - wt]).translate([-(W - 2 * wt) / 2, wt])
    tools.append(mf.Manifold.batch_hull([_prism(groove, zp0, zp1), _prism(inner_ext, zp0, zp1 + gd)]))
    # open notch through the top wall: the panel slides in from the top (no bridge over the slot)
    tools.append(_prism(mf.CrossSection.square([2 * gx, wt + 2.0]).translate([-gx, H - wt - 1.0]), zp0, D + 1.0))
    # LED strip channel (10 mm strips) recessed into the inside of the back wall + cable hole at its end
    led_w = 11.0
    led_len = W - 2 * wt - 4.0
    tools.append(_prism(_rect(led_len, led_w, 0.0, H / 2, 1.0), bw - 1.2, bw + 1.0))
    cable_x = -(led_len / 2 - 5.0)
    tools.append(_prism(_circle(3.0, cable_x, H / 2, 48), -1.0, bw + 1.0))
    box = _ok(box - _union(tools), "light box")
    box, _ = _seat(box)

    # ---- panel
    panel_h = Hp - 2 * fr
    if panel_h < 10:
        raise ForgeError("light box too low for the lithophane")
    panel, res_used = _litho_panel(lum, Wp, Hp, fr, tmin, tmax, res, invert, notes)
    panel, _ = _seat(_ok(panel, "lithophane panel"))
    panel_path = _suffixed(out, "-panel")
    s = _write(box, out, "light box", warnings)
    s_panel = _write(panel, panel_path, "lithophane panel", warnings)
    if s_panel["faces"] > TRI_BUDGET:
        warnings.append(f"panel has {s_panel['faces']} triangles (budget {TRI_BUDGET})")
    notes.append(f"box {W:.0f} x {H:.1f} x {D:.0f} mm (W x H x D); print it lying on its back as generated "
                 "(opening up), no supports")
    notes.append(f"panel {Wp:.1f} x {Hp:.1f} mm: print it upright as generated at 0.12 mm layers, 100% infill, "
                 "white PLA, with a 5 mm brim; slide it into the slot from the top")
    notes.append("stick a 10 mm LED strip into the channel on the back wall and lead the cable out through the hole")
    return s, [out, panel_path], {"panelPath": panel_path, "panelStats": s_panel,
                                  "boxMm": [round(W, 3), round(H, 3), round(D, 3)],
                                  "panelMm": [round(Wp, 3), round(Hp, 3), round(tmax, 3)],
                                  "slotMm": [round(2 * gx, 3), round(tg, 3)], "panelClearanceMm": cl,
                                  "resolutionMm": round(res_used, 4)}


# ================================================================== shadow box

def _shadowbox(p, a, out, warnings, notes):
    img = in_path(a, "image")
    nl = _int(p, "levels", 4, 3, 6)
    W = num(p, "widthMm", 120.0, lo=30, hi=400)
    step = num(p, "stepMm", 0.8, lo=0.2, hi=5)
    base = num(p, "baseMm", 1.2, lo=0.4, hi=10)
    invert = bool(p.get("invert", False))
    frame = num(p, "frameMm", 5.0, lo=0, hi=30)
    res = num(p, "resolutionMm", 0.25, lo=0.1, hi=2)
    speck = num(p, "minFeatureMm", 1.5, lo=0, hi=20)
    top_relief = base + nl * step
    frame_h = num(p, "frameHeightMm", top_relief + 1.0, lo=top_relief, hi=100)
    rgb = _load_rgb(img)
    ih, iw = rgb.shape[:2]
    if ih < 2 or iw < 2:
        raise ForgeError("image is too small")
    img_w = W - 2 * frame
    if img_w < 10:
        raise ForgeError("widthMm leaves no room for the picture inside the frame")
    img_h = img_w * ih / iw
    nx, ny = int(round(img_w / res)), int(round(img_h / res))
    if nx * ny > 1_500_000:
        k = math.sqrt(nx * ny / 1_500_000)
        res *= k
        nx, ny = int(round(img_w / res)), int(round(img_h / res))
    nx, ny = max(nx, 8), max(ny, 8)
    dx, dy = img_w / nx, img_h / ny
    chans = np.stack([_resize(rgb[..., q], nx, ny) for q in range(3)], -1).clip(0, 1)
    lum = 0.2126 * chans[..., 0] + 0.7152 * chans[..., 1] + 0.0722 * chans[..., 2]
    L = _gauss(lum, max(0.5, 0.3 / res))
    thr = None
    if float(L.max() - L.min()) > 1e-3:
        try:
            from skimage.filters import threshold_multiotsu
            thr = np.asarray(threshold_multiotsu(L, classes=nl, nbins={3: 256, 4: 256, 5: 128}.get(nl, 64)), float)
        except Exception:
            thr = None
    if thr is None or len(np.unique(thr)) < nl - 1:
        thr = np.quantile(L, np.linspace(0, 1, nl + 1)[1:-1])
    lab = np.digitize(L, thr).astype(np.int64)          # 0 = darkest
    # light smoothing: 3x3 majority vote
    from scipy import ndimage
    votes = np.stack([ndimage.uniform_filter((lab == q).astype(np.float32), 3, mode="nearest") for q in range(nl)])
    lab = np.argmax(votes, 0)
    # drop specks smaller than ~speck mm across: re-label them from their surroundings
    min_px = max(1, int(round(math.pi * (speck / 2) ** 2 / (dx * dy)))) if speck > 0 else 0
    dropped = 0
    if min_px > 1:
        for _ in range(2):
            bad = np.zeros(lab.shape, bool)
            for q in range(nl):
                comp, ncomp = ndimage.label(lab == q)
                if ncomp == 0:
                    continue
                sizes = np.bincount(comp.ravel())
                small = sizes < min_px
                small[0] = False
                bad |= small[comp]
            if not bad.any() or bad.all():
                break
            dropped += int(bad.sum())
            _, idx = ndimage.distance_transform_edt(bad, return_indices=True)
            lab = lab[idx[0], idx[1]]
    if invert:
        lab = nl - 1 - lab                                # bright -> low
    order_h = lab                                         # height index: 0 = lowest
    # ---- geometry: base (level 0 top) + one prism per level over (height index >= l)
    x0, y1 = -img_w / 2, img_h / 2

    def mask_cs(mask):
        from skimage import measure
        mp = np.pad(mask.astype(float), 1)
        polys = []
        for cnt in measure.find_contours(mp, 0.5):
            if len(cnt) < 4:
                continue
            xs = x0 + (cnt[:, 1] - 1 + 0.5) * dx
            ys = y1 - (cnt[:, 0] - 1 + 0.5) * dy
            polys.append(np.column_stack([xs, ys]))
        if not polys:
            return None
        cs = mf.CrossSection(polys, mf.FillRule.EvenOdd).simplify(0.25 * min(dx, dy))
        return None if cs.is_empty() else cs

    img_rect = mf.CrossSection.square([img_w, img_h], True)
    parts = [_prism(img_rect, 0.0, base + step)]
    coverage = []
    for q in range(nl):
        coverage.append(round(100.0 * float((order_h == q).mean()), 2))
    for q in range(1, nl):
        cs = mask_cs(order_h >= q)
        if cs is None:
            continue
        cs = cs ^ img_rect
        if cs.is_empty():
            continue
        parts.append(_prism(cs, 0.0, base + (q + 1) * step))
    if frame > 0:
        outer = _rect(W, img_h + 2 * frame, 0.0, 0.0, min(2.0, frame))
        parts.append(_prism(outer - mf.CrossSection.square([img_w - 0.02, img_h - 0.02], True), 0.0, frame_h))
    man = _ok(_union(parts), "shadow box")
    man, _ = _seat(man)
    s = _write(man, out, "shadow box", warnings)
    if s["faces"] > TRI_BUDGET:
        warnings.append(f"shadow box has {s['faces']} triangles (budget {TRI_BUDGET})")
    if any(cv == 0 for cv in coverage):
        warnings.append("some colour levels are empty after clean-up; try fewer levels")
    layer_colors = [{"zFrom": 0.0 if q == 0 else round(base + q * step, 3), "slot": q + 1} for q in range(nl)]
    slots = []
    for q in range(nl):
        m = order_h == q
        slots.append(_hexcol(chans[m].mean(0)) if m.any() else "#808080")
    notes.append(f"{nl} levels, {step:g} mm per level on a {base:g} mm base; "
                 + ("brightest" if invert else "darkest") + " areas lowest")
    notes.append("print flat with 0.2 mm layers (or a layer height that divides stepMm); load the AMS slots in "
                 "the order of `slots` -- Forge swaps filament at each layerColors height")
    return s, [out], {"layerColors": layer_colors, "slots": slots, "levels": nl, "levelCoveragePct": coverage,
                      "thresholds": [round(float(t), 4) for t in thr], "pictureMm": [round(img_w, 3), round(img_h, 3)],
                      "speckPixelsDropped": dropped, "resolutionMm": round(res, 4)}


# ================================================================== dispatcher

KINDS = {
    "gridfinityBin": _gridfinity_bin,
    "gridfinityBaseplate": _gridfinity_baseplate,
    "deskOrganizer": _desk_organizer,
    "sign": _sign,
    "flexiSnake": _flexi_snake,
    "lightbox": _lightbox,
    "shadowbox": _shadowbox,
}


def maker(a: dict) -> dict:
    _need()
    kind = a.get("kind")
    if kind not in KINDS:
        raise ForgeError(f"'kind' must be one of {', '.join(KINDS)}, got {kind!r}")
    out = out_path(a)
    params = a.get("params") or {}
    if not isinstance(params, dict):
        raise ForgeError("'params' must be an object")
    warnings: list[str] = []
    notes: list[str] = []
    s, paths, extra = KINDS[kind](params, a, out, warnings, notes)
    return {**s, "path": out, "paths": paths, "kind": kind, **extra, "notes": notes, "warnings": warnings}


OPS = {"maker": maker}
