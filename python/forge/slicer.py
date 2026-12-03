"""Bambu Studio integration: printer discovery, profile flattening, CLI slicing and G-code parsing."""
from __future__ import annotations

import glob
import json
import math
import os
import re
import subprocess
import time

import numpy as np
import trimesh

from .common import ForgeError, drop_and_center, geometry, in_path, load, out_dir, save
from .projectfile import mark_project_settings, verify_project_settings

DEFAULT_RESOURCES = "/Applications/BambuStudio.app/Contents/Resources"
DEFAULT_BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
MAX_SUPPORT_SEGMENTS = 120_000

# ------------------------------------------------------------------ profile index

_INDEX: dict[str, dict[str, str]] = {}  # "<resources>|<kind>" -> name -> path
_CACHE: dict[str, dict] = {}


def _profile_dir(resources: str, kind: str) -> str:
    return os.path.join(resources, "profiles", "BBL", kind)


def _read(path: str) -> dict:
    if path not in _CACHE:
        with open(path, encoding="utf-8") as f:
            _CACHE[path] = json.load(f)
    return _CACHE[path]


def index(resources: str, kind: str) -> dict[str, str]:
    key = f"{resources}|{kind}"
    if key in _INDEX:
        return _INDEX[key]
    d = _profile_dir(resources, kind)
    if not os.path.isdir(d):
        raise ForgeError(f"Bambu profile folder not found: {d} (is Bambu Studio installed?)")
    idx: dict[str, str] = {}
    for p in glob.glob(os.path.join(d, "**", "*.json"), recursive=True):
        try:
            name = _read(p).get("name")
        except Exception:
            continue
        if isinstance(name, str):
            idx.setdefault(name, p)
    _INDEX[key] = idx
    return idx


def _with_includes(idx: dict[str, str], j: dict, kind: str, depth: int = 0) -> dict:
    """A profile level with its ``include`` templates merged underneath it (the level's own keys win).

    Bambu machine profiles pull machine_start_gcode, layer_change_gcode, change_filament_gcode... from
    "<printer> template ..." includes, and filament profiles pull per-extruder-variant keys from
    fdm_filament_template_* includes. Without them the CLI falls back to generic G-code.
    """
    inc = j.get("include")
    if not inc or depth > 4:
        return j
    base: dict = {}
    for name in inc if isinstance(inc, list) else [inc]:
        if name not in idx:
            raise ForgeError(f"{kind} profile include '{name}' not found")
        t = _with_includes(idx, _read(idx[name]), kind, depth + 1)
        base.update({k: v for k, v in t.items() if k not in ("name", "instantiation", "inherits", "include",
                                                                "from", "setting_id", "type")})
    return {**base, **j}


def flatten(resources: str, kind: str, name: str) -> dict:
    """Resolve the inherits chain (child keys override parent)."""
    idx = index(resources, kind)
    out: dict = {}
    seen = set()
    cur = name
    while cur:
        if cur in seen:
            raise ForgeError(f"inheritance loop in {kind} profile '{name}'")
        seen.add(cur)
        if cur not in idx:
            raise ForgeError(f"{kind} profile '{cur}' not found")
        j = _read(idx[cur])
        out = {**_with_includes(idx, j, kind), **out}
        cur = j.get("inherits")
    leaf = _read(idx[name])
    out.pop("inherits", None)
    out.pop("include", None)
    out["name"] = name
    out["from"] = "system"
    out["instantiation"] = leaf.get("instantiation", "true")
    return out


def _bed_from_area(area) -> tuple[float, float, float, float]:
    pts = []
    for s in area or []:
        try:
            x, y = str(s).lower().split("x")
            pts.append((float(x), float(y)))
        except ValueError:
            continue
    if not pts:
        raise ForgeError("machine profile has no printable_area")
    a = np.array(pts)
    return float(a[:, 0].min()), float(a[:, 1].min()), float(a[:, 0].max()), float(a[:, 1].max())


def _first(v, default=None):
    if isinstance(v, list):
        return v[0] if v else default
    return v if v is not None else default


def printers(args: dict) -> list[dict]:
    res = args.get("bambuResources") or DEFAULT_RESOURCES
    idx = index(res, "machine")
    out = []
    for name, path in idx.items():
        leaf = _read(path)
        if str(leaf.get("instantiation", "true")).lower() == "false":
            continue
        if leaf.get("type", "machine") != "machine":
            continue
        try:
            f = flatten(res, "machine", name)
            x0, y0, x1, y1 = _bed_from_area(f.get("printable_area"))
            out.append({
                "id": name,
                "model": f.get("printer_model") or name.rsplit(" ", 2)[0],
                "nozzle": float(_first(f.get("nozzle_diameter"), 0.4)),
                "bed": [round(x1 - x0, 2), round(y1 - y0, 2), float(_first(f.get("printable_height"), 250))],
            })
        except Exception:
            continue
    out.sort(key=lambda p: (p["model"], p["nozzle"]))
    return out


# ------------------------------------------------------------------ profile selection


def _model_short(machine: dict) -> str:
    """'Bambu Lab P2S 0.4 nozzle' -> tag used in profile names, read from default profiles."""
    dp = machine.get("default_print_profile") or ""
    m = re.search(r"@BBL (.+)$", dp)
    if m:
        return m.group(1)
    return str(machine.get("printer_model", "")).replace("Bambu Lab ", "")


def _compatible(prof: dict, machine_name: str) -> bool:
    cp = prof.get("compatible_printers")
    return isinstance(cp, list) and machine_name in cp


def pick_process(res: str, machine: dict, layer: float) -> str:
    mname = machine["name"]
    idx = index(res, "process")
    cands = []
    for name, path in idx.items():
        leaf = _read(path)
        if str(leaf.get("instantiation", "true")).lower() == "false":
            continue
        if not _compatible(leaf, mname):
            continue
        lh = leaf.get("layer_height")
        if lh is None:
            try:
                lh = flatten(res, "process", name).get("layer_height")
            except ForgeError:
                continue
        try:
            lh = float(lh)
        except (TypeError, ValueError):
            continue
        pref = 0 if "Standard" in name else (1 if "Balanced" in name else 2)
        cands.append((abs(lh - layer), pref, name))
    if not cands:
        dp = machine.get("default_print_profile")
        if dp and dp in idx:
            return dp
        raise ForgeError(f"no process profile compatible with '{mname}'")
    cands.sort()
    return cands[0][2]


