#!/usr/bin/env python3
"""WestGo : conversion nocturne GTFS -> JSON légers pour la PWA statique.

Usage :
    python pipeline/build.py                       # tous les réseaux de sources.toml
    python pipeline/build.py --only bibus          # un seul réseau
    python pipeline/build.py --gtfs bibus=/tmp/bibus.zip   # fichier local au lieu de l'URL

Aucune dépendance hors bibliothèque standard (Python >= 3.11).
Le format de sortie est décrit dans docs/data/FORMAT.md.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import os
import math
import re
import shutil
import sys
import tempfile
import tomllib
import traceback
import unicodedata
import urllib.request
import zipfile
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from timetable import write_timetable  # noqa: E402
import realtime  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = ROOT / "pipeline" / "sources.toml"
DEFAULT_OUT = ROOT / "docs" / "data"
FORMAT_VERSION = 1
REPO = os.environ.get("GITHUB_REPOSITORY", "Spacer3154/WestGo")
USER_AGENT = "WestGo-gtfs-pipeline/1.0"

csv.field_size_limit(10_000_000)


# --------------------------------------------------------------------------- utils

def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")


def haversine_m(lat1, lon1, lat2, lon2) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def parse_minutes(t: str) -> int | None:
    """'25:07:30' -> 1507 (minutes depuis minuit du jour de service, peut dépasser 1440)."""
    t = (t or "").strip()
    if not t:
        return None
    parts = t.split(":")
    try:
        h, m = int(parts[0]), int(parts[1])
    except (ValueError, IndexError):
        return None
    return h * 60 + m


def safe_id(raw: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_-]", "_", raw.strip())
    return s or "_"


def norm_name(name: str) -> str:
    return " ".join(name.casefold().split())


def natural_key(s: str):
    return [int(p) if p.isdigit() else p.casefold() for p in re.split(r"(\d+)", s or "")]


def norm_color(c: str | None, default: str) -> str:
    c = (c or "").strip().lstrip("#")
    if re.fullmatch(r"[0-9A-Fa-f]{6}", c):
        return "#" + c.upper()
    return default


# --------------------------------------------------------------------------- GTFS reading

class Gtfs:
    def __init__(self, zip_path: Path):
        self.zf = zipfile.ZipFile(zip_path)
        # certains producteurs placent les fichiers dans un sous-dossier
        self.names = {}
        for n in self.zf.namelist():
            base = n.rsplit("/", 1)[-1]
            if base.endswith(".txt") and base not in self.names:
                self.names[base] = n

    def has(self, name: str) -> bool:
        return name in self.names

    def rows(self, name: str):
        if name not in self.names:
            return
        with self.zf.open(self.names[name]) as raw:
            text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
            for row in csv.DictReader(text):
                yield {k.strip(): (v or "").strip() for k, v in row.items() if k}


def download(url: str, dest: Path) -> None:
    log(f"  téléchargement {url}")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=300) as resp, open(dest, "wb") as f:
        shutil.copyfileobj(resp, f)
    log(f"  {dest.stat().st_size / 1e6:.1f} Mo")


def color_key(short_name: str) -> str:
    """Clé de rapprochement d'une ligne entre deux GTFS : « 09 » et « 9 » désignent la même."""
    k = "".join((short_name or "").casefold().split())
    return k.lstrip("0") or k if k.isdigit() else k


def donor_colors(g: Gtfs, agencies: list[str]) -> dict[str, tuple[str, str]]:
    """Couleurs des lignes d'un autre GTFS (ex. l'agrégat Atoumod), pour un réseau dont le GTFS
    n'en publie pas. Ne lit que agency.txt et routes.txt."""
    # mot entier : « lia » ne doit pas prendre « Liaison… »
    wanted = [re.compile(rf"(?<!\w){re.escape(w.casefold())}(?!\w)") for w in agencies]
    names = {r.get("agency_id", ""): r.get("agency_name", "") for r in g.rows("agency.txt")}
    keep = {aid for aid, n in names.items() if any(w.search(n.casefold()) for w in wanted)}
    out: dict[str, tuple[str, str]] = {}
    for r in g.rows("routes.txt"):
        if r.get("agency_id", "") not in keep:
            continue
        color = norm_color(r.get("route_color"), "")
        if not color:
            continue
        out.setdefault(color_key(r.get("route_short_name", "")),
                       (color, norm_color(r.get("route_text_color"), "#FFFFFF")))
    return out


