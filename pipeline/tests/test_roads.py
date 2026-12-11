"""Relais route : trafic Bison Futé (DATEX II) et zones de contrôle radar."""
import math
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import roads_relay as rr  # noqa: E402

NOW = 1765450000  # 11/12/2025

DATEX_V2 = b"""<?xml version="1.0" encoding="UTF-8"?>
<d2LogicalModel xmlns="http://datex2.eu/schema/2/2_0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" modelBaseVersion="2">
 <payloadPublication xsi:type="SituationPublication" lang="fr">
  <situation id="S1">
   <situationRecord id="R1" version="1" xsi:type="Accident">
    <validity><validityStatus>active</validityStatus><validityTimeSpecification>
      <overallStartTime>2025-12-11T09:00:00+01:00</overallStartTime></validityTimeSpecification></validity>
    <generalPublicComment><comment><values><value lang="fr">Accident, voie de gauche neutralis\xc3\xa9e</value></values></comment></generalPublicComment>
    <groupOfLocations xsi:type="Linear">
      <tpegLinearLocation><to><pointCoordinates><latitude>49.10</latitude><longitude>-1.20</longitude></pointCoordinates></to>
       <from><pointCoordinates><latitude>49.12</latitude><longitude>-1.25</longitude></pointCoordinates></from></tpegLinearLocation>
      <linearExtension><linearByCoordinatesExtension><roadNumber>N174</roadNumber></linearByCoordinatesExtension></linearExtension>
      <locationForDisplay><latitude>49.11</latitude><longitude>-1.22</longitude></locationForDisplay>
    </groupOfLocations>
   </situationRecord>
  </situation>
  <situation id="S2">
   <situationRecord id="R2" version="1" xsi:type="MaintenanceWorks">
    <validity><validityStatus>active</validityStatus><validityTimeSpecification>
      <overallStartTime>2025-12-01T00:00:00Z</overallStartTime><overallEndTime>2025-12-20T00:00:00Z</overallEndTime></validityTimeSpecification></validity>
    <groupOfLocations xsi:type="Point"><locationForDisplay><latitude>48.1</latitude><longitude>-1.6</longitude></locationForDisplay></groupOfLocations>
   </situationRecord>
   <situationRecord id="R3" version="1" xsi:type="RoadOrCarriagewayOrLaneManagement">
    <validity><validityStatus>active</validityStatus><validityTimeSpecification>
      <overallStartTime>2025-12-01T00:00:00Z</overallStartTime></validityTimeSpecification></validity>
    <roadOrCarriagewayOrLaneManagementType>roadClosed</roadOrCarriagewayOrLaneManagementType>
    <groupOfLocations xsi:type="Point"><locationForDisplay><latitude>48.2</latitude><longitude>-1.7</longitude></locationForDisplay></groupOfLocations>
   </situationRecord>
  </situation>
  <situation id="S3">
   <situationRecord id="R4" version="1" xsi:type="AbnormalTraffic">
    <validity><validityStatus>active</validityStatus><validityTimeSpecification>
      <overallStartTime>2025-12-01T00:00:00Z</overallStartTime><overallEndTime>2025-12-02T00:00:00Z</overallEndTime></validityTimeSpecification></validity>
    <abnormalTrafficType>stationaryTraffic</abnormalTrafficType>
    <groupOfLocations xsi:type="Point"><locationForDisplay><latitude>48.3</latitude><longitude>-1.8</longitude></locationForDisplay></groupOfLocations>
   </situationRecord>
   <situationRecord id="R5" version="1" xsi:type="AbnormalTraffic">
    <validity><validityStatus>active</validityStatus><validityTimeSpecification>
      <overallStartTime>2025-12-11T08:00:00Z</overallStartTime></validityTimeSpecification></validity>
    <abnormalTrafficType>queuingTraffic</abnormalTrafficType>
    <groupOfLocations xsi:type="Point"><locationForDisplay><latitude>48.4</latitude><longitude>-1.9</longitude></locationForDisplay></groupOfLocations>
   </situationRecord>
  </situation>
 </payloadPublication>
</d2LogicalModel>"""


class TrafficTest(unittest.TestCase):
    def test_parse(self):
        ev = {e["id"]: e for e in rr.parse_datex(DATEX_V2, now=NOW)}
        self.assertNotIn("R4", ev)  # terminé
        self.assertEqual(ev["R1"]["kind"], "accident")
        self.assertEqual(ev["R1"]["severity"], 3)
        self.assertEqual(ev["R1"]["road"], "N174")
        self.assertEqual(ev["R1"]["label"], "Accident sur N174")
        self.assertEqual((ev["R1"]["lat"], ev["R1"]["lon"]), (49.11, -1.22))
        self.assertEqual(ev["R1"]["line"], [[-1.25, 49.12], [-1.2, 49.1]])
        self.assertIn("neutralisée", ev["R1"]["text"])
        self.assertEqual(ev["R2"]["kind"], "travaux")
        self.assertEqual(ev["R2"]["until"], 1766188800)
        self.assertEqual(ev["R3"]["kind"], "fermeture")
        self.assertEqual(ev["R5"], {**ev["R5"], "kind": "bouchon", "severity": 2})