def pick_filament(res: str, machine: dict, filament: str) -> str:
    mname = machine["name"]
    idx = index(res, "filament")
    for want in (filament, "Bambu PLA Basic"):
        hits = []
        for name, path in idx.items():
            if not (name == want or name.startswith(want + " @")):
                continue
            leaf = _read(path)
            if str(leaf.get("instantiation", "true")).lower() == "false":
                continue
            if _compatible(leaf, mname):
                hits.append(name)
        if hits:
            hits.sort(key=len)
            return hits[0]
    for dp in machine.get("default_filament_profile") or []:
        if dp in idx:
            return dp
    raise ForgeError(f"no filament profile '{filament}' compatible with '{mname}'")


# Forge setting value -> Bambu process enum string (verified against the BambuStudio 2.9 binary's enum tables)
SEAM_MAP = {"back": "back", "aligned": "aligned", "nearest": "nearest", "random": "random"}
IRONING_MAP = {"none": "no ironing", "top": "top", "topmost": "topmost", "all": "solid"}
# scarf joint seams (Bambu Studio 2.x): the seam is a gentle slope instead of a blob at one point
SCARF_MAP = {"off": "none", "outer": "external", "all": "all"}
FUZZY_MAP = {"none": "none", "external": "external", "all": "all"}


def apply_settings(proc: dict, s: dict) -> dict:
    if "layerHeight" in s:
        proc["layer_height"] = f"{float(s['layerHeight']):g}"
    sup = s.get("supports")
    if sup is not None:
        if sup not in ("none", "build-plate", "everywhere", "painted", "fins"):
            raise ForgeError("settings.supports must be 'none', 'build-plate', 'everywhere', 'painted' or 'fins'")
        # fins are part of the model (settings.finsPath), so the slicer's own supports stay off
        proc["enable_support"] = "0" if sup in ("none", "fins") else "1"
        proc["support_on_build_plate_only"] = "1" if sup == "build-plate" else "0"
    st = s.get("supportType")
    if st is not None and st not in ("tree", "normal"):
        raise ForgeError("settings.supportType must be 'tree' or 'normal'")
    if st is not None or sup == "painted":
        tree = (st or ("normal" if str(proc.get("support_type", "")).startswith("normal") else "tree")) == "tree"
        # 'painted' = manual: supports only where enforcers are painted (blockers work in every mode)
        mode = "manual" if sup == "painted" else "auto"
        proc["support_type"] = f"tree({mode})" if tree else f"normal({mode})"
        proc["support_style"] = "tree_slim" if tree else "default"
    if s.get("supportAngle") is not None:
        proc["support_threshold_angle"] = str(int(round(float(s["supportAngle"]))))
    if s.get("walls") is not None:
        proc["wall_loops"] = str(int(s["walls"]))
    if s.get("infillPct") is not None:
        proc["sparse_infill_density"] = f"{float(s['infillPct']):g}%"
    if s.get("infillPattern"):
        proc["sparse_infill_pattern"] = str(s["infillPattern"])
    for key, bambu_key, table in (("seam", "seam_position", SEAM_MAP), ("ironing", "ironing_type", IRONING_MAP),
                                  ("fuzzySkin", "fuzzy_skin", FUZZY_MAP), ("scarfSeam", "seam_slope_type", SCARF_MAP)):
        v = s.get(key)
        if v is None:
            continue
        if v not in table:
            raise ForgeError(f"settings.{key} must be one of {', '.join(repr(k) for k in table)}")
        proc[bambu_key] = table[v]
    brim = s.get("brim")
    if brim is not None and brim != "auto":
        if brim == "none":
            proc["brim_type"] = "no_brim"
        elif brim == "outer":
            proc["brim_type"] = "outer_only"
            proc["brim_width"] = "5"
        else:
            raise ForgeError("settings.brim must be 'auto', 'none' or 'outer'")
    return proc


def apply_overrides(proc: dict, s: dict) -> dict:
    """Raw process keys from settings.overrides, applied last (values are stringified)."""
    ov = s.get("overrides")
    if ov is None:
        return proc
    if not isinstance(ov, dict):
        raise ForgeError("settings.overrides must be an object of process key -> string value")
    for k, v in ov.items():
        if not isinstance(k, str) or not k:
            raise ForgeError("settings.overrides keys must be non-empty strings")
        if isinstance(v, bool):
            v = "1" if v else "0"
        elif isinstance(v, list):
            v = [str(x) for x in v]
        elif v is not None:
            v = str(v)
        else:
            continue
        proc[k] = v
    return proc


def apply_profile_overrides(prof: dict, ov, what: str) -> dict:
    """Raw keys for a flattened filament/machine profile (settings.filamentOverrides / machineOverrides).

    Most of these keys are per-extruder/variant string arrays (e.g. nozzle_temperature = ["220","220","220"]):
    a scalar value is written into every element so all variants agree. An unknown key is stored as a
    one-element array for filaments (their keys are vectors) and as a plain string for machines.
    """
    if ov is None:
        return prof
    if not isinstance(ov, dict):
        raise ForgeError(f"settings.{what} must be an object of profile key -> string value")
    for k, v in ov.items():
        if not isinstance(k, str) or not k:
            raise ForgeError(f"settings.{what} keys must be non-empty strings")
        if v is None:
            continue
        if isinstance(v, list):
            prof[k] = [("1" if x else "0") if isinstance(x, bool) else str(x) for x in v]
            continue
        v = ("1" if v else "0") if isinstance(v, bool) else str(v)
        cur = prof.get(k)
        if isinstance(cur, list):
            prof[k] = [v] * max(1, len(cur))
        elif cur is None and what == "filamentOverrides":
            prof[k] = [v]
        else:
            prof[k] = v
    return prof


PLATE_TEMP_KEYS = {
    "Cool Plate": "cool_plate_temp",
    "Textured PEI Plate": "textured_plate_temp",
    "High Temp Plate": "hot_plate_temp",
    "Engineering Plate": "eng_plate_temp",
}
CLI_DEFAULT_PLATE = "Cool Plate"
DEFAULT_PLATE = "Textured PEI Plate"


def _same_value(a, b) -> bool:
    from .projectfile import _same  # same value, ignoring how Bambu formats it ("100" vs "100%")
    return _same(a, b)