# --------------------------------------------------------------------------- calendar

def active_dates(g: Gtfs, service_ids: set[str], start: date, days: int) -> dict[str, set[str]]:
    """Retourne {date ISO: {service_id actifs}} sur la fenêtre [start, start+days)."""
    end = start + timedelta(days=days)
    weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    active: dict[date, set[str]] = defaultdict(set)

    def d8(s: str) -> date:
        return date(int(s[:4]), int(s[4:6]), int(s[6:8]))

    for row in g.rows("calendar.txt"):
        sid = row.get("service_id", "")
        if sid not in service_ids:
            continue
        try:
            s, e = max(d8(row["start_date"]), start), min(d8(row["end_date"]), end - timedelta(days=1))
        except (KeyError, ValueError):
            continue
        flags = [row.get(w) == "1" for w in weekdays]
        d = s
        while d <= e:
            if flags[d.weekday()]:
                active[d].add(sid)
            d += timedelta(days=1)

    for row in g.rows("calendar_dates.txt"):
        sid = row.get("service_id", "")
        if sid not in service_ids:
            continue
        try:
            d = d8(row["date"])
        except (KeyError, ValueError):
            continue
        if not (start <= d < end):
            continue
        if row.get("exception_type") == "1":
            active[d].add(sid)
        elif row.get("exception_type") == "2":
            active[d].discard(sid)

    return {d.isoformat(): sids for d, sids in sorted(active.items()) if sids}


def feed_dates(g: Gtfs) -> tuple[str | None, str | None]:
    def iso(s: str | None):
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if s and len(s) == 8 else None

    for row in g.rows("feed_info.txt"):
        return iso(row.get("feed_start_date")), iso(row.get("feed_end_date"))
    return None, None


# --------------------------------------------------------------------------- stops grouping

