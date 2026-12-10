"""Vérification des flux GTFS-RT déclarés dans sources.toml (bibliothèque standard uniquement).

Pour chaque flux : on le télécharge avec un en-tête Origin (pour savoir si un navigateur pourra le
lire : CORS), on le décode (protobuf minimal) et on vérifie que ses route_id / trip_id / stop_id
existent dans le GTFS publié pour le réseau. Un flux dont les identifiants ne correspondent à rien
est écarté : l'app ne saurait pas le rattacher à ses lignes.
"""
from __future__ import annotations

import urllib.request

ORIGIN = "https://spacer3154.github.io"
USER_AGENT = "WestGo-gtfs-pipeline/1.0"
KINDS = ("alerts", "vehicles", "trip_updates")


# ------------------------------------------------------------------ protobuf minimal

def _varint(b: bytes, i: int) -> tuple[int, int]:
    shift = val = 0
    while True:
        c = b[i]
        i += 1
        val |= (c & 0x7F) << shift
        if c < 0x80:
            return val, i
        shift += 7


def fields(b: bytes):
    """Itère (numéro de champ, type, valeur) d'un message protobuf."""
    i, n = 0, len(b)
    while i < n:
        key, i = _varint(b, i)
        f, t = key >> 3, key & 7
        if t == 0:
            v, i = _varint(b, i)
        elif t == 1:
            v, i = b[i:i + 8], i + 8
        elif t == 2:
            ln, i = _varint(b, i)
            v, i = b[i:i + ln], i + ln
        elif t == 5:
            v, i = b[i:i + 4], i + 4
        else:
            raise ValueError("type protobuf inconnu")
        yield f, t, v


def _sub(b: bytes, num: int):
    return [v for f, t, v in fields(b) if f == num and t == 2]


def _str(b: bytes, num: int) -> str | None:
    for v in _sub(b, num):
        return v.decode("utf-8", "replace")
    return None


def parse_ids(feed: bytes) -> dict[str, set[str]]:
    """route_id, trip_id et stop_id cités par un FeedMessage GTFS-RT."""
    ids = {"route": set(), "trip": set(), "stop": set(), "entities": 0}
    for ent in _sub(feed, 2):                       # FeedMessage.entity
        ids["entities"] += 1
        for tu in _sub(ent, 3) + _sub(ent, 4):      # trip_update, vehicle
            for td in _sub(tu, 1):                  # .trip (TripDescriptor)
                if (t := _str(td, 1)):
                    ids["trip"].add(t)
                if (r := _str(td, 5)):
                    ids["route"].add(r)
        for al in _sub(ent, 5):                     # alert
            for sel in _sub(al, 5):                 # informed_entity (EntitySelector)
                if (r := _str(sel, 2)):
                    ids["route"].add(r)
                if (s := _str(sel, 4)):
                    ids["stop"].add(s)
                for td in _sub(sel, 3):
                    if (t := _str(td, 1)):
                        ids["trip"].add(t)
    return ids


# ------------------------------------------------------------------ vérification

def check_feed(url: str, route_ids: set, trip_ids: set, stop_ids: set, timeout: int = 20) -> dict:
    res = {"url": url}
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Origin": ORIGIN})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            allow = r.headers.get("Access-Control-Allow-Origin")
            body = r.read(20_000_000)
    except Exception as e:
        res["error"] = str(e)[:200]
        return res
    res["cors"] = allow in ("*", ORIGIN)
    try:
        ids = parse_ids(body)
    except Exception as e:
        res["error"] = f"protobuf illisible : {e}"[:200]
        return res
    cited = len(ids["route"]) + len(ids["trip"]) + len(ids["stop"])
    hits = len(ids["route"] & route_ids) + len(ids["trip"] & trip_ids) + len(ids["stop"] & stop_ids)
    res["entities"] = ids["entities"]
    res["cited"], res["hits"] = cited, hits
    # au moins la moitié des identifiants cités doivent exister (des id courts comme « 1 »
    # peuvent coïncider par hasard avec un autre GTFS)
    res["match"] = None if cited == 0 else hits * 2 >= cited
    return res


def check_network(cfg: dict, route_ids: set, trip_ids: set, stop_ids: set) -> tuple[dict, list[dict]]:
    """Retourne (bloc `realtime` pour networks.json, rapport détaillé)."""
    out: dict = {}
    cors: dict = {}
    report = []
    for kind in KINDS:
        urls = cfg.get(kind)
        if not urls:
            continue
        urls = [urls] if isinstance(urls, str) else list(urls)
        kept = []
        for url in urls:
            r = check_feed(url, route_ids, trip_ids, stop_ids)
            r["kind"] = kind
            report.append(r)
            if r.get("error") or r.get("match") is False:
                continue  # injoignable ou identifiants d'un autre GTFS
            kept.append(url)
            cors[url] = r["cors"]
        if kept:
            out[kind] = kept[0] if kind == "alerts" or len(kept) == 1 else kept
    if out:
        out["cors"] = {k: (all(cors[u] for u in v) if isinstance(v, list) else cors[v])
                       for k, v in out.items()}
    return out, report
