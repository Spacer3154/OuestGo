"""WestGo : export des courses pour le calcul d'itinéraire (timetable.json + shapes.json).

Appelé par build.py pour chaque réseau, après l'écriture de stops.json.
Format décrit dans docs/data/FORMAT.md (section « timetable.json »).

Un « pattern » = une ligne + une direction + une suite d'arrêts regroupés. Ses courses ont
un horaire de départ et un « profil » (minutes écoulées à chaque arrêt), partagé par la
plupart des courses : c'est ce qui rend le fichier compact. Les courses d'un pattern ne se
doublent jamais (FIFO), condition nécessaire à l'algorithme RAPTOR côté app.
"""
from __future__ import annotations

import json
import math
from collections import Counter, defaultdict
from pathlib import Path

SHAPE_TOLERANCE_M = 8.0
# Quai réel publié quand il est à plus de PLATFORM_MIN_M de l'arrêt regroupé (ex. tram et bus fusionnés)
PLATFORM_MIN_M = 20.0


def _dist_m(lat1, lon1, lat2, lon2) -> float:
    k = math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot((lon2 - lon1) * 111320.0 * k, (lat2 - lat1) * 110540.0)


def _write(path: Path, data) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")


# --------------------------------------------------------------------------- tracés

def _encode_polyline(coords: list[tuple[float, float]]) -> str:
    """Encodage « Google polyline » précision 5, coords en (lat, lon)."""
    out = []
    plat = plon = 0
    for lat, lon in coords:
        ilat, ilon = round(lat * 1e5), round(lon * 1e5)
        for v in (ilat - plat, ilon - plon):
            v = ~(v << 1) if v < 0 else v << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = ilat, ilon
    return "".join(out)


def _simplify(pts: list[tuple[float, float]], tol_m: float) -> list[tuple[float, float]]:
    """Douglas-Peucker (itératif) en projection équirectangulaire locale."""
    if len(pts) < 3:
        return pts
    k = math.cos(math.radians(pts[0][0]))
    xy = [(lon * 111320.0 * k, lat * 110540.0) for lat, lon in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = xy[a]
        bx, by = xy[b]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy)
        best, idx = 0.0, -1
        for i in range(a + 1, b):
            px, py = xy[i]
            d = abs(dy * (px - ax) - dx * (py - ay)) / norm if norm else math.hypot(px - ax, py - ay)
            if d > best:
                best, idx = d, i
        if idx >= 0 and best > tol_m:
            keep[idx] = True
            stack.append((a, idx))
            stack.append((idx, b))
    return [p for p, k_ in zip(pts, keep) if k_]


def _shape_index(g):
    """{trip_id: shape_id} et {shape_id: [(lat, lon)]}, lus une seule fois par GTFS."""
    cached = getattr(g, "_westgo_shapes", None)
    if cached is not None:
        return cached
    trip_shape = {}
    if g.has("shapes.txt"):
        for t in g.rows("trips.txt"):
            if t.get("shape_id"):
                trip_shape[t["trip_id"]] = t["shape_id"]
    raw: dict[str, list] = defaultdict(list)
    for r in g.rows("shapes.txt"):
        try:
            raw[r["shape_id"]].append((int(r.get("shape_pt_sequence") or 0), float(r["shape_pt_lat"]),
                                       float(r["shape_pt_lon"])))
        except (KeyError, ValueError):
            continue
    shapes = {}
    for sid, pts in raw.items():
        pts.sort()
        shapes[sid] = [(lat, lon) for _, lat, lon in pts]
    g._westgo_shapes = (trip_shape, shapes)
    return g._westgo_shapes


# --------------------------------------------------------------------------- courses

def _interpolate(times: list[int | None]) -> list[int | None]:
    """Complète les heures manquantes (arrêts non « timepoint ») par interpolation linéaire."""
    known = [i for i, t in enumerate(times) if t is not None]
    if len(known) < 2:
        return times
    out = list(times)
    for a, b in zip(known, known[1:]):
        for i in range(a + 1, b):
            out[i] = round(times[a] + (times[b] - times[a]) * (i - a) / (b - a))
    return out


