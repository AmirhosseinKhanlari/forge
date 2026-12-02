"""The viewer shows a .3mf as Bambu Studio opens it: parts on the plate, in their filament colours."""
import json
import os
import sys
import tempfile
import unittest
import zipfile

import numpy as np
import trimesh

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "python"))
from forge.threemf import _paint_state, view_3mf  # noqa: E402

CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"


def mesh_xml(oid, m, paint=None):
    vs = "".join(f'<vertex x="{x:.6f}" y="{y:.6f}" z="{z:.6f}"/>' for x, y, z in m.vertices)
    ts = "".join(
        f'<triangle v1="{a}" v2="{b}" v3="{c}"' + (f' paint_color="{paint[i]}"' if paint and paint[i] else "") + "/>"
        for i, (a, b, c) in enumerate(m.faces)
    )
    return f'<object id="{oid}" type="model"><mesh><vertices>{vs}</vertices><triangles>{ts}</triangles></mesh></object>'


def bambu_3mf(path, plates=1, paint=None, sliced=True):
    """A small Bambu-style project: object 3 = base (filament 1) + relief (filament 2), on plate 1 (and 2)."""
    base = trimesh.creation.box((40, 30, 4))
    relief = trimesh.creation.box((20, 10, 2))
    objects = mesh_xml(1, base, paint) + mesh_xml(2, relief)
    items, resources, plate_cfg = [], [], []
    for k in range(plates):
        oid = 3 + k
        resources.append(
            f'<object id="{oid}" type="model"><components>'
            f'<component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 2"/>'
            f'<component p:path="/3D/Objects/object_1.model" objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 5"/>'
            f"</components></object>"
        )
        # plate k sits 1.2 bed widths to the right of plate 1
        items.append(f'<item objectid="{oid}" transform="1 0 0 0 1 0 0 0 1 {128 + k * 256 * 1.2 + 10} 118 0" printable="1"/>')
        plate_cfg.append(
            f'<plate><metadata key="plater_id" value="{k + 1}"/><model_instance><metadata key="object_id" value="{oid}"/></model_instance></plate>'
        )
    root = (
        f'<?xml version="1.0"?><model unit="millimeter" xmlns="{CORE}" xmlns:p="{PROD}">'
        f'<metadata name="Application">BambuStudio-02.09</metadata><resources>{"".join(resources)}</resources>'
        f'<build>{"".join(items)}</build></model>'
    )
    settings = "".join(
        f'<object id="{3 + k}"><metadata key="name" value="Plaque {k + 1}"/><metadata key="extruder" value="1"/>'
        f'<part id="1" subtype="normal_part"><metadata key="name" value="base"/></part>'
        f'<part id="2" subtype="normal_part"><metadata key="name" value="relief"/><metadata key="extruder" value="2"/></part></object>'
        for k in range(plates)
    )
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("3D/3dmodel.model", root)
        z.writestr("3D/Objects/object_1.model", f'<?xml version="1.0"?><model xmlns="{CORE}"><resources>{objects}</resources></model>')
        z.writestr("Metadata/model_settings.config", f"<config>{settings}{''.join(plate_cfg)}</config>")
        z.writestr(
            "Metadata/project_settings.config",
            json.dumps({"filament_colour": ["#6B1F57", "#D4A537"], "printable_area": ["0x0", "256x0", "256x256", "0x256"],
                        "printable_height": "256", "curr_bed_type": "Textured PEI Plate", "printer_settings_id": "Bambu Lab P2S 0.4 nozzle",
                        "filament_settings_id": ["Bambu PLA Basic @BBL P2S", "Bambu PLA Basic @BBL P2S"]}),
        )
        if sliced:
            z.writestr("Metadata/plate_1.gcode", "; gcode")
            z.writestr(
                "Metadata/slice_info.config",
                '<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="2472"/>'
                '<metadata key="weight" value="5.09"/><metadata key="support_used" value="false"/>'
                '<filament id="1" type="PLA" color="#6B1F57" used_g="2.70" used_m="0.9"/>'
                '<filament id="2" type="PLA" color="#D4A537" used_g="2.39" used_m="0.8"/></plate></config>',
            )


class ThreeMfViewTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.src = os.path.join(self.dir, "p.3mf")
        self.out = os.path.join(self.dir, "view.glb")

    def test_parts_colours_and_placement(self):
        bambu_3mf(self.src)
        r = view_3mf({"in": self.src, "out": self.out})
        self.assertEqual([p["name"] for p in r["parts"]], ["base", "relief"])
        self.assertEqual([p["color"] for p in r["parts"]], ["#6B1F57", "#D4A537"])
        self.assertEqual([p["extruder"] for p in r["parts"]], [1, 2])
        self.assertTrue(r["sliced"])
        self.assertEqual(r["plates"][0]["timeText"], "41m 12s")
        self.assertAlmostEqual(r["plates"][0]["weightG"], 5.09)
        self.assertEqual(r["plateType"], "Textured PEI Plate")
        # placed where Bambu has it: 10 mm right and 10 mm forward of the bed centre, sitting on the bed
        g = trimesh.load(self.out, force="mesh")
        lo, hi = g.bounds
        self.assertAlmostEqual((lo[0] + hi[0]) / 2, 10, places=3)
        self.assertAlmostEqual((lo[1] + hi[1]) / 2, -10, places=3)
        self.assertAlmostEqual(lo[2], 0, places=3)
        self.assertAlmostEqual(hi[2], 6, places=3)
        np.testing.assert_allclose(r["extents"], [40, 30, 6], atol=1e-3)

    def test_second_plate_is_centred_too(self):
        bambu_3mf(self.src, plates=2)
        r = view_3mf({"in": self.src, "out": self.out, "plate": 2})
        self.assertEqual(r["plate"], 2)
        self.assertEqual(len(r["plates"]), 2)
        g = trimesh.load(self.out, force="mesh")
        self.assertAlmostEqual(float(g.bounds[:, 0].mean()), 10, places=3)

    def test_unsliced_file(self):
        bambu_3mf(self.src, sliced=False)
        r = view_3mf({"in": self.src, "out": self.out})
        self.assertFalse(r["sliced"])
        self.assertIsNone(r["plates"][0]["timeText"])

    def test_painted_faces(self):
        paint = ["8"] * 12  # every base triangle painted with filament 2
        bambu_3mf(self.src, paint=paint)
        r = view_3mf({"in": self.src, "out": self.out})
        self.assertTrue(r["parts"][0]["painted"])
        self.assertEqual(_paint_state(b"4"), 1)
        self.assertEqual(_paint_state(b"8"), 2)
        self.assertEqual(_paint_state(b"1C"), 4)

    def test_plain_3mf_keeps_model_coordinates(self):
        m = trimesh.creation.box((10, 10, 10))
        m.apply_translation([5, 5, 5])
        m.export(self.src)
        r = view_3mf({"in": self.src, "out": self.out})
        g = trimesh.load(self.out, force="mesh")
        np.testing.assert_allclose(g.bounds, [[0, 0, 0], [10, 10, 10]], atol=1e-4)
        self.assertFalse(r["sliced"])

    def test_not_a_3mf(self):
        with open(self.src, "w") as f:
            f.write("nope")
        with self.assertRaises(Exception):
            view_3mf({"in": self.src, "out": self.out})


if __name__ == "__main__":
    unittest.main()
