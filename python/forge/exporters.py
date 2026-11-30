"""Export to user-facing formats (stl, obj, ply, glb, 3mf, off, step)."""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile

import numpy as np
import trimesh

from .common import ForgeError, decimated, ext_of, geometry, in_path, load, req, save, stats

FORMATS = ("stl", "obj", "ply", "glb", "3mf", "off", "step")
STEP_MAX_FACES = 50_000

FREECAD_CANDIDATES = [
    "/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd",
    "/Applications/FreeCAD.app/Contents/Resources/bin/FreeCADCmd",
    "/Applications/FreeCAD.app/Contents/MacOS/FreeCADCmd",
    "/Applications/FreeCAD.app/Contents/MacOS/freecadcmd",
]

_STEP_SCRIPT = r'''
import os, sys
import FreeCAD, Mesh, Part
src = os.environ["FORGE_STEP_IN"]; dst = os.environ["FORGE_STEP_OUT"]
mesh = Mesh.Mesh(src)
shape = Part.Shape()
shape.makeShapeFromMesh(mesh.Topology, 0.1)
try:
    shell = Part.Shell(shape.Faces)
    solid = Part.Solid(shell)
    if solid.isValid():
        shape = solid
except Exception as e:
    print("FORGE: could not make a solid:", e)
try:
    refined = shape.removeSplitter()
    if refined.isValid():
        shape = refined
except Exception as e:
    print("FORGE: refine failed:", e)
shape.exportStep(dst)
print("FORGE_STEP_OK", len(shape.Faces), shape.ShapeType)
'''


def find_freecad() -> str | None:
    for c in FREECAD_CANDIDATES:
        if os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    for name in ("freecadcmd", "FreeCADCmd"):
        p = shutil.which(name)
        if p:
            return p
    return None


def export_step(g: trimesh.Trimesh, dst: str, timeout: int = 900) -> list[str]:
    exe = find_freecad()
    if not exe:
        raise ForgeError("STEP export needs FreeCAD installed (looked for freecadcmd/FreeCADCmd in "
                         "/Applications/FreeCAD.app). Install FreeCAD or export STL/3MF instead.")
    notes = []
    if len(g.faces) > STEP_MAX_FACES:
        n0 = len(g.faces)
        g = decimated(g, STEP_MAX_FACES)
        notes.append(f"decimated from {n0} to {len(g.faces)} faces for STEP (each triangle becomes a B-rep face)")
    with tempfile.TemporaryDirectory(prefix="forge_step_") as td:
        stl = os.path.join(td, "in.stl")
        g.export(stl)
        script = os.path.join(td, "to_step.py")
        with open(script, "w") as f:
            f.write(_STEP_SCRIPT)
        env = dict(os.environ, FORGE_STEP_IN=stl, FORGE_STEP_OUT=dst)
        try:
            p = subprocess.run([exe, script], env=env, cwd=td, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise ForgeError(f"FreeCAD STEP conversion timed out after {timeout}s; simplify the mesh first")
        out = (p.stdout or "") + (p.stderr or "")
        if "FORGE_STEP_OK" not in out or not os.path.isfile(dst) or os.path.getsize(dst) == 0:
            raise ForgeError("FreeCAD STEP conversion failed:\n" + "\n".join(out.strip().splitlines()[-15:]))
        notes += [ln[7:] for ln in out.splitlines() if ln.startswith("FORGE: ")]
    return notes


def export(args: dict) -> dict:
    src = in_path(args, "in")
    dst = req(args, "out", str)
    if not os.path.isabs(dst):
        raise ForgeError("'out' must be an absolute path")
    fmt = str(args.get("format") or ext_of(dst)).lower()
    if fmt not in FORMATS:
        raise ForgeError(f"format must be one of {', '.join(FORMATS)}")
    if ext_of(dst) != fmt:
        dst = os.path.splitext(dst)[0] + "." + fmt
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    m = load(src)
    notes: list[str] = []
    if fmt == "step":
        g = geometry(m)
        notes += export_step(g, dst, int(args.get("timeout", 900)))
        return {"path": dst, "format": fmt, "stats": stats(g, already_geometry=True), "notes": notes}
    if fmt == "glb":
        st = stats(m)
        # Forge is Z-up; glTF is Y-up. -90 deg about X maps +Z onto +Y so the file opens upright elsewhere.
        m.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [1, 0, 0]))
        save(m, dst, keep_visuals=True)
        notes.append("converted Z-up to glTF Y-up")
    else:
        g = geometry(m)
        st = stats(g, already_geometry=True)
        save(g, dst)
    # verify the file reads back
    try:
        back = trimesh.load(dst, force="mesh", process=False)
        if not isinstance(back, trimesh.Trimesh) or len(back.faces) == 0:
            raise ValueError("no triangles")
        if fmt in ("stl", "3mf", "ply", "off") and len(back.faces) != st["faces"]:
            notes.append(f"re-loaded face count {len(back.faces)} differs from {st['faces']}")
    except Exception as e:
        raise ForgeError(f"exported {fmt} file failed to re-load: {e}")
    return {"path": dst, "format": fmt, "stats": st, "sizeBytes": os.path.getsize(dst), "notes": notes}