def choose_plate(fil: dict, requested: str | None) -> str | None:
    """Return the plate to slice for (curr_bed_type): the requested one, else Textured PEI when the filament allows.

    The CLI refuses to slice when the filament's temperature for the plate is 0 (e.g. PETG on Cool Plate).
    """
    def temp(plate):
        try:
            return float(_first(fil.get(PLATE_TEMP_KEYS[plate]), 0) or 0)
        except (TypeError, ValueError):
            return 0.0
    if requested:
        if requested not in PLATE_TEMP_KEYS:
            raise ForgeError(f"plateType must be one of {', '.join(PLATE_TEMP_KEYS)}")
        if temp(requested) <= 0:
            raise ForgeError(f"filament '{fil.get('name')}' cannot be printed on {requested}")
        return requested
    # Bambu's current printers (P1S, P2S, X1C, A1, H2D…) ship with the Textured PEI plate; the CLI's own
    # default is Cool Plate, which wrote the wrong plate (and bed temperature) into every project.
    for plate in (DEFAULT_PLATE, "Cool Plate", "High Temp Plate", "Engineering Plate"):
        if temp(plate) > 0:
            return plate
    return None


def settings_from_profiles(proc: dict, filament_name: str) -> dict:
    sup = "none" if proc.get("enable_support") == "0" else (
        "painted" if str(proc.get("support_type", "")).endswith("(manual)") else
        "build-plate" if proc.get("support_on_build_plate_only") == "1" else "everywhere")
    return {
        "layerHeight": float(proc.get("layer_height", 0.2)),
        "supports": sup,
        "supportType": "normal" if str(proc.get("support_type", "")).startswith("normal") else "tree",
        "supportAngle": float(proc.get("support_threshold_angle", 30) or 30),
        "walls": int(float(proc.get("wall_loops", 2))),
        "infillPct": float(str(proc.get("sparse_infill_density", "15%")).rstrip("%")),
        "infillPattern": str(proc.get("sparse_infill_pattern", "grid")),
        "filament": filament_name.split(" @")[0],
    }


# ------------------------------------------------------------------ G-code parsing

_TIME_RE = re.compile(r"(\d+)\s*([dhms])")


def parse_duration(text: str) -> int:
    mult = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    return sum(int(n) * mult[u] for n, u in _TIME_RE.findall(text))


SUPPORT_FEATURES = {"Support", "Support interface", "Support transition"}
_NUM = re.compile(r"([XYZEIJ])(-?\d*\.?\d+)")


def _float_list(text: str) -> list[float]:
    out = []
    for part in text.split(","):
        try:
            out.append(float(part))
        except ValueError:
            return []
    return out


def parse_gcode(path: str, offset=(0.0, 0.0, 0.0)) -> dict:
    """Header stats + support toolpaths (converted back to model coordinates by subtracting offset)."""
    time_text = ""
    time_s = 0
    weight = None
    weights: list[float] = []
    model_s = None
    length_mm = None
    layers_hdr = None
    layer_changes = 0
    x = y = z = 0.0
    e_abs = None
    relative_e = True
    feat = None
    is_sup = False
    sup_e = 0.0
    tot_e = 0.0
    segs: list[tuple] = []
    ox, oy, oz = offset
    with open(path, "r", errors="replace") as f:
        for line in f:
            c0 = line[:1]
            if c0 == ";":
                if line.startswith("; FEATURE:"):
                    feat = line[10:].strip()
                    is_sup = feat in SUPPORT_FEATURES
                elif line.startswith("; Z_HEIGHT:"):
                    try:
                        z = float(line[11:])
                    except ValueError:
                        pass
                elif line.startswith("; LAYER_CHANGE"):
                    layer_changes += 1
                elif "total estimated time" in line or "model printing time" in line:
                    mm = re.search(r"model printing time:\s*([^;\n]+)", line)
                    if mm and model_s is None:
                        model_s = parse_duration(mm.group(1).strip())
                    m = re.search(r"total estimated time:\s*([^;\n]+)", line)
                    if not m:
                        m = re.search(r"model printing time:\s*([^;\n]+)", line)
                    if m and not time_text:
                        time_text = m.group(1).strip()
                        time_s = parse_duration(time_text)
                elif line.startswith("; total filament weight"):
                    weights = _float_list(line.split(":")[-1])
                    if weights:
                        weight = sum(weights)
                elif line.startswith("; total filament length"):
                    lengths = _float_list(line.split(":")[-1])
                    if lengths:
                        length_mm = sum(lengths)
                elif line.startswith("; total layer number"):
                    try:
                        layers_hdr = int(line.split(":")[-1])
                    except ValueError:
                        pass
                continue
            if c0 == "M":
                if line.startswith("M83"):
                    relative_e = True
                elif line.startswith("M82"):
                    relative_e = False
                continue
            if c0 != "G":
                continue
            code = line[:3].rstrip()
            if code == "G92":
                m = re.search(r"E(-?\d*\.?\d+)", line)
                if m:
                    e_abs = float(m.group(1))
                continue
            if code not in ("G0", "G1", "G2", "G3"):
                continue
            body = line.split(";", 1)[0]
            d = dict((k, float(v)) for k, v in _NUM.findall(body[2:]))
            nx = d.get("X", x)
            ny = d.get("Y", y)
            de = 0.0
            if "E" in d:
                if relative_e:
                    de = d["E"]
                else:
                    de = d["E"] - (e_abs or 0.0)
                    e_abs = d["E"]
            if de > 0:
                tot_e += de
                if is_sup:
                    sup_e += de
                    if nx != x or ny != y:
                        if code in ("G2", "G3") and ("I" in d or "J" in d):
                            cx, cy = x + d.get("I", 0.0), y + d.get("J", 0.0)
                            r = math.hypot(x - cx, y - cy)
                            a0 = math.atan2(y - cy, x - cx)
                            a1 = math.atan2(ny - cy, nx - cx)
                            if code == "G2":
                                if a1 >= a0:
                                    a1 -= 2 * math.pi
                            elif a1 <= a0:
                                a1 += 2 * math.pi
                            n = max(2, int(abs(a1 - a0) * r / 0.8) + 1)
                            px, py = x, y
                            for t in range(1, n + 1):
                                qx = cx + r * math.cos(a0 + (a1 - a0) * t / n)
                                qy = cy + r * math.sin(a0 + (a1 - a0) * t / n)
                                segs.append((px - ox, py - oy, qx - ox, qy - oy, z - oz))
                                px, py = qx, qy
                        else:
                            segs.append((x - ox, y - oy, nx - ox, ny - oy, z - oz))
            x, y = nx, ny
            if "Z" in d:
                pass  # Z_HEIGHT comments carry the layer top; moves may include z-hop
    return {
        "timeText": time_text, "timeSeconds": time_s, "filamentG": weight, "filamentMm": length_mm,
        "filamentPerSlotG": weights,
        "modelTimeSeconds": model_s,
        "layers": layers_hdr if layers_hdr else layer_changes,
        "supportShare": (sup_e / tot_e) if tot_e > 0 else 0.0,
        "supportSegments": np.asarray(segs, dtype=np.float32).reshape(-1, 5),
    }


