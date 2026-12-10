#!/usr/bin/env python3
"""Relais d'info trafic : GTFS-RT ServiceAlerts -> JSON statique, lisible par l'app sans CORS.

Lancé toutes les ~10 minutes par .github/workflows/alerts-relay.yml. Pour chaque réseau qui a un
flux d'alertes dans pipeline/sources.toml ([realtime.<id>].alerts ou [alerts.<id>] pour le GTFS-RT,
[siri.<id>] pour un flux SIRI SituationExchange en open data), écrit <sortie>/alerts/<id>.json :

    {"generated_at": 1765350000, "source": "https://…", "alerts": [
       {"id", "routes": [route_id], "stops": [stop_id], "title", "text", "url",
        "start", "end", "cause", "effect"}]}

`start` / `end` en secondes Unix (null = sans borne). `routes` / `stops` : identifiants GTFS, les
mêmes que routes.json et stops.json[].stop_ids du réseau. Plus un index alerts/index.json.

Usage : python pipeline/alerts_relay.py SORTIE [--config pipeline/sources.toml]
"""
from __future__ import annotations

import argparse
import hashlib
import html as htmllib
import json
import re
import sys
import time
import tomllib
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from realtime import _str, _sub, fields  # noqa: E402
import closed_stops  # noqa: E402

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


# --- SIRI SituationExchange (XML/SOAP) : flux officiel open data (ex. Twisto via Okina) ----------
# Les réseaux Okina/Anshar ne publient pas de GTFS-RT ServiceAlerts ; leur info trafic passe par SIRI
# SituationExchange, en open data avec RequestorRef "opendata" (aucune clé privée). Limite côté Okina :
# ~1 requête / 10 min, ce qui correspond au rythme du relais (une requête par passage).

# Motifs SIRI -> causes GTFS-RT (pour rester homogène avec les flux GTFS-RT).
SIRI_CAUSE = {
    "accident": "ACCIDENT", "collision": "ACCIDENT", "incident": "ACCIDENT",
    "strike": "STRIKE", "industrialaction": "STRIKE",
    "demonstration": "DEMONSTRATION", "procession": "DEMONSTRATION",
    "roadworks": "CONSTRUCTION", "constructionwork": "CONSTRUCTION", "roadclosed": "CONSTRUCTION",
    "maintenancework": "MAINTENANCE", "repairwork": "MAINTENANCE",
    "fog": "WEATHER", "ice": "WEATHER", "snow": "WEATHER", "heavysnowfall": "WEATHER",
    "flooding": "WEATHER", "heavyrain": "WEATHER", "highwinds": "WEATHER", "frost": "WEATHER",
    "securityalert": "POLICE_ACTIVITY", "technicalproblem": "TECHNICAL_PROBLEM",
    "breakdown": "TECHNICAL_PROBLEM", "signalfailure": "TECHNICAL_PROBLEM",
}
# Conséquences SIRI (Condition) -> effets GTFS-RT.
SIRI_EFFECT = {
    "noservice": "NO_SERVICE", "cancelled": "NO_SERVICE", "cancellation": "NO_SERVICE",
    "disrupted": "REDUCED_SERVICE", "intermittentservice": "REDUCED_SERVICE",
    "shortformservice": "REDUCED_SERVICE", "reducedservice": "REDUCED_SERVICE",
    "delays": "SIGNIFICANT_DELAYS", "delayed": "SIGNIFICANT_DELAYS",
    "diverted": "DETOUR", "routediversion": "DETOUR", "additionalservice": "ADDITIONAL_SERVICE",
    "altered": "MODIFIED_SERVICE", "normalservice": "NO_EFFECT",
}
_XML_LANG = "{http://www.w3.org/XML/1998/namespace}lang"


def _iso_unix(s: str | None) -> int | None:
    """Horodatage ISO-8601 (avec 'Z', décalage, ou fractions) -> secondes Unix."""
    if not s:
        return None
    m = re.match(r"\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?", s)
    if not m:
        return None
    base, tz = m.group(1), m.group(2)
    if not tz or tz == "Z":
        iso = base + "+00:00"
    else:
        iso = base + (tz if ":" in tz else tz[:3] + ":" + tz[3:])
    try:
        return int(datetime.fromisoformat(iso).timestamp())
    except ValueError:
        return None


