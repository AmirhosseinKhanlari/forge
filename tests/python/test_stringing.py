"""Stringing analysis: towers far apart string more than a single solid block."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PY = os.path.join(ROOT, "python", ".venv", "bin", "python")
WORKER = os.path.join(ROOT, "python", "forge_worker.py")
BAMBU = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"


class Worker:
    def __init__(self):
        self.p = subprocess.Popen([PY, "-I", "-u", WORKER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.n = 0

    def call(self, op, **args):
        self.n += 1
        self.p.stdin.write(json.dumps({"id": str(self.n), "op": op, "args": args}) + "\n")
        self.p.stdin.flush()
        r = json.loads(self.p.stdout.readline())
        if not r["ok"]:
            raise RuntimeError(r["error"])
        return r["result"]

    def close(self):
        self.p.kill()


@unittest.skipUnless(os.path.exists(BAMBU), "Bambu Studio not installed")
class StringingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.w = Worker()
        cls.tmp = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        cls.w.close()

    def _slice(self, name, code):
        stl = os.path.join(self.tmp, f"{name}.stl")
        self.w.call("runPython", code=code.replace("OUT", repr(stl)))
        out = os.path.join(self.tmp, name)
        res = self.w.call(
            "slice",
            **{"in": stl, "printerId": "Bambu Lab P2S 0.4 nozzle", "outDir": out, "exportProject": False,
               "settings": {"layerHeight": 0.2, "supports": "none", "supportType": "tree", "supportAngle": 20, "walls": 2,
                            "infillPct": 10, "infillPattern": "gyroid", "filament": "Bambu PLA Basic"}},
        )
        self.assertTrue(res["ok"], res.get("log"))
        return stl, res

    def test_towers_vs_block(self):
        towers, rt = self._slice(
            "towers",
            "import trimesh\nparts=[trimesh.creation.cylinder(radius=2.5,height=30).apply_translation([x,0,15]) for x in (-30,0,30)]\n"
            "trimesh.util.concatenate(parts).export(OUT)",
        )
        block, rb = self._slice("block", "import trimesh\ntrimesh.creation.box((60,10,30)).apply_translation([0,0,15]).export(OUT)")
        st = self.w.call("stringingReport", gcode=rt["gcodePath"], model=towers, modelOffset=rt["modelOffset"])
        sb = self.w.call("stringingReport", gcode=rb["gcodePath"], model=block, modelOffset=rb["modelOffset"])
        self.assertGreater(st["airTravels"], 100)  # three thin towers: the nozzle hops between them every layer
        self.assertLess(sb["airTravels"], 10)  # one solid block: no hops over air
        self.assertLess(st["score"], sb["score"])
        self.assertTrue(st["hotspots"])
        self.assertTrue(st["recommendations"])
        for h in st["hotspots"]:  # hotspots are on the towers, in model coordinates
            self.assertLess(abs(h["at"][1]), 6)
            self.assertLess(abs(h["at"][0]), 36)


if __name__ == "__main__":
    unittest.main()
