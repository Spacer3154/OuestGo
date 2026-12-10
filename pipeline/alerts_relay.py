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
            routes, stops, entities = set(), set(), []
            for sel in _sub(al, 5):
                r = _str(sel, 2)
                s_ = _str(sel, 4)
                for td in _sub(sel, 3):
                    r = r or _str(td, 5)
                if r:
                    routes.add(r)
                if s_:
                    stops.add(s_)
                if r or s_:
                    pair = {"route": r, "stop": s_}
                    if pair not in entities:
                        entities.append(pair)
            periods = [(_int(p, 1), _int(p, 2)) for p in _sub(al, 1)]
            starts = [s for s, _ in periods if s]
            ends = [e for _, e in periods if e]
            url = translated(next(iter(_sub(al, 8)), None))
            out.append({
                "id": _str(ent, 1) or "",
                "routes": sorted(routes),
                "stops": sorted(stops),
                "entities": entities,   # couples (ligne, arrêt) tels que cités par le flux
                "title": translated(next(iter(_sub(al, 10)), None)),
                "text": translated(next(iter(_sub(al, 11)), None)),
                "url": url,
                "start": min(starts) if starts else None,
                "end": None if not ends or len(ends) < len(periods) else max(ends),
                "cause": CAUSES.get(_int(al, 6) or 0),
                "effect": EFFECTS.get(_int(al, 7) or 0),
            })
    return out


def _float(b: bytes, num: int) -> float | None:
    import struct
    for f, t, v in fields(b):
        if f == num and t == 5:
            return struct.unpack("<f", v)[0]
        if f == num and t == 1:
            return struct.unpack("<d", v)[0]
    return None


def _date_unix(d: str | None, end: bool = False) -> int | None:
    """'20261210' -> début (ou fin) de journée, heure de Paris, en secondes Unix."""
    if not d or len(d) != 8:
        return None
    from datetime import datetime, time as dtime, timedelta
    from zoneinfo import ZoneInfo
    day = datetime.strptime(d, "%Y%m%d")
    t = datetime.combine(day, dtime.min, ZoneInfo("Europe/Paris"))
    return int((t + timedelta(days=1 if end else 0)).timestamp()) - (1 if end else 0)


def parse_temporary_stops(feed: bytes) -> list[dict]:
    """Arrêts provisoires : entités Stop (GTFS-RT expérimental, FeedEntity.stop = 8) rattachées aux
    TripModifications (FeedEntity.trip_modifications = 6) qui les utilisent comme arrêts de remplacement."""
    stops: dict[str, dict] = {}
    uses: dict[str, dict] = {}
    for ent in _sub(feed, 2):
        for st in _sub(ent, 8):
            sid = _str(st, 1)
            if not sid:
                continue
            stops[sid] = {"id": sid, "name": translated(next(iter(_sub(st, 3)), None)),
                          "lat": _float(st, 6), "lon": _float(st, 7)}
        for tm in _sub(ent, 6):
            dates = sorted(v.decode() for v in _sub(tm, 3))
            for mod in _sub(tm, 4):
                replaces = [x for x in (_str(sel, 2) for key in (1, 2) for sel in _sub(mod, key)) if x]
                alert_id = _str(mod, 5)
                for rs in _sub(mod, 4):
                    sid = _str(rs, 2)
                    if not sid:
                        continue
                    u = uses.setdefault(sid, {"replaces": [], "dates": [], "alert_id": None})
                    u["replaces"] += [x for x in replaces if x not in u["replaces"]]
                    u["dates"] += dates
                    u["alert_id"] = u["alert_id"] or alert_id
    out = []
    for sid, st in stops.items():
        if st["lat"] is None or st["lon"] is None:
            continue
        u = uses.get(sid, {"replaces": [], "dates": [], "alert_id": None})
        dates = sorted(set(u["dates"]))
        out.append({**st, "lat": round(st["lat"], 6), "lon": round(st["lon"], 6),
                    "routes": [],  # les TripModifications citent des courses, pas des lignes
                    "replaces": u["replaces"], "alert_id": u["alert_id"],
                    "start": _date_unix(dates[0]) if dates else None,
                    "end": _date_unix(dates[-1], end=True) if dates else None})
    return out


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read(20_000_000)


def other_feeds(cfg: dict) -> dict[str, list[str]]:
    """Flux non-alertes d'un réseau (véhicules, prochains passages, modifications de courses) :
    on y cherche les arrêts provisoires."""
    out: dict[str, list[str]] = {}
    for nid, b in cfg.get("realtime", {}).items():
        urls = []
        for k in ("trip_updates", "vehicles", "trip_modifications"):
            v = b.get(k)
            urls += [v] if isinstance(v, str) else list(v or [])
        out[nid] = list(dict.fromkeys(u for u in urls if u != b.get("alerts")))
    return out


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

    extra = other_feeds(cfg)

    def work(item):
        nid, url = item
        try:
            raw = fetch(url)
            alerts = parse_alerts(raw)
            # alertes terminées : inutile de les publier
            alerts = [a for a in alerts if not a["end"] or a["end"] >= now]
            temp = parse_temporary_stops(raw)
            for u in extra.get(nid, []):
                try:
                    temp += parse_temporary_stops(fetch(u))
                except Exception:
                    pass  # flux secondaire indisponible : sans conséquence pour les alertes
            seen, temp_out = set(), []
            for t in temp:
                if t["id"] not in seen and (not t["end"] or t["end"] >= now):
                    seen.add(t["id"])
                    temp_out.append(t)
            return nid, url, (alerts, temp_out), None
        except Exception as e:
            return nid, url, None, str(e)[:200]

    index = {}
    with ThreadPoolExecutor(8) as pool:
        for nid, url, res, err in pool.map(work, sorted(feeds.items())):
            path = outdir / f"{nid}.json"
            if err:
                print(f"{nid}: ÉCHEC {err}", file=sys.stderr)
                index[nid] = {"ok": False, "error": err}
                continue  # le fichier précédent (s'il existe) reste en place
            alerts, temp = res
            doc = {"generated_at": now, "source": url, "alerts": alerts}
            if temp:
                doc["temporary_stops"] = temp
            path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), "utf-8")
            index[nid] = {"ok": True, "count": len(alerts), "temporary_stops": len(temp)}
            print(f"{nid}: {len(alerts)} alerte(s), {len(temp)} arrêt(s) provisoire(s)", file=sys.stderr)
    (outdir / "index.json").write_text(json.dumps({"generated_at": now, "networks": index},
                                                   ensure_ascii=False, separators=(",", ":")), "utf-8")
    return 0 if any(v["ok"] for v in index.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