def _ln(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _descend(el, name: str) -> list:
    return [e for e in el.iter() if _ln(e.tag) == name]


def _first_text(el, name: str) -> str | None:
    for e in el.iter():
        if _ln(e.tag) == name and e.text and e.text.strip():
            return e.text.strip()
    return None


def _lang_text(el, name: str) -> str:
    """Texte <name>, en préférant la version française (attribut xml:lang)."""
    other = ""
    for e in el.iter():
        if _ln(e.tag) != name:
            continue
        t = (e.text or "").strip()
        if not t:
            continue
        if (e.get(_XML_LANG) or "").lower().startswith("fr"):
            return t
        other = other or t
    return other


def fetch_siri_sx(url: str, requestor_ref: str) -> bytes:
    ts = datetime.now().astimezone().isoformat(timespec="seconds")
    mid = "westgo-" + uuid.uuid4().hex[:8]
    body = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>'
        '<sw:GetSituationExchange xmlns:sw="http://wsdl.siri.org.uk"'
        ' xmlns:siri="http://www.siri.org.uk/siri">'
        f"<ServiceRequestInfo><siri:RequestTimestamp>{ts}</siri:RequestTimestamp>"
        f"<siri:RequestorRef>{requestor_ref}</siri:RequestorRef>"
        f"<siri:MessageIdentifier>{mid}</siri:MessageIdentifier></ServiceRequestInfo>"
        f'<Request version="2.0"><siri:RequestTimestamp>{ts}</siri:RequestTimestamp>'
        f"<siri:MessageIdentifier>{mid}</siri:MessageIdentifier></Request>"
        "<RequestExtension/></sw:GetSituationExchange></S:Body></S:Envelope>"
    ).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST",
                                 headers={"User-Agent": USER_AGENT,
                                          "Content-Type": "text/xml; charset=utf-8"})
    with urllib.request.urlopen(req, timeout=35) as r:
        return r.read(20_000_000)


