"""Read a Bambu Studio / 3MF project back into something the viewer can show.

The viewer normally shows a model *version* (a GLB in model coordinates). A 3MF is what Bambu Studio
actually opens: every object and part as placed on the plates, each part with its filament, and (for a
sliced file) the print time and grams. `view_3mf` turns one into a GLB in viewer coordinates (plate 1
centred on the origin, Z up, millimetres) plus a summary for the info card.
"""
from __future__ import annotations

import json
import math
import os
import re
import xml.etree.ElementTree as ET
import zipfile

import numpy as np
import trimesh

from .common import ForgeError

NS_CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
NS_PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
Q = lambda tag: f"{{{NS_CORE}}}{tag}"  # noqa: E731
P_PATH = f"{{{NS_PROD}}}path"

# Bambu's default filament colours when a project doesn't name any
DEFAULT_COLOURS = ["#E8E6E1", "#D4A537", "#2F6FDE", "#C0392B", "#2E9E5B", "#8E44AD", "#F39C12", "#34495E"]

_VERTEX = re.compile(rb'<vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"')
_TRIANGLE = re.compile(rb'<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"([^>]*)>')
_PAINT = re.compile(rb'paint_color="([0-9A-Fa-f]*)"')
_OBJECT = re.compile(rb'<object\s[^>]*\bid="(\d+)"')


def _matrix(s: str | None) -> np.ndarray:
    """3MF transform "m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32" (row vectors) -> 4x4 column form."""
    m = np.eye(4)
    if not s:
        return m
    v = [float(x) for x in s.split()]
    if len(v) != 12:
        return m
    a = np.array(v).reshape(4, 3)
    m[:3, :3] = a[:3].T
    m[:3, 3] = a[3]
    return m


def _paint_state(code: bytes) -> int:
    """Filament state of a painted triangle from Bambu's TriangleSelector string.

    The string is read from the end, one hex nibble at a time. A leaf nibble (low two bits 0) holds the
    state in its high two bits; state 3 means "3 + next nibble". Split triangles are shown with the state
    of their first leaf, which is enough for a preview.
    """
    s = code.decode("ascii", "ignore")
    i = len(s) - 1
    while i >= 0:
        n = int(s[i], 16)
        split = n & 0b11
        if split == 0:
            st = n >> 2
            if st == 3 and i - 1 >= 0:
                st = 3 + int(s[i - 1], 16)
            return st
        i -= 1  # descend into the first child
    return 0


def _parse_meshes(data: bytes) -> dict[int, dict]:
    """All <object><mesh> in one model file: {id: {vertices, faces, paint}} (fast path for huge files)."""
    out: dict[int, dict] = {}
    starts = [(m.start(), int(m.group(1))) for m in _OBJECT.finditer(data)]
    for k, (pos, oid) in enumerate(starts):
        end = starts[k + 1][0] if k + 1 < len(starts) else len(data)
        chunk = data[pos:end]
        if b"<mesh" not in chunk[:4000] and b"<mesh" not in chunk:
            continue
        vs = _VERTEX.findall(chunk)
        ts = _TRIANGLE.findall(chunk)
        n_tri = chunk.count(b"<triangle ")
        if not vs or len(ts) != n_tri:
            return _parse_meshes_xml(data)  # unusual attribute order: use the slow, exact parser
        v = np.array(vs, dtype="S24").astype(np.float64).reshape(-1, 3)
        f = np.array([t[:3] for t in ts], dtype="S12").astype(np.int64).reshape(-1, 3)
        paint = None
        if any(b"paint_color" in t[3] for t in ts[:2000]) or b"paint_color" in chunk:
            paint = np.zeros(len(ts), dtype=np.int16)
            for i, t in enumerate(ts):
                if t[3]:
                    m = _PAINT.search(t[3])
                    if m and m.group(1):
                        paint[i] = _paint_state(m.group(1))
        out[oid] = {"vertices": v, "faces": f, "paint": paint}
    return out