def group_stops(stops: dict[str, dict], used: set[str], radius_m: float) -> dict[str, str]:
    """Associe chaque stop_id utilisé à un identifiant d'arrêt regroupé.

    - si l'arrêt a une parent_station connue : on prend la station parente ;
    - sinon on fusionne les quais de même nom distants de moins de radius_m.
    """
    mapping: dict[str, str] = {}
    loose: list[str] = []
    for sid in sorted(used):
        st = stops.get(sid)
        if st is None:
            continue
        parent = st.get("parent_station")
        if parent and parent in stops:
            mapping[sid] = parent
        else:
            loose.append(sid)

    used_gids: set[str] = set()
    by_name: dict[str, list[str]] = defaultdict(list)
    for sid in loose:
        by_name[norm_name(stops[sid]["stop_name"])].append(sid)

    for _, members in sorted(by_name.items()):
        members.sort()
        parent = list(range(len(members)))

        def find(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        for i in range(len(members)):
            a = stops[members[i]]
            for j in range(i + 1, len(members)):
                b = stops[members[j]]
                if haversine_m(a["lat"], a["lon"], b["lat"], b["lon"]) <= radius_m:
                    parent[find(i)] = find(j)

        clusters: dict[int, list[str]] = defaultdict(list)
        for i, sid in enumerate(members):
            clusters[find(i)].append(sid)
        for ids in sorted(clusters.values()):
            # quais du type XXX_1, XXX_2 -> arrêt "XXX" ; '~' marque un groupe synthétique
            m = [re.fullmatch(r"(.+)_\d{1,2}", i) for i in ids]
            prefixes = {x.group(1) for x in m if x}
            if all(m) and len(prefixes) == 1 and "~" + next(iter(prefixes)) not in used_gids:
                gid = "~" + next(iter(prefixes))
            else:
                gid = "~" + min(ids)
            used_gids.add(gid)
            for sid in ids:
                mapping[sid] = gid
    return mapping


# --------------------------------------------------------------------------- network build

FLEET_DIR = ROOT / "pipeline" / "fleet"


def load_fleet(nid: str) -> dict[str, dict]:
    """Parc d'un réseau : pipeline/fleet/<id>.toml -> {numéro de parc: {model, length, doors, …}}.

    [[series]] couvre une plage de numéros (from/to, préfixe facultatif) ;
    [vehicles."123"] décrit un véhicule précis et l'emporte sur les séries.
    """
    path = FLEET_DIR / f"{nid}.toml"
    if not path.exists():
        return {}
    cfg = tomllib.loads(path.read_text("utf-8"))
    out: dict[str, dict] = {}
    keys = ("model", "length", "doors", "energy", "type", "year", "notes")
    for serie in cfg.get("series", []):
        info = {k: serie[k] for k in keys if k in serie}
        prefix, width = serie.get("prefix", ""), int(serie.get("width", 0))
        for n in range(int(serie["from"]), int(serie["to"]) + 1):
            out[f"{prefix}{str(n).zfill(width)}"] = dict(info)
    for num, v in cfg.get("vehicles", {}).items():
        out[str(num)] = {**out.get(str(num), {}), **{k: v[k] for k in keys if k in v}}
    return out


class SourceData:
    """Contenu d'un GTFS chargé une seule fois, partagé par tous les réseaux qui en sont issus."""

    def __init__(self, g: Gtfs, bbox: list[float] | None = None):
        self.g = g
        self.agencies = {r.get("agency_id", ""): r.get("agency_name", "") for r in g.rows("agency.txt")}
        self.routes = {r["route_id"]: r for r in g.rows("routes.txt")}
        self.trips = {}
        for t in g.rows("trips.txt"):
            self.trips[t["trip_id"]] = (t.get("route_id", ""), t.get("service_id", ""), t.get("trip_headsign", ""))

        self.stops = {}
        for s in g.rows("stops.txt"):
            try:
                lat, lon = float(s["stop_lat"]), float(s["stop_lon"])
            except (KeyError, ValueError):
                lat = lon = None
            self.stops[s["stop_id"]] = {
                "stop_name": s.get("stop_name", ""),
                "lat": lat,
                "lon": lon,
                "parent_station": s.get("parent_station", ""),
            }
        # arrêts exploitables (coordonnées connues, dans la zone si bbox)
        self.in_area = set()
        for sid, st in self.stops.items():
            if st["lat"] is None:
                continue
            if bbox and not (bbox[0] <= st["lon"] <= bbox[2] and bbox[1] <= st["lat"] <= bbox[3]):
                continue
            self.in_area.add(sid)

        intern = sys.intern
        self.per_trip: dict[str, list[tuple]] = defaultdict(list)
        for st in g.rows("stop_times.txt"):
            tid = st.get("trip_id")
            if tid not in self.trips:
                continue
            try:
                seq = int(st.get("stop_sequence") or 0)
            except ValueError:
                seq = 0
            dep = parse_minutes(st.get("departure_time") or st.get("arrival_time"))
            self.per_trip[tid].append((seq, intern(st["stop_id"]), dep, st.get("pickup_type", ""),
                                       intern(st.get("stop_headsign", ""))))
        for rows in self.per_trip.values():
            rows.sort(key=lambda x: x[0])
        if bbox:  # on oublie les courses entièrement hors zone
            self.per_trip = defaultdict(list, {t: r for t, r in self.per_trip.items()
                                               if any(x[1] in self.in_area for x in r)})


def build_network(net: dict, src: SourceData, settings: dict, out_dir: Path, source_url: str) -> dict:
    g = src.g
    tz = ZoneInfo(settings.get("timezone", "Europe/Paris"))
    radius = float(settings.get("merge_radius_m", 400))
    days = int(settings.get("calendar_days", 60))

    # --- agences
    agencies = src.agencies
    wanted = [w.casefold() for w in net.get("agencies", [])]
    if net.get("agency_ids"):
        keep_agencies = set(net["agency_ids"])
    elif wanted:
        keep_agencies = {aid for aid, name in agencies.items() if any(w in name.casefold() for w in wanted)}
        if not keep_agencies:
            raise RuntimeError(f"aucune agence ne correspond à {net['agencies']} (agences : {sorted(agencies.values())})")
    else:
        keep_agencies = None

    # --- lignes
    routes = {}
    for rid, r in src.routes.items():
        aid = r.get("agency_id", "")
        if keep_agencies is not None and aid not in keep_agencies and not (aid == "" and len(agencies) == 1):
            continue
        routes[rid] = r
    if not routes:
        raise RuntimeError("aucune ligne retenue")

    # --- courses et horaires
    trips = {tid: t for tid, t in src.trips.items() if t[0] in routes}
    per_trip = {tid: rows for tid, rows in src.per_trip.items() if tid in trips}

    # --- arrêts
    stops = src.stops
    used = {sid for rows in per_trip.values() for _, sid, *_ in rows} & src.in_area
    gmap = group_stops(stops, used, radius)

    # identifiants publiés : sûrs pour un nom de fichier et uniques
    published: dict[str, str] = {}
    taken: set[str] = set()
    for gid in sorted(set(gmap.values())):
        base = safe_id(gid.lstrip("~"))
        cand, n = base, 2
        while cand in taken:
            cand, n = f"{base}-{n}", n + 1
        taken.add(cand)
        published[gid] = cand

    # calendrier : seuls les services qui roulent dans la fenêtre publiée sont gardés
    # (les données sont reconstruites chaque nuit)
    candidates = {trips[t][1] for t, rows in per_trip.items() if any(x[1] in gmap for x in rows)}
    today = datetime.now(tz).date()
    cal = active_dates(g, candidates, today, days)
    running = set().union(*cal.values()) if cal else set()

    headsigns: dict[str, dict[str, int]] = defaultdict(dict)
    deps: dict[str, dict[tuple, set[str]]] = defaultdict(lambda: defaultdict(set))
    stop_routes: dict[str, set[str]] = defaultdict(set)
    members: dict[str, set[str]] = defaultdict(set)

    for tid, rows in per_trip.items():
        route_id, service_id, trip_hs = trips[tid]
        if service_id not in running:
            continue
        last = len(rows) - 1
        for i, (seq, sid, dep, pickup, stop_hs) in enumerate(rows):
            if sid not in gmap:
                continue
            gid = published[gmap[sid]]
            members[gid].add(sid)
            stop_routes[gid].add(route_id)
            if i == last or pickup == "1" or dep is None:
                continue  # terminus ou montée interdite : pas un départ
            terminus = stops[rows[-1][1]]["stop_name"] if rows[-1][1] in stops else ""
            if stop_hs.isdigit():  # certains producteurs y mettent un code numérique
                stop_hs = ""
            hs = stop_hs or trip_hs or terminus
            table = headsigns[gid]
            if hs not in table:
                table[hs] = len(table)
            deps[gid][(dep, route_id, table[hs])].add(service_id)

    if not deps:
        raise RuntimeError(f"aucun départ dans les {days} prochains jours (GTFS expiré ?)")

    # --- écriture dans un dossier temporaire puis bascule atomique
    tmp = out_dir.parent / f".tmp-{net['id']}"
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)

    # routes.json
    def route_sort(r):
        try:
            order = int(r.get("route_sort_order") or 1_000_000)
        except ValueError:
            order = 1_000_000
        return (order, natural_key(r.get("route_short_name") or r.get("route_long_name", "")))

    used_routes = {rid for rs in stop_routes.values() for rid in rs}
    borrowed = net.get("_colors") or {}  # couleurs prises dans un autre GTFS (colors_from)
    routes_out = []
    for r in sorted((routes[rid] for rid in used_routes), key=route_sort):
        try:
            rtype = int(r.get("route_type") or 3)
        except ValueError:
            rtype = 3
        color = norm_color(r.get("route_color"), "")
        text_color = norm_color(r.get("route_text_color"), "#FFFFFF")
        if not color and color_key(r.get("route_short_name", "")) in borrowed:
            color, text_color = borrowed[color_key(r.get("route_short_name", ""))]
        routes_out.append({
            "id": r["route_id"],
            "short_name": r.get("route_short_name", ""),
            "long_name": r.get("route_long_name", ""),
            "type": rtype,
            "color": color or "#808080",
            "text_color": text_color,
        })
    write_json(tmp / "routes.json", routes_out)

    # stops.json
    stops_out = []
    lats, lons = [], []
    for gkey, pid in sorted(published.items(), key=lambda kv: kv[1]):
        mids = sorted(members.get(pid, ()))
        if not mids:
            continue
        if not gkey.startswith("~") and stops.get(gkey, {}).get("lat") is not None:
            src = stops[gkey]
            lat, lon, name = src["lat"], src["lon"], src["stop_name"]
        else:
            lat = sum(stops[m]["lat"] for m in mids) / len(mids)
            lon = sum(stops[m]["lon"] for m in mids) / len(mids)
            name = stops[mids[0]]["stop_name"]
        lats.append(lat)
        lons.append(lon)
        stops_out.append({
            "id": pid,
            "name": name,
            "lat": round(lat, 5),
            "lon": round(lon, 5),
            "routes": sorted(stop_routes[pid], key=natural_key),
            "stop_ids": mids,
        })
    write_json(tmp / "stops.json", stops_out)

    # Un même départ (heure, ligne, direction) existe souvent sous plusieurs service_id
    # (semaine, vacances, variantes…). On le publie une seule fois avec un « service combiné »
    # = ensemble de service_id, actif un jour donné si l'un de ses membres l'est.
    combos: dict[frozenset, int] = {}
    for table in deps.values():
        for sids in table.values():
            combos.setdefault(frozenset(sids), 0)
    combo_list = sorted(combos, key=lambda c: sorted(c))
    combos = {c: i for i, c in enumerate(combo_list)}
    dates_out = {}
    for d, active in cal.items():
        idx = [i for i, c in enumerate(combo_list) if not c.isdisjoint(active)]
        if idx:
            dates_out[d] = idx
    write_json(tmp / "calendar.json", {
        "services": ["|".join(sorted(c)) for c in combo_list],
        "dates": dates_out,
    })

    # departures/<stop_id>.json
    ddir = tmp / "departures"
    ddir.mkdir()
    n_deps = 0
    for pid, table in deps.items():
        hs_list = [h for h, _ in sorted(headsigns[pid].items(), key=lambda kv: kv[1])]
        rows = [(m, r, h, combos[frozenset(sids)]) for (m, r, h), sids in table.items()]
        rows_sorted = sorted(rows, key=lambda x: (x[0], natural_key(x[1]), x[2], x[3]))
        n_deps += len(rows_sorted)
        write_json(ddir / f"{pid}.json", {
            "stop_id": pid,
            "headsigns": hs_list,
            "d": [list(r) for r in rows_sorted],
        })

    # timetable.json (+ shapes.json) : courses pour le calcul d'itinéraire et les fiches ligne
    tt = write_timetable(tmp, g, per_trip, trips, gmap, published, [s["id"] for s in stops_out], cal, stops,
                         [(s["lat"], s["lon"]) for s in stops_out])

    # fleet.json : parc de véhicules saisi à la main (pipeline/fleet/<id>.toml), facultatif
    fleet = load_fleet(net["id"])
    if fleet:
        write_json(tmp / "fleet.json", {"vehicles": fleet})

    final = out_dir
    if final.exists():
        shutil.rmtree(final)
    tmp.rename(final)

    fs, fe = feed_dates(g)
    if not fs or not fe:
        all_days = sorted(cal)
        fs = fs or (all_days[0] if all_days else None)
        fe = fe or (all_days[-1] if all_days else None)

    nid = net["id"]
    entry = {
        "id": nid,
        "name": net.get("name", nid),
        "city": net.get("city", ""),
        "region": net.get("region", ""),
        "center": [round((min(lons) + max(lons)) / 2, 5), round((min(lats) + max(lats)) / 2, 5)],
        "bbox": [round(min(lons), 5), round(min(lats), 5), round(max(lons), 5), round(max(lats), 5)],
        "files": {
            "stops": f"{nid}/stops.json",
            "routes": f"{nid}/routes.json",
            "calendar": f"{nid}/calendar.json",
            "departures": f"{nid}/departures/",
            **({"fleet": f"{nid}/fleet.json"} if fleet else {}),
            "timetable": f"{nid}/timetable.json",
            **({"shapes": f"{nid}/shapes.json"} if tt["shapes"] else {}),
        },
        "feed_start": fs,
        "feed_end": fe,
        "source": source_url,
        "updated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "counts": {"routes": len(routes_out), "stops": len(stops_out), "departures": n_deps},
    }
    log(f"  {nid}: {len(routes_out)} lignes, {len(stops_out)} arrêts, {n_deps} départs")
    # identifiants GTFS d'origine, pour vérifier les flux temps réel (retirés avant publication)
    entry["_ids"] = (set(routes), set(trips), set(gmap) | {k for k in published if not k.startswith("~")})
    return entry