def parse_siri_sx(xml_bytes: bytes) -> list[dict]:
    """SIRI SituationExchange -> mêmes alertes que le GTFS-RT (id, routes, stops, entities, …)."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return []
    out = []
    for pse in _descend(root, "PtSituationElement"):
        if (_first_text(pse, "Progress") or "").casefold() == "closed":
            continue
        sid = _first_text(pse, "SituationNumber")
        if not sid:
            continue
        starts, ends, open_ended = [], [], False
        for vp in _descend(pse, "ValidityPeriod"):
            s = _iso_unix(_first_text(vp, "StartTime"))
            e = _iso_unix(_first_text(vp, "EndTime"))
            if s is not None:
                starts.append(s)
            if e is None:
                open_ended = True
            else:
                ends.append(e)
        cause = None
        for rn in ("MiscellaneousReason", "PersonnelReason", "EquipmentReason", "EnvironmentReason"):
            t = _first_text(pse, rn)
            if t:
                cause = SIRI_CAUSE.get(t.casefold())
                break
        effect = None
        for cond in _descend(pse, "Condition"):
            if cond.text and (eff := SIRI_EFFECT.get(cond.text.strip().casefold())):
                effect = eff
                break
        routes, stops, entities = [], [], []
        affects = next(iter(_descend(pse, "Affects")), None)
        under_line = set()
        if affects is not None:
            for al in _descend(affects, "AffectedLine"):
                lr = _first_text(al, "LineRef")
                if lr and lr not in routes:
                    routes.append(lr)
                sps = _descend(al, "AffectedStopPoint")
                paired = False
                for sp in sps:
                    under_line.add(id(sp))
                    s_ = _first_text(sp, "StopPointRef")
                    if not s_:
                        continue
                    paired = True
                    if s_ not in stops:
                        stops.append(s_)
                    pair = {"route": lr, "stop": s_}
                    if pair not in entities:
                        entities.append(pair)
                if lr and not paired:
                    pair = {"route": lr, "stop": None}
                    if pair not in entities:
                        entities.append(pair)
            for sp in _descend(affects, "AffectedStopPoint"):
                if id(sp) in under_line:
                    continue
                s_ = _first_text(sp, "StopPointRef")
                if not s_:
                    continue
                if s_ not in stops:
                    stops.append(s_)
                pair = {"route": None, "stop": s_}
                if pair not in entities:
                    entities.append(pair)
        out.append({
            "id": sid, "routes": routes, "stops": stops, "entities": entities,
            "title": _lang_text(pse, "Summary"),
            "text": _lang_text(pse, "Description") or _lang_text(pse, "Detail"),
            "url": _first_text(pse, "Uri") or "",
            "start": min(starts) if starts else None,
            "end": None if open_ended or not ends else max(ends),
            "cause": cause, "effect": effect,
        })
    return out


def siri_sources(cfg: dict) -> dict[str, tuple[str, str]]:
    return {nid: (b["url"], b.get("requestor_ref", "opendata"))
            for nid, b in cfg.get("siri", {}).items() if b.get("url")}


# --- Scraping SSR (HTML public) : info trafic du portail propre d'un réseau --------------------
# Certains réseaux ne publient leur info trafic ni en GTFS-RT ni en SIRI open data, mais la rendent
# côté serveur sur leur propre portail public (ex. Twisto : https://start.twisto.fr/fr/infos-trafic,
# rendu Instant System, perturbations présentes dans le HTML — pas de navigateur, pas d'API privée).
# On lit cette page publique et on traduit chaque perturbation dans le même format que le GTFS-RT.
# Les lignes sont rattachées aux route_id du réseau via son routes.json publié (routes_url).

PARIS_TZ = ZoneInfo("Europe/Paris")
# Icônes de cause Instant System (classe is-Icon-com-<x>) -> causes GTFS-RT.
SCRAPE_CAUSE = {
    "construction": "CONSTRUCTION", "technical_problem": "TECHNICAL_PROBLEM", "accident": "ACCIDENT",
    "strike": "STRIKE", "demonstration": "DEMONSTRATION", "weather": "WEATHER",
    "maintenance": "MAINTENANCE", "holiday": "HOLIDAY", "medical_emergency": "MEDICAL_EMERGENCY",
    "police_activity": "POLICE_ACTIVITY",
}
_EFFECT_NAMES = set(EFFECTS.values())


def _scrape_text(s: str) -> str:
    s = re.sub(r"(?i)<br\s*/?>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    return re.sub(r"[ \t]+\n", "\n", htmllib.unescape(s)).strip()


def _scrape_unix(d: str, t: str | None) -> int | None:
    try:
        base = datetime.strptime(d, "%d/%m/%Y")
    except ValueError:
        return None
    hh, mm = (int(x) for x in t.split(":")) if t else (0, 0)
    return int(base.replace(hour=hh, minute=mm, tzinfo=PARIS_TZ).timestamp())


def build_route_map(routes: list[dict]) -> dict[str, str]:
    """{code affiché -> route_id}, par short_name ET par segment `:Line:<code>:` de l'id
    (ex. badge « NVCV » dont le short_name GTFS est « NAV »)."""
    out: dict[str, str] = {}
    for r in routes:
        rid = r.get("id")
        if not rid:
            continue
        sn = (r.get("short_name") or "").strip()
        if sn:
            out.setdefault(sn, rid)
            out.setdefault(sn.casefold(), rid)
        seg = rid.split(":")
        if "Line" in seg and seg.index("Line") + 1 < len(seg):
            code = seg[seg.index("Line") + 1].strip()
            out.setdefault(code, rid)
            out.setdefault(code.casefold(), rid)
    return out


def parse_scrape(html: str, route_map: dict[str, str]) -> list[dict]:
    """Portail SSR Instant System -> mêmes alertes que le GTFS-RT. Chaque perturbation apparaît
    dans le modal de chaque ligne concernée ; on dédoublonne par contenu et on réunit les lignes."""
    by_id: dict[str, dict] = {}
    for p in html.split("is-Disruption-Item-Header-State")[1:]:
        mt = re.search(r'is-Disruption-Item-Header-Title">(.*?)</p>', p, re.S)
        if not mt:
            continue
        # borne l'item à sa date de mise à jour : au-delà commence l'en-tête du modal suivant
        cut = p.find("is-Disruption-Item-Content-UpdateDate")
        if cut != -1:
            p = p[:cut]
        title = _scrape_text(mt.group(1))
        mi = re.search(r"is-Disruption-Pastille[^\"]*?is-Icon-com-(\w+)"
                       r"(?:[^\"]*?is-Disruption-Effect-(\w+))?", p)
        cause = SCRAPE_CAUSE.get(mi.group(1)) if mi else None
        effect = None
        if mi and mi.group(2):
            e = mi.group(2).upper()
            effect = e if e in _EFFECT_NAMES else None
        start = end = None
        mp = re.search(r'Période[^<]*</p>\s*<p class="is-Disruptions-Details-Item">(.*?)</p>', p, re.S)
        if mp:
            md = re.search(r"du\s*(\d{2}/\d{2}/\d{4})\s*(?:à\s*(\d{2}:\d{2}))?\s*"
                           r"au\s*(\d{2}/\d{2}/\d{4})\s*(?:à\s*(\d{2}:\d{2}))?", _scrape_text(mp.group(1)))
            if md:
                start = _scrape_unix(md.group(1), md.group(2))
                end = _scrape_unix(md.group(3), md.group(4))
        md2 = re.search(r'<p class="is-Disruptions-Details-Problems-Item">(.*?)</p>', p, re.S)
        text = _scrape_text(md2.group(1)) if md2 else ""
        codes = [c.strip() for c in re.findall(
            r'is-Badge-Text"[^>]*>\s*<span class="is-hidden-text is-dib">\s*Ligne\s*</span>\s*([^<\n]+)', p)]
        routes: list[str] = []
        for c in codes:
            rid = route_map.get(c) or route_map.get(c.casefold())
            if rid and rid not in routes:
                routes.append(rid)
        # des lignes citées mais aucune du réseau -> perturbation d'un autre réseau : ignorée
        if codes and not routes:
            continue
        aid = "scrape-" + hashlib.sha1(f"{title}|{start}|{end}|{text}".encode()).hexdigest()[:12]
        if aid in by_id:
            for r in routes:
                if r not in by_id[aid]["routes"]:
                    by_id[aid]["routes"].append(r)
            continue
        by_id[aid] = {"id": aid, "routes": routes, "stops": [], "entities": [],
                      "title": title, "text": text, "url": "",
                      "start": start, "end": end, "cause": cause, "effect": effect}
    out = list(by_id.values())
    for a in out:
        a["entities"] = [{"route": r, "stop": None} for r in a["routes"]]
    return out


def fetch_route_map(routes_url: str) -> dict[str, str]:
    return build_route_map(json.loads(fetch(routes_url)))


def scrape_sources(cfg: dict) -> dict[str, tuple[str, str]]:
    return {nid: (b["url"], b.get("routes_url", ""))
            for nid, b in cfg.get("scrape", {}).items() if b.get("url") and b.get("routes_url")}


# --- Flux RSS public d'info trafic (ex. Astuce : https://www.myastuce.fr/fr/rss/rss-feed/disruptions) --
# RSS 2.0 (ou Atom) : un <item> par perturbation, lignes citées dans le titre, les catégories ou le
# texte (« Ligne F1 », « Lignes 10, 11 et T4 », « Métro »). Rattachées aux route_id via routes.json.

_RSS_DATE = re.compile(r"(\d{1,2})/(\d{1,2})/(\d{4})(?:\D{1,6}(\d{1,2})[h:](\d{2}))?")
_LINE_WORD = re.compile(r"\b(?:lignes?|ligne\s+de\s+bus|bus|tram(?:way)?s?|teor|navettes?)\s*:?\s+"
                        r"((?:[\wÀ-ÿ]{1,12}(?:\s*(?:,|/|&|\bet\b|\bou\b|-)\s*|\s+)?){1,15})", re.I)


def _rss_unix(s: str | None) -> int | None:
    if not s:
        return None
    from email.utils import parsedate_to_datetime
    try:
        return int(parsedate_to_datetime(s.strip()).timestamp())
    except (TypeError, ValueError, IndexError):
        return _iso_unix(s)


def rss_line_codes(text: str, route_map: dict[str, str]) -> list[str]:
    """Codes de ligne cités (« Ligne F1 », « Lignes 10, 11 et T4 », « Métro ») -> route_id."""
    out: list[str] = []

    def add(code: str) -> bool:
        rid = route_map.get(code) or route_map.get(code.casefold())
        if rid and rid not in out:
            out.append(rid)
        return bool(rid)

    for m in _LINE_WORD.finditer(text):
        for tok in re.split(r"\s*(?:,|/|&|\bet\b|\bou\b)\s*|\s+", m.group(1)):
            tok = tok.strip(" .:;()-")
            if not tok:
                continue
            if not add(tok):
                break  # premier mot qui n'est pas une ligne : fin de l'énumération
    for word in ("Métro", "Metro"):
        if re.search(rf"\b{word}\b", text):
            add(word)
    return out


def parse_rss(xml_bytes: bytes, route_map: dict[str, str]) -> list[dict]:
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return []
    items = [e for e in root.iter() if _ln(e.tag) in ("item", "entry")]
    out, seen = [], set()
    for it in items:
        def child(*names):
            for c in it:
                if _ln(c.tag) in names:
                    if c.text and c.text.strip():
                        return c.text.strip()
                    if c.get("href"):
                        return c.get("href")
            return ""
        title = _scrape_text(child("title"))
        text = _scrape_text(child("description", "summary", "content", "encoded"))
        if not (title or text):
            continue
        cats = [_scrape_text(c.text or c.get("term") or "") for c in it if _ln(c.tag) == "category"]
        link = child("link")
        guid = child("guid", "id") or link
        # dates : début / fin explicites si le flux les donne, sinon « du jj/mm/aaaa au jj/mm/aaaa »
        start = _rss_unix(child("startDate", "start", "dateStart", "validFrom")) or None
        end = _rss_unix(child("endDate", "end", "dateEnd", "validTo")) or None
        if start is None and end is None:
            ds = [m for m in _RSS_DATE.finditer(f"{title} {text}")]
            if len(ds) >= 2:
                start = _scrape_unix("%02d/%02d/%s" % (int(ds[0][1]), int(ds[0][2]), ds[0][3]),
                                     f"{ds[0][4]}:{ds[0][5]}" if ds[0][4] else None)
                end_t = f"{ds[1][4]}:{ds[1][5]}" if ds[1][4] else "23:59"
                end = _scrape_unix("%02d/%02d/%s" % (int(ds[1][1]), int(ds[1][2]), ds[1][3]), end_t)
        if start is None:
            start = _rss_unix(child("pubDate", "published", "updated", "date"))
        routes: list[str] = []
        for c in cats:
            for r in rss_line_codes(f"ligne {c}", route_map) or rss_line_codes(c, route_map):
                if r not in routes:
                    routes.append(r)
        for r in rss_line_codes(f"{title}\n{text}", route_map):
            if r not in routes:
                routes.append(r)
        blob = f"{title} {text}".casefold()
        effect = None
        if re.search(r"non[ -]desservi|n'(?:est|sera) pas desservi|interrompu|aucun(?:e)? (?:bus|circulation)|suspendu", blob):
            effect = "NO_SERVICE" if re.search(r"interrompu|suspendu|aucun", blob) else "DETOUR"
        elif re.search(r"dévi|devi", blob):
            effect = "DETOUR"
        elif re.search(r"retard|ralenti", blob):
            effect = "SIGNIFICANT_DELAYS"
        elif re.search(r"modifi|horaires? adapt|perturb", blob):
            effect = "MODIFIED_SERVICE"
        cause = None
        for pat, c in ((r"travaux|chantier", "CONSTRUCTION"), (r"grève|mouvement social", "STRIKE"),
                       (r"manifestation|cortège|match|marché|festival|course", "DEMONSTRATION"),
                       (r"accident", "ACCIDENT"), (r"neige|verglas|intempéri|tempête|inondation", "WEATHER"),
                       (r"panne|incident technique|problème technique", "TECHNICAL_PROBLEM")):
            if re.search(pat, blob):
                cause = c
                break
        aid = "rss-" + hashlib.sha1((guid or f"{title}|{text}").encode()).hexdigest()[:12]
        if aid in seen:
            continue
        seen.add(aid)
        out.append({"id": aid, "routes": routes, "stops": [],
                    "entities": [{"route": r, "stop": None} for r in routes],
                    "title": title, "text": text, "url": link if link.startswith("http") else "",
                    "start": start, "end": end, "cause": cause, "effect": effect})
    return out


BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/131.0 Safari/537.36")
_XML_ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1"
_HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"


def _get(url: str, ua: str, accept: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": ua, "Accept": accept, "Accept-Language": "fr-FR,fr;q=0.9"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read(20_000_000)


def _is_feed(raw: bytes) -> bool:
    head = raw[:4000].lstrip().lower()
    return b"<rss" in head or b"<feed" in head or b"<rdf" in head or b"<item" in raw or b"<entry" in raw


def rss_candidates(page_url: str, html: bytes, limit_scripts: int = 6) -> list[str]:
    """Appli web (coquille HTML) : cherche dans ses scripts les adresses qui servent le flux RSS."""
    from urllib.parse import urljoin
    text = html.decode("utf-8", "replace")
    found: list[str] = []
    srcs = re.findall(r"""<script[^>]*?\ssrc=["']?([^"'\s>]+)""", text, re.I)[:limit_scripts + 2]
    mb = re.search(r"""<base[^>]+href=["']([^"']+)""", text, re.I)
    base = urljoin(page_url, mb.group(1)) if mb else page_url
    srcs = [x.replace("&amp;", "&") for x in srcs if "tarteaucitron" not in x]
    print(f"RSS {page_url} : scripts de l'appli (base {base}) : {srcs}", file=sys.stderr)
    for src in srcs:
        try:
            js = _get(urljoin(base, src), BROWSER_UA, "*/*").decode("utf-8", "replace")
        except Exception as e:
            print(f"  script {src} : {str(e)[:100]}", file=sys.stderr)
            continue
        hits = [m.start() for m in re.finditer(r"rss", js, re.I)][:20]
        print(f"  script {src} : {len(js)} car., « rss » x{len(hits)} : "
              f"{[js[max(0, i - 80):i + 80] for i in hits]}", file=sys.stderr)
        for lit in re.findall(r"[\"'`]([^\"'`\s<>]{0,160}rss[^\"'`\s<>]{0,160})[\"'`]", js, re.I):
            full = urljoin(base, lit)
            if "/" in lit and full not in found:
                found.append(full)
    return found


def fetch_rss(url: str) -> bytes:
    """Flux RSS : en-têtes XML, puis navigateur ; si on reçoit la coquille HTML d'une appli web, on
    cherche dans ses scripts l'adresse réelle du flux et on l'essaie (tout est journalisé)."""
    from urllib.parse import urljoin
    raw = b""
    for ua, accept in ((USER_AGENT, _XML_ACCEPT), (BROWSER_UA, _XML_ACCEPT), (BROWSER_UA, _HTML_ACCEPT)):
        try:
            raw = _get(url, ua, accept)
        except Exception as e:
            print(f"RSS {url} ({ua[:20]}…, {accept[:20]}…) : {str(e)[:120]}", file=sys.stderr)
            continue
        if _is_feed(raw):
            return raw
    if raw:
        print(f"RSS {url} : page reçue ({len(raw)} octets) :\n{raw[:12000].decode('utf-8', 'replace')}", file=sys.stderr)
    cands = rss_candidates(url, raw)
    print(f"RSS {url} : coquille HTML ; adresses « rss » trouvées dans les scripts : {cands[:25]}", file=sys.stderr)
    for c in cands[:12]:
        if "{" in c or "$" in c:
            continue
        full = urljoin(url, c)
        try:
            got = _get(full, BROWSER_UA, _XML_ACCEPT)
        except Exception as e:
            print(f"  essai {full} : {str(e)[:100]}", file=sys.stderr)
            continue
        ok = _is_feed(got)
        print(f"  essai {full} : {len(got)} octets, flux={'oui' if ok else 'non'} {got[:120]!r}", file=sys.stderr)
        if ok:
            return got
    return raw


# --- API « disrupt » de Cityway (ex. Astuce) ----------------------------------------------------
# Le « flux RSS » de myastuce.fr est fabriqué dans le navigateur par l'appli web à partir de
# https://api.mrn.cityway.fr/disrupt/api/v1/fr/disruptions (JSON public : {"data": [ … ]}).
# Le relais lit directement ce JSON. Les champs utilisés par l'appli : title, description,
# internalId, publicationStartDate ; on prend aussi, s'ils existent, les dates d'application et
# les lignes impactées (n'importe quel objet « line » imbriqué), sinon les lignes citées dans le texte.

_CW_START = ("startDate", "applicationStartDate", "beginDate", "start", "validityStartDate", "publicationStartDate")
_CW_END = ("endDate", "applicationEndDate", "end", "validityEndDate", "publicationEndDate")
_CW_CODE = ("number", "lineNumber", "shortName", "code", "publicCode", "name")


def _cw_lines(obj, out: list, inside: bool = False, depth: int = 0) -> None:
    if depth > 6:
        return
    if isinstance(obj, dict):
        is_line = inside or any("line" in str(k).lower() for k in obj) or str(obj.get("type", "")).lower() in ("line", "ligne")
        if is_line:
            for k in _CW_CODE:
                v = obj.get(k)
                if isinstance(v, (str, int)) and str(v).strip():
                    out.append(str(v).strip())
        for k, v in obj.items():
            _cw_lines(v, out, inside or "line" in str(k).lower(), depth + 1)
    elif isinstance(obj, list):
        for v in obj:
            _cw_lines(v, out, inside, depth + 1)


def parse_cityway(doc, route_map: dict[str, str]) -> list[dict]:
    items = doc.get("data") if isinstance(doc, dict) else doc
    out = []
    for d in items or []:
        if not isinstance(d, dict):
            continue
        title = _scrape_text(str(d.get("title") or ""))
        text = _scrape_text(str(d.get("description") or d.get("content") or ""))
        if not (title or text):
            continue
        start = next((_iso_unix(d[k]) for k in _CW_START if d.get(k)), None)
        end = next((_iso_unix(d[k]) for k in _CW_END if d.get(k)), None)
        codes: list[str] = []
        _cw_lines({k: v for k, v in d.items() if k not in ("title", "description")}, codes)
        routes: list[str] = []
        for c in codes:
            rid = route_map.get(c) or route_map.get(c.casefold())
            if rid and rid not in routes:
                routes.append(rid)
        for r in rss_line_codes(f"{title}\n{text}", route_map):
            if r not in routes:
                routes.append(r)
        blob = f"{title} {text}".casefold()
        effect = None
        if re.search(r"interrompu|suspendu|aucun(?:e)? (?:bus|circulation)", blob):
            effect = "NO_SERVICE"
        elif re.search(r"non[ -]desservi|n'(?:est|sera) pas desservi|dévi|devi", blob):
            effect = "DETOUR"
        elif re.search(r"retard|ralenti", blob):
            effect = "SIGNIFICANT_DELAYS"
        elif re.search(r"modifi|horaires? adapt|perturb", blob):
            effect = "MODIFIED_SERVICE"
        cause = None
        for pat, c in ((r"travaux|chantier", "CONSTRUCTION"), (r"grève|mouvement social", "STRIKE"),
                       (r"manifestation|cortège|match|marché|festival", "DEMONSTRATION"),
                       (r"accident", "ACCIDENT"), (r"neige|verglas|intempéri|tempête|inondation", "WEATHER"),
                       (r"panne|incident technique|problème technique", "TECHNICAL_PROBLEM")):
            if re.search(pat, blob):
                cause = c
                break
        iid = d.get("internalId") or d.get("id") or hashlib.sha1(f"{title}|{text}".encode()).hexdigest()[:12]
        url = f"https://www.myastuce.fr/fr/transport-public-info?context=DisruptionDetail&disruptionId={iid}" \
            if d.get("internalId") else ""
        out.append({"id": f"cw-{iid}", "routes": routes, "stops": [],
                    "entities": [{"route": r, "stop": None} for r in routes],
                    "title": title, "text": text, "url": url,
                    "start": start, "end": end, "cause": cause, "effect": effect})
    return out


def cityway_sources(cfg: dict) -> dict[str, tuple[str, str]]:
    return {nid: (b["url"], b.get("routes_url", ""))
            for nid, b in cfg.get("cityway", {}).items() if b.get("url")}


def rss_sources(cfg: dict) -> dict[str, tuple[str, str]]:
    return {nid: (b["url"], b.get("routes_url", ""))
            for nid, b in cfg.get("rss", {}).items() if b.get("url")}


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


DATA_URL = "https://spacer3154.github.io/WestGo/data/"


def resolve_closed_stops(alerts: list[dict], nid: str, data_url: str) -> int:
    """Arrêts non desservis cités seulement dans le texte -> entités (route, stop) de l'alerte."""
    todo = [a for a in alerts if closed_stops.closes(a) and not any(e.get("stop") for e in a.get("entities") or [])]
    if not todo:
        return 0
    stops = json.loads(fetch(f"{data_url}{nid}/stops.json"))
    net = closed_stops.Network(stops, lambda: json.loads(fetch(f"{data_url}{nid}/timetable.json")))
    return closed_stops.resolve(todo, net)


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

    data_url = cfg.get("relay", {}).get("data_url", DATA_URL)
    extra = other_feeds(cfg)
    siris = siri_sources(cfg)
    scrapes = scrape_sources(cfg)
    # Un réseau peut avoir plusieurs sources (ex. twisto : SIRI officiel + scraping SSR) : on les
    # fusionne dans un seul fichier. La priorité ne sert qu'à choisir l'URL « source » affichée.
    jobs = [("rt", nid, url) for nid, url in feeds.items()]
    jobs += [("siri", nid, spec) for nid, spec in siris.items() if nid not in feeds]
    jobs += [("scrape", nid, spec) for nid, spec in scrapes.items()]
    jobs += [("rss", nid, spec) for nid, spec in rss_sources(cfg).items()]
    jobs += [("cityway", nid, spec) for nid, spec in cityway_sources(cfg).items()]
    PRIO = {"scrape": 3, "rss": 3, "cityway": 3, "rt": 2, "siri": 1}

    def work(job):
        kind, nid, spec = job
        try:
            if kind == "siri":
                url, ref = spec
                alerts = parse_siri_sx(fetch_siri_sx(url, ref))
                alerts = [a for a in alerts if not a["end"] or a["end"] >= now]
                return nid, kind, url, (alerts, []), None
            if kind == "cityway":
                url, routes_url = spec
                rmap = fetch_route_map(routes_url or f"{data_url}{nid}/routes.json")
                doc = json.loads(_get(url, USER_AGENT, "application/json"))
                items = doc.get("data") if isinstance(doc, dict) else doc
                if items:
                    print(f"{nid}: API Cityway, {len(items)} perturbation(s) ; champs : {sorted(items[0])[:40]}", file=sys.stderr)
                alerts = parse_cityway(doc, rmap)
                alerts = [a for a in alerts if not a["end"] or a["end"] >= now]
                return nid, kind, url, (alerts, []), None
            if kind == "rss":
                url, routes_url = spec
                rmap = fetch_route_map(routes_url or f"{data_url}{nid}/routes.json")
                raw = fetch_rss(url)
                alerts = parse_rss(raw, rmap)
                if not alerts and b"<item" not in raw and b"<entry" not in raw:
                    # pas un flux RSS (ex. coquille HTML d'une appli web) : on le signale dans les logs
                    print(f"{nid}: RSS sans <item> ({len(raw)} octets) : {raw[:300]!r}", file=sys.stderr)
                alerts = [a for a in alerts if not a["end"] or a["end"] >= now]
                return nid, kind, url, (alerts, []), None
            if kind == "scrape":
                url, routes_url = spec
                rmap = fetch_route_map(routes_url)
                alerts = parse_scrape(fetch(url).decode("utf-8", "replace"), rmap)
                alerts = [a for a in alerts if not a["end"] or a["end"] >= now]
                return nid, kind, url, (alerts, []), None
            url = spec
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
            return nid, kind, url, (alerts, temp_out), None
        except Exception as e:
            return nid, kind, spec if kind == "rt" else spec[0], None, str(e)[:200]

    agg: dict[str, dict] = {}
    with ThreadPoolExecutor(8) as pool:
        for nid, kind, url, res, err in pool.map(work, sorted(jobs, key=lambda j: j[1])):
            a = agg.setdefault(nid, {"ok": False, "alerts": [], "ids": set(),
                                     "temp": [], "tids": set(), "src": url, "score": (-1, -1), "errs": []})
            if err:
                a["errs"].append(f"{kind}: {err}")
                continue
            alerts, temp = res
            a["ok"] = True
            score = (PRIO.get(kind, 0), len(alerts))
            if score > a["score"]:
                a["score"], a["src"] = score, url
            for al in alerts:
                if al["id"] not in a["ids"]:
                    a["ids"].add(al["id"])
                    a["alerts"].append(al)
            for t in temp:
                if t["id"] not in a["tids"]:
                    a["tids"].add(t["id"])
                    a["temp"].append(t)

    index = {}
    for nid, a in agg.items():
        if not a["ok"]:
            err = "; ".join(a["errs"]) or "aucune source"
            print(f"{nid}: ÉCHEC {err}", file=sys.stderr)
            index[nid] = {"ok": False, "error": err[:200]}
            continue  # le fichier précédent (s'il existe) reste en place
        try:
            n_res = resolve_closed_stops(a["alerts"], nid, data_url)
        except Exception as e:  # données du réseau indisponibles : alertes publiées telles quelles
            n_res = 0
            print(f"{nid}: arrêts fermés non résolus ({str(e)[:120]})", file=sys.stderr)
        doc = {"generated_at": now, "source": a["src"], "alerts": a["alerts"]}
        if a["temp"]:
            doc["temporary_stops"] = a["temp"]
        (outdir / f"{nid}.json").write_text(
            json.dumps(doc, ensure_ascii=False, separators=(",", ":")), "utf-8")
        index[nid] = {"ok": True, "count": len(a["alerts"]), "temporary_stops": len(a["temp"])}
        print(f"{nid}: {len(a['alerts'])} alerte(s), {len(a['temp'])} arrêt(s) provisoire(s), "
              f"{n_res} alerte(s) avec arrêts fermés tirés du texte", file=sys.stderr)
    (outdir / "index.json").write_text(json.dumps({"generated_at": now, "networks": index},
                                                   ensure_ascii=False, separators=(",", ":")), "utf-8")
    return 0 if any(v["ok"] for v in index.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
