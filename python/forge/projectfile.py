"""Make a Bambu Studio project (.3mf) remember the settings Forge sliced it with.

Forge resolves each system preset (process, filament, printer) into a full profile and applies its
own changes. The CLI exports those values but names the plain system presets and leaves
`different_settings_to_system` empty, and Bambu Studio's GUI only keeps a project's own value for keys
listed there: every other key falls back to the named preset. So a file sliced with supports, 3 walls
and 15% infill opened in the GUI showed the stock preset (no supports, 2 walls, 10%).

`mark_project_settings` lists every key that differs from the system preset, and `verify_project_settings`
reads the saved file back and reports any setting Forge applied that would not survive opening it.
"""
from __future__ import annotations

import json
import os
import re
import zipfile

CONFIG = "Metadata/project_settings.config"
META_KEYS = {
    "name", "from", "inherits", "version", "setting_id", "instantiation", "type", "description", "renamed_from",
    "compatible_printers", "compatible_printers_condition", "compatible_prints", "compatible_prints_condition",
    "print_settings_id", "filament_settings_id", "printer_settings_id", "inherits_group",
    "different_settings_to_system", "print_compatible_printers", "filament_vendor", "is_custom_defined",
}


def _norm(v) -> list[str]:
    return [str(x) for x in v] if isinstance(v, list) else [str(v)]


_PAIR = re.compile(r"^\s*(-?[\d.]+)\s*[xX,]\s*(-?[\d.]+)\s*$")


def _token(x: str):
    """Canonical form of one value: Bambu writes the same thing as "100"/"100%", "45.0"/"45%",
    "0.5x0.5"/"0.5,0.5" and "0X0"/"0x0" depending on where it comes from."""
    m = _PAIR.match(x)
    if m:
        return (round(float(m.group(1)), 6), round(float(m.group(2)), 6))
    try:
        return round(float(x.strip().rstrip("%")), 6)
    except ValueError:
        return x.strip()


def _same(a, b) -> bool:
    na, nb = _norm(a), _norm(b)
    return len(na) == len(nb) and all(_token(x) == _token(y) for x, y in zip(na, nb))


def _diff(cfg: dict, preset: dict, index: int | None = None) -> list[str]:
    keys = []
    for k, pv in preset.items():
        if k in META_KEYS or k not in cfg:
            continue
        cv = cfg[k]
        if index is not None:  # filament keys hold one value per loaded filament
            cl = _norm(cv)
            if index >= len(cl):
                continue
            cv, pv = cl[index], _norm(pv)[0] if _norm(pv) else ""
        if not _same(cv, pv):
            keys.append(k)
    return sorted(keys)


def _rewrite(path: str, name: str, data: bytes) -> None:
    tmp = path + ".tmp"
    with zipfile.ZipFile(path) as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            zout.writestr(item, data if item.filename == name else zin.read(item.filename))
    os.replace(tmp, path)


# project-level keys the GUI reads from the project itself (not preset values)
PROJECT_KEYS = {"curr_bed_type"}


def mark_project_settings(path: str, process: dict, filaments: list[dict], machine: dict, applied=()) -> list[str]:
    """List the keys that differ from the pristine system presets in the project config. `applied` are process
    keys Forge set that the preset doesn't define (e.g. brim_type falls back to a built-in default), which must
    be listed too or the GUI reverts them. Returns the process keys listed."""
    with zipfile.ZipFile(path) as z:
        if CONFIG not in z.namelist():
            return []
        cfg = json.loads(z.read(CONFIG))
    proc_keys = sorted(set(_diff(cfg, process)) | {k for k in applied if k in cfg and k not in process
                                                    and k not in META_KEYS and k not in PROJECT_KEYS})
    fil_keys = [_diff(cfg, f, i) for i, f in enumerate(filaments)]
    mach_keys = _diff(cfg, machine)
    cfg["different_settings_to_system"] = [";".join(proc_keys), *[";".join(k) for k in fil_keys], ";".join(mach_keys)]
    _rewrite(path, CONFIG, json.dumps(cfg, indent=4).encode())
    return proc_keys


def verify_project_settings(path: str, intended: dict, process: dict, plate: str | None = None) -> list[str]:
    """Every process setting Forge changed must be stored with its value and listed as a change; and the plate."""
    with zipfile.ZipFile(path) as z:
        cfg = json.loads(z.read(CONFIG))
    listed = set((cfg.get("different_settings_to_system") or [""])[0].split(";"))
    problems = []
    for k, v in intended.items():
        if k in META_KEYS:
            continue
        if k not in cfg:
            problems.append(f"{k} is missing")
        elif not _same(cfg[k], v):
            problems.append(f"{k} is {cfg[k]!r}, expected {v!r}")
        elif k not in PROJECT_KEYS and k not in listed:
            problems.append(f"{k} is not marked as changed, so Bambu Studio would reset it")
    if plate and cfg.get("curr_bed_type") != plate:
        problems.append(f"plate is {cfg.get('curr_bed_type')!r}, expected {plate!r}")
    return problems
