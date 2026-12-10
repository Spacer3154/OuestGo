"""Tests du décodeur GTFS-RT minimal : python -m unittest discover -s pipeline/tests"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import realtime  # noqa: E402
import alerts_relay  # noqa: E402


def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def ld(num, payload):  # champ length-delimited
    if isinstance(payload, str):
        payload = payload.encode()
    return varint(num << 3 | 2) + varint(len(payload)) + payload


def feed(*entities):
    header = ld(1, ld(1, "2.0") + varint(3 << 3) + varint(1700000000))
    return header + b"".join(ld(2, e) for e in entities)


class RealtimeTest(unittest.TestCase):
    def test_parse(self):
        trip = ld(1, "T1") + ld(5, "R10")
        tu = ld(1, "e1") + ld(3, ld(1, trip))
        veh = ld(1, "e2") + ld(4, ld(1, ld(1, "T2")))
        alert = ld(1, "e3") + ld(5, ld(5, ld(2, "R2") + ld(4, "S9")))
        ids = realtime.parse_ids(feed(tu, veh, alert))
        self.assertEqual(ids["entities"], 3)
        self.assertEqual(ids["route"], {"R10", "R2"})
        self.assertEqual(ids["trip"], {"T1", "T2"})
        self.assertEqual(ids["stop"], {"S9"})

    def test_alert_text(self):
        def tr(text, lang):
            return ld(1, ld(1, text) + ld(2, lang))
        alert = (ld(1, varint(1 << 3) + varint(1000) + varint(2 << 3) + varint(2000))  # active_period
                 + ld(5, ld(2, "R2"))
                 + varint(7 << 3) + varint(4)                                         # effect DETOUR
                 + ld(10, tr("Detour", "en") + tr("Déviation", "fr"))
                 + ld(11, tr("Rue fermée", "fr")))
        a = alerts_relay.parse_alerts(feed(ld(1, "a1") + ld(5, alert)))[0]
        self.assertEqual((a["id"], a["routes"], a["title"], a["text"]), ("a1", ["R2"], "Déviation", "Rue fermée"))
        self.assertEqual((a["start"], a["end"], a["effect"]), (1000, 2000, "DETOUR"))

    def test_entities(self):
        alert = ld(5, ld(2, "R2") + ld(4, "S9")) + ld(5, ld(4, "S7")) + ld(5, ld(2, "R2") + ld(4, "S9"))
        a = alerts_relay.parse_alerts(feed(ld(1, "a1") + ld(5, alert)))[0]
        self.assertEqual(a["entities"], [{"route": "R2", "stop": "S9"}, {"route": None, "stop": "S7"}])

    def test_temporary_stops(self):
        import struct
        def f32(num, x):
            return varint(num << 3 | 5) + struct.pack("<f", x)
        stop = ld(1, "TMP1") + ld(3, ld(1, ld(1, "Arrêt provisoire") + ld(2, "fr"))) + f32(6, 48.39) + f32(7, -4.48)
        mod = ld(1, ld(2, "S1")) + ld(4, ld(2, "TMP1")) + ld(5, "a1")
        tm = ld(3, "20261210") + ld(3, "20261212") + ld(4, mod)
        out = alerts_relay.parse_temporary_stops(feed(ld(1, "s") + ld(8, stop), ld(1, "m") + ld(6, tm)))
        self.assertEqual(len(out), 1)
        t = out[0]
        self.assertEqual((t["id"], t["name"], t["replaces"], t["alert_id"]), ("TMP1", "Arrêt provisoire", ["S1"], "a1"))
        self.assertAlmostEqual(t["lat"], 48.39, places=4)
        self.assertLess(t["start"], t["end"])

    def test_empty(self):
        self.assertEqual(realtime.parse_ids(feed())["entities"], 0)


class SiriTest(unittest.TestCase):
    SX = """<?xml version="1.0" encoding="UTF-8"?>
<Siri xmlns="http://www.siri.org.uk/siri" version="2.0"><ServiceDelivery>
 <SituationExchangeDelivery><Situations>
  <PtSituationElement>
   <SituationNumber>SX:1</SituationNumber>
   <Progress>open</Progress>
   <ValidityPeriod><StartTime>2026-12-10T08:00:00+01:00</StartTime>
     <EndTime>2026-12-11T20:00:00+01:00</EndTime></ValidityPeriod>
   <MiscellaneousReason>roadworks</MiscellaneousReason>
   <Summary xml:lang="EN">Diversion</Summary>
   <Summary xml:lang="FR">Déviation ligne 2</Summary>
   <Description xml:lang="FR">Travaux rue de Caen.</Description>
   <Consequences><Consequence><Condition>diverted</Condition></Consequence></Consequences>
   <Affects>
    <Networks><AffectedNetwork>
     <AffectedLine><LineRef>T2</LineRef>
      <StopPoints><AffectedStopPoint><StopPointRef>ARRET1</StopPointRef></AffectedStopPoint></StopPoints>
     </AffectedLine>
    </AffectedNetwork></Networks>
    <StopPoints><AffectedStopPoint><StopPointRef>ARRET9</StopPointRef></AffectedStopPoint></StopPoints>
   </Affects>
  </PtSituationElement>
  <PtSituationElement><SituationNumber>SX:2</SituationNumber><Progress>closed</Progress></PtSituationElement>
 </Situations></SituationExchangeDelivery>
</ServiceDelivery></Siri>"""

    def test_parse(self):
        al = alerts_relay.parse_siri_sx(self.SX.encode())
        self.assertEqual(len(al), 1)  # la situation « closed » est écartée
        a = al[0]
        self.assertEqual(a["id"], "SX:1")
        self.assertEqual(a["title"], "Déviation ligne 2")  # FR préféré
        self.assertEqual(a["text"], "Travaux rue de Caen.")
        self.assertEqual((a["cause"], a["effect"]), ("CONSTRUCTION", "DETOUR"))
        self.assertEqual(a["routes"], ["T2"])
        self.assertEqual(a["stops"], ["ARRET1", "ARRET9"])
        self.assertEqual(a["entities"],
                         [{"route": "T2", "stop": "ARRET1"}, {"route": None, "stop": "ARRET9"}])
        self.assertTrue(a["start"] and a["end"] and a["start"] < a["end"])

    def test_iso_unix(self):
        self.assertEqual(alerts_relay._iso_unix("2026-01-01T00:00:00Z"), 1767225600)
        self.assertIsNone(alerts_relay._iso_unix(""))

    def test_empty_delivery(self):
        empty = b'<Siri xmlns="http://www.siri.org.uk/siri"><Situations/></Siri>'
        self.assertEqual(alerts_relay.parse_siri_sx(empty), [])


if __name__ == "__main__":
    unittest.main()
