"""Photo -> filament painting (the HueForge technique) and a TD calibration card.

Ops (see OPS at the bottom):
  filamentPaint - image -> thin heightfield whose stacked semi-transparent filament layers (a few colours,
                  swapped by height with the AMS) blend into a full-tone picture when lit from the front.
                  Returns the solid, the filament change list [{zFrom, slot, ...}] and a predicted preview.
  tdTestCard    - single-filament step card for measuring a filament's transmission distance (TD).

Optical model (front-lit, viewed from above; maths in linear RGB, error measured in CIELAB):
  Filaments are stacked bottom -> top: f0 (the base / darkest when order='auto'), f1, ... Every layer from a
  swap height upward prints in that filament. The base filament is treated as an opaque backing. Each
  following run of filament f with total thickness t composites over the colour beneath as
        c = c_below * (1 - a) + color_f * a,      a = min(1, t / TD_f)
  i.e. opacity grows LINEARLY with thickness and reaches exactly 1 at TD (the definition of TD, and the
  model HueForge uses). Applied layer by layer this is c_k = c_(k-1)*(1-a_k) + color_f*a_k with
  a_k = h / (TD_f - (k-1) h) for the k-th layer of height h in the run, so k*h = TD gives full cover.
  (A constant per-layer a = h/TD would compound exponentially and never reach full cover at TD.)

Height optimisation: for given swap layers, the colour C(n) of an n-layer stack is precomputed for every
possible n; each pixel takes the n minimising a luminance-weighted Lab distance to the (slightly blurred)
target; the swap layers are optimised by coordinate descent (exhaustive per swap, two starts) on a pixel
sample; then the layer map is median-filtered (3x3), clamped >= base and meshed on the layer grid.
"""
from __future__ import annotations

import math
import os
import re

import numpy as np

from .assembly import _text_cs
from .common import ForgeError, in_path, num, out_path
from .create import TRI_BUDGET, _gauss, _grid_solid, _need, _ok, _prism, _resize, _seat, _write

try:
    import manifold3d as mf  # type: ignore
except Exception:  # pragma: no cover
    mf = None

MAX_GRID = 600  # pixels per side
MAX_PIXELS = int(TRI_BUDGET * 0.95) // 4  # a grid solid has ~4 triangles per pixel
SAMPLE = 12_000  # pixels used while optimising the swap heights
DEFAULT_FILAMENTS = [
    {"slot": 1, "color": "#000000", "td": 0.6, "name": "Black"},
    {"slot": 2, "color": "#ffffff", "td": 4.0, "name": "White"},
]


# ================================================================== colour helpers

def _parse_color(v, i: int) -> np.ndarray:
    if not isinstance(v, str):
        raise ForgeError(f"filaments[{i}].color must be a '#rrggbb' string, got {v!r}")
    s = v.strip().lstrip("#")
    if re.fullmatch(r"[0-9a-fA-F]{3}", s):
        s = "".join(ch * 2 for ch in s)
    if not re.fullmatch(r"[0-9a-fA-F]{6}", s):
        raise ForgeError(f"filaments[{i}].color must be '#rrggbb', got {v!r}")
    return np.array([int(s[k:k + 2], 16) for k in (0, 2, 4)], np.float64) / 255.0