# --------------------------------------------------------------------------- sources & agrégats

API_DATASETS = "https://transport.data.gouv.fr/api/datasets"
_catalog = None


def resolve_url(src: dict) -> str:
    """URL du GTFS : via l'API transport.data.gouv.fr si `dataset` est donné, sinon `url`."""
    global _catalog
    slug = src.get("dataset")
    if slug:
        try:
            if _catalog is None:
                req = urllib.request.Request(API_DATASETS, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=300) as r:
                    _catalog = {d.get("slug"): d for d in json.loads(r.read())}
            d = _catalog.get(slug)
            if d:
                gtfs = [r for r in d.get("resources", []) if (r.get("format") or "").lower() == "gtfs"
                        and (r.get("original_url") or r.get("url"))]
                # on évite les GTFS-Flex (transport à la demande) quand un GTFS classique existe
                gtfs.sort(key=lambda r: "flex" in ((r.get("title") or "") + (r.get("original_url") or "")).lower())
                if src.get("resource_match"):  # ex. "EN_COURS" pour éviter la version « à venir »
                    m = src["resource_match"].lower()
                    gtfs.sort(key=lambda r: m not in ((r.get("title") or "") + (r.get("original_url") or "") + (r.get("url") or "")).lower())
                if gtfs:
                    return gtfs[0].get("original_url") or gtfs[0].get("url")
            log(f"  pas de GTFS pour le jeu {slug} dans l'API")
        except Exception as e:  # API indisponible : on retombe sur l'URL fixe
            log(f"  API transport.data.gouv.fr indisponible ({e})")
    if src.get("url"):
        return src["url"]
    raise RuntimeError("source sans URL utilisable")