def _parse_meshes_xml(data: bytes) -> dict[int, dict]:
    out: dict[int, dict] = {}
    root = ET.fromstring(data)
    for obj in root.iter(Q("object")):
        mesh = obj.find(Q("mesh"))
        if mesh is None:
            continue
        v = np.array([[float(x.get("x")), float(x.get("y")), float(x.get("z"))] for x in mesh.iter(Q("vertex"))])
        tris = list(mesh.iter(Q("triangle")))
        f = np.array([[int(t.get("v1")), int(t.get("v2")), int(t.get("v3"))] for t in tris], dtype=np.int64)
        paint = None
        if any(t.get("paint_color") for t in tris):
            paint = np.array([_paint_state(t.get("paint_color", "").encode()) if t.get("paint_color") else 0 for t in tris], dtype=np.int16)
        out[int(obj.get("id"))] = {"vertices": v, "faces": f, "paint": paint}
    return out


def _model_settings(z: zipfile.ZipFile) -> tuple[dict, list[dict]]:
    """Object / part names and extruders, and which objects sit on which plate."""
    objects: dict[int, dict] = {}
    plates: list[dict] = []
    try:
        root = ET.fromstring(z.read("Metadata/model_settings.config"))
    except Exception:
        return objects, plates
    meta = lambda el: {m.get("key"): m.get("value") for m in el.findall("metadata") if m.get("key")}  # noqa: E731
    for o in root.findall("object"):
        om = meta(o)
        parts = {}
        for p in o.findall("part"):
            pm = meta(p)
            parts[int(p.get("id"))] = {"name": pm.get("name"), "extruder": int(pm.get("extruder") or 0) or None, "subtype": p.get("subtype")}
        objects[int(o.get("id"))] = {"name": om.get("name"), "extruder": int(om.get("extruder") or 1), "parts": parts}
    for pl in root.findall("plate"):
        pm = meta(pl)
        ids = []
        for mi in pl.findall("model_instance"):
            mm = meta(mi)
            if mm.get("object_id"):
                ids.append(int(mm["object_id"]))
        plates.append({"index": int(pm.get("plater_id") or len(plates) + 1), "name": pm.get("plater_name") or "", "objects": ids})
    return objects, plates


def _slice_info(z: zipfile.ZipFile) -> dict[int, dict]:
    out: dict[int, dict] = {}
    try:
        root = ET.fromstring(z.read("Metadata/slice_info.config"))
    except Exception:
        return out
    for pl in root.findall("plate"):
        m = {x.get("key"): x.get("value") for x in pl.findall("metadata")}
        idx = int(m.get("index") or 0)
        fil = [
            {"id": int(f.get("id")), "type": f.get("type"), "color": f.get("color"), "usedG": float(f.get("used_g") or 0), "usedM": float(f.get("used_m") or 0)}
            for f in pl.findall("filament")
        ]
        out[idx] = {
            "timeSeconds": float(m.get("prediction") or 0) or None,
            "weightG": float(m.get("weight") or 0) or None,
            "supportUsed": m.get("support_used") == "true",
            "filaments": fil,
        }
    return out


def _fmt_time(s: float | None) -> str | None:
    if not s:
        return None
    h, rem = divmod(int(round(s)), 3600)
    return f"{h}h {rem // 60}m" if h else f"{rem // 60}m {rem % 60}s"