def _to_lin(c):
    c = np.asarray(c, np.float64)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def _to_srgb(c):
    c = np.clip(np.asarray(c, np.float64), 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


def _lab_from_lin(c):
    from skimage.color import rgb2lab
    c = np.asarray(c, np.float64)
    return rgb2lab(_to_srgb(c).reshape(-1, 1, 3)).reshape(c.shape)


def _hex(c_srgb) -> str:
    r, g, b = (int(round(float(x) * 255)) for x in np.clip(c_srgb, 0, 1))
    return f"#{r:02x}{g:02x}{b:02x}"


def _filaments(a: dict) -> list[dict]:
    fl = a.get("filaments")
    if fl is None:
        fl = DEFAULT_FILAMENTS
    if not isinstance(fl, list) or not 2 <= len(fl) <= 8:
        raise ForgeError("'filaments' must be a list of 2 to 8 filaments")
    out, slots = [], set()
    for i, f in enumerate(fl):
        if not isinstance(f, dict):
            raise ForgeError(f"filaments[{i}] must be an object {{slot, color, td}}")
        try:
            slot_f = float(f.get("slot"))
        except (TypeError, ValueError):
            raise ForgeError(f"filaments[{i}].slot must be an integer 1-16")
        slot = int(round(slot_f))
        if abs(slot_f - slot) > 1e-9 or not 1 <= slot <= 16:
            raise ForgeError(f"filaments[{i}].slot must be an integer 1-16, got {f.get('slot')!r}")
        if slot in slots:
            raise ForgeError(f"filaments use slot {slot} twice; every filament needs its own AMS slot")
        slots.add(slot)
        col = _parse_color(f.get("color"), i)
        td = num(f, "td", None, lo=0.05, hi=50.0) if "td" in f else None
        if td is None:
            raise ForgeError(f"filaments[{i}].td (transmission distance, mm) is required")
        name = str(f.get("name") or _hex(col))
        lin = _to_lin(col)
        out.append({"slot": slot, "color": _hex(col), "td": float(td), "name": name, "srgb": col, "lin": lin,
                    "lum": float(lin @ np.array([0.2126, 0.7152, 0.0722]))})
    return out


def _load_rgb(path: str) -> np.ndarray:
    """-> sRGB float image (h, w, 3) in [0, 1]; transparency is composited on white."""
    from PIL import Image, ImageOps
    try:
        im = Image.open(path)
        im = ImageOps.exif_transpose(im)
        im.load()
    except Exception as e:
        raise ForgeError(f"could not read image {os.path.basename(path)}: {e}")
    arr = np.asarray(im.convert("RGBA"), np.float64) / 255.0
    al = arr[..., 3:4]
    rgb = arr[..., :3] * al + (1.0 - al)
    if rgb.shape[0] < 2 or rgb.shape[1] < 2:
        raise ForgeError("image is too small")
    return rgb


# ================================================================== optical model

class _Stack:
    """Layer grid + filament stack: colour of an n-layer column for a given set of swap layers."""

    def __init__(self, fils, first: float, layer: float, nb: int, ntop: int):
        self.f = fils
        self.first, self.layer = first, layer
        self.nb, self.ntop = nb, ntop
        self.ns = np.arange(nb, ntop + 1)
        self.cols = np.array([f["lin"] for f in fils])
        self.tds = np.array([f["td"] for f in fils])

    def z(self, n):
        n = np.asarray(n, np.float64)
        return np.where(n <= 0, 0.0, self.first + (n - 1) * self.layer)

    def colors(self, swaps) -> np.ndarray:
        """Linear RGB colour (len(ns), 3) of every stack height ns for swap layers `swaps` (start layer index
        of filaments 1..K-1)."""
        ns = self.ns
        bounds = [0, *[int(s) for s in swaps], 1 << 30]
        c = np.tile(self.cols[0], (len(ns), 1))
        for k in range(1, len(self.f)):
            t = self.z(np.minimum(ns, bounds[k + 1])) - self.z(np.minimum(ns, bounds[k]))
            al = np.clip(t / self.tds[k], 0.0, 1.0)[:, None]
            c = c * (1.0 - al) + self.cols[k] * al
        return c


def _assign(target_lab: np.ndarray, table_lab: np.ndarray, w: np.ndarray, chunk: int = 40_000):
    """Per pixel: index of the nearest table colour under the weighted Lab metric and that distance."""
    T = target_lab.reshape(-1, 3)
    tw = table_lab * w
    tn = (table_lab * tw).sum(1)
    idx = np.empty(len(T), np.int64)
    dist = np.empty(len(T), np.float64)
    for s in range(0, len(T), chunk):
        x = T[s:s + chunk]
        d = (x * x * w).sum(1)[:, None] - 2.0 * x @ tw.T + tn[None, :]
        i = np.argmin(d, 1)
        idx[s:s + chunk] = i
        dist[s:s + chunk] = np.sqrt(np.maximum(d[np.arange(len(x)), i], 0.0))
    return idx, dist


def _optimise_swaps(st: _Stack, sample_lab: np.ndarray, w: np.ndarray):
    K = len(st.f)
    lo, hi = st.nb, st.ntop - 1  # each filament starts on a layer that exists (>= 1 layer of it)
    span = hi - lo + 1
    cache: dict[tuple, float] = {}

    def cost(sw):
        key = tuple(sw)
        if key not in cache:
            tab = _lab_from_lin(st.colors(sw))
            # tiny tie-break towards lower swaps: equal-looking prints should not waste height on the base colour
            cache[key] = float(_assign(sample_lab, tab, w)[1].mean()) + 1e-4 * sum(s - lo for s in sw) / len(sw)
        return cache[key]

    def valid(sw):
        return sw[0] >= lo and sw[-1] <= hi and all(b > a for a, b in zip(sw, sw[1:]))

    starts = []
    for frac in (1.0, 0.5):  # evenly spread / packed into the lower half
        top = lo + max(K - 2, int(round((span - 1) * frac)))
        starts.append([int(round(lo + (top - lo) * k / max(K - 2, 1))) if K > 2 else lo + (top - lo) // 2
                       for k in range(K - 1)])
    best, best_c = None, math.inf
    for sw in starts:
        sw = [min(max(s, lo), hi) for s in sw]
        if not valid(sw):  # repair collisions (tiny layer budgets)
            sw = list(range(lo, lo + K - 1))
        c = cost(sw)
        blocks = [(k, k) for k in range(K - 1)] + [(k, k + 1) for k in range(K - 2)]
        if K > 3:
            blocks.append((0, K - 2))
        for _ in range(12):
            changed = False
            # shift a block of consecutive swaps (single swap, neighbouring pair, all) to its best position;
            # pairs / all escape the lock-up where one swap blocks its neighbour
            for i, j in blocks:
                base = list(sw)
                dlo = (base[i - 1] + 1 if i > 0 else lo) - base[i]
                dhi = (base[j + 1] - 1 if j < K - 2 else hi) - base[j]
                for d in range(dlo, dhi + 1):
                    if d:
                        trial = base[:i] + [s + d for s in base[i:j + 1]] + base[j + 1:]
                        tc = cost(trial)
                        if tc < c - 1e-9:
                            c, sw, changed = tc, trial, True
            if not changed:
                break
        assert valid(sw), sw
        if c < best_c:
            best, best_c = list(sw), c
    return best, best_c


# ================================================================== filamentPaint

def filament_paint(a: dict) -> dict:
    _need()
    from PIL import Image
    from scipy.ndimage import median_filter

    img = in_path(a, "image")
    out = out_path(a)
    prev = a.get("previewOut")
    if prev is None:
        prev = os.path.splitext(out)[0] + "-preview.png"
    if not isinstance(prev, str) or not os.path.isabs(prev) or not prev.lower().endswith(".png"):
        raise ForgeError(f"'previewOut' must be an absolute .png path, got {prev!r}")
    os.makedirs(os.path.dirname(prev) or ".", exist_ok=True)
    W = num(a, "widthMm", 100.0, lo=20, hi=250)
    layer = num(a, "layerMm", 0.08, lo=0.04, hi=0.32)
    first = num(a, "firstLayerMm", 0.2, lo=0.08, hi=0.4)
    base = num(a, "baseMm", 0.6, lo=first, hi=5.0)
    res = num(a, "resMm", 0.25, lo=0.1, hi=2.0)
    border = num(a, "border", 0.0, lo=0.0, hi=W / 4)
    cw = num(a, "colorWeight", 0.35, lo=0.0, hi=1.0)  # a/b weight relative to L in the fit
    order = a.get("order", "auto")
    if order not in ("auto", "given"):
        raise ForgeError(f"'order' must be 'auto' or 'given', got {order!r}")
    fils = _filaments(a)
    if order == "auto":
        fils = sorted(fils, key=lambda f: f["lum"])
    K = len(fils)
    warnings: list[str] = []
    notes: list[str] = []

    mid_td = sum(f["td"] for f in fils[1:-1])
    auto_max = min(4.0, base + 0.9 * fils[-1]["td"] + 0.25 * mid_td)
    auto_max = max(auto_max, base + (K + 2) * layer)
    maxmm = num(a, "maxMm", auto_max, lo=base + layer, hi=10.0) if a.get("maxMm") is not None else auto_max
    eps = 1e-6
    nb = 1 + max(0, math.ceil((base - first) / layer - eps))  # layers needed to cover the base
    ntop = 1 + int(math.floor((maxmm - first) / layer + eps))
    if ntop - nb < K - 1:
        raise ForgeError(f"maxMm {maxmm:g} leaves {max(0, ntop - nb)} layers above the base; {K} filaments need "
                         f"at least {K - 1} (raise maxMm or lower baseMm / layerMm)")
    st = _Stack(fils, first, layer, nb, ntop)
    top_z = float(st.z(ntop))
    if base < fils[0]["td"] * 0.9:
        warnings.append(f"baseMm {base:g} is thinner than {fils[0]['name']}'s TD {fils[0]['td']:g} mm; whatever is "
                        "behind the print may show through slightly")
    last_t = top_z - float(st.z(nb + K - 2))
    if last_t < 0.6 * fils[-1]["td"]:
        warnings.append(f"{fils[-1]['name']} (TD {fils[-1]['td']:g} mm) can be at most {last_t:.2f} mm thick under "
                        f"maxMm {maxmm:g}; the lightest tones stay noticeably darker than the filament")
    elif last_t < 0.9 * fils[-1]["td"]:
        notes.append(f"{fils[-1]['name']} reaches at most {last_t:.2f} mm (TD {fils[-1]['td']:g} mm): the brightest "
                     f"highlight is ~{100 * last_t / fils[-1]['td']:.0f}% of the filament colour")

    # ---- grid (pixel centres = mesh vertices)
    rgb = _load_rgb(img)
    ih, iw = rgb.shape[:2]
    inner_w = W - 2 * border
    if inner_w < 10:
        raise ForgeError("border leaves no room for the picture")
    H = inner_w * ih / iw + 2 * border
    if H > 250:
        warnings.append(f"picture is {H:.0f} mm tall; check it fits the bed (lower widthMm)")
    if H < 5:
        raise ForgeError("picture is too flat for the width; crop the image")

    def counts(r):
        return int(round(W / r)) + 1, int(round(H / r)) + 1

    nx, ny = counts(res)
    if max(nx, ny) > MAX_GRID or nx * ny > MAX_PIXELS:
        r0 = res
        res = max(res * max(nx, ny) / MAX_GRID, res * math.sqrt(nx * ny / MAX_PIXELS)) * 1.005
        nx, ny = counts(res)
        notes.append(f"pixel size coarsened from {r0:g} to {res:.3f} mm (grid {nx} x {ny}, triangle budget)")
    xs = np.linspace(0.0, W, nx)
    ys = np.linspace(0.0, H, ny)
    ix = (xs >= border - eps) & (xs <= W - border + eps)
    iy = (ys >= border - eps) & (ys <= H - border + eps)
    kx, ky = int(ix.sum()), int(iy.sum())
    if kx < 4 or ky < 4:
        raise ForgeError("picture area is too small for the pixel size")
    tgt = np.stack([np.clip(_resize(rgb[..., c], kx, ky), 0, 1) for c in range(3)], -1)  # sRGB, row 0 = top
    tgt_lin = _to_lin(tgt)
    tgt_lab = _lab_from_lin(tgt_lin)
    blur_lin = np.stack([_gauss(tgt_lin[..., c], 0.7) for c in range(3)], -1)
    blur_lab = _lab_from_lin(blur_lin)
    w = np.array([1.0, cw * cw, cw * cw])

    # ---- swap heights
    rng = np.random.default_rng(0)
    flat = blur_lab.reshape(-1, 3)
    sample = flat[rng.choice(len(flat), SAMPLE, replace=False)] if len(flat) > SAMPLE else flat
    swaps, _ = _optimise_swaps(st, sample, w)

    # ---- per-pixel layer counts, smoothed, quantised (integers = on the layer grid)
    tab = _lab_from_lin(st.colors(swaps))
    idx, _ = _assign(flat, tab, w)
    n_img = st.ns[idx].reshape(ky, kx)
    n_img = np.clip(median_filter(n_img, size=3, mode="nearest"), nb, ntop)
    N = np.full((ny, nx), ntop, np.int64)  # frame (if any) at full height
    N[np.ix_(iy, ix)] = n_img[::-1]  # grid row j -> y = j*res (bottom-up); image row 0 is the top
    n_max = int(N.max())

    # ---- prediction + error
    tab_lin = st.colors(swaps)
    pred_lin = tab_lin[n_img - nb]
    pred_lab = _lab_from_lin(pred_lin)
    dE = float(np.linalg.norm(pred_lab - tgt_lab, axis=-1).mean())
    # naive baseline: equal-thickness filament bands, grey value -> height linearly (lithophane style)
    span = ntop - nb + 1
    naive_sw = [nb + int(round(span * k / K)) for k in range(1, K)]
    naive_sw = [min(max(s, nb + k), ntop - (K - 1 - k)) for k, s in enumerate(naive_sw)]
    grey = tgt @ np.array([0.2126, 0.7152, 0.0722])
    naive_n = nb + np.round(np.clip(grey, 0, 1) * (ntop - nb)).astype(np.int64)
    naive_lab = _lab_from_lin(st.colors(naive_sw)[naive_n - nb])
    dE_naive = float(np.linalg.norm(naive_lab - tgt_lab, axis=-1).mean())

    # ---- solid
    X, Y = np.meshgrid(xs - W / 2, ys - H / 2)
    Z = st.z(N)
    top = np.stack([X, Y, Z], -1)
    bot = np.stack([X, Y, np.zeros_like(Z)], -1)
    man = _grid_solid(top, bot, what="filament painting")
    try:
        sim = man.simplify(0.002)
        if str(sim.status()).endswith("NoError") and not sim.is_empty() \
                and abs(sim.volume() - man.volume()) < 1e-3 * man.volume():
            man = sim
    except Exception:
        pass
    man, _ = _seat(_ok(man, "filament painting"))
    s = _write(man, out, "filament painting", warnings)
    if s["faces"] > TRI_BUDGET:
        warnings.append(f"filament painting has {s['faces']} triangles (budget {TRI_BUDGET})")

    # ---- preview (image orientation, x2)
    full_lin = tab_lin[N[::-1] - nb]
    pv = (np.clip(_to_srgb(full_lin), 0, 1) * 255 + 0.5).astype(np.uint8)
    Image.fromarray(pv, "RGB").resize((nx * 2, ny * 2), Image.Resampling.NEAREST).save(prev)

    # ---- change list (drop filaments that start above the tallest point)
    changes = [{"zFrom": 0.0, "slot": fils[0]["slot"], "color": fils[0]["color"], "name": fils[0]["name"]}]
    used = [fils[0]]
    for k, sw in enumerate(swaps, start=1):
        if sw >= n_max:
            warnings.append(f"{fils[k]['name']} would start above the tallest point and is not used")
            continue
        changes.append({"zFrom": round(float(st.z(sw)), 4), "slot": fils[k]["slot"], "color": fils[k]["color"],
                        "name": fils[k]["name"]})
        used.append(fils[k])
    height = round(float(st.z(n_max)), 4)
    seq = ", ".join(f"{c['name']} (slot {c['slot']}) from {c['zFrom']:g} mm" for c in changes)
    notes += [
        "print face-up exactly as generated (picture on top, flat back on the bed); view it lit from the front",
        "100% infill (or enough walls to fill it) so every column is solid filament",
        f"layer height {layer:g} mm with a {first:g} mm first layer; the colour changes assume exactly this grid",
        f"filament order bottom -> top: {seq}",
    ]
    if order == "auto":
        notes.append("filaments stacked dark -> light by luminance (order='auto')")
    fl_out = [{"slot": f["slot"], "color": f["color"], "td": f["td"], "name": f["name"]} for f in fils]
    return {**s, "path": out, "previewPath": prev, "changes": changes, "layers": n_max, "heightMm": height,
            "swaps": len(changes) - 1, "deltaE": round(dE, 3), "deltaENaive": round(dE_naive, 3),
            "filaments": fl_out, "layerMm": layer, "firstLayerMm": first, "baseMm": base,
            "maxMm": round(maxmm, 4), "resolutionMm": round(res, 4), "grid": [nx, ny],
            "sizeMm": [round(W, 3), round(H, 3)], "notes": notes, "warnings": warnings}


# ================================================================== tdTestCard

HOW_TO_READ = ("Hold the card flat on black text on white paper in good light; TD is the thinnest step where the "
               "text disappears completely. Enter that number as the filament's TD.")


def td_test_card(a: dict) -> dict:
    _need()
    out = out_path(a)
    step = num(a, "stepMm", 0.2, lo=0.04, hi=1.0)
    maxmm = num(a, "maxMm", 3.2, lo=step, hi=10.0)
    S = num(a, "stepSizeMm", 10.0, lo=5.0, hi=30.0)
    per_row = int(round(num(a, "perRow", 8, lo=1, hi=40)))
    tab_t, txt_h = 1.0, 0.4
    tab_d = max(5.0, 0.6 * S)
    n = int(math.floor(maxmm / step + 1e-6))
    if n > 60:
        raise ForgeError(f"{n} steps is too many (max 60); raise stepMm or lower maxMm")
    steps = [round(step * (i + 1), 4) for i in range(n)]
    warnings: list[str] = []
    rows = math.ceil(n / per_row)
    cols = min(n, per_row)
    pitch = S + tab_d
    dec = 1 if all(abs(t * 10 - round(t * 10)) < 1e-6 for t in steps) else 2
    size = min(0.45 * tab_d, 0.35 * S)
    parts = []
    for r in range(rows):
        y_top = -r * pitch
        row = steps[r * per_row:(r + 1) * per_row]
        for c, t in enumerate(row):
            x0 = c * S
            parts.append(mf.Manifold.cube([S, S, t]).translate([x0, y_top - S, 0.0]))
            cs = _text_cs(f"{t:.{dec}f}", size)
            bx = cs.bounds()
            if bx[2] - bx[0] > 0.85 * S:
                k = 0.85 * S / (bx[2] - bx[0])
                cs = cs.scale([k, k])
            parts.append(_prism(cs.translate([x0 + S / 2, y_top - S - tab_d / 2]), tab_t - 0.05, tab_t + txt_h))
        # tab strip under the row (overlaps the steps by 0.01 mm so the solid stays one piece)
        parts.append(mf.Manifold.cube([len(row) * S, tab_d + 0.01, tab_t]).translate([0.0, y_top - S - tab_d, 0.0]))
    man = mf.Manifold.batch_boolean(parts, mf.OpType.Add)
    man, _ = _seat(_ok(man, "TD test card"))
    s = _write(man, out, "TD test card", warnings)
    notes = [f"print flat in ONE filament with a {steps[0]:g} mm first layer and {step:g} mm layers so every step is "
             "exact; 100% infill",
             f"steps are {S:g} x {S:g} mm, {steps[0]:g} to {steps[-1]:g} mm thick; labels are raised on the "
             f"{tab_t:g} mm tab strip, never on the steps"]
    return {**s, "path": out, "steps": steps, "stepSizeMm": S, "grid": [cols, rows],
            "sizeMm": [round(cols * S, 3), round(rows * pitch, 3)], "howToRead": HOW_TO_READ, "notes": notes,
            "warnings": warnings}


OPS = {"filamentPaint": filament_paint, "tdTestCard": td_test_card}
