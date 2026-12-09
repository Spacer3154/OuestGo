#!/usr/bin/env python3
"""Outil : liste les jeux GTFS / GBFS de transport.data.gouv.fr utiles à OuestGo.

python pipeline/discover.py [--agencies]   (--agencies : télécharge les agrégats et liste leurs agences)
"""
import csv, io, json, sys, urllib.request, zipfile

API = "https://transport.data.gouv.fr/api/datasets"
KEYS = ["bretagne", "normandie", "loire", "atoumod", "korrigo", "destineo", "aleop", "aléop",
        "sncf", "jersey", "guernsey", "brittany", "manche", "calvados", "orne", "eure", "seine-maritime",
        "finist", "morbihan", "armor", "ille", "vendée", "sarthe", "mayenne", "maine", "atlantique"]

def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "OuestGo-gtfs-pipeline/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return r.read()

data = json.loads(get(API))
print("champs:", sorted(data[0].keys()), file=sys.stderr)
out = []
for d in data:
    blob = json.dumps({k: d.get(k) for k in ("title", "slug", "covered_area", "aom", "publisher", "regions")}, ensure_ascii=False).lower()
    if not any(k in blob for k in KEYS):
        continue
    res = [{"title": r.get("title"), "format": r.get("format"), "url": r.get("original_url") or r.get("url"),
            "updated": r.get("updated")} for r in d.get("resources", [])
           if (r.get("format") or "").lower() in ("gtfs", "gbfs")]
    if not res:
        continue
    out.append({"id": d.get("id"), "slug": d.get("slug"), "title": d.get("title"), "type": d.get("type"),
                "area": d.get("covered_area"), "resources": res})
print(json.dumps(out, ensure_ascii=False))

if "--agencies" in sys.argv:
    for d in out:
        t = (d["title"] + d["slug"]).lower()
        if not any(k in t for k in ("korrigo", "atoumod", "normandie", "destineo", "aleop", "pays-de-la-loire", "sncf", "regionale")):
            continue
        for r in d["resources"]:
            if (r["format"] or "").lower() != "gtfs":
                continue
            try:
                z = zipfile.ZipFile(io.BytesIO(get(r["url"])))
                names = {n.rsplit("/", 1)[-1]: n for n in z.namelist()}
                ag = list(csv.DictReader(io.TextIOWrapper(z.open(names["agency.txt"]), "utf-8-sig")))
                nst = sum(1 for _ in z.open(names["stop_times.txt"]))
                print("AGENCIES", json.dumps({"dataset": d["slug"], "url": r["url"], "stop_times": nst,
                      "agencies": [a.get("agency_name") for a in ag]}, ensure_ascii=False))
            except Exception as e:
                print("AGENCIES_ERR", d["slug"], r["url"], e)
