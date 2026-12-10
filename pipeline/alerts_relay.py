#!/usr/bin/env python3
"""Relais d'info trafic : GTFS-RT ServiceAlerts -> JSON statique, lisible par l'app sans CORS.

Lancé toutes les ~10 minutes par .github/workflows/alerts-relay.yml. Pour chaque réseau qui a un
flux d'alertes dans pipeline/sources.toml ([realtime.<id>].alerts, ou [alerts.<id>] pour les flux
d'alertes seuls), écrit <sortie>/alerts/<id>.json :

    {"generated_at": 1765350000, "source": "https://…", "alerts": [
       {"id", "routes": [route_id], "stops": [stop_id], "title", "text", "url",
        "start", "end", "cause", "effect"}]}

`start` / `end` en secondes Unix (null = sans borne). `routes` / `stops` : identifiants GTFS, les
mêmes que routes.json et stops.json[].stop_ids du réseau. Plus un index alerts/index.json.

Usage : python pipeline/alerts_relay.py SORTIE [--config pipeline/sources.toml]
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import tomllib
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from realtime import _str, _sub, fields  # noqa: E402

USER_AGENT = "WestGo-alerts-relay/1.0"
CAUSES = {1: "UNKNOWN_CAUSE", 2: "OTHER_CAUSE", 3: "TECHNICAL_PROBLEM", 4: "STRIKE", 5: "DEMONSTRATION",
          6: "ACCIDENT", 7: "HOLIDAY", 8: "WEATHER", 9: "MAINTENANCE", 10: "CONSTRUCTION",
          11: "POLICE_ACTIVITY", 12: "MEDICAL_EMERGENCY"}
EFFECTS = {1: "NO_SERVICE", 2: "REDUCED_SERVICE", 3: "SIGNIFICANT_DELAYS", 4: "DETOUR",
           5: "ADDITIONAL_SERVICE", 6: "MODIFIED_SERVICE", 7: "OTHER_EFFECT", 8: "UNKNOWN_EFFECT",
           9: "STOP_MOVED", 10: "NO_EFFECT", 11: "ACCESSIBILITY_ISSUE"}


def _int(b: bytes, num: int) -> int | None:
    for f, t, v in fields(b):
        if f == num and t == 0:
            return v
    return None


def translated(b: bytes | None) -> str:
    """TranslatedString : on préfère le français, sinon la première traduction."""
    if not b:
        return ""
    best = ""
    for tr in _sub(b, 1):
        text, lang = _str(tr, 1) or "", (_str(tr, 2) or "").lower()
        if lang.startswith("fr"):
            return text
        best = best or text
    return best


def parse_alerts(feed: bytes) -> list[dict]:
    out = []
    for ent in _sub(feed, 2):
        if _int(ent, 2):          # is_deleted
            continue
        for al in _sub(ent, 5):
            routes, stops = set(), set()
            for sel in _sub(al, 5):
                if (r := _str(sel, 2)):
                    routes.add(r)
                if (s := _str(sel, 4)):
                    stops.add(s)
                for td in _sub(sel, 3):
                    if (r := _str(td, 5)):
                        routes.add(r)
            periods = [(_int(p, 1), _int(p, 2)) for p in _sub(al, 1)]
            starts = [s for s, _ in periods if s]
            ends = [e for _, e in periods if e]
            url = translated(next(iter(_sub(al, 8)), None))
            out.append({
                "id": _str(ent, 1) or "",
                "routes": sorted(routes),
                "stops": sorted(stops),
                "title": translated(next(iter(_sub(al, 10)), None)),
                "text": translated(next(iter(_sub(al, 11)), None)),
                "url": url,
                "start": min(starts) if starts else None,
                "end": None if not ends or len(ends) < len(periods) else max(ends),
                "cause": CAUSES.get(_int(al, 6) or 0),
                "effect": EFFECTS.get(_int(al, 7) or 0),
            })
    return out


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read(20_000_000)


def sources(cfg: dict) -> dict[str, str]:
    feeds = {nid: b["alerts"] for nid, b in cfg.get("realtime", {}).items() if b.get("alerts")}
    feeds.update({nid: b["url"] for nid, b in cfg.get("alerts", {}).items() if b.get("url")})
    return feeds


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=Path)
    ap.add_argument("--config", type=Path, default=Path(__file__).resolve().parent / "sources.toml")
    args = ap.parse_args(argv)
    cfg = tomllib.loads(args.config.read_text("utf-8"))
    feeds = sources(cfg)
    outdir = args.out / "alerts"
    outdir.mkdir(parents=True, exist_ok=True)
    now = int(time.time())

    def work(item):
        nid, url = item
        try:
            alerts = parse_alerts(fetch(url))
            # alertes terminées : inutile de les publier
            alerts = [a for a in alerts if not a["end"] or a["end"] >= now]
            return nid, url, alerts, None
        except Exception as e:
            return nid, url, None, str(e)[:200]

    index = {}
    with ThreadPoolExecutor(8) as pool:
        for nid, url, alerts, err in pool.map(work, sorted(feeds.items())):
            path = outdir / f"{nid}.json"
            if err:
                print(f"{nid}: ÉCHEC {err}", file=sys.stderr)
                index[nid] = {"ok": False, "error": err}
                continue  # le fichier précédent (s'il existe) reste en place
            path.write_text(json.dumps({"generated_at": now, "source": url, "alerts": alerts},
                                       ensure_ascii=False, separators=(",", ":")), "utf-8")
            index[nid] = {"ok": True, "count": len(alerts)}
            print(f"{nid}: {len(alerts)} alerte(s)", file=sys.stderr)
    (outdir / "index.json").write_text(json.dumps({"generated_at": now, "networks": index},
                                                   ensure_ascii=False, separators=(",", ":")), "utf-8")
    return 0 if any(v["ok"] for v in index.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