def write_timetable(out: Path, g, per_trip: dict, trips: dict, gmap: dict, published: dict,
                    stop_order: list[str], cal: dict[str, set[str]], stops: dict,
                    stop_coords: list[tuple[float, float]] | None = None) -> dict:
    """Écrit out/timetable.json (et out/shapes.json si le GTFS a des tracés).

    per_trip  : {trip_id: [(seq, stop_id, minutes, pickup_type, stop_headsign), …]} trié par seq
    trips     : {trip_id: (route_id, service_id, trip_headsign)}
    gmap      : {stop_id GTFS: id de groupe}, published : {id de groupe: id publié}
    stop_order: ids publiés dans l'ordre de stops.json (les patterns y font référence par index)
    cal       : {date ISO: {service_id actifs}}
    stop_coords: (lat, lon) des arrêts de stops.json, même ordre que stop_order (pour `platforms`)
    Retourne {"patterns": n, "trips": n}.
    """
    running = set().union(*cal.values()) if cal else set()
    sidx = {pid: i for i, pid in enumerate(stop_order)}
    service_ids = sorted({trips[t][1] for t in per_trip if trips[t][1] in running})
    svc = {s: i for i, s in enumerate(service_ids)}

    # pattern key -> liste de (départ, service, offsets, trip_id)
    groups: dict[tuple, list] = defaultdict(list)
    for tid, rows in per_trip.items():
        route_id, service_id, trip_hs = trips[tid]
        if service_id not in svc:
            continue
        rows = sorted(rows, key=lambda r: r[0])
        times = _interpolate([r[2] for r in rows])
        seq: list[int] = []
        tms: list[int] = []
        noboard: list[bool] = []
        plat: list[str] = []
        for (_, sid, _, pickup, _), t in zip(rows, times):
            if t is None or sid not in gmap:
                continue
            i = sidx.get(published[gmap[sid]])
            if i is None:
                continue
            if seq and seq[-1] == i:  # deux quais du même arrêt regroupé à la suite
                tms[-1] = max(tms[-1], t)
                noboard[-1] = noboard[-1] and pickup == "1"
                continue
            seq.append(i)
            plat.append(sid)
            tms.append(max(t, tms[-1]) if tms else t)
            noboard.append(pickup == "1")
        if len(seq) < 2:
            continue
        last = rows[-1][1]
        hs = trip_hs or (stops[last]["stop_name"] if last in stops else "")
        nb = tuple(k for k, x in enumerate(noboard[:-1]) if x)
        key = (route_id, hs, tuple(seq), nb)
        t0 = tms[0]
        groups[key].append((t0, svc[service_id], tuple(t - t0 for t in tms), tid, tuple(plat)))

    trip_shape, shapes = _shape_index(g)
    shape_ids: dict[str, int] = {}
    shapes_out: list[str] = []

    patterns = []
    n_trips = 0
    for (route_id, hs, seq, nb), items in sorted(groups.items(), key=lambda kv: (kv[0][0], kv[0][1], kv[0][2])):
        items.sort(key=lambda x: (x[0], x[2]))
        # découpe FIFO : une course ne doit jamais doubler la précédente du même sous-pattern
        subs: list[list] = []
        for it in items:
            abs_t = [it[0] + o for o in it[2]]
            for sub in subs:
                prev = sub[-1]
                prev_t = [prev[0] + o for o in prev[2]]
                if all(a >= b for a, b in zip(abs_t, prev_t)):
                    sub.append(it)
                    break
            else:
                subs.append([it])
        for sub in subs:
            profiles: dict[tuple, int] = {}
            trips_out = []
            seen = set()
            for t0, s, offs, *_ in sub:
                p = profiles.setdefault(offs, len(profiles))
                if (t0, s, p) in seen:  # doublon exact (même course publiée deux fois)
                    continue
                seen.add((t0, s, p))
                trips_out.append([t0, s, p])
            pat = {
                "route": route_id,
                "headsign": hs,
                "stops": list(seq),
                "offsets": [list(o) for o in profiles],
                "trips": trips_out,
            }
            if nb:
                pat["no_board"] = list(nb)
            # quais réels : un arrêt regroupé (tram + bus de même nom…) a une position moyenne qui peut
            # être loin de la voie ; le guidage et le tracé utilisent alors la position du quai desservi.
            if stop_coords:
                plats = Counter(x[4] for x in sub).most_common(1)[0][0]
                pl = []
                for k, (i, sid) in enumerate(zip(seq, plats)):
                    st = stops.get(sid) or {}
                    if st.get("lat") is None or st.get("lon") is None:
                        continue
                    glat, glon = stop_coords[i]
                    if _dist_m(glat, glon, st["lat"], st["lon"]) > PLATFORM_MIN_M:
                        pl.append([k, round(st["lat"], 5), round(st["lon"], 5)])
                if pl:
                    pat["platforms"] = pl
            shp = Counter(trip_shape.get(x[3]) for x in sub).most_common(1)[0][0]
            if shp and shp in shapes:
                if shp not in shape_ids:
                    shape_ids[shp] = len(shapes_out)
                    shapes_out.append(_encode_polyline(_simplify(shapes[shp], SHAPE_TOLERANCE_M)))
                pat["shape"] = shape_ids[shp]
            patterns.append(pat)
            n_trips += len(trips_out)

    dates = {}
    for d, active in cal.items():
        idx = sorted(svc[s] for s in active if s in svc)
        if idx:
            dates[d] = idx
    _write(out / "timetable.json", {"services": service_ids, "dates": dates, "patterns": patterns})
    if shapes_out:
        _write(out / "shapes.json", shapes_out)
    return {"patterns": len(patterns), "trips": n_trips, "shapes": bool(shapes_out)}
