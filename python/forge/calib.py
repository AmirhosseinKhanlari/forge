"""Filament calibration prints: flow rate (two passes), pressure advance, temperature and max volumetric speed.

The test geometry for flow, pressure advance and temperature is Bambu Studio's own (``Resources/calib`` of the
installed app), read at run time. Forge sets the values to test the way Bambu's GUI does:

  flow1 / flow2  9 or 10 blocks on one plate, each with its own ``print_flow_ratio`` (a per-object setting in
                 Metadata/model_settings.config of a multi-object 3MF Forge writes; sliced as ``prebuilt3mf``)
  pa             a hollow 80 mm tower; ``M900 K`` rises every millimetre (settings.layerGcode)
  temp           the temperature tower cut to N 10 mm blocks; ``M104 S`` at each block (settings.layerGcode)
  maxflow        a round single wall; outer-wall speed rises every 2 mm (settings.heightRanges), so the
                 volumetric flow (speed x line width x layer height) steps up until the hotend can't keep up

Each op returns the slice settings to use, a table "block/height -> value" and how to read the print.
"""
from __future__ import annotations

import math
import os
import zipfile

import numpy as np
import trimesh

from .common import ForgeError, out_path, save

DEFAULT_RESOURCES = "/Applications/BambuStudio.app/Contents/Resources"

# typical temperature ranges (start = hottest block at the bottom)
TEMP_RANGES = [("TPU", 240, 200), ("PETG", 260, 220), ("ABS", 270, 230), ("ASA", 270, 230), ("PA", 290, 250),
               ("PC", 290, 250), ("PLA", 230, 190)]


def _calib_dir(a: dict) -> str:
    res = a.get("bambuResources") or DEFAULT_RESOURCES
    d = os.path.join(res, "calib")
    if not os.path.isdir(d):
        raise ForgeError("Bambu Studio's calibration models were not found (Resources/calib). Is Bambu Studio installed?")
    return d


def _bed(a: dict) -> tuple[float, float]:
    b = a.get("bed") or [256, 256]
    return float(b[0]), float(b[1])


def _xml(v) -> str:
    return str(v).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def write_objects_3mf(path: str, objects: list[dict]) -> None:
    """Minimal multi-object 3MF for the Bambu CLI: objects = [{name, mesh (bed coordinates), settings: {k: v}}].

    Each object is stored centred (bottom at z = 0) and placed by its build item, like Bambu's own files.
    """
    parts = ['<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" '
             'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n <resources>\n']
    cfg = ['<?xml version="1.0" encoding="UTF-8"?>\n<config>\n']
    build = []
    for i, o in enumerate(objects, 1):
        m: trimesh.Trimesh = o["mesh"]
        lo, hi = m.bounds
        c = np.array([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]])
        v = np.asarray(m.vertices) - c
        parts.append(f'  <object id="{i}" type="model">\n   <mesh>\n    <vertices>\n')
        parts.append("".join(f'     <vertex x="{x:.6f}" y="{y:.6f}" z="{z:.6f}"/>\n' for x, y, z in v.tolist()))
        parts.append('    </vertices>\n    <triangles>\n')
        parts.append("".join(f'     <triangle v1="{a}" v2="{b}" v3="{d}"/>\n' for a, b, d in np.asarray(m.faces).tolist()))
        parts.append('    </triangles>\n   </mesh>\n  </object>\n')
        cfg.append(f'  <object id="{i}">\n    <metadata key="name" value="{_xml(o["name"])}"/>\n'
                   '    <metadata key="extruder" value="1"/>\n')
        cfg += [f'    <metadata key="{_xml(k)}" value="{_xml(val)}"/>\n' for k, val in (o.get("settings") or {}).items()]
        cfg.append('  </object>\n')
        build.append(f'  <item objectid="{i}" transform="1 0 0 0 1 0 0 0 1 {c[0]:.4f} {c[1]:.4f} {c[2]:.4f}" printable="1"/>\n')
    parts.append(' </resources>\n <build>\n' + "".join(build) + ' </build>\n</model>\n')
    cfg.append('  <plate>\n    <metadata key="plater_id" value="1"/>\n    <metadata key="plater_name" value=""/>\n'
               '    <metadata key="locked" value="false"/>\n')
    cfg += [f'    <model_instance>\n      <metadata key="object_id" value="{i}"/>\n'
            f'      <metadata key="instance_id" value="0"/>\n      <metadata key="identify_id" value="{100 + i}"/>\n'
            '    </model_instance>\n' for i in range(1, len(objects) + 1)]
    cfg.append('  </plate>\n</config>\n')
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
        z.writestr("Metadata/model_settings.config", "".join(cfg))
    os.replace(tmp, path)