def slugify(text: str) -> str:
    t = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", t.lower()).strip("-") or "reseau"


def expand_aggregate(agg: dict, src: SourceData) -> list[dict]:
    """Un réseau par agence (ou par groupe d'agences) d'un agrégat régional."""
    with_routes = {r.get("agency_id", "") for r in src.routes.values()}
    exclude = [e.casefold() for e in agg.get("exclude", [])]
    nets: dict[str, dict] = {}
    for aid, name in sorted(src.agencies.items(), key=lambda kv: kv[1]):
        n = name.casefold()
        if aid not in with_routes or any(e in n for e in exclude):
            continue
        group = next((g for g in agg.get("groups", []) if any(m.casefold() in n for m in g["match"])), None)
        if group:
            nid, short, city = group["id"], group.get("name", group["id"]), group.get("city", "")
        else:
            m = re.match(r"\s*([^(]+?)\s*(?:\((.*)\))?\s*$", name)
            short = m.group(1) if m else name
            city = (m.group(2) or "") if m else ""
            nid = slugify(short)
        net = nets.setdefault(nid, {"id": nid, "name": short, "city": city, "region": agg.get("region", ""),
                                    "source": agg["source"], "agency_ids": []})
        net["agency_ids"].append(aid)
    for nid, city in agg.get("cities", {}).items():
        if nid in nets:
            nets[nid]["city"] = city
    return list(nets.values())


