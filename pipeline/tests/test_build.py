"""Tests du pipeline sur un mini-GTFS synthétique : python -m unittest discover pipeline/tests"""
import json
import sys
import tempfile
import unittest
import zipfile
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import build  # noqa: E402

TODAY = date.today()
START = (TODAY - timedelta(days=5)).strftime("%Y%m%d")
END = (TODAY + timedelta(days=90)).strftime("%Y%m%d")
EXTRA = (TODAY + timedelta(days=3)).strftime("%Y%m%d")

FILES = {
    "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\n"
                  "A1,BreizhGo Car,http://x,Europe/Paris\nA2,Autre réseau,http://y,Europe/Paris\n",
    "routes.txt": "route_id,agency_id,route_short_name,route_long_name,route_type,route_color\n"
                  "R10,A1,10,Brest - Quimper,3,ff0000\nR2,A1,2,Gare - Port,3,\nX1,A2,X,Autre,3,00ff00\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
                 "GARE,Gare,48.0,-4.0,1,\nGARE:1,Gare quai 1,48.0001,-4.0001,0,GARE\n"
                 "GARE:2,Gare quai 2,48.0002,-4.0002,0,GARE\n"
                 "PORT_1,Port,48.1,-4.1,0,\nPORT_2,Port,48.1005,-4.1005,0,\n"
                 "PORT_9,Port,48.5,-4.5,0,\n"  # même nom mais à ~50 km : arrêt distinct
                 "OTHER,Autre arrêt,47.0,-3.0,0,\n",
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                    f"WK,1,1,1,1,1,0,0,{START},{END}\nNEVER,0,0,0,0,0,0,0,{START},{END}\n",
    "calendar_dates.txt": f"service_id,date,exception_type\nNEVER,{EXTRA},1\n",
    "trips.txt": "route_id,service_id,trip_id,trip_headsign\n"
                 "R10,WK,T1,Port\nR2,NEVER,T2,\nX1,WK,T3,Autre\n",
    "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,stop_headsign\n"
                      "T1,08:00:00,08:00:00,GARE:1,1,0,\nT1,08:10:00,08:10:00,PORT_1,2,0,\nT1,08:40:00,08:40:00,PORT_9,3,0,\n"
                      "T2,25:05:00,25:05:00,PORT_2,1,0,400\nT2,25:15:00,25:15:00,GARE:2,2,0,\n"
                      "T3,09:00:00,09:00:00,OTHER,1,0,\nT3,09:30:00,09:30:00,GARE:1,2,0,\n",
}

CONFIG = """
[settings]
calendar_days = 30
[sources.agg]
url = "https://example.invalid/agg.zip"
[[networks]]
id = "bzh"
name = "BreizhGo"
source = "agg"
agencies = ["breizhgo"]
[[aggregates]]
source = "agg"
region = "test"
exclude = ["breizhgo"]
[[bikes]]
id = "velo"
name = "Vélo"
city = "Brest"
gbfs = "https://example.invalid/gbfs.json"
[[networks]]
id = "absent"
source = "agg"
agencies = ["n'existe pas"]
"""


class BuildTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.zip = d / "agg.zip"
        with zipfile.ZipFile(self.zip, "w") as z:
            for name, content in FILES.items():
                z.writestr(name, content)
        self.cfg = d / "sources.toml"
        self.cfg.write_text(CONFIG, encoding="utf-8")
        self.out = d / "data"
        rc = build.main(["--config", str(self.cfg), "--out", str(self.out), "--gtfs", f"agg={self.zip}"])
        self.assertEqual(rc, 0)  # un réseau en échec sur deux : pas d'échec global

    def tearDown(self):
        self.tmp.cleanup()

    def load(self, rel):
        return json.loads((self.out / rel).read_text("utf-8"))

    def test_index(self):
        idx = self.load("networks.json")
        self.assertEqual(sorted(n["id"] for n in idx["networks"]), ["autre-reseau", "bzh"])
        n = next(x for x in idx["networks"] if x["id"] == "bzh")
        self.assertEqual(n["files"]["stops"], "bzh/stops.json")
        self.assertEqual(len(n["bbox"]), 4)

    def test_aggregate_split(self):
        routes = self.load("autre-reseau/routes.json")
        self.assertEqual([r["id"] for r in routes], ["X1"])
        bikes = self.load("bikes.json")
        self.assertEqual(bikes["systems"][0]["id"], "velo")

    def test_agency_filter_and_routes(self):
        routes = self.load("bzh/routes.json")
        self.assertEqual([r["id"] for r in routes], ["R2", "R10"])  # tri naturel, X1 exclu
        self.assertEqual(routes[1]["color"], "#FF0000")
        self.assertEqual(routes[0]["color"], "#808080")

    def test_stop_grouping(self):
        stops = {s["id"]: s for s in self.load("bzh/stops.json")}
        self.assertEqual(set(stops), {"GARE", "PORT", "PORT_9"})
        self.assertEqual(stops["GARE"]["stop_ids"], ["GARE:1", "GARE:2"])
        self.assertEqual(stops["PORT"]["stop_ids"], ["PORT_1", "PORT_2"])
        self.assertEqual(stops["GARE"]["routes"], ["R2", "R10"])

    def test_departures_and_calendar(self):
        cal = self.load("bzh/calendar.json")
        never = cal["services"].index("NEVER")
        extra = (TODAY + timedelta(days=3)).isoformat()
        self.assertIn(never, cal["dates"][extra])
        port = self.load("bzh/departures/PORT.json")
        # 08:10 vers Port (T1) et 25:05 sans headsign -> terminus "Gare quai 2" ; code numérique ignoré
        self.assertEqual([d[0] for d in port["d"]], [490, 1505])
        self.assertEqual(port["headsigns"][port["d"][1][2]], "Gare quai 2")
        # terminus : pas de départ
        self.assertFalse((self.out / "bzh/departures/PORT_9.json").exists())

    def test_timetable(self):
        idx = self.load("networks.json")
        self.assertEqual(next(n for n in idx["networks"] if n["id"] == "bzh")["files"]["timetable"], "bzh/timetable.json")
        order = [s["id"] for s in self.load("bzh/stops.json")]
        tt = self.load("bzh/timetable.json")
        by_route = {p["route"]: p for p in tt["patterns"]}
        self.assertEqual(set(by_route), {"R10", "R2"})
        p = by_route["R10"]
        self.assertEqual([order[i] for i in p["stops"]], ["GARE", "PORT", "PORT_9"])
        self.assertEqual(p["headsign"], "Port")
        self.assertEqual(p["offsets"], [[0, 10, 40]])
        self.assertEqual(p["trips"], [[480, tt["services"].index("WK"), 0]])
        never = tt["services"].index("NEVER")
        self.assertEqual(tt["dates"][(TODAY + timedelta(days=3)).isoformat()].count(never), 1)
        self.assertEqual(by_route["R2"]["trips"][0][0], 1505)
        # quai réel quand l'arrêt regroupé en est loin (PORT = PORT_1 + PORT_2, ~33 m du quai) ;
        # GARE:1 est à ~13 m de la station : pas de quai publié (GARE:2, à ~27 m, l'est)
        self.assertEqual(p["platforms"], [[1, 48.1, -4.1]])
        self.assertEqual(by_route["R2"]["platforms"], [[0, 48.1005, -4.1005], [1, 48.0002, -4.0002]])

    def test_polyline(self):
        import timetable
        self.assertEqual(timetable._encode_polyline([(38.5, -120.2), (40.7, -120.95), (43.252, -126.453)]),
                         "_p~iF~ps|U_ulLnnqC_mqNvxq`@")


if __name__ == "__main__":
    unittest.main()


class ColorsFromTest(unittest.TestCase):
    """Réseau sans couleurs dans son GTFS (cas LiA) : couleurs reprises d'un autre GTFS."""

    DONOR = {
        "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\n"
                      "L,BreizhGo (Bretagne),http://x,Europe/Paris\nZ,Liaison BreizhGoXX,http://z,Europe/Paris\n",
        "routes.txt": "route_id,agency_id,route_short_name,route_long_name,route_type,route_color,route_text_color\n"
                      "d2,L,02,Gare - Port,3,123abc,000000\nd10,L,10,Brest - Quimper,3,00ff00,\n"
                      "z2,Z,2,Autre,3,ffffff,000000\n",
    }

    def test_donor_colors(self):
        with tempfile.TemporaryDirectory() as td:
            z = Path(td) / "donor.zip"
            with zipfile.ZipFile(z, "w") as zf:
                for name, content in self.DONOR.items():
                    zf.writestr(name, content)
            colors = build.donor_colors(build.Gtfs(z), ["breizhgo"])
            # « breizhgo » en mot entier : l'agence « BreizhGoXX » n'est pas prise
            self.assertEqual(colors, {"2": ("#123ABC", "#000000"), "10": ("#00FF00", "#FFFFFF")})

            cfg = Path(td) / "sources.toml"
            cfg.write_text(CONFIG.replace('agencies = ["breizhgo"]',
                                          'agencies = ["breizhgo"]\n'
                                          'colors_from = { source = "donor", agencies = ["breizhgo"] }')
                           + '[sources.donor]\nurl = "https://example.invalid/donor.zip"\n', encoding="utf-8")
            src = Path(td) / "agg.zip"
            with zipfile.ZipFile(src, "w") as zf:
                for name, content in FILES.items():
                    zf.writestr(name, content)
            out = Path(td) / "data"
            self.assertEqual(build.main(["--config", str(cfg), "--out", str(out), "--only", "bzh",
                                         "--gtfs", f"agg={src}", "--gtfs", f"donor={z}"]), 0)
            routes = {r["id"]: r for r in json.loads((out / "bzh/routes.json").read_text("utf-8"))}
            self.assertEqual(routes["R2"]["color"], "#123ABC")    # absente du GTFS : empruntée
            self.assertEqual(routes["R2"]["text_color"], "#000000")
            self.assertEqual(routes["R10"]["color"], "#FF0000")   # celle du GTFS du réseau prime
