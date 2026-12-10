"""Arrêts non desservis tirés du texte des alertes, et flux RSS : python -m unittest discover -s pipeline/tests"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import alerts_relay  # noqa: E402
import closed_stops as cs  # noqa: E402

STOPS = [
    {"id": "A", "name": "Carpiquet Mairie", "routes": ["L3"], "stop_ids": ["A1", "A2"]},
    {"id": "B", "name": "La Plaine", "routes": ["L3", "L109"], "stop_ids": ["B1"]},
    {"id": "C", "name": "Haute-Lande", "routes": ["N2"], "stop_ids": ["C1"]},
    {"id": "D", "name": "Lorraine", "routes": ["08"], "stop_ids": ["D1"]},
    {"id": "E", "name": "Mongazon", "routes": ["08"], "stop_ids": ["E1"]},
    {"id": "F", "name": "Géricault", "routes": ["08"], "stop_ids": ["F1"]},
    {"id": "G", "name": "Ste-Gemmes Hôpital", "routes": ["11"], "stop_ids": ["G1"]},
    {"id": "H", "name": "Chemin aux Boeufs", "routes": ["L3"], "stop_ids": ["H1"]},
    {"id": "I", "name": "Centre Aquatique", "routes": ["L3"], "stop_ids": ["I1"]},
]
TT = {"patterns": [{"route": "08", "stops": [3, 4, 5]}]}


def alert(text, routes, effect="DETOUR"):
    return {"id": "x", "routes": routes, "stops": [], "entities": [{"route": r, "stop": None} for r in routes],
            "title": "Travaux", "text": text, "effect": effect}


class ClosedStopsTest(unittest.TestCase):
    def setUp(self):
        self.net = cs.Network(STOPS, lambda: TT)

    def closed(self, a):
        cs.resolve([a], self.net)
        return sorted({e["stop"] for e in a["entities"] if e["stop"]})

    def test_label_list(self):
        a = alert("La ligne 3 sera déviée.\n\nArrêts non desservis : Carpiquet Mairie et La Plaine\n\n"
                  "Arrêts de report : Centre Aquatique et La Plaine (arrêt de la ligne 109)", ["L3"])
        self.assertEqual(self.closed(a), ["A1", "A2", "B1"])
        self.assertIn({"route": "L3", "stop": "B1"}, a["entities"])

    def test_quoted_with_commune(self):
        a = alert('Ligne 2\nL\'arrêt "YQUELON - Haute-Lande" ne sera pas desservi.', ["N2"], effect=None)
        self.assertEqual(self.closed(a), ["C1"])

    def test_range(self):
        a = alert("❌ Arrêts de Lorraine à Géricault non desservis", ["08"])
        self.assertEqual(self.closed(a), ["D1", "E1", "F1"])

    def test_abbreviation_and_ligature(self):
        a = alert("⛔ Arrêt Ste Gemmes Hôpital non desservi.", ["11"])
        self.assertEqual(self.closed(a), ["G1"])
        b = alert("Arrêts non desservis : Chemin aux Bœufs.", ["L3"])
        self.assertEqual(self.closed(b), ["H1"])

    def test_astuce_forms(self):
        # intitulé sans deux-points, plage après l'intitulé, suppression, décalage de quelques mètres
        a = alert("Déviation dans les deux sens. Arrêts non desservis de Lorraine à Géricault.", ["08"])
        self.assertEqual(self.closed(a), ["D1", "E1", "F1"])
        b = alert("Travaux. Arrêts non desservis Carpiquet Mairie Arrêts reportés Centre Aquatique.", ["L3"], effect=None)
        self.assertEqual(self.closed(b), ["A1", "A2"])
        c = alert("En raison de travaux, l'arrêt Carpiquet Mairie direction Caen est supprimé.", ["L3"], effect=None)
        self.assertEqual(self.closed(c), ["A1", "A2"])
        d = alert("En raison de travaux, l'arrêt Carpiquet Mairie est reporté 100 mètres avant.", ["L3"], effect=None)
        self.assertEqual(self.closed(d), [])
        e = alert("Arrêts non desservis : Carpiquet Mairie", ["L3"])
        e["title"] = "Le 10.12, reprise du parcours normal"
        self.assertEqual(self.closed(e), [])

    def test_not_closing(self):
        a = alert("Tous les arrêts sont desservis mais risque de retard.", ["08"])
        self.assertEqual(self.closed(a), [])

    def test_feed_stops_kept(self):
        a = alert("Arrêts non desservis : La Plaine", ["L3"])
        a["entities"].append({"route": "L3", "stop": "Z9"})
        self.assertEqual(self.closed(a), ["Z9"])


RSS = b"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Info trafic</title>
<item><title>Ligne F1 : travaux avenue X</title>
<description>&lt;p&gt;Du 01/12/2026 au 20/12/2026, la ligne F1 est d\xc3\xa9vi\xc3\xa9e.&lt;br/&gt;Arr\xc3\xaat Mairie non desservi.&lt;/p&gt;</description>
<link>https://www.myastuce.fr/fr/infos-trafic/1</link><guid>d-1</guid><pubDate>Mon, 30 Nov 2026 08:00:00 +0100</pubDate>
<category>T4</category></item>
<item><title>M\xc3\xa9tro : trafic interrompu</title><description>Aucune circulation entre deux stations.</description><guid>d-2</guid></item>
<item><title>Lignes 10, 11 et 530 perturb\xc3\xa9es</title><description>Retards.</description><guid>d-3</guid></item>
</channel></rss>"""
RMAP = alerts_relay.build_route_map([{"id": "TCAR:01", "short_name": "F1"}, {"id": "TCAR:94", "short_name": "T4"},
                                     {"id": "TCAR:90", "short_name": "Métro"}, {"id": "TCAR:10", "short_name": "10"},
                                     {"id": "TCAR:11", "short_name": "11"}, {"id": "TNI:530", "short_name": "530"}])