def _profile_value(a: dict, key: str, default: float) -> float:
    """A number from the Bambu filament profile Forge would slice with (printerId + filament)."""
    try:
        from . import slicer
        res = a.get("bambuResources") or DEFAULT_RESOURCES
        machine = slicer.flatten(res, "machine", str(a["printerId"]))
        fil = slicer.flatten(res, "filament", slicer.pick_filament(res, machine, str(a.get("filament") or "Bambu PLA Basic")))
        v = fil.get(key)
        return float(v[0] if isinstance(v, list) else v)
    except Exception:  # noqa: BLE001 - no profile: the generic default
        return default


def _flow_objects(cdir: str, which: int) -> list[tuple[str, int, trimesh.Trimesh]]:
    f = os.path.join(cdir, "filament_flow", f"flowrate-test-pass{which}.3mf")
    if not os.path.isfile(f):
        raise ForgeError(f"Bambu Studio's flow test (pass {which}) is missing")
    sc = trimesh.load(f, force="scene")
    out = []
    for node in sc.graph.nodes_geometry:
        T, g = sc.graph[node]
        m = sc.geometry[g].copy()
        m.apply_transform(T)
        tag = g.split("_")[-1]
        try:
            pct = -int(tag[1:]) if tag.startswith("m") else int(tag)
        except ValueError:
            continue
        out.append((g, pct, m))
    if not out:
        raise ForgeError("could not read the blocks of Bambu Studio's flow test")
    out.sort(key=lambda t: t[1])
    return out


def _flow(a: dict, which: int) -> dict:
    cdir = _calib_dir(a)
    objs = _flow_objects(cdir, which)
    bx, by = _bed(a)
    allv = np.vstack([m.vertices for _, _, m in objs])
    shift = np.array([bx / 2 - (allv[:, 0].min() + allv[:, 0].max()) / 2, by / 2 - (allv[:, 1].min() + allv[:, 1].max()) / 2, 0])
    base = float(a.get("baseRatio") or _profile_value(a, "filament_flow_ratio", 0.98))
    # pass 2 tests -9 % .. 0 around (pass-1 result + 5 %), i.e. +5 % .. -4.5 % of the pass-1 value
    scale = 1.0 if which == 1 else 1.05
    objects, table, meshes = [], [], []
    for name, pct, m in objs:
        m = m.copy()
        m.apply_translation(shift)
        r = scale * (1 + pct / 100.0)
        objects.append({"name": name, "mesh": m, "settings": {"print_flow_ratio": f"{r:.4f}"}})
        table.append({"label": f"{pct:+d}" if pct else "0", "value": round(base * r, 4), "block": pct})
        meshes.append(m)
    out3 = out_path(a, "out3mf")
    write_objects_3mf(out3, objects)
    preview = out_path(a, "out")
    save(trimesh.util.concatenate(meshes), preview)
    return {
        "kind": f"flow{which}",
        "path": preview,
        "prebuilt3mf": out3,
        "settings": {"layerHeight": 0.2, "supports": "none", "brim": "none",
                     "overrides": {"top_surface_pattern": "monotonic", "ironing_type": "no ironing"},
                     "filamentOverrides": {"filament_flow_ratio": f"{base:.4f}"}},
        "table": table,
        "key": "flowRatio",
        "unit": "",
        "description": (f"Flow rate, pass {which}: {len(objs)} blocks, each printed with a different flow. "
                        f"Current flow ratio {base:.3f}."),
        "howToRead": ("Look at the top surfaces in good light. Pick the block whose top is smoothest: no gaps "
                      "between lines (too little flow) and no ridges or a rough, shiny-bumpy feel (too much). "
                      "Enter the number printed on that block." + (" Then run pass 2 for a finer value." if which == 1 else "")),
    }