def view_3mf(a: dict) -> dict:
    src = a.get("in") or a.get("path")
    out = a.get("out")
    want_plate = int(a.get("plate") or 0)
    if not src or not os.path.isfile(src):
        raise ForgeError(f"file does not exist: {src}")
    try:
        z = zipfile.ZipFile(src)
    except zipfile.BadZipFile:
        raise ForgeError(f"{os.path.basename(src)} is not a 3MF (not a zip archive)")
    names = set(z.namelist())
    root_name = next((n for n in names if n.lower() == "3d/3dmodel.model"), None)
    if not root_name:
        raise ForgeError(f"{os.path.basename(src)} has no 3D/3dmodel.model")

    settings: dict = {}
    if "Metadata/project_settings.config" in names:
        try:
            settings = json.loads(z.read("Metadata/project_settings.config"))
        except Exception:
            settings = {}
    colours = [c for c in (settings.get("filament_colour") or []) if isinstance(c, str)] or DEFAULT_COLOURS[:1]
    fil_names = settings.get("filament_settings_id") or []
    bed = [256.0, 256.0]
    try:
        pts = [[float(v) for v in p.split("x")] for p in settings.get("printable_area") or []]
        if pts:
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            bed = [max(xs) - min(xs), max(ys) - min(ys)]
    except Exception:
        pass
    height = float((settings.get("printable_height") or 256) if not isinstance(settings.get("printable_height"), list) else settings["printable_height"][0])

    root = ET.fromstring(z.read(root_name))
    model_files: dict[str, dict[int, dict]] = {}

    def meshes_of(path: str) -> dict[int, dict]:
        key = path.lstrip("/")
        if key not in model_files:
            if key not in names:
                raise ForgeError(f"{os.path.basename(src)} refers to {key}, which is missing")
            model_files[key] = _parse_meshes(z.read(key))
        return model_files[key]

    root_objects = {int(o.get("id")): o for o in root.iter(Q("object"))}
    obj_meta, plate_list = _model_settings(z)
    sinfo = _slice_info(z)

    # every build item -> list of (part mesh, world transform, extruder, names)
    parts: list[dict] = []
    for item in root.iter(Q("item")):
        if item.get("printable") == "0":
            continue
        oid = int(item.get("objectid"))
        obj = root_objects.get(oid)
        if obj is None:
            continue
        T_item = _matrix(item.get("transform"))
        om = obj_meta.get(oid, {})
        comps = obj.find(Q("components"))
        entries = []
        if comps is not None:
            for c in comps.findall(Q("component")):
                cid = int(c.get("objectid"))
                p = c.get(P_PATH)
                mesh = meshes_of(p).get(cid) if p else None
                if mesh is None and not p:
                    sub = _parse_meshes_xml(ET.tostring(root))
                    mesh = sub.get(cid)
                if mesh is not None:
                    entries.append((cid, mesh, T_item @ _matrix(c.get("transform"))))
        else:
            mesh = _parse_meshes_xml(ET.tostring(obj)).get(oid) if obj.find(Q("mesh")) is not None else None
            if mesh is not None:
                entries.append((oid, mesh, T_item))
        for cid, mesh, T in entries:
            pm = om.get("parts", {}).get(cid, {})
            if pm.get("subtype") and pm["subtype"] != "normal_part":
                continue  # modifiers, support blockers/enforcers are not printed
            ext = pm.get("extruder") or om.get("extruder") or 1
            parts.append({
                "object": om.get("name") or obj.get("name") or f"Object {oid}",
                "objectId": oid,
                "name": pm.get("name") or om.get("name") or f"Part {cid}",
                "extruder": int(ext),
                "mesh": mesh,
                "T": T,
            })
    if not parts:
        raise ForgeError(f"{os.path.basename(src)} has no printable objects")

    # plates: Bambu lays plates out in a grid, one bed plus a 20% gap apart
    n_plates = max(1, len(plate_list))
    cols = max(1, math.ceil(math.sqrt(n_plates)))
    stride = (bed[0] * 1.2, bed[1] * 1.2)

    def plate_of(center_xy) -> int:
        col = int(math.floor((center_xy[0] + bed[0] * 0.1) / stride[0]))
        row = int(math.floor((-center_xy[1] + bed[1] * 1.1) / stride[1]))
        return max(1, row * cols + col + 1)

    obj_plate = {oid: pl["index"] for pl in plate_list for oid in pl["objects"]}
    for p in parts:
        v = p["mesh"]["vertices"]
        w = (np.c_[v, np.ones(len(v))] @ p["T"].T)[:, :3]
        p["world"] = w
        p["plate"] = obj_plate.get(p["objectId"]) or (plate_of(w[:, :2].mean(axis=0)) if settings.get("printable_area") else 1)
    present = sorted({p["plate"] for p in parts})
    shown = want_plate if want_plate in present else present[0]

    def plate_origin(idx: int):
        i = idx - 1
        return (i % cols) * stride[0], -(i // cols) * stride[1]

    # Bambu projects are in plate coordinates (0..bed); plain 3MFs (no plate data) keep their own
    on_plate = bool(settings.get("printable_area"))
    ox, oy = plate_origin(shown) if on_plate else (0.0, 0.0)
    centre = np.array([ox + bed[0] / 2, oy + bed[1] / 2, 0.0]) if on_plate else np.zeros(3)
    scene = trimesh.Scene()
    part_out = []
    total_faces = 0
    lo = np.array([np.inf] * 3)
    hi = -lo
    for k, p in enumerate(parts):
        if p["plate"] != shown:
            continue
        w = p["world"] - centre
        f = p["mesh"]["faces"]
        flip = np.linalg.det(p["T"][:3, :3]) < 0
        if flip:
            f = f[:, ::-1]
        colour = colours[(p["extruder"] - 1) % len(colours)] if colours else DEFAULT_COLOURS[0]
        m = trimesh.Trimesh(vertices=w, faces=f, process=False)
        paint = p["mesh"]["paint"]
        if paint is not None and paint.any():
            # painted filament per triangle: 0 = the part's own filament, n = filament n
            m = trimesh.Trimesh(vertices=w[f].reshape(-1, 3), faces=np.arange(len(f) * 3).reshape(-1, 3), process=False)
            base = _rgba(colour)
            lut = np.array([_linear_u8(base)] + [_linear_u8(_rgba(colours[(i - 1) % len(colours)])) for i in range(1, 17)], dtype=np.uint8)
            m.visual = trimesh.visual.ColorVisuals(m, face_colors=lut[np.clip(paint, 0, 16)])
        else:
            mat = trimesh.visual.material.PBRMaterial(baseColorFactor=_linear(_rgba(colour)), metallicFactor=0.0, roughnessFactor=0.7)
            m.visual = trimesh.visual.TextureVisuals(material=mat)
        scene.add_geometry(m, node_name=f"{k}:{p['name']}", geom_name=f"{k}:{p['name']}")
        total_faces += len(f)
        lo = np.minimum(lo, w.min(axis=0))
        hi = np.maximum(hi, w.max(axis=0))
        part_out.append({
            "name": p["name"],
            "object": p["object"],
            "extruder": p["extruder"],
            "color": colour,
            "filament": (fil_names[p["extruder"] - 1] if p["extruder"] - 1 < len(fil_names) else None),
            "faces": int(len(f)),
            "painted": bool(paint is not None and paint.any()),
        })

    if out:
        os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
        tmp = out + ".tmp.glb"
        scene.export(tmp, file_type="glb")
        os.replace(tmp, out)

    plates_out = []
    for idx in present:
        si = sinfo.get(idx, {})
        objs = sorted({p["object"] for p in parts if p["plate"] == idx})
        plates_out.append({
            "index": idx,
            "objects": objs,
            "timeSeconds": si.get("timeSeconds"),
            "timeText": _fmt_time(si.get("timeSeconds")),
            "weightG": si.get("weightG"),
            "filaments": si.get("filaments") or [],
            "supportUsed": si.get("supportUsed"),
        })
    sliced = any(re.fullmatch(r"Metadata/plate_\d+\.gcode", n) for n in names)
    return {
        "path": src,
        "glbPath": out,
        "plate": shown,
        "plates": plates_out,
        "parts": part_out,
        "faces": total_faces,
        "extents": [float(x) for x in (hi - lo)] if np.isfinite(lo).all() else [0, 0, 0],
        "bed": [bed[0], bed[1], height],
        "printer": settings.get("printer_settings_id") or settings.get("printer_model"),
        "plateType": settings.get("curr_bed_type"),
        "colours": colours,
        "sliced": sliced,
        "application": next((m.text for m in root.findall(Q("metadata")) if m.get("name") == "Application"), None),
    }


def _rgba(hex_colour: str) -> list[int]:
    h = (hex_colour or "#cccccc").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    try:
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except ValueError:
        r, g, b = 204, 204, 204
    a = int(h[6:8], 16) if len(h) >= 8 else 255
    return [r, g, b, a]


def _linear(rgba: list[int]) -> list[float]:
    """glTF colours are linear; filament colours are sRGB hex. Without this they render washed out."""
    def ch(c: float) -> float:
        c /= 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return [ch(rgba[0]), ch(rgba[1]), ch(rgba[2]), rgba[3] / 255.0]


def _linear_u8(rgba: list[int]) -> list[int]:
    return [int(round(x * 255)) for x in _linear(rgba)]


OPS = {"view3mf": view_3mf}
