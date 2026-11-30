"""Forge's .3mf must make Bambu Studio's GUI keep the settings Forge sliced with."""
import json
import os
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "python"))
from forge.projectfile import CONFIG, mark_project_settings, verify_project_settings  # noqa: E402


def make_3mf(path, cfg):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("3D/3dmodel.model", "<model/>")
        z.writestr(CONFIG, json.dumps(cfg))


class ProjectFileTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.path = os.path.join(self.dir, "p.3mf")
        self.process = {"name": "0.20mm Standard @BBL P2S", "wall_loops": "2", "sparse_infill_density": "15%",
                        "enable_support": "0", "top_surface_density": "100", "monotonic_travel_into_wall": "45.0"}
        self.filament = {"name": "Bambu PLA Basic @BBL P2S", "nozzle_temperature": ["220"]}
        self.machine = {"name": "Bambu Lab P2S 0.4 nozzle", "best_object_pos": "0.5x0.5", "extruder_offset": ["0X0"]}
        # what the CLI exports: Forge's values, but an empty list of changes (the bug)
        self.cfg = {"wall_loops": "3", "sparse_infill_density": "15%", "enable_support": "1", "brim_type": "outer_only",
                    "top_surface_density": "100%", "monotonic_travel_into_wall": "45%", "nozzle_temperature": ["210"],
                    "best_object_pos": "0.5,0.5", "extruder_offset": ["0x0"], "curr_bed_type": "Textured PEI Plate",
                    "different_settings_to_system": ["", "", ""]}
        self.intended = {"wall_loops": "3", "enable_support": "1", "brim_type": "outer_only", "curr_bed_type": "Textured PEI Plate"}
        make_3mf(self.path, self.cfg)

    def read(self):
        return json.loads(zipfile.ZipFile(self.path).read(CONFIG))

    def test_unmarked_export_is_caught(self):
        problems = verify_project_settings(self.path, self.intended, self.process, "Textured PEI Plate")
        self.assertTrue(any("wall_loops" in p and "not marked" in p for p in problems), problems)

    def test_marks_real_changes_only(self):
        mark_project_settings(self.path, self.process, [self.filament], self.machine, self.intended)
        d = self.read()["different_settings_to_system"]
        self.assertEqual(d[0].split(";"), ["brim_type", "enable_support", "wall_loops"],
                         "brim_type isn't in the preset but Forge set it; formatting-only differences aren't changes")
        self.assertEqual(d[1], "nozzle_temperature")
        self.assertEqual(d[2], "", "0.5x0.5 vs 0.5,0.5 and 0X0 vs 0x0 are the same value")
        self.assertEqual(verify_project_settings(self.path, self.intended, self.process, "Textured PEI Plate"), [])
        self.assertEqual(zipfile.ZipFile(self.path).read("3D/3dmodel.model"), b"<model/>", "other entries kept")

    def test_wrong_value_and_plate_are_caught(self):
        mark_project_settings(self.path, self.process, [self.filament], self.machine, self.intended)
        problems = verify_project_settings(self.path, {**self.intended, "wall_loops": "4"}, self.process, "Cool Plate")
        self.assertTrue(any("wall_loops is '3'" in p for p in problems), problems)
        self.assertTrue(any("plate is" in p for p in problems), problems)


if __name__ == "__main__":
    unittest.main()