class DirectionTest(unittest.TestCase):
    def test_parse_direction(self):
        self.assertEqual(rr.parse_direction("ST FERREOL D AUROURE vers ST ETIENNE"),
                         ("ST FERREOL D AUROURE", "ST ETIENNE", False))
        self.assertEqual(rr.parse_direction("Double sens"), (None, None, True))
        self.assertEqual(rr.parse_direction("-"), (None, None, False))
        self.assertEqual(rr.clean_place("ST LO"), "Saint LO")

    def test_osm_direction(self):
        self.assertEqual(rr.osm_direction("NE"), (45, False))
        self.assertEqual(rr.osm_direction("90"), (90, False))
        self.assertEqual(rr.osm_direction("90;270"), (None, True))
        self.assertEqual(rr.osm_direction("forward"), (None, False))
        self.assertEqual(rr.osm_direction("both"), (None, True))

    def test_text_direction_geocoded(self):
        # radar entre Coutances (sud) et Cherbourg (nord) : « Coutances vers Cherbourg » = vers le nord
        cache = {"COUTANCES": [[49.047, -1.445]], "CHERBOURG": [[49.633, -1.62]]}
        cap, both, src = rr.direction_from_text("COUTANCES vers CHERBOURG", 49.3, -1.55, cache)
        self.assertFalse(both)
        self.assertTrue(cap > 340 or cap < 20, cap)
        self.assertEqual(src, "officiel+ign")

    def test_kind_of(self):
        self.assertEqual(rr.kind_of("ETFR"), ("carrefour", "feu"))
        self.assertEqual(rr.kind_of("ETPN"), ("carrefour", "passage-niveau"))
        self.assertEqual(rr.kind_of("troncons", "Radar Vitesse Moyenne"), ("troncon", "troncon"))
        self.assertEqual(rr.kind_of("itineraire", "Itinéraire"), ("itineraire", "itineraire"))
        self.assertEqual(rr.kind_of("Discriminants", "discriminants", "ETD"), ("zone", "etd"))
        self.assertEqual(rr.kind_of("Feux rouges"), ("carrefour", "feu"))
        self.assertEqual(rr.zone_length(50, "fixe"), 600)
        self.assertEqual(rr.zone_length(130, "fixe"), 4000)


class ZonesTest(unittest.TestCase):
    def setUp(self):
        rr.GEOCODE_DEADLINE[0] = 0  # pas de réseau pendant les tests

    def tearDown(self):
        rr.GEOCODE_DEADLINE[0] = math.inf

    def test_build(self):
        t = int(time.time())
        cache = {
            "sr_list": {"t": t, "items": [
                {"id": "20006", "type": "troncons", "label": "Radar Vitesse Moyenne", "lat": 47.21546, "lon": 6.01039},
                {"id": "I_50_001", "type": "itineraire", "label": "Itinéraire", "lat": 49.3, "lon": -1.5,
                 "line": [[-1.5, 49.3], [-1.5001, 49.301], [-1.5, 49.302], [-1.49, 49.31]]},
            ]},
            "csv": {"t": t, "items": [
                {"id": "12001", "code": "ETD", "speed": 90, "lat": 49.3, "lon": -1.55},
                {"id": "13000", "code": "ETFR", "speed": 50, "lat": 48.11, "lon": -1.68},
            ]},
            "details": {
                "20006": {"t": t, "dir": "Vallorbe vers Nancy", "road": "RN57", "speed": 70, "km": 1.8, "names": ["Vitesse Moyenne"]},
                "12001": {"t": t, "dir": "COUTANCES vers CHERBOURG", "road": "D650", "speed": 80, "names": ["Discriminants"]},
            },
            "osm": {"t": t, "cams": [
                {"lat": 48.11001, "lon": -1.68001, "cap": 90, "both": False, "speed": None},
                {"lat": 48.5, "lon": -2.0, "cap": None, "both": True, "speed": 80},
            ], "rels": [
                {"enf": "average_speed", "maxspeed": "70", "device": [[47.2155, 6.0104]], "from": [[47.2155, 6.0104]],
                 "to": [[47.23, 6.03]]},
            ]},
            "geocode": {"COUTANCES": [[49.047, -1.445]], "CHERBOURG": [[49.633, -1.62]]},
        }
        zones = {z["id"]: z for z in rr.build_zones(cache)}
        tr = zones["20006"]
        self.assertEqual(tr["kind"], "troncon")
        self.assertEqual(tr["p2"], [6.03, 47.23])
        self.assertEqual(tr["len"], 1800)
        self.assertEqual(tr["margin"], 700)
        self.assertEqual(tr["sens_src"], "osm")
        d = zones["12001"]
        self.assertEqual((d["kind"], d["speed"], d["len"], d["sens"]), ("zone", 80, 2000, "1"))
        self.assertTrue(d["cap"] > 340 or d["cap"] < 20)
        f = zones["13000"]
        self.assertEqual((f["kind"], f["sub"], f["before"], f["cap"]), ("carrefour", "feu", 250, 90))
        it = zones["I_50_001"]
        self.assertEqual(it["kind"], "itineraire")
        self.assertLess(len(it["line"]), 4)  # simplifié
        osm = [z for z in zones.values() if z["sub"] == "osm"]
        self.assertEqual(len(osm), 1)
        self.assertEqual(osm[0]["sens"], "double")

    def test_simplify(self):
        line = [[-1.5 + i * 1e-4, 49.3 + math.sin(i) * 1e-7] for i in range(50)]
        self.assertEqual(len(rr.simplify(line, 5)), 2)


if __name__ == "__main__":
    unittest.main()