def write_support_preview(segs: np.ndarray, path: str, max_segments: int = MAX_SUPPORT_SEGMENTS) -> int:
    if len(segs) > max_segments:
        idx = np.linspace(0, len(segs) - 1, max_segments).astype(np.int64)
        segs = segs[idx]
    np.ascontiguousarray(segs, dtype="<f4").tofile(path)
    return int(len(segs))


# ------------------------------------------------------------------ 3MF input (variable layers, height ranges, painting)
#
# Bambu Studio only applies variable layer heights, height-range modifiers and colour painting when they come
# from a 3MF. We write a minimal *non-Bambu* 3MF (no "Application" metadata: a Bambu-branded 3MF without a
# project_settings.config crashes the 2.9 CLI) holding the model as object id 1 plus:
#   Metadata/layer_heights_profile.txt  "object_id=1|z0;h0;z1;h1;..."  (first pair must be 0;<initial layer height>,
#                                        last z must equal the object height, all h within the printer's limits)
#   Metadata/layer_config_ranges.xml    <objects><object id="1"><range min_z max_z><option opt_key=..>..</option>
#                                        (every range needs a layer_height option, else the CLI segfaults)
#   paint_color="<TriangleSelector code>" on each painted <triangle>
#   Metadata/model_settings.config      object extruder = 1
# Settings still come from --load-settings / --load-filaments (they override anything in the 3MF).

SLOT_COLOURS = ["#FFFFFF", "#000000", "#FF0000", "#0000FF", "#00AE42", "#FFFF00", "#FF8000", "#8000FF",
                "#00FFFF", "#FF00FF", "#808080", "#804000", "#008080", "#C0C0C0", "#400080", "#FFC0CB"]


def paint_code(state: int) -> str:
    """TriangleSelector serialization of an unsplit triangle painted with 1-based filament ``state``."""
    if state <= 0:
        return ""
    if state <= 2:
        return "%X" % (state << 2)
    if state > 16:
        raise ForgeError("painting supports at most 16 filaments")
    return "%XC" % (state - 3)


def _xml_attr(v) -> str:
    return (str(v).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;"))


def _layer_limits(machine: dict) -> tuple[float, float]:
    try:
        lo = float(_first(machine.get("min_layer_height"), 0.08))
        hi = float(_first(machine.get("max_layer_height"), 0.28))
    except (TypeError, ValueError):
        lo, hi = 0.08, 0.28
    return lo, hi


def sanitize_profile(profile, height: float, first_layer: float, lo: float, hi: float) -> list[tuple[float, float]]:
    """Turn a user [[z, h], ...] profile into one Bambu accepts for an object ``height`` mm tall."""
    if not isinstance(profile, list) or not profile:
        raise ForgeError("settings.variableLayers must be a non-empty list of [z, layerHeight] pairs")
    pts = []
    for i, p in enumerate(profile):
        try:
            z, h = float(p[0]), float(p[1])
        except (TypeError, ValueError, IndexError):
            raise ForgeError(f"settings.variableLayers[{i}] must be [z, layerHeight]")
        if not (math.isfinite(z) and math.isfinite(h) and h > 0):
            raise ForgeError(f"settings.variableLayers[{i}] has an invalid value {p!r}")
        pts.append((z, min(hi, max(lo, h))))
    pts.sort(key=lambda t: t[0])
    zs = np.array([p[0] for p in pts])
    hs = np.array([p[1] for p in pts])

    def h_at(z):
        i = int(np.searchsorted(zs, z, side="right")) - 1
        if i < 0:
            return float(hs[0])
        if i >= len(zs) - 1:
            return float(hs[-1])
        z1, z2 = zs[i], zs[i + 1]
        return float(hs[i] if z2 <= z1 else hs[i] + (hs[i + 1] - hs[i]) * (z - z1) / (z2 - z1))

    out = [(0.0, first_layer), (first_layer, h_at(first_layer))]
    out += [(float(z), float(h)) for z, h in pts if first_layer < z < height - 1e-6]
    out.append((height, h_at(height)))
    return out


def write_input_3mf(path: str, verts: np.ndarray, faces: np.ndarray, place: tuple, *, profile=None,
                    ranges=None, paint=None, supports=None) -> None:
    """Write the minimal Bambu-compatible 3MF described above. ``verts`` are float32 object coordinates."""
    import zipfile
    v = np.asarray(verts, np.float32)
    f = np.asarray(faces, np.int64)
    parts = ['<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" '
             'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
             'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n <resources>\n'
             '  <object id="1" type="model">\n   <mesh>\n    <vertices>\n']
    parts.append("".join(f'     <vertex x="{x:.9g}" y="{y:.9g}" z="{z:.9g}"/>\n' for x, y, z in v.tolist()))
    parts.append('    </vertices>\n    <triangles>\n')
    # per-triangle extra attributes: paint_color (filament, state = slot + 1) and paint_supports
    # (1 = enforcer -> "4", 2 = blocker -> "8"), both TriangleSelector codes of an unsplit triangle
    extra = [""] * len(f)
    if paint is not None and len(paint):
        codes = [paint_code(k) for k in range(int(np.max(paint)) + 2)]
        extra = [e + (f' paint_color="{codes[k]}"' if codes[k] else "")
                 for e, k in zip(extra, (np.asarray(paint, np.int64) + 1).tolist())]
    if supports is not None and len(supports):
        scodes = ["", paint_code(1), paint_code(2)]
        extra = [e + (f' paint_supports="{scodes[k]}"' if k else "")
                 for e, k in zip(extra, np.asarray(supports, np.int64).tolist())]
    parts.append("".join(f'     <triangle v1="{a}" v2="{b}" v3="{c}"{e}/>\n'
                         for (a, b, c), e in zip(f.tolist(), extra)))
    parts.append('    </triangles>\n   </mesh>\n  </object>\n </resources>\n <build>\n'
                 '  <item objectid="1" transform="1 0 0 0 1 0 0 0 1 %.9g %.9g %.9g" printable="1"/>\n'
                 ' </build>\n</model>\n' % tuple(place))
    settings_cfg = ('<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <object id="1">\n'
                    '    <metadata key="name" value="model"/>\n    <metadata key="extruder" value="1"/>\n'
                    '  </object>\n  <plate>\n    <metadata key="plater_id" value="1"/>\n'
                    '    <metadata key="plater_name" value=""/>\n    <metadata key="locked" value="false"/>\n'
                    '    <model_instance>\n      <metadata key="object_id" value="1"/>\n'
                    '      <metadata key="instance_id" value="0"/>\n      <metadata key="identify_id" value="100"/>\n'
                    '    </model_instance>\n  </plate>\n</config>\n')
    tmp = path + ".tmp"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",
                   '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/'
                   'content-types">\n <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.'
                   'relationships+xml"/>\n <Default Extension="model" ContentType="application/vnd.ms-package.'
                   '3dmanufacturing-3dmodel+xml"/>\n</Types>\n')
        z.writestr("_rels/.rels",
                   '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/'
                   'package/2006/relationships">\n <Relationship Target="/3D/3dmodel.model" Id="rel-1" '
                   'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n</Relationships>\n')
        z.writestr("3D/3dmodel.model", "".join(parts))
        z.writestr("Metadata/model_settings.config", settings_cfg)
        if profile:
            # no trailing newline: the importer splits on '\n' and rejects an empty record
            z.writestr("Metadata/layer_heights_profile.txt",
                       "object_id=1|" + ";".join(f"{a:.9g};{b:.9g}" for a, b in profile))
        if ranges:
            xml = ['<?xml version="1.0" encoding="utf-8"?>\n<objects>\n <object id="1">\n']
            for z0, z1, opts in ranges:
                xml.append(f'  <range min_z="{z0:.9g}" max_z="{z1:.9g}">\n')
                xml += [f'   <option opt_key="{_xml_attr(k)}">{_xml_attr(val)}</option>\n' for k, val in opts.items()]
                xml.append('  </range>\n')
            xml.append(' </object>\n</objects>\n')
            z.writestr("Metadata/layer_config_ranges.xml", "".join(xml))
    os.replace(tmp, path)


