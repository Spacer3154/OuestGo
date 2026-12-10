"""Test du chargement des parcs saisis à la main : python -m unittest discover -s pipeline/tests"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import build  # noqa: E402


class FleetTest(unittest.TestCase):
    def test_series_and_override(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "net.toml").write_text(
                '[[series]]\nfrom = 8\nto = 10\nprefix = "T"\nwidth = 3\nmodel = "Citadis"\nlength = 33\ndoors = 6\n'
                '[vehicles."T009"]\nnotes = "Livrée"\n', "utf-8")
            old, build.FLEET_DIR = build.FLEET_DIR, Path(d)
            try:
                fleet = build.load_fleet("net")
                self.assertEqual(sorted(fleet), ["T008", "T009", "T010"])
                self.assertEqual(fleet["T009"], {"model": "Citadis", "length": 33, "doors": 6, "notes": "Livrée"})
                self.assertEqual(build.load_fleet("absent"), {})
            finally:
                build.FLEET_DIR = old


if __name__ == "__main__":
    unittest.main()
