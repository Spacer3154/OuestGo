"""Tests du décodeur GTFS-RT minimal : python -m unittest discover -s pipeline/tests"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import realtime  # noqa: E402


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

    def test_empty(self):
        self.assertEqual(realtime.parse_ids(feed())["entities"], 0)


if __name__ == "__main__":
    unittest.main()