def _height_ranges(ranges, height: float, base_layer: str) -> list:
    if not isinstance(ranges, list):
        raise ForgeError("settings.heightRanges must be a list of {zFrom, zTo, overrides}")
    out = []
    for i, r in enumerate(ranges):
        if not isinstance(r, dict):
            raise ForgeError(f"settings.heightRanges[{i}] must be an object")
        try:
            z0, z1 = float(r.get("zFrom")), float(r.get("zTo"))
        except (TypeError, ValueError):
            raise ForgeError(f"settings.heightRanges[{i}] needs numeric zFrom and zTo")
        ov = r.get("overrides") or {}
        if not isinstance(ov, dict):
            raise ForgeError(f"settings.heightRanges[{i}].overrides must be an object of process key -> value")
        z0, z1 = max(0.0, min(z0, z1)), min(height, max(z0, z1))
        if z1 - z0 < 1e-3:
            continue
        opts = {"layer_height": base_layer}  # required by the CLI for every range
        for k, v in ov.items():
            if not isinstance(k, str) or not k:
                raise ForgeError(f"settings.heightRanges[{i}].overrides keys must be non-empty strings")
            if v is None:
                continue
            opts[k] = ("1" if v else "0") if isinstance(v, bool) else str(v)
        out.append((z0, z1, opts))
    out.sort(key=lambda t: t[0])
    return out


def _layer_change_ranges(changes, height: float, base_layer: str, n_slots: int) -> list:
    """settings.layerChanges [{zFrom, slot}] -> height ranges that print each band with that AMS slot.

    Bambu Studio swaps the filament when a height-range modifier sets another extruder: every layer from
    zFrom up to the next change prints in that slot (HueForge-style colour by height, two-colour signs).
    """
    if not isinstance(changes, list) or not changes:
        raise ForgeError("settings.layerChanges must be a non-empty list of {zFrom, slot}")
    pts = []
    for i, c in enumerate(changes):
        try:
            z, slot = float(c["zFrom"]), int(c["slot"])
        except (TypeError, ValueError, KeyError):
            raise ForgeError(f"settings.layerChanges[{i}] needs numeric zFrom and an integer slot")
        if not 1 <= slot <= n_slots:
            raise ForgeError(f"settings.layerChanges[{i}] uses slot {slot} but {n_slots} filament(s) are loaded; "
                             "list every slot in settings.filamentSlots")
        pts.append((max(0.0, z), slot))
    pts.sort()
    out = []
    for i, (z0, slot) in enumerate(pts):
        z1 = pts[i + 1][0] if i + 1 < len(pts) else height
        z1 = min(z1, height)
        if z1 - z0 < 1e-3 or slot == 1 and z0 < 1e-6:
            continue  # the object prints in slot 1 unless a range says otherwise
        out.append((z0, z1, {"layer_height": base_layer, "extruder": str(slot)}))
    return out


def _merge_ranges(a: list, b: list) -> list:
    out = sorted(a + b, key=lambda t: t[0])
    for (z0, z1, _), (n0, _n1, _o) in zip(out, out[1:]):
        if n0 < z1 - 1e-6:
            raise ForgeError("settings.heightRanges overlap the filament changes (layerChanges); "
                             "put the overrides into ranges that do not overlap them")
    return out


def _layer_gcode(items, layer: float) -> str:
    """settings.layerGcode [{z, gcode}] -> layer-change macro lines, each run once at the first layer above z.

    Used by calibration towers (temperature, pressure advance) and anything else that needs a command at a
    height. The G-code text is restricted to plain commands (no macro braces) so it cannot alter the template.
    """
    if not isinstance(items, list):
        raise ForgeError("settings.layerGcode must be a list of {z, gcode}")
    lines = []
    for i, it in enumerate(items):
        try:
            z = float(it["z"])
            code = str(it["gcode"])
        except (TypeError, ValueError, KeyError):
            raise ForgeError(f"settings.layerGcode[{i}] needs a numeric z and a gcode string")
        if not code.strip() or any(ch in code for ch in "{}[]") or len(code) > 400:
            raise ForgeError(f"settings.layerGcode[{i}].gcode must be plain G-code without braces or brackets")
        code = "\n".join(l.strip() for l in code.strip().splitlines() if l.strip())
        lo, hi = z - 1e-3, z + max(layer, 0.05) - 1e-3
        lines.append(f"{{if layer_z > {lo:.4f} and layer_z <= {hi:.4f}}}\n{code}\n{{endif}}")
    return "\n".join(lines)


def _load_paint(path, n_faces: int, key: str = "paintFacesPath") -> np.ndarray:
    if not isinstance(path, str) or not os.path.isabs(path) or not os.path.isfile(path):
        raise ForgeError(f"settings.{key} must be an absolute path to an existing file, got {path!r}")
    p = np.fromfile(path, dtype=np.uint8)
    if len(p) != n_faces:
        raise ForgeError(f"settings.{key} has {len(p)} entries but the model has {n_faces} faces "
                         "(paint must match the face order of the sliced model)")
    return p


