"""Relais vigilance Météo-France : conversion de la carte DPVigilance."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import vigilance_relay  # noqa: E402

CARTE = {"product": {"update_time": "2026-12-11T06:00:00Z", "periods": [
    {"echeance": "J", "timelaps": {"domain_ids": [
        {"domain_id": "FRA", "max_color_id": 3, "phenomenon_items": []},
        {"domain_id": "29", "max_color_id": 2, "phenomenon_items": [
            {"phenomenon_id": "1", "phenomenon_max_color_id": 2, "timelaps_items": [
                {"begin_time": "2026-12-10T23:00:00Z", "end_time": "2026-12-11T12:00:00Z", "color_id": 1},
                {"begin_time": "2026-12-11T12:00:00Z", "end_time": "2026-12-11T18:00:00Z", "color_id": 2},
                {"begin_time": "2026-12-11T18:00:00Z", "end_time": "2026-12-11T23:00:00Z", "color_id": 1}]},
            {"phenomenon_id": "2", "phenomenon_max_color_id": 1, "timelaps_items": []}]},
        {"domain_id": "2910", "max_color_id": 3, "phenomenon_items": [
            {"phenomenon_id": "9", "phenomenon_max_color_id": 3, "timelaps_items": []}]},
        {"domain_id": "14", "max_color_id": 1, "phenomenon_items": []}]}},
    {"echeance": "J1", "timelaps": {"domain_ids": [
        {"domain_id": "29", "max_color_id": 1, "phenomenon_items": []}]}},
]}}


class VigilanceTest(unittest.TestCase):
    def test_convert(self):
        d = vigilance_relay.convert(CARTE)["domains"]
        self.assertNotIn("FRA", d)
        self.assertEqual(d["14"], {"name": "Calvados", "today": {"level": 1, "phenomena": []}})
        fin = d["29"]
        self.assertEqual(fin["today"]["level"], 2)
        self.assertEqual(fin["today"]["phenomena"], [{"id": 1, "name": "Vent violent", "level": 2,
                                                      "begin": "2026-12-11T12:00:00Z", "end": "2026-12-11T18:00:00Z"}])
        self.assertEqual(fin["tomorrow"]["level"], 1)
        self.assertEqual(d["2910"]["name"], "Finistère (littoral)")
        self.assertEqual(d["2910"]["today"]["phenomena"][0]["name"], "Vagues-submersion")


if __name__ == "__main__":
    unittest.main()
