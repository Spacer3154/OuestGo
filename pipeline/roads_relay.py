#!/usr/bin/env python3
"""Relais « route » : trafic routier (Bison Futé) et zones de contrôle radar -> JSON statiques pour l'app.

Lancé toutes les ~10 minutes par .github/workflows/alerts-relay.yml (branche `realtime`). Écrit :

  <sortie>/roads/traffic.json   événements en cours sur le réseau routier national non concédé
  <sortie>/roads/radars.json    zones de contrôle (radars fixes, tronçons, feux rouges, passages à niveau,
                                itinéraires à radars déplaçables), avec le sens contrôlé quand il est connu
  <sortie>/roads/radars-cache.json   mémoire du relais entre deux passages (fiches radars, géocodage, OSM)

Sources (licence ouverte / ODbL) :
  - Bison Futé, DATEX II « Évènementiel DIR » (réseau routier national non concédé), toutes les 10 min ;
  - carte officielle des radars de la Sécurité routière (radars.securite-routiere.gouv.fr) : liste à jour
    des radars et des « itinéraires » (routes où tournent les radars déplaçables, autonomes ou de chantier),
    et fiche de chaque radar (route, sens « A vers B », vitesse contrôlée, longueur des tronçons) ;
  - data.gouv.fr « Liste des radars fixes en France » (ministère de l'Intérieur) : secours si la carte
    officielle ne répond pas, et radars qu'elle ne donnerait pas ;
  - OpenStreetMap (Overpass) : sens précis (relations type=enforcement from/device/to, tag direction)
    et extrémités des tronçons (relations enforcement=average_speed) ;
  - Géoplateforme IGN : géocodage des communes du sens « A vers B » de la fiche officielle.

Règle d'affichage (code de la route, art. R. 413-15 et décret 2012-3) : l'app ne montre jamais un radar,
seulement des zones de contrôle. radars.json donne pour chaque zone son point de référence et sa longueur,
l'app trace la zone le long de la route ; le radar est au milieu de la zone, sans être signalé.

Les fiches officielles (une requête par radar) et le géocodage sont lents : ils sont faits petit à petit,
dans un budget de temps par passage, et gardés dans radars-cache.json. radars.json est réécrit à chaque
passage avec ce qui est connu.

Usage : python pipeline/roads_relay.py SORTIE [--budget 150] [--traffic-fixture f.xml] [--no-radars]
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import csv
import io
import json
import math
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

USER_AGENT = "WestGo-roads-relay/1.0 (+https://github.com/spacer3154/westgo)"

BISON_FUTE_URL = "http://tipi.bison-fute.gouv.fr/bison-fute-ouvert/publicationsDIR/Evenementiel-DIR/grt/RRN/content.xml"
SR_LIST_URL = "https://radars.securite-routiere.gouv.fr/radars/all?_format=json"
SR_DETAIL_URL = "https://radars.securite-routiere.gouv.fr/radars/{id}?_format=json"
DATAGOUV_DATASET = "https://www.data.gouv.fr/api/1/datasets/liste-des-radars-fixes-en-france/"
OVERPASS_URLS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
GEOCODE_URL = "https://data.geopf.fr/geocodage/search"

LIST_TTL = 6 * 3600          # liste officielle relue toutes les 6 h
DETAIL_TTL = 7 * 86400       # fiche d'un radar relue chaque semaine
CSV_TTL = 24 * 3600
OSM_TTL = 24 * 3600
MATCH_OSM_M = 90             # un radar OSM à moins de 90 m d'un radar officiel est le même
OSM_ONLY_BBOX = (-7.5, 45.5, 1.5, 50.5)  # radars connus d'OSM seulement : zone de la carte de l'app (Grand Ouest)
GEOCODE_DEADLINE = [math.inf]  # heure limite du géocodage pour ce passage

# ---------------------------------------------------------------- outils

def http_get(url: str, data: bytes | None = None, timeout: int = 60, accept: str = "*/*") -> bytes:
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, "Accept": accept})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def haversine(lat1, lon1, lat2, lon2) -> float:
    r = math.radians
    x = math.sin(r(lat2 - lat1) / 2) ** 2 + math.cos(r(lat1)) * math.cos(r(lat2)) * math.sin(r(lon2 - lon1) / 2) ** 2
    return 12742000 * math.asin(math.sqrt(min(1.0, x)))


def bearing(lat1, lon1, lat2, lon2) -> float:
    r = math.radians
    y = math.sin(r(lon2 - lon1)) * math.cos(r(lat2))
    x = math.cos(r(lat1)) * math.sin(r(lat2)) - math.sin(r(lat1)) * math.cos(r(lat2)) * math.cos(r(lon2 - lon1))
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def fnum(v) -> float | None:
    try:
        f = float(str(v).strip().replace(",", ".").replace("+", ""))
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


def simplify(points: list[list[float]], tol_m: float = 25) -> list[list[float]]:
    """Douglas-Peucker sur des [lon, lat] (tolérance en mètres, projection locale)."""
    if len(points) < 3:
        return points
    lat0 = math.radians(points[0][1])
    kx, ky = 111320 * math.cos(lat0), 110540
    xy = [(p[0] * kx, p[1] * ky) for p in points]
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        best, idx = -1.0, -1
        for i in range(a + 1, b):
            px, py = xy[i]
            t = 0 if L2 == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L2))
            d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if d > best:
                best, idx = d, i
        if best > tol_m:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(points, keep) if k]


def now_ts() -> int:
    return int(time.time())


# ---------------------------------------------------------------- trafic (DATEX II)

XSI_TYPE = "{http://www.w3.org/2001/XMLSchema-instance}type"
SEVERITY = {"highest": 3, "high": 3, "medium": 2, "low": 1, "lowest": 1}


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _find_all(el, name):
    return [e for e in el.iter() if _local(e.tag) == name]


def _first_text(el, name):
    for e in el.iter():
        if _local(e.tag) == name and e.text and e.text.strip():
            return e.text.strip()
    return None


def _point(el):
    lat, lon = fnum(_first_text(el, "latitude")), fnum(_first_text(el, "longitude"))
    return (lat, lon) if lat is not None and lon is not None else None


def _parse_time(s):
    if not s:
        return None
    try:
        return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None


def classify_record(rtype: str, rec) -> tuple[str, int] | None:
    """(kind, severity) d'un situationRecord, None s'il ne concerne pas la conduite."""
    t = rtype.split(":")[-1]
    mgmt = (_first_text(rec, "roadOrCarriagewayOrLaneManagementType") or "").lower()
    if t == "Accident":
        return "accident", 3
    if t == "AbnormalTraffic":
        a = (_first_text(rec, "abnormalTrafficType") or "").lower()
        if a in ("stationarytraffic", "queuingtraffic"):
            return "bouchon", 3 if a == "stationarytraffic" else 2
        return "bouchon", 1
    if t == "RoadOrCarriagewayOrLaneManagement":
        if "closed" in mgmt or "closure" in mgmt:
            return "fermeture", 3
        return "travaux", 1
    if t in ("MaintenanceWorks", "ConstructionWorks", "Roadworks"):
        return "travaux", 1
    if t in ("VehicleObstruction", "GeneralObstruction", "AnimalPresenceObstruction", "InfrastructureDamageObstruction",
             "EnvironmentalObstruction", "Obstruction"):
        return "autre", 2
    if t in ("WeatherRelatedRoadConditions", "NonWeatherRelatedRoadConditions", "PoorEnvironmentConditions",
             "RoadConditions"):
        return "autre", 1
    if t in ("NetworkManagement", "GeneralNetworkManagement", "ReroutingManagement", "SpeedManagement",
             "WinterDrivingManagement"):
        return ("fermeture", 3) if "closed" in mgmt else ("autre", 1)
    if t in ("PublicEvent", "DisturbanceActivity", "AuthorityOperation", "Activity"):
        return "autre", 1
    return None


LABELS = {"accident": "Accident", "bouchon": "Bouchon", "travaux": "Travaux", "fermeture": "Route fermée", "autre": "Événement"}


def parse_datex(xml_bytes: bytes, now: int | None = None) -> list[dict]:
    """Événements en cours (ou commençant dans l'heure) d'une publication DATEX II v2 ou v3."""
    now = now or now_ts()
    root = ET.fromstring(xml_bytes)
    events: dict[str, dict] = {}
    for rec in _find_all(root, "situationRecord"):
        rtype = rec.get(XSI_TYPE) or ""
        cls = classify_record(rtype, rec)
        if not cls:
            continue
        kind, sev = cls
        status = (_first_text(rec, "validityStatus") or "active").lower()
        if status == "suspended":
            continue
        start = _parse_time(_first_text(rec, "overallStartTime"))
        end = _parse_time(_first_text(rec, "overallEndTime"))
        if end and end < now:
            continue
        if start and start > now + 3600:
            continue
        sev = max(sev, SEVERITY.get((_first_text(rec, "severity") or "").lower(), 0)) if kind != "travaux" else sev
        disp = next((e for e in rec.iter() if _local(e.tag) == "locationForDisplay"), None)
        p = _point(disp) if disp is not None else None
        frm = to = None
        for e in rec.iter():
            n = _local(e.tag)
            if n in ("from", "fromPoint") and frm is None:
                frm = _point(e)
            elif n in ("to", "toPoint") and to is None:
                to = _point(e)
        if p is None:
            p = frm or to or _point(rec)
        if p is None:
            continue
        comments = []
        for c in _find_all(rec, "generalPublicComment"):
            for v in _find_all(c, "value"):
                if v.text and v.text.strip() and v.text.strip() not in comments:
                    comments.append(v.text.strip())
        road = _first_text(rec, "roadNumber") or _first_text(rec, "roadName")
        label = LABELS[kind] + (f" sur {road}" if road else "")
        ev = {"id": rec.get("id") or f"{p[0]:.5f},{p[1]:.5f}", "kind": kind, "severity": sev,
              "lat": round(p[0], 5), "lon": round(p[1], 5), "label": label}
        if road:
            ev["road"] = road
        if comments:
            ev["text"] = " ".join(comments)[:400]
        if frm and to and haversine(*frm, *to) > 30:
            ev["line"] = [[round(frm[1], 5), round(frm[0], 5)], [round(to[1], 5), round(to[0], 5)]]
        if end:
            ev["until"] = end
        if start:
            ev["since"] = start
        prev = events.get(ev["id"])
        if not prev or ev["severity"] > prev["severity"]:
            events[ev["id"]] = ev
    return sorted(events.values(), key=lambda e: (-e["severity"], e["id"]))


def relay_traffic(out: Path, fixture: str | None) -> None:
    raw = Path(fixture).read_bytes() if fixture else http_get(BISON_FUTE_URL, timeout=90, accept="application/xml")
    events = parse_datex(raw)
    data = {"generated_at": now_ts(), "source": "Bison Futé (DATEX II, réseau routier national non concédé)",
            "events": events}
    (out / "roads").mkdir(parents=True, exist_ok=True)
    (out / "roads" / "traffic.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    print(f"trafic routier : {len(events)} événements")


# ---------------------------------------------------------------- radars : types et zones

# Type de radar -> nature de la zone signalée.
#   zone       radar de vitesse (fixe, discriminant, tourelle, urbain) : zone de contrôle centrée sur le radar
#   troncon    radar tronçon (vitesse moyenne) : de 700 m avant l'entrée à 700 m après la sortie
#   carrefour  feu rouge / passage à niveau : « carrefour contrôlé », alerte 250 m avant
#   itineraire route où sont placés des radars déplaçables (autonomes, de chantier) : toute la route
CSV_TYPES = {"ETF": "zone", "ETD": "zone", "ETT": "zone", "ETU": "zone", "ETM": "zone", "ETVM": "troncon",
             "ETFR": "carrefour", "ETPN": "carrefour"}


def kind_of(*names: str) -> tuple[str, str]:
    """(kind, sous-type) d'après les libellés officiels, codes CSV ou noms machine."""
    s = strip_accents(" ".join(n for n in names if n)).lower()
    for code, k in CSV_TYPES.items():
        if re.search(rf"\b{code.lower()}\b", s):
            return k, {"ETFR": "feu", "ETPN": "passage-niveau"}.get(code, code.lower())
    if "itin" in s:
        return "itineraire", "itineraire"
    if "niveau" in s:
        return "carrefour", "passage-niveau"
    if "feu" in s:
        return "carrefour", "feu"
    if "tron" in s or "moyenne" in s:
        return "troncon", "troncon"
    if "chantier" in s or "autonome" in s or "deplac" in s:
        return "itineraire", "chantier"
    if "discrimin" in s:
        return "zone", "discriminant"
    if "tourelle" in s:
        return "zone", "tourelle"
    if "urbain" in s:
        return "zone", "urbain"
    return "zone", "fixe"


def zone_length(speed: int | None, sub: str) -> int:
    """Longueur totale de la zone de contrôle d'un radar de vitesse (le radar est au milieu)."""
    if sub == "urbain" or (speed and speed <= 50):
        return 600
    if speed and speed <= 70:
        return 1200
    if speed and speed <= 90:
        return 2000
    if speed and speed <= 110:
        return 3000
    return 4000 if speed else 2000


DOUBLE_RE = re.compile(r"\b(double|deux|2)\s+sens\b|\bles deux\b|\bbidirectionnel", re.I)
VERS_RE = re.compile(r"^\s*(.+?)\s+vers\s+(.+?)\s*$", re.I)


def parse_direction(text: str | None) -> tuple[str | None, str | None, bool]:
    """« ST FERREOL D AUROURE vers ST ETIENNE » -> ("ST FERREOL D AUROURE", "ST ETIENNE", False)."""
    if not text or text.strip() in ("", "-"):
        return None, None, False
    if DOUBLE_RE.search(text):
        return None, None, True
    m = VERS_RE.match(text)
    if not m:
        return None, None, False
    return m.group(1).strip(), m.group(2).strip(), False


def clean_place(name: str) -> str:
    n = re.sub(r"\(.*?\)", " ", name)
    n = re.sub(r"\b(ST|STE)\b", lambda m: "Saint" if m.group(1) == "ST" else "Sainte", n, flags=re.I)
    n = re.sub(r"\b(SORTIE|ENTREE|CENTRE|BOURG|ZA|ZI|ECHANGEUR|BRETELLE|RN|RD|N|D|A)\s*\d*\b", " ", n, flags=re.I)
    return re.sub(r"\s+", " ", n).strip(" -,")


def geocode(name: str, near: tuple[float, float], cache: dict) -> tuple[float, float] | None:
    """Commune (ou lieu) la plus proche de `near` portant ce nom, d'après la Géoplateforme IGN (≤ 250 km)."""
    q = clean_place(name)
    if len(q) < 2:
        return None
    key = strip_accents(q).upper()
    if key in cache:
        cands = cache[key] if isinstance(cache[key], list) else []
    elif time.time() > GEOCODE_DEADLINE[0]:
        return None  # plus de temps pour ce passage : ce sera pour le suivant
    else:
        params = urllib.parse.urlencode({"q": q, "index": "address", "type": "municipality", "limit": 10})
        try:
            feats = json.loads(http_get(f"{GEOCODE_URL}?{params}", timeout=20)).get("features") or []
        except Exception:
            return None
        cands = [[round(f["geometry"]["coordinates"][1], 4), round(f["geometry"]["coordinates"][0], 4)]
                 for f in feats if f.get("geometry", {}).get("coordinates")]
        cache[key] = cands
    best = min(cands, key=lambda c: haversine(near[0], near[1], c[0], c[1]), default=None)
    if best and haversine(near[0], near[1], best[0], best[1]) < 250000:
        return best[0], best[1]
    return None


def direction_from_text(text: str | None, lat: float, lon: float, gcache: dict) -> tuple[int | None, bool, str]:
    """(cap du sens contrôlé en degrés, double sens ?, source) d'après le libellé officiel « A vers B »."""
    a, b, both = parse_direction(text)
    if both:
        return None, True, "officiel"
    if not b:
        return None, False, ""
    pb = geocode(b, (lat, lon), gcache)
    pa = geocode(a, (lat, lon), gcache) if a else None
    if pb and pa and haversine(*pa, *pb) > 500:
        return round(bearing(pa[0], pa[1], pb[0], pb[1])), False, "officiel+ign"
    if pb and haversine(lat, lon, *pb) > 1500:
        return round(bearing(lat, lon, pb[0], pb[1])), False, "officiel+ign"
    if pa and haversine(lat, lon, *pa) > 1500:
        return round(bearing(pa[0], pa[1], lat, lon)), False, "officiel+ign"
    return None, False, ""


CARDINAL = {"N": 0, "NNE": 22, "NE": 45, "ENE": 67, "E": 90, "ESE": 112, "SE": 135, "SSE": 157, "S": 180,
            "SSW": 202, "SW": 225, "WSW": 247, "W": 270, "WNW": 292, "NW": 315, "NNW": 337,
            "SSO": 202, "SO": 225, "OSO": 247, "O": 270, "ONO": 292, "NO": 315, "NNO": 337}


def osm_direction(tag: str | None) -> tuple[int | None, bool]:
    """Tag OSM direction=* -> (cap, double sens ?). forward/backward (relatifs à la voie) sont ignorés."""
    if not tag:
        return None, False
    t = tag.strip().upper()
    if t in ("BOTH", "ALL"):
        return None, True
    parts = re.split(r"[;,]", t)
    caps = []
    for p in parts:
        p = p.strip()
        if p in CARDINAL:
            caps.append(CARDINAL[p])
        else:
            v = fnum(p)
            if v is not None:
                caps.append(int(v) % 360)
    if len(caps) >= 2:
        d = abs(caps[0] - caps[1]) % 360
        return (None, True) if 135 <= d <= 225 else (caps[0], False)
    return (caps[0], False) if caps else (None, False)


# ---------------------------------------------------------------- radars : sources

def fetch_sr_list() -> list[dict]:
    items = json.loads(http_get(SR_LIST_URL, timeout=90, accept="application/json"))
    out = []
    for it in items:
        lat, lon = fnum(it.get("lat")), fnum(it.get("lng"))
        rid = str(it.get("id") or "").strip()
        if not rid or lat is None or lon is None:
            continue
        e = {"id": rid, "type": it.get("type") or "", "label": it.get("typeLabel") or "", "lat": lat, "lon": lon}
        geo = it.get("geoJson")
        if isinstance(geo, list) and geo:
            # liste de [lat, lng] (ou de listes de points pour une multi-ligne)
            flat = geo if isinstance(geo[0][0], (int, float)) else [p for part in geo for p in part]
            e["line"] = [[round(fnum(p[1]), 5), round(fnum(p[0]), 5)] for p in flat
                         if len(p) >= 2 and fnum(p[0]) is not None and fnum(p[1]) is not None]
        out.append(e)
    return out


def fetch_sr_detail(rid: str) -> dict:
    d = json.loads(http_get(SR_DETAIL_URL.format(id=urllib.parse.quote(rid)), timeout=30, accept="application/json"))
    types = d.get("radartype") or []
    rules = d.get("rulesmesured") or []
    names = []
    for t in types:
        names += [t.get("name") or "", t.get("macinename") or "", t.get("radarnamedetails") or ""]
        names += [c.get("value") or "" for c in (t.get("csvvalue") or []) if isinstance(c, dict)]
    speed = None
    for r in rules:
        m = re.search(r"vitesse[_ ]vl[_ ](\d+)", (r.get("macinename") or r.get("name") or ""), re.I)
        if m:
            speed = int(m.group(1))
    if speed is None:
        for r in rules:
            m = re.search(r"(\d{2,3})", r.get("name") or "")
            if m:
                speed = int(m.group(1))
                break
    geo = re.findall(r"-?\d+(?:\.\d+)?", d.get("radargeolocalisation") or "")
    return {
        "t": now_ts(),
        "dir": (d.get("radardirection") or "").strip(),
        "road": (d.get("radarroad") or "").strip(),
        "place": (d.get("radarplace") or "").strip(" -"),
        "names": [n for n in names if n],
        "speed": speed,
        "km": fnum(d.get("radartronconkm")),
        "pos": [fnum(geo[1]), fnum(geo[0])] if len(geo) >= 2 else None,
    }


def fetch_csv_radars() -> list[dict]:
    meta = json.loads(http_get(DATAGOUV_DATASET, timeout=60, accept="application/json"))
    res = [r for r in meta.get("resources") or [] if (r.get("format") or "").lower() == "csv"]
    res.sort(key=lambda r: r.get("last_modified") or "", reverse=True)
    if not res:
        return []
    data = http_get(res[0]["url"], timeout=90)
    try:
        raw = data.decode("utf-8-sig")
    except UnicodeDecodeError:  # fichier en Windows-1252 (« Num\xe9ro de radar »)
        raw = data.decode("cp1252", "replace")
    sep = ";" if raw.count(";") > raw.count(",") else ","
    out = []
    for row in csv.DictReader(io.StringIO(raw), delimiter=sep):
        r = {strip_accents(k or "").lower().strip(): (v or "").strip() for k, v in row.items()}
        get = lambda *keys: next((r[k] for k in r for key in keys if key in k and r[k]), "")  # noqa: E731
        lat, lon = fnum(get("latitude")), fnum(get("longitude"))
        rid = get("numero", "num", "id")
        if lat is None or lon is None or not rid:
            continue
        out.append({"id": rid, "code": get("type").upper(), "speed": int(fnum(get("vma", "vitesse")) or 0) or None,
                    "lat": lat, "lon": lon})
    return out


def fetch_osm() -> dict:
    # bbox de la France métropolitaine plutôt qu'une zone administrative (bien plus léger pour Overpass)
    bb = "41.3,-5.3,51.2,9.7"
    q = (f'[out:json][timeout:180][maxsize:536870912];'
         f'(node["highway"="speed_camera"]({bb});relation["type"="enforcement"]({bb}););'
         'out body qt;>;out skel qt;')
    last = None
    for url in OVERPASS_URLS:
        try:
            raw = http_get(url, data=urllib.parse.urlencode({"data": q}).encode(), timeout=240)
            try:
                els = json.loads(raw)["elements"]
            except ValueError:
                raise RuntimeError(f"{url} : réponse illisible : {raw[:300]!r}") from None
            break
        except Exception as e:  # noqa: BLE001
            last = e
            print(f"Overpass {url} : {e}", file=sys.stderr)
    else:
        raise RuntimeError(f"Overpass : {last}")
    nodes = {e["id"]: e for e in els if e["type"] == "node"}
    cams, rels = [], []
    for e in els:
        if e["type"] == "node" and (e.get("tags") or {}).get("highway") == "speed_camera":
            cap, both = osm_direction(e["tags"].get("direction") or e["tags"].get("camera:direction"))
            cams.append({"lat": e["lat"], "lon": e["lon"], "cap": cap, "both": both,
                         "speed": int(fnum(re.sub(r"\D", "", e["tags"].get("maxspeed", ""))) or 0) or None})
        elif e["type"] == "relation":
            t = e.get("tags") or {}
            roles = {}
            for m in e.get("members") or []:
                n = nodes.get(m["ref"]) if m["type"] == "node" else None
                if n and "lat" in n:
                    roles.setdefault(m["role"], []).append((n["lat"], n["lon"]))
            if not roles.get("device") and not roles.get("from"):
                continue
            rels.append({"enf": t.get("enforcement", ""), "maxspeed": t.get("maxspeed"),
                         "device": roles.get("device", []), "from": roles.get("from", []), "to": roles.get("to", [])})
    return {"t": now_ts(), "cams": cams, "rels": rels}


# ---------------------------------------------------------------- radars : assemblage

class Grid:
    """Index spatial grossier (cases de ~1 km) pour apparier les radars."""

    def __init__(self):
        self.cells: dict[tuple[int, int], list] = {}

    @staticmethod
    def key(lat, lon):
        return int(lat * 100), int(lon * 100)

    def add(self, lat, lon, obj):
        self.cells.setdefault(self.key(lat, lon), []).append((lat, lon, obj))

    def near(self, lat, lon, max_m):
        kx, ky = self.key(lat, lon)
        best, bd = None, max_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for la, lo, o in self.cells.get((kx + dx, ky + dy), []):
                    d = haversine(lat, lon, la, lo)
                    if d <= bd:
                        best, bd = o, d
        return best


def osm_index(osm: dict) -> tuple[Grid, Grid]:
    """(radars OSM avec sens, relations enforcement indexées par leur appareil)."""
    cams, rels = Grid(), Grid()
    for c in osm.get("cams") or []:
        cams.add(c["lat"], c["lon"], c)
    for r in osm.get("rels") or []:
        for p in r["device"] or r["from"]:
            rels.add(p[0], p[1], r)
    return cams, rels


def rel_direction(r: dict) -> int | None:
    """Sens contrôlé d'une relation enforcement : de `from` vers l'appareil (ou vers `to`)."""
    f, d, t = (r["from"] or [None])[0], (r["device"] or [None])[0], (r["to"] or [None])[-1]
    for a, b in ((f, d), (f, t), (d, t)):
        if a and b and haversine(*a, *b) > 15:
            return round(bearing(a[0], a[1], b[0], b[1]))
    return None


def build_zones(cache: dict) -> list[dict]:
    sr_list = cache.get("sr_list", {}).get("items") or []
    details = cache.get("details") or {}
    csv_items = cache.get("csv", {}).get("items") or []
    osm = cache.get("osm") or {}
    gcache = cache.setdefault("geocode", {})
    cams, rels = osm_index(osm)

    radars: dict[str, dict] = {}
    for c in csv_items:
        kind, sub = kind_of(c["code"])
        radars[c["id"]] = {"id": c["id"], "kind": kind, "sub": sub, "lat": c["lat"], "lon": c["lon"], "speed": c["speed"]}
    for it in sr_list:
        det = details.get(it["id"]) or {}
        kind, sub = kind_of(it["type"], it["label"], *(det.get("names") or []))
        r = radars.setdefault(it["id"], {"id": it["id"]})
        r.update({"kind": kind, "sub": sub, "lat": it["lat"], "lon": it["lon"]})
        if it.get("line"):
            r["line"] = it["line"]
    for rid, det in details.items():
        r = radars.get(rid)
        if not r:
            continue
        if det.get("speed"):
            r["speed"] = det["speed"]
        if det.get("road"):
            r["road"] = det["road"]
        if det.get("km"):
            r["km"] = det["km"]
        if det.get("dir"):
            r["dirtext"] = det["dir"]

    zones = []
    for r in radars.values():
        lat, lon, kind = r.get("lat"), r.get("lon"), r.get("kind")
        if lat is None or lon is None or not kind:
            continue
        z = {"id": r["id"], "kind": kind, "sub": r["sub"]}
        if r.get("road"):
            z["road"] = r["road"]
        if r.get("speed"):
            z["speed"] = r["speed"]
        if kind == "itineraire" and len(r.get("line") or []) < 2:
            kind = z["kind"] = "zone"  # radar de chantier ou autonome donné par un point
        if kind == "itineraire":
            line = r["line"]
            z["line"] = simplify(line, 20)
            zones.append(z)
            continue

        # Sens contrôlé, par ordre de confiance : relation OSM, tag OSM, fiche officielle géocodée.
        cap, both, src = None, False, ""
        rel = rels.near(lat, lon, MATCH_OSM_M)
        if rel:
            cap = rel_direction(rel)
            src = "osm" if cap is not None else ""
        cam = cams.near(lat, lon, MATCH_OSM_M)
        if cap is None and cam:
            cap, both = cam["cap"], cam["both"]
            src = "osm" if cap is not None or both else ""
        if cap is None and not both:
            cap, both, src = direction_from_text(r.get("dirtext"), lat, lon, gcache)
        if cap is not None:
            z["cap"] = cap
        z["sens"] = "double" if both else ("1" if cap is not None else "inconnu")
        if src:
            z["sens_src"] = src
        if r.get("dirtext") and r["dirtext"] != "-":
            z["dir"] = r["dirtext"].title()

        z["p"] = [round(lon, 5), round(lat, 5)]
        if kind == "troncon":
            # extrémités du tronçon : relation OSM average_speed, sinon longueur officielle
            end = None
            if rel and rel["enf"] in ("average_speed", "mindistance", "maxspeed") and rel["to"]:
                start = rel["from"][0] if rel["from"] else (lat, lon)
                end = rel["to"][-1]
                if haversine(lat, lon, *start) < 3000:
                    z["p"] = [round(start[1], 5), round(start[0], 5)]
            if end:
                z["p2"] = [round(end[1], 5), round(end[0], 5)]
            km = r.get("km")
            z["len"] = int((km or 0) * 1000) or None
            if not z["len"]:
                z.pop("len")
            z["margin"] = 700
        elif kind == "carrefour":
            z["before"] = 250
            z["after"] = 50
        else:
            z["len"] = zone_length(r.get("speed") or (cam or {}).get("speed"), r["sub"])
        zones.append(z)

    # Radars OSM absents des listes officielles (récents ou oubliés) : zones « à confirmer ».
    known = Grid()
    for r in radars.values():
        if r.get("lat") is not None:
            known.add(r["lat"], r["lon"], True)
    w, so, e, n = OSM_ONLY_BBOX
    for c in osm.get("cams") or []:
        if not (w <= c["lon"] <= e and so <= c["lat"] <= n):
            continue  # la requête OSM déborde sur les pays voisins
        if not known.near(c["lat"], c["lon"], 250):
            z = {"id": f"osm-{c['lat']:.5f},{c['lon']:.5f}", "kind": "zone", "sub": "osm",
                 "p": [round(c["lon"], 5), round(c["lat"], 5)], "len": zone_length(c["speed"], "fixe"),
                 "sens": "double" if c["both"] else ("1" if c["cap"] is not None else "inconnu"), "sens_src": "osm"}
            if c["speed"]:
                z["speed"] = c["speed"]
            if c["cap"] is not None:
                z["cap"] = c["cap"]
            zones.append(z)
    zones.sort(key=lambda z: z["id"])
    return zones


RUN_START = time.time()


def refresh_sources(cache: dict, budget_s: float) -> None:
    t0, now = time.time(), now_ts()

    if now - cache.get("sr_list", {}).get("t", 0) > LIST_TTL or not cache.get("sr_list", {}).get("items"):
        try:
            cache["sr_list"] = {"t": now, "items": fetch_sr_list()}
            print(f"carte officielle : {len(cache['sr_list']['items'])} radars et itinéraires")
        except Exception as e:  # noqa: BLE001
            print(f"carte officielle indisponible : {e}", file=sys.stderr)
    if now - cache.get("csv", {}).get("t", 0) > CSV_TTL or (not cache.get("csv", {}).get("items")
                                                            and now - cache.get("csv", {}).get("t", 0) > 3600):
        try:
            cache["csv"] = {"t": now, "items": fetch_csv_radars()}
            print(f"data.gouv : {len(cache['csv']['items'])} radars fixes")
        except Exception as e:  # noqa: BLE001
            print(f"data.gouv indisponible : {e}", file=sys.stderr)
    if now - (cache.get("osm") or {}).get("t", 0) > OSM_TTL:
        try:
            cache["osm"] = fetch_osm()
            print(f"OpenStreetMap : {len(cache['osm']['cams'])} radars, {len(cache['osm']['rels'])} relations")
        except Exception as e:  # noqa: BLE001
            print(f"OpenStreetMap indisponible : {e}", file=sys.stderr)

    # Fiches officielles, petit à petit (les manquantes d'abord, puis les plus anciennes).
    details = cache.setdefault("details", {})
    ids = [it["id"] for it in (cache.get("sr_list", {}).get("items") or []) if it["type"] != "itineraire"]
    ids += [c["id"] for c in (cache.get("csv", {}).get("items") or [])]
    seen, todo = set(), []
    for rid in ids:
        if rid in seen:
            continue
        seen.add(rid)
        det = details.get(rid) or {}
        age = now - det.get("t", 0)
        if age > DETAIL_TTL or ("names" not in det and age > 7200):  # jamais lue : réessai toutes les 2 h
            todo.append((-age, rid))
    todo.sort()
    done = failed = 0
    errors: dict[str, int] = {}
    deadline = max(t0 + budget_s, time.time() + 20)  # au moins quelques fiches, même après un long téléchargement OSM
    with cf.ThreadPoolExecutor(max_workers=3) as pool:
        for i in range(0, len(todo), 12):
            if time.time() > deadline:
                break
            batch = [rid for _, rid in todo[i:i + 12]]
            for rid, fut in [(rid, pool.submit(fetch_sr_detail, rid)) for rid in batch]:
                try:
                    details[rid] = fut.result()
                    done += 1
                except Exception as e:  # noqa: BLE001
                    # réessai dans 2 h (le site limite parfois le nombre de requêtes)
                    details[rid] = {**(details.get(rid) or {}), "t": now - DETAIL_TTL + 7200}
                    failed += 1
                    msg = f"{type(e).__name__}: {getattr(e, 'code', '') or e}"[:120]
                    errors[msg] = errors.get(msg, 0) + 1
            time.sleep(0.3)
    for msg, n in sorted(errors.items(), key=lambda x: -x[1])[:5]:
        print(f"  fiche radar en échec ×{n} : {msg}", file=sys.stderr)
    print(f"fiches radars : {done} lues, {failed} en échec, {max(0, len(todo) - done - failed)} restantes")


def relay_radars(out: Path, budget_s: float) -> None:
    roads = out / "roads"
    roads.mkdir(parents=True, exist_ok=True)
    cache_path = roads / "radars-cache.json"
    try:
        cache = json.loads(cache_path.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        cache = {}
    refresh_sources(cache, budget_s)
    t_geo = time.time()
    GEOCODE_DEADLINE[0] = t_geo + max(15, min(budget_s / 2, RUN_START + budget_s + 60 - t_geo))
    zones = build_zones(cache)
    print(f"zones de contrôle : {len(zones)} (géocodage {time.time() - t_geo:.0f} s)")
    cache_path.write_text(json.dumps(cache, ensure_ascii=False, separators=(",", ":")), "utf-8")
    if not zones:
        return  # rien de neuf : on garde le fichier précédent
    stats = {}
    for z in zones:
        stats[z["kind"]] = stats.get(z["kind"], 0) + 1
    data = {"generated_at": now_ts(), "format_version": 1,
            "sources": ["Sécurité routière (carte des radars)", "data.gouv.fr (ministère de l'Intérieur)",
                        "© contributeurs OpenStreetMap (ODbL)", "Géoplateforme IGN"],
            "counts": stats, "zones": zones}
    (roads / "radars.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--budget", type=float, default=150, help="secondes pour lire les fiches radars")
    ap.add_argument("--traffic-fixture", help="DATEX II déjà téléchargé (tests)")
    ap.add_argument("--no-radars", action="store_true")
    ap.add_argument("--no-traffic", action="store_true")
    args = ap.parse_args()
    out = Path(args.out)
    ok = True
    if not args.no_traffic:
        try:
            relay_traffic(out, args.traffic_fixture)
        except Exception as e:  # noqa: BLE001
            print(f"trafic routier indisponible : {e}", file=sys.stderr)
            ok = False
    if not args.no_radars:
        try:
            relay_radars(out, args.budget)
        except Exception as e:  # noqa: BLE001
            print(f"radars : {e}", file=sys.stderr)
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
