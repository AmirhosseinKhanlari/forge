"""Check a forge-capture OBJ against the synthetic box it was photographed from.

    python/.venv/bin/python tests/native/check_capture_obj.py <model.obj> <dims.json> [--tol 0.15]

Photogrammetry scale is arbitrary (orientation is usually gravity-aligned but not guaranteed), so we
take the smallest-volume box among the axis-aligned, PCA-aligned and trimesh-oriented bounding boxes,
sort its extents, normalise by the largest side and compare with the true box ratios.
Prints one JSON line; exit 1 if a ratio is off by more than --tol (relative).
"""
import json
import sys

import numpy as np
import trimesh


def main() -> int:
    obj, dims_path = sys.argv[1], sys.argv[2]
    tol = float(sys.argv[sys.argv.index("--tol") + 1]) if "--tol" in sys.argv else 0.15
    dims = json.load(open(dims_path))
    truth = np.sort([dims["width"], dims["height"], dims["length"]])[::-1]
    truth = truth / truth[0]

    mesh = trimesh.load(obj, force="mesh")
    # geometry only (UV seams duplicate vertices), then keep the biggest piece (drops floating specks)
    geo = trimesh.Trimesh(mesh.vertices.copy(), mesh.faces.copy(), process=True)
    parts = geo.split(only_watertight=False)
    main_part = max(parts, key=lambda m: len(m.faces)) if len(parts) > 1 else geo
    v = main_part.vertices - main_part.vertices.mean(0)
    _, axes = np.linalg.eigh(np.cov(main_part.triangles_center.T, aweights=main_part.area_faces))
    pv = v @ axes
    candidates = [main_part.extents, pv.max(0) - pv.min(0), main_part.bounding_box_oriented.extents]
    obb = np.sort(min(candidates, key=lambda e: float(np.prod(e))))[::-1]
    got = obb / obb[0]
    err = np.abs(got - truth) / truth
    ok = bool(np.all(err <= tol))
    print(json.dumps({
        "ok": ok,
        "faces": int(len(mesh.faces)),
        "vertices": int(len(mesh.vertices)),
        "watertight_as_loaded": bool(mesh.is_watertight),  # UV seams split vertices -> usually False
        "watertight_geometry": bool(geo.is_watertight),  # after merging seam vertices
        "components": len(parts),
        "has_texture": bool(getattr(mesh.visual, "kind", None) == "texture"),
        "obb_extents": [round(float(x), 4) for x in obb],
        "ratios": [round(float(x), 3) for x in got],
        "expected_ratios": [round(float(x), 3) for x in truth],
        "max_rel_error": round(float(err.max()), 3),
    }))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