def _input_mesh(src: str):
    """Raw faces in file order, vertices merged by position, degenerate faces dropped.

    Returns (vertices float64, faces, kept-face index into the raw face list, raw face count).
    """
    import trimesh
    try:
        raw = trimesh.load(src, force="mesh", process=False)
    except Exception as e:
        raise ForgeError(f"could not read mesh {os.path.basename(src)}: {e}")
    if not isinstance(raw, trimesh.Trimesh) or len(raw.faces) == 0:
        raise ForgeError(f"{os.path.basename(src)} contains no triangles")
    v = np.asarray(raw.vertices, np.float64)
    uniq, inv = trimesh.grouping.unique_rows(v, digits=6)
    inv = np.asarray(inv).reshape(-1)
    fm = inv[np.asarray(raw.faces, np.int64)]
    keep = np.flatnonzero((fm[:, 0] != fm[:, 1]) & (fm[:, 1] != fm[:, 2]) & (fm[:, 0] != fm[:, 2]))
    return v[uniq], fm[keep], keep, len(raw.faces)


# ------------------------------------------------------------------ slicing


def _run(cmd: list[str], log_path: str, timeout: int, cwd: str) -> tuple[int, str]:
    with open(log_path, "w") as log:
        try:
            p = subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT, timeout=timeout, cwd=cwd,
                               stdin=subprocess.DEVNULL)
            rc = p.returncode
        except subprocess.TimeoutExpired:
            rc = -999
    with open(log_path, errors="replace") as f:
        return rc, f.read()


_NOISE = ("Legal and Compliance", "warning_message\": \"\"",
          "Invalid T command (T65535)")  # end G-code's "unload to AMS" T65535: expected, not a problem


def _log_warnings(text: str) -> list[str]:
    out = []
    for ln in text.splitlines():
        low = ln.lower()
        if ("error" in low or "warning" in low or "floating" in low) and not any(n in ln for n in _NOISE):
            s = ln.strip()
            if s and s not in out:
                out.append(s[:300])
    return out[:30]


def _fins_mesh(settings: dict):
    """Support fins (from the support-fins tool, in the model's own coordinates), joined to the model.

    They are printed as part of the model with the slicer's supports off: the walls stand 0.2 mm off
    the part and one-layer tines fuse into it, the way support-fins' merged STL export prints them.
    """
    path = settings.get("finsPath")
    if not path:
        if settings.get("supports") == "fins":
            raise ForgeError("supports are 'fins' but no settings.finsPath was given")
        return None
    if not os.path.isfile(path):
        raise ForgeError(f"fins file does not exist: {path}")
    m = trimesh.load(path, force="mesh", process=False)
    if not isinstance(m, trimesh.Trimesh) or len(m.faces) == 0:
        return None
    return trimesh.Trimesh(vertices=np.asarray(m.vertices, dtype=np.float64), faces=np.asarray(m.faces), process=False)


def _with_fins(paint, n_fins: int):
    """Per-face paint for the model, extended with 'nothing' for the fin faces appended after it."""
    if paint is None or n_fins <= 0:
        return paint
    return np.concatenate([paint, np.zeros(n_fins, dtype=paint.dtype)])