def _pa(a: dict) -> dict:
    cdir = _calib_dir(a)
    m = trimesh.load(os.path.join(cdir, "pressure_advance", "tower.stl"), force="mesh")
    start = float(a.get("start", 0.0))
    step = float(a.get("step", 0.002))  # per mm of height
    if not (0 <= start <= 1.5 and 0 < step <= 0.05):
        raise ForgeError("pressure advance: start must be 0-1.5 and step 0-0.05 per mm")
    h = float(m.bounds[1, 2])
    lg, table = [], []
    for mm in range(0, int(h) + 1):
        k = round(start + step * mm, 4)
        lg.append({"z": max(0.0, mm - 1e-3) if mm else 0.0, "gcode": f"M900 K{k:.4f} ; Forge PA tower {mm} mm"})
        table.append({"label": f"{mm} mm", "value": k, "heightMm": mm})
    out = out_path(a, "out")
    save(m, out)
    return {
        "kind": "pa",
        "path": out,
        "settings": {"layerHeight": 0.2, "supports": "none", "walls": 1, "infillPct": 0,
                     "overrides": {"top_shell_layers": "0", "bottom_shell_layers": "1", "outer_wall_speed": "200",
                                   "inner_wall_speed": "200", "seam_position": "back"},
                     "layerGcode": lg},
        "table": table,
        "key": "pressureAdvance",
        "unit": "K",
        "description": f"Pressure advance tower: K = {start:g} at the bottom, +{step:g} every millimetre (K {start:g} – {start + step * h:.3f}).",
        "howToRead": ("Look at the corners of the tower. Low K: corners bulge; high K: corners are rounded or gappy "
                      "just after the corner. Measure the height (mm, with calipers from the bed side) where the "
                      "corners look sharpest and enter it."),
    }


def _temp_range(filament: str) -> tuple[int, int]:
    for key, hi, lo in TEMP_RANGES:
        if key.lower() in filament.lower():
            return hi, lo
    return 230, 190


def _temp(a: dict) -> dict:
    cdir = _calib_dir(a)
    m = trimesh.load(os.path.join(cdir, "temperature_tower", "temperature_tower.stl"), force="mesh")
    hi0, lo0 = _temp_range(str(a.get("filament") or "PLA"))
    start = int(a.get("start") or hi0)
    end = int(a.get("end") or lo0)
    stepc = abs(int(a.get("step") or 5)) or 5
    if not (150 <= end <= start <= 320):
        raise ForgeError("temperature tower: start must be ≥ end, both 150–320 °C")
    temps = list(range(start, end - 1, -stepc))
    n = len(temps)
    if n < 2 or n > 30:
        raise ForgeError("temperature tower: 2–30 blocks")
    from .common import to_manifold, from_manifold
    man = to_manifold(m).trim_by_plane((0.0, 0.0, -1.0), -10.0 * n)  # keep z <= 10 n
    tower = from_manifold(man)
    out = out_path(a, "out")
    save(tower, out)
    lg = [{"z": 10.0 * i, "gcode": f"M104 S{t} ; Forge temperature tower block {i + 1}"} for i, t in enumerate(temps) if i]
    return {
        "kind": "temp",
        "path": out,
        "settings": {"layerHeight": 0.2, "supports": "none",
                     "filamentOverrides": {"nozzle_temperature": str(start), "nozzle_temperature_initial_layer": str(start)},
                     "layerGcode": lg},
        "table": [{"label": f"block {i + 1} ({10 * i}–{10 * (i + 1)} mm)", "value": t, "block": i + 1} for i, t in enumerate(temps)],
        "key": "nozzleTempC",
        "unit": "°C",
        "description": f"Temperature tower: {n} blocks of 10 mm from {start} °C (bottom) to {temps[-1]} °C (top).",
        "howToRead": ("Each 10 mm block prints at its own temperature, hottest at the bottom. Pick the block with "
                      "the cleanest overhang and bridge, least stringing between the two posts, and layers that "
                      "still bond (try snapping a thin part). Enter that block's number, counted from the bottom."),
    }