class RssTest(unittest.TestCase):
    def test_parse(self):
        al = alerts_relay.parse_rss(RSS, RMAP)
        self.assertEqual(len(al), 3)
        a, m, b = al
        self.assertEqual(a["routes"], ["TCAR:94", "TCAR:01"])
        self.assertEqual(a["effect"], "DETOUR")
        self.assertEqual(a["cause"], "CONSTRUCTION")
        self.assertIn("Mairie non desservi", a["text"])
        self.assertTrue(a["start"] and a["end"] and a["end"] > a["start"])
        self.assertEqual(a["url"], "https://www.myastuce.fr/fr/infos-trafic/1")
        self.assertEqual(m["routes"], ["TCAR:90"])
        self.assertEqual(m["effect"], "NO_SERVICE")
        self.assertEqual(b["routes"], ["TCAR:10", "TCAR:11", "TNI:530"])

    def test_bad_xml(self):
        self.assertEqual(alerts_relay.parse_rss(b"<html>", RMAP), [])


class CitywayTest(unittest.TestCase):
    def test_parse(self):
        doc = {"data": [
            {"internalId": 42, "title": "Ligne F1 : travaux", "description": "<p>Arrêt Mairie non desservi.</p>",
             "publicationStartDate": "2026-12-01T00:00:00+01:00", "endDate": "2026-12-20T23:59:00+01:00",
             "impactedLines": [{"lineNumber": "T4"}]},
            {"internalId": 43, "title": "Métro interrompu", "description": "Aucune circulation."},
        ]}
        a, m = alerts_relay.parse_cityway(doc, RMAP)
        self.assertEqual(a["id"], "cw-42")
        self.assertEqual(a["routes"], ["TCAR:94", "TCAR:01"])
        self.assertEqual(a["effect"], "DETOUR")
        self.assertTrue(a["start"] and a["end"] > a["start"])
        self.assertIn("disruptionId=42", a["url"])
        self.assertEqual(m["routes"], ["TCAR:90"])
        self.assertEqual(m["effect"], "NO_SERVICE")


if __name__ == "__main__":
    unittest.main()