def slice_model(args: dict) -> dict:
    src = in_path(args, "in")
    printer_id = args.get("printerId")
    if not isinstance(printer_id, str) or not printer_id:
        raise ForgeError("missing required argument 'printerId'")
    od = out_dir(args, "outDir")
    exe = args.get("bambuStudio") or DEFAULT_BAMBU
    if not os.path.isfile(exe):
        raise ForgeError(f"Bambu Studio not found at {exe}")
    res = args.get("bambuResources") or os.path.normpath(os.path.join(os.path.dirname(exe), "..", "Resources"))
    if not os.path.isdir(res):
        res = DEFAULT_RESOURCES
    settings = args.get("settings") or {}
    if not isinstance(settings, dict):
        raise ForgeError("'settings' must be an object")
    timeout = int(args.get("timeout", 900))
    t0 = time.time()

    midx = index(res, "machine")
    if printer_id not in midx:
        raise ForgeError(f"unknown printer '{printer_id}'. Known: " +
                         ", ".join(sorted(p for p in midx if "nozzle" in p and "template" not in p)))
    machine = flatten(res, "machine", printer_id)
    if str(machine.get("instantiation")).lower() == "false":
        raise ForgeError(f"'{printer_id}' is a template, not a printer")
    layer = float(settings.get("layerHeight", 0.2))
    proc_name = pick_process(res, machine, layer)
    slots = settings.get("filamentSlots")
    if slots is not None:
        if (not isinstance(slots, list) or not slots or len(slots) > 16
                or not all(isinstance(x, str) and x for x in slots)):
            raise ForgeError("settings.filamentSlots must be a list of 1-16 filament profile names (slot 1 first)")
        fil_wanted = list(slots)
    else:
        fil_wanted = [str(settings.get("filament") or "Bambu PLA Basic")]
    fil_names = [pick_filament(res, machine, w) for w in fil_wanted]
    fil_name = fil_names[0]
    proc0 = flatten(res, "process", proc_name)          # pristine system presets, to mark what Forge changed
    fils0 = [flatten(res, "filament", n) for n in fil_names]
    machine0 = dict(machine)
    proc = apply_settings(dict(proc0), settings)
    fils = [flatten(res, "filament", n) for n in fil_names]
    fil = fils[0]
    plate = choose_plate(fil, args.get("plateType") or settings.get("plateType"))
    bed_plate = plate  # `plate` is reused further down for result.json's plates
    if plate:
        proc["curr_bed_type"] = plate
    apply_overrides(proc, settings)
    for fd in fils:
        apply_profile_overrides(fd, settings.get("filamentOverrides"), "filamentOverrides")
    apply_profile_overrides(machine, settings.get("machineOverrides"), "machineOverrides")
    if settings.get("layerGcode"):
        extra = _layer_gcode(settings["layerGcode"], float(proc.get("layer_height", layer) or layer))
        lcg = machine.get("layer_change_gcode") or ""
        lcg = lcg[0] if isinstance(lcg, list) and lcg else lcg
        machine["layer_change_gcode"] = f"{lcg}\n; Forge layer commands\n{extra}\n"
    multi = len(fils) > 1
    cols = settings.get("filamentColors") if isinstance(settings.get("filamentColors"), list) else []
    for i, fd in enumerate(fils):
        c = cols[i] if i < len(cols) and isinstance(cols[i], str) and re.fullmatch(r"#[0-9A-Fa-f]{6}", cols[i]) else None
        if multi or settings.get("paintFacesPath") or c:
            # one colour per loaded filament; a missing colour list crashes the CLI on painted models
            fd["filament_colour"] = [c.upper() if c else SLOT_COLOURS[i % len(SLOT_COLOURS)]]
    for prof in (machine, proc, *fils):
        prof.pop("inherits", None)
        prof["from"] = "system"
    mpath, ppath = (os.path.join(od, n) for n in ("machine.json", "process.json"))
    fpaths = [os.path.join(od, "filament.json" if i == 0 else f"filament_{i + 1}.json") for i in range(len(fils))]
    for p, d in ((mpath, machine), (ppath, proc), *zip(fpaths, fils)):
        with open(p, "w") as f:
            json.dump(d, f, indent=1)

    # place the model: XY centre at bed centre, min z = 0
    x0, y0, x1, y1 = _bed_from_area(machine.get("printable_area"))
    bed_h = float(_first(machine.get("printable_height"), 250))
    warnings: list[str] = []
    use_3mf = bool(settings.get("variableLayers") or settings.get("heightRanges") or settings.get("paintFacesPath")
                   or settings.get("supportPaintPath") or settings.get("layerChanges"))
    prebuilt = args.get("prebuilt3mf")
    if prebuilt is not None:
        # a 3MF Forge already laid out on the bed (calibration plates with per-object settings)
        if not isinstance(prebuilt, str) or not os.path.isfile(prebuilt):
            raise ForgeError("prebuilt3mf must be an existing .3mf file")
        use_3mf = False
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", os.path.splitext(os.path.basename(src))[0]) or "model"
    if settings.get("supports") == "painted" and not settings.get("supportPaintPath"):
        warnings.append("supports are 'painted' but no settings.supportPaintPath was given: no supports")
    fins = _fins_mesh(settings)
    if prebuilt is not None:
        g = None
        b = np.zeros((2, 3))
    elif use_3mf:
        verts, faces, kept, n_raw = _input_mesh(src)
        n_model = len(faces)
        if fins is not None:
            faces = np.vstack([faces, np.asarray(fins.faces) + len(verts)])
            verts = np.vstack([verts, np.asarray(fins.vertices, dtype=verts.dtype)])
        b = np.array([verts.min(0), verts.max(0)])
    else:
        g = geometry(load(src))
        if fins is not None:
            g = trimesh.util.concatenate([g, fins])
        b = g.bounds
    ext = b[1] - b[0]
    if prebuilt is None and (ext[0] > x1 - x0 or ext[1] > y1 - y0 or ext[2] > bed_h):
        raise ForgeError(f"model ({ext[0]:.1f} x {ext[1]:.1f} x {ext[2]:.1f} mm) does not fit the "
                         f"{x1 - x0:.0f} x {y1 - y0:.0f} x {bed_h:.0f} mm build volume of {printer_id}")
    offset = np.array([(x0 + x1) / 2 - (b[0, 0] + b[1, 0]) / 2, (y0 + y1) / 2 - (b[0, 1] + b[1, 1]) / 2, -b[0, 2]])
    if prebuilt is not None:
        offset = np.zeros(3)
        model_in = prebuilt
    elif use_3mf:
        # object coordinates: XY-centred, bottom at z = 0; the build item moves it to the bed centre
        centre = np.array([(b[0, 0] + b[1, 0]) / 2, (b[0, 1] + b[1, 1]) / 2, b[0, 2]])
        local = (verts - centre).astype(np.float32)
        height = float(local[:, 2].max())
        place = ((x0 + x1) / 2, (y0 + y1) / 2, 0.0)
        profile = None
        if settings.get("variableLayers"):
            lo, hi = _layer_limits(machine)
            first = float(proc.get("initial_layer_print_height", layer) or layer)
            profile = sanitize_profile(settings["variableLayers"], height, first, lo, hi)
        ranges = None
        if settings.get("heightRanges"):
            ranges = _height_ranges(settings["heightRanges"], height, str(proc.get("layer_height", layer)))
        if settings.get("layerChanges"):
            lc = _layer_change_ranges(settings["layerChanges"], height, str(proc.get("layer_height", layer)), len(fils))
            ranges = _merge_ranges(ranges or [], lc) or None
        paint = None
        if settings.get("paintFacesPath"):
            paint = _with_fins(_load_paint(settings["paintFacesPath"], n_raw)[kept], len(faces) - n_model)
            if len(paint) and int(paint.max()) >= len(fils):
                raise ForgeError(f"the paint uses slot {int(paint.max()) + 1} but only {len(fils)} filament(s) are "
                                 "loaded; list every slot in settings.filamentSlots")
        sup_paint = None
        if settings.get("supportPaintPath"):
            sup_paint = _with_fins(_load_paint(settings["supportPaintPath"], n_raw, "supportPaintPath")[kept], len(faces) - n_model)
            if len(sup_paint) and int(sup_paint.max()) > 2:
                raise ForgeError("support paint values must be 0 (none), 1 (enforce) or 2 (block)")
            if settings.get("supports") == "painted" and not (sup_paint == 1).any():
                warnings.append("supports are 'painted' but no faces are painted as support enforcers: "
                                "no supports will be generated")
        model_in = os.path.join(od, f"{stem}_input.3mf")
        write_input_3mf(model_in, local, faces, place, profile=profile, ranges=ranges, paint=paint,
                        supports=sup_paint)
    else:
        g.apply_translation(offset)
        model_in = os.path.join(od, f"{stem}.stl")
        save(g, model_in)
    stl = model_in

    for old in glob.glob(os.path.join(od, "plate_*.gcode")) + [os.path.join(od, "result.json")]:
        try:
            os.remove(old)
        except OSError:
            pass
    common_args = ["--arrange", "0", "--orient", "0", "--load-settings", f"{mpath};{ppath}",
                   "--load-filaments", ";".join(fpaths)]
    # One CLI call slices and (optionally) exports a *sliced* project: the .3mf then carries
    # Metadata/plate_1.gcode, which the printer needs for LAN printing. With --outputdir the CLI joins the
    # --export-3mf name onto that folder, so it must be a bare file name (an absolute path fails).
    want_project = bool(args.get("exportProject", True))
    proj = os.path.abspath(os.path.join(od, f"{stem}.3mf"))
    if prebuilt is not None and proj == os.path.abspath(prebuilt):
        proj = os.path.abspath(os.path.join(od, f"{stem}-sliced.3mf"))  # never delete the input
    if want_project and os.path.exists(proj):
        try:
            os.remove(proj)
        except OSError:
            pass
    export_args = ["--export-3mf", os.path.basename(proj)] if want_project else []
    cmd = [exe, "--slice", "0", *common_args, *export_args, "--outputdir", od, stl]
    rc, log = _run(cmd, os.path.join(od, "slice.log"), timeout, od)
    log = "$ " + " ".join(cmd) + f"\n{log}[exit {rc}]\n"
    gcode = os.path.join(od, "plate_1.gcode")
    if want_project and rc not in (0, -999) and not os.path.isfile(proj):
        # export failed: slice again without it so the G-code still comes through
        warnings.append(f"project .3mf export failed (exit {rc})")
        for old in glob.glob(os.path.join(od, "plate_*.gcode")) + [os.path.join(od, "result.json")]:
            try:
                os.remove(old)
            except OSError:
                pass
        cmd = [exe, "--slice", "0", *common_args, "--outputdir", od, stl]
        rc, log2 = _run(cmd, os.path.join(od, "slice.log"), timeout, od)
        log += "$ " + " ".join(cmd) + f"\n{log2}[exit {rc}]\n"
    result_json = {}
    rj = os.path.join(od, "result.json")
    if os.path.isfile(rj):
        try:
            with open(rj) as f:
                result_json = json.load(f)
        except Exception:
            pass
    for plate in result_json.get("sliced_plates", []) or []:
        wm = plate.get("warning_message")
        if wm:
            warnings.append(str(wm))
    es = result_json.get("error_string")
    if es and es != "Success.":
        warnings.append(str(es))
    warnings += [w for w in _log_warnings(log) if w not in warnings and not w.startswith("$ ")]
    if result_json:
        pl = (result_json.get("sliced_plates") or [{}])[0]
        log += (f"result.json: {result_json.get('error_string')} return_code={result_json.get('return_code')} "
                f"prediction={pl.get('total_predication')}s triangles={pl.get('triangle_count')} "
                f"warning={pl.get('warning_message')!r}\n")
    if rc == -999:
        raise ForgeError(f"Bambu Studio timed out after {timeout}s")
    if rc != 0 or not os.path.isfile(gcode):
        tail = "\n".join(log.splitlines()[-30:])
        raise ForgeError(f"Bambu Studio slicing failed (exit {rc}): {es or ''}\n{tail}")
    slice_secs = time.time() - t0

    project = proj if want_project and os.path.isfile(proj) else None
    if want_project and project is None and not any("export failed" in w for w in warnings):
        warnings.append("project .3mf export failed")
    project_check = None
    if project:
        # make the saved project keep Forge's settings in Bambu Studio's window, then read it back to be sure
        intended = {k: v for k, v in proc.items() if k not in proc0 or not _same_value(v, proc0[k])}
        try:
            mark_project_settings(project, proc0, fils0, machine0, intended)
            problems = verify_project_settings(project, intended, proc0, bed_plate)
        except Exception as e:  # noqa: BLE001
            problems = [f"could not check the project file: {e}"]
        project_check = {"ok": not problems, "problems": problems[:20]}
        if problems:
            warnings.append("Bambu Studio would not keep these settings when opening the project file: " + "; ".join(problems[:5]))

    parsed = parse_gcode(gcode, tuple(offset))
    sup_path = None
    sup_g = None
    n_seg = len(parsed["supportSegments"])
    if n_seg:
        sup_path = os.path.join(od, "supports.bin")
        write_support_preview(parsed["supportSegments"], sup_path)
    filament_g = parsed["filamentG"]
    if filament_g is None:
        try:
            filament_g = float(result_json["sliced_plates"][0]["filaments"][0]["total_used_g"])
        except Exception:
            filament_g = 0.0
    if proc.get("enable_support") == "1" or n_seg:
        sup_g = round(filament_g * parsed["supportShare"], 2)
    filament_m = (parsed["filamentMm"] or 0.0) / 1000.0
    if not filament_m and filament_g:
        # PLA ~1.24 g/cm3, 1.75 mm filament -> ~2.98 g/m
        filament_m = filament_g / 2.98
    lines = log.strip().splitlines()
    out_settings = settings_from_profiles(proc, fil_name)
    if settings.get("brim") is not None:
        out_settings["brim"] = settings["brim"]
    if settings.get("overrides"):
        out_settings["overrides"] = {k: v for k, v in settings["overrides"].items() if v is not None}
    for k in ("seam", "ironing", "fuzzySkin", "scarfSeam", "variableLayers", "heightRanges", "layerChanges", "layerGcode",
              "filamentSlots", "filamentColors", "paintFacesPath", "supportPaintPath", "filamentOverrides", "machineOverrides"):
        if settings.get(k) is not None:
            out_settings[k] = settings[k]
    # grams per loaded slot: result.json names filaments by 1-based id; the G-code header lists used ones only
    per_slot = [0.0] * len(fils)
    try:
        for fj in result_json["sliced_plates"][0]["filaments"]:
            i = int(fj["id"]) - 1
            if 0 <= i < len(per_slot):
                per_slot[i] = round(float(fj["total_used_g"]), 2)
    except Exception:
        hdr = [round(float(x), 2) for x in parsed.get("filamentPerSlotG") or []]
        per_slot = (hdr + [0.0] * len(fils))[:max(len(fils), len(hdr))]
    return {
        "ok": True,
        "printerId": printer_id,
        "settings": out_settings,
        "timeSeconds": int(parsed["timeSeconds"]),
        # printing only, without the printer's start sequence (homing, bed levelling, heating, calibration)
        "modelTimeSeconds": parsed["modelTimeSeconds"],
        "timeText": parsed["timeText"],
        "filamentG": round(float(filament_g), 2),
        "filamentM": round(float(filament_m), 2),
        "layers": int(parsed["layers"]),
        "supportG": sup_g,
        "gcodePath": gcode,
        "projectPath": project,
        "projectCheck": project_check,
        "supportPreviewPath": sup_path,
        "warnings": warnings,
        "log": "\n".join(lines[-60:]),
        "filamentPerSlotG": per_slot if (multi or slots is not None) else None,
        "profiles": {"machine": printer_id, "process": proc_name, "filament": fil_name,
                     **({"filaments": fil_names} if multi else {})},
        "inputPath": model_in if use_3mf else None,
        "modelOffset": [round(float(v), 4) for v in offset],
        "sliceSeconds": round(slice_secs, 1),
    }