def _maxflow(a: dict) -> dict:
    start = float(a.get("start", 10))
    step = float(a.get("step", 1))
    end = float(a.get("end", 34))
    band = 2.0
    if not (2 <= start < end <= 80 and 0.2 <= step <= 5):
        raise ForgeError("max flow: start 2–80, end > start, step 0.2–5 mm³/s")
    n = int(math.floor((end - start) / step)) + 1
    height = n * band
    if height > 240:
        raise ForgeError("max flow: too many steps for the printer height; raise the step")
    layer = 0.2
    line_w = float(a.get("lineWidth", 0.42))
    cyl = trimesh.creation.cylinder(radius=35.0, height=height, sections=180)
    cyl.apply_translation([0, 0, height / 2])
    out = out_path(a, "out")
    save(cyl, out)
    ranges, table = [], []
    for i in range(n):
        flow = start + step * i
        speed = flow / (line_w * layer)
        ranges.append({"zFrom": band * i, "zTo": band * (i + 1),
                       "overrides": {"outer_wall_speed": f"{speed:.0f}", "outer_wall_line_width": f"{line_w:g}"}})
        table.append({"label": f"{band * i:.0f}–{band * (i + 1):.0f} mm", "value": round(flow, 2), "heightMm": band * i,
                      "speed": round(speed)})
    return {
        "kind": "maxflow",
        "path": out,
        "settings": {"layerHeight": layer, "supports": "none", "brim": "none",
                     # one wall, no top or infill (vase mode refuses per-height settings)
                     "overrides": {"wall_loops": "1", "top_shell_layers": "0",
                                   "bottom_shell_layers": "2", "sparse_infill_density": "0%",
                                   "outer_wall_line_width": f"{line_w:g}", "outer_wall_acceleration": "10000"},
                     "filamentOverrides": {"filament_max_volumetric_speed": f"{end + 10:g}", "slow_down_for_layer_cooling": "0"},
                     "heightRanges": ranges},
        "table": table,
        "key": "maxVolumetricSpeed",
        "unit": "mm³/s",
        "description": (f"Max volumetric speed: a single-wall cylinder whose speed rises every {band:g} mm, "
                        f"{start:g} → {start + step * (n - 1):g} mm³/s."),
        "howToRead": ("Look for the height where the wall first turns rough, thin, gappy or matte with streaks: "
                      "the hotend can't melt filament fast enough above it. Measure that height in mm from the "
                      "bed side. Forge saves 90 % of that flow as the safe limit."),
    }


def calibration_plate(a: dict) -> dict:
    kind = a.get("kind")
    if kind == "flow1":
        return _flow(a, 1)
    if kind == "flow2":
        return _flow(a, 2)
    if kind == "pa":
        return _pa(a)
    if kind == "temp":
        return _temp(a)
    if kind == "maxflow":
        return _maxflow(a)
    raise ForgeError(f"unknown calibration '{kind}': flow1, flow2, pa, temp or maxflow")


OPS = {"calibrationPlate": calibration_plate}
