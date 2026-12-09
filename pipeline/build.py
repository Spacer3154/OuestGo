#!/usr/bin/env python3
"""OuestGo : conversion nocturne GTFS -> JSON légers pour la PWA statique.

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
import math
import re
import shutil
import sys
import tempfile
import tomllib
import traceback
import urllib.request
import zipfile
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from timetable import write_timetable  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = ROOT / "pipeline" / "sources.toml"
DEFAULT_OUT = ROOT / "docs" / "data"
FORMAT_VERSION = 1
USER_AGENT = "OuestGo-gtfs-pipeline/1.0"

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

def build_network(net: dict, g: Gtfs, settings: dict, out_dir: Path, source_url: str) -> dict:
    tz = ZoneInfo(settings.get("timezone", "Europe/Paris"))
    radius = float(settings.get("merge_radius_m", 400))
    days = int(settings.get("calendar_days", 60))

    # --- agences
    agencies = {r.get("agency_id", ""): r.get("agency_name", "") for r in g.rows("agency.txt")}
    wanted = [w.casefold() for w in net.get("agencies", [])]
    if wanted:
        keep_agencies = {aid for aid, name in agencies.items() if any(w in name.casefold() for w in wanted)}
        if not keep_agencies:
            raise RuntimeError(f"aucune agence ne correspond à {net['agencies']} (agences : {sorted(agencies.values())})")
    else:
        keep_agencies = None

    # --- lignes
    routes = {}
    for r in g.rows("routes.txt"):
        aid = r.get("agency_id", "")
        if keep_agencies is not None and aid not in keep_agencies and not (aid == "" and len(agencies) == 1):
            continue
        routes[r["route_id"]] = r
    if not routes:
        raise RuntimeError("aucune ligne retenue")

    # --- courses
    trips = {}
    for t in g.rows("trips.txt"):
        if t.get("route_id") in routes:
            trips[t["trip_id"]] = (t["route_id"], t.get("service_id", ""), t.get("trip_headsign", ""))

    # --- horaires (passage en flux, on ne garde que les courses retenues)
    per_trip: dict[str, list[tuple[int, str, int | None, str, str]]] = defaultdict(list)
    for st in g.rows("stop_times.txt"):
        tid = st.get("trip_id")
        if tid not in trips:
            continue
        try:
            seq = int(st.get("stop_sequence") or 0)
        except ValueError:
            seq = 0
        dep = parse_minutes(st.get("departure_time") or st.get("arrival_time"))
        per_trip[tid].append((seq, st["stop_id"], dep, st.get("pickup_type", ""), st.get("stop_headsign", "")))

    # --- arrêts
    stops = {}
    for s in g.rows("stops.txt"):
        try:
            lat, lon = float(s["stop_lat"]), float(s["stop_lon"])
        except (KeyError, ValueError):
            lat = lon = None
        stops[s["stop_id"]] = {
            "stop_name": s.get("stop_name", ""),
            "lat": lat,
            "lon": lon,
            "parent_station": s.get("parent_station", ""),
            "location_type": s.get("location_type", ""),
        }
    used = {sid for rows in per_trip.values() for _, sid, *_ in rows}
    used = {sid for sid in used if sid in stops and stops[sid]["lat"] is not None}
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

    services = sorted({trips[t][1] for t in per_trip})
    sidx = {s: i for i, s in enumerate(services)}

    headsigns: dict[str, dict[str, int]] = defaultdict(dict)
    deps: dict[str, set[tuple]] = defaultdict(set)
    stop_routes: dict[str, set[str]] = defaultdict(set)
    members: dict[str, set[str]] = defaultdict(set)

    for tid, rows in per_trip.items():
        route_id, service_id, trip_hs = trips[tid]
        rows.sort(key=lambda x: x[0])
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
            deps[gid].add((dep, route_id, table[hs], sidx[service_id]))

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
    routes_out = []
    for r in sorted((routes[rid] for rid in used_routes), key=route_sort):
        try:
            rtype = int(r.get("route_type") or 3)
        except ValueError:
            rtype = 3
        routes_out.append({
            "id": r["route_id"],
            "short_name": r.get("route_short_name", ""),
            "long_name": r.get("route_long_name", ""),
            "type": rtype,
            "color": norm_color(r.get("route_color"), "#808080"),
            "text_color": norm_color(r.get("route_text_color"), "#FFFFFF"),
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

    # calendar.json
    today = datetime.now(tz).date()
    cal = active_dates(g, set(services), today, days)
    write_json(tmp / "calendar.json", {
        "services": services,
        "dates": {d: sorted(sidx[s] for s in sids) for d, sids in cal.items()},
    })

    # departures/<stop_id>.json
    ddir = tmp / "departures"
    ddir.mkdir()
    n_deps = 0
    for pid, rows in deps.items():
        hs_list = [h for h, _ in sorted(headsigns[pid].items(), key=lambda kv: kv[1])]
        rows_sorted = sorted(rows, key=lambda x: (x[0], natural_key(x[1]), x[2], x[3]))
        n_deps += len(rows_sorted)
        write_json(ddir / f"{pid}.json", {
            "stop_id": pid,
            "headsigns": hs_list,
            "d": [list(r) for r in rows_sorted],
        })

    # timetable.json (+ shapes.json) : courses pour le calcul d'itinéraire et les fiches ligne
    tt = write_timetable(tmp, g, per_trip, trips, gmap, published, [s["id"] for s in stops_out], cal, stops)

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
    return entry


# --------------------------------------------------------------------------- main

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--only", action="append", default=[], help="id de réseau (répétable)")
    ap.add_argument("--gtfs", action="append", default=[], metavar="SOURCE=CHEMIN",
                    help="utiliser un zip local pour une source au lieu de la télécharger")
    args = ap.parse_args(argv)

    cfg = tomllib.loads(args.config.read_text(encoding="utf-8"))
    settings = cfg.get("settings", {})
    sources = cfg.get("sources", {})
    networks = [n for n in cfg.get("networks", []) if n.get("enabled", True)]
    if args.only:
        networks = [n for n in networks if n["id"] in args.only]
    local = dict(x.split("=", 1) for x in args.gtfs)

    args.out.mkdir(parents=True, exist_ok=True)
    index_path = args.out / "networks.json"
    previous = {}
    if index_path.exists():
        try:
            previous = {n["id"]: n for n in json.loads(index_path.read_text("utf-8")).get("networks", [])}
        except (ValueError, KeyError):
            previous = {}

    configured_ids = [n["id"] for n in cfg.get("networks", []) if n.get("enabled", True)]
    entries = {k: v for k, v in previous.items() if k in configured_ids}
    failures = []

    with tempfile.TemporaryDirectory(prefix="ouestgo-gtfs-") as td:
        cache: dict[str, Gtfs] = {}
        for net in networks:
            nid = net["id"]
            log(f"[{nid}]")
            try:
                src_name = net["source"]
                src = sources[src_name]
                if src_name not in cache:
                    if src_name in local:
                        path = Path(local[src_name])
                    else:
                        path = Path(td) / f"{src_name}.zip"
                        download(src["url"], path)
                    cache[src_name] = Gtfs(path)
                entries[nid] = build_network(net, cache[src_name], settings, args.out / nid, src["url"])
            except Exception as e:  # un réseau en échec ne bloque pas les autres
                failures.append(nid)
                log(f"  ÉCHEC {nid}: {e}")
                traceback.print_exc()
                tmp = args.out / f".tmp-{nid}"
                if tmp.exists():
                    shutil.rmtree(tmp)
                if nid in previous:
                    log("  données de la veille conservées")

    write_json(index_path, {
        "format_version": FORMAT_VERSION,
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "networks": [entries[i] for i in configured_ids if i in entries],
    })

    if failures:
        log(f"Réseaux en échec : {', '.join(failures)}")
    # code 1 seulement si tout a échoué : le workflow publie quand même les réseaux réussis
    return 1 if failures and len(failures) == len(networks) else 0


if __name__ == "__main__":
    sys.exit(main())