# --------------------------------------------------------------------------- main

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--only", action="append", default=[],
                    help="id de réseau ou nom de source (répétable)")
    ap.add_argument("--gtfs", action="append", default=[], metavar="SOURCE=CHEMIN",
                    help="utiliser un zip local pour une source au lieu de la télécharger")
    args = ap.parse_args(argv)

    cfg = tomllib.loads(args.config.read_text(encoding="utf-8"))
    settings = cfg.get("settings", {})
    sources = cfg.get("sources", {})
    direct = [n for n in cfg.get("networks", []) if n.get("enabled", True)]
    aggregates = [a for a in cfg.get("aggregates", []) if a.get("enabled", True)]
    local = dict(x.split("=", 1) for x in args.gtfs)
    only = set(args.only)

    def selected(net_id: str, src_name: str) -> bool:
        return not only or net_id in only or src_name in only

    args.out.mkdir(parents=True, exist_ok=True)
    index_path = args.out / "networks.json"
    previous: dict[str, dict] = {}
    if index_path.exists():
        try:
            previous = {n["id"]: n for n in json.loads(index_path.read_text("utf-8")).get("networks", [])}
        except (ValueError, KeyError):
            previous = {}

    # travail regroupé par source : chaque GTFS n'est lu qu'une fois puis libéré
    by_source: dict[str, dict] = {}
    for n in direct:
        by_source.setdefault(n["source"], {"nets": [], "aggs": []})["nets"].append(n)
    for a in aggregates:
        by_source.setdefault(a["source"], {"nets": [], "aggs": []})["aggs"].append(a)

    entries: dict[str, dict] = {}
    rt_config: dict[str, dict] = cfg.get("realtime", {})
    rt_report: dict[str, list] = {}
    failures: list[str] = []
    attempted_sources: set[str] = set()
    used_ids = {n["id"] for n in direct}

    with tempfile.TemporaryDirectory(prefix="westgo-gtfs-") as td:
        fetched: dict[str, tuple[Path, str]] = {}

        def fetch(name: str) -> tuple[Path, str]:
            """Zip d'une source (téléchargé une seule fois même si plusieurs réseaux s'en servent)."""
            if name in fetched:
                return fetched[name]
            cfg_src = sources[name]
            src_url = cfg_src.get("url", "")
            if name in local:
                zpath = Path(local[name])
            else:
                zpath = Path(td) / f"{name}.zip"
                candidates = [resolve_url(cfg_src)]
                if cfg_src.get("url") and cfg_src["url"] not in candidates:
                    candidates.append(cfg_src["url"])  # URL fixe en secours
                for i, src_url in enumerate(candidates):
                    try:
                        download(src_url, zpath)
                        break
                    except Exception as e:
                        if i == len(candidates) - 1:
                            raise
                        log(f"  {e} : essai de l'URL de secours")
            fetched[name] = (zpath, src_url)
            return fetched[name]

        # couleurs empruntées à un autre GTFS pour les réseaux qui n'en publient pas (colors_from)
        for n in direct:
            cf = n.get("colors_from")
            if not cf or not selected(n["id"], n["source"]):
                continue
            try:
                n["_colors"] = donor_colors(Gtfs(fetch(cf["source"])[0]), cf.get("agencies", []))
                log(f"[{n['id']}] {len(n['_colors'])} couleurs de lignes prises dans {cf['source']}")
            except Exception as e:  # sans couleurs, le réseau reste affiché (en gris)
                log(f"  [{n['id']}] couleurs {cf['source']} indisponibles : {e}")
        for src_name, work in by_source.items():
            wanted_direct = [n for n in work["nets"] if selected(n["id"], src_name)]
            if not wanted_direct and not work["aggs"]:
                continue
            if only and not wanted_direct and src_name not in only and not (only - {n["id"] for n in direct}):
                continue
            attempted_sources.add(src_name)
            log(f"[source {src_name}]")
            try:
                src_cfg = sources[src_name]
                path, url = fetch(src_name)
                data = SourceData(Gtfs(path), src_cfg.get("bbox"))
            except Exception as e:
                log(f"  ÉCHEC source {src_name}: {e}")
                failures.append(src_name)
                continue

            nets = list(wanted_direct)
            for agg in work["aggs"]:
                for n in expand_aggregate(agg, data):
                    if n["id"] in used_ids:  # même nom dans deux régions
                        n["id"] = f"{n['id']}-{slugify(n['region'])}"
                    used_ids.add(n["id"])
                    n["feed"] = src_name
                    if agg.get("realtime"):
                        n["realtime"] = dict(agg["realtime"])
                    if selected(n["id"], src_name):
                        nets.append(n)

            for net in nets:
                nid = net["id"]
                log(f"[{nid}]")
                try:
                    entry = build_network(net, data, settings, args.out / nid, url)
                    entry["feed"] = src_name
                    ids = entry.pop("_ids")
                    rt_cfg = {**net.get("realtime", {}), **rt_config.get(nid, {})}
                    relayed = bool(rt_cfg.get("alerts") or cfg.get("alerts", {}).get(nid, {}).get("url")
                                   or cfg.get("siri", {}).get(nid, {}).get("url")
                                   or cfg.get("scrape", {}).get(nid, {}).get("url")
                                   or cfg.get("rss", {}).get(nid, {}).get("url")
                                   or cfg.get("cityway", {}).get(nid, {}).get("url"))
                    if rt_cfg:
                        block, report = realtime.check_network(rt_cfg, *ids)
                        if block:
                            entry["realtime"] = block
                        rt_report[nid] = report
                        for r in report:
                            state = r.get("error") or ("ids OK" if r.get("match") else
                                                       "ids d'un autre GTFS : écarté" if r.get("match") is False
                                                       else "flux vide, non vérifié")
                            log(f"  temps réel {r['kind']}: {state}, CORS {r.get('cors')}")
                    if relayed:  # relais JSON (alerts-relay.yml), lisible même sans CORS
                        entry.setdefault("realtime", {})["alerts_json"] = (
                            f"https://raw.githubusercontent.com/{REPO}/realtime/alerts/{nid}.json")
                    entries[nid] = entry
                except Exception as e:  # un réseau en échec ne bloque pas les autres
                    failures.append(nid)
                    log(f"  ÉCHEC {nid}: {e}")
                    traceback.print_exc()
                    tmp = args.out / f".tmp-{nid}"
                    if tmp.exists():
                        shutil.rmtree(tmp)
            del data

    # réseaux non reconstruits cette fois (source en échec ou --only) : on garde la version précédente
    direct_ids = {n["id"] for n in direct}
    for nid, prev in previous.items():
        if nid in entries:
            continue
        feed = prev.get("feed")
        still_configured = nid in direct_ids or (feed in sources and feed not in attempted_sources) \
            or feed in failures or nid in failures
        if still_configured and (args.out / nid).is_dir():
            entries[nid] = prev
            log(f"  {nid} : données précédentes conservées")

    # nettoyage des dossiers de réseaux qui n'existent plus
    for d in args.out.iterdir():
        if d.is_dir() and not d.name.startswith(".") and d.name not in entries:
            log(f"  suppression de {d.name}/ (réseau retiré)")
            shutil.rmtree(d)

    region_order = {"bretagne": 0, "normandie": 1, "pays-de-la-loire": 2, "iles-anglo-normandes": 3, "national": 9}
    ordered = sorted(entries.values(), key=lambda e: (region_order.get(e.get("region"), 5), natural_key(e["name"])))
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    write_json(index_path, {"format_version": FORMAT_VERSION, "generated_at": now, "networks": ordered})

    write_json(args.out / "bikes.json", {
        "generated_at": now,
        "systems": [{k: b.get(k, "") for k in ("id", "name", "city", "gbfs")}
                    for b in cfg.get("bikes", []) if b.get("enabled", True)],
    })

    if rt_report:
        prev_report = {}
        rp = args.out / "realtime-report.json"
        if rp.exists():
            try:
                prev_report = json.loads(rp.read_text("utf-8")).get("networks", {})
            except ValueError:
                pass
        write_json(rp, {"generated_at": now, "networks": {**prev_report, **rt_report}})

    total = sum(f.stat().st_size for f in args.out.rglob("*.json"))
    log(f"{len(ordered)} réseaux publiés, {total / 1e6:.1f} Mo de JSON")
    if failures:
        log(f"En échec : {', '.join(failures)}")
    return 1 if not entries else 0


if __name__ == "__main__":
    sys.exit(main())
