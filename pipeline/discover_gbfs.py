import json, urllib.request
req = urllib.request.Request("https://transport.data.gouv.fr/api/datasets", headers={"User-Agent": "OuestGo-gtfs-pipeline/1.0"})
data = json.loads(urllib.request.urlopen(req, timeout=300).read())
for d in data:
    for r in d.get("resources", []):
        if (r.get("format") or "").lower() == "gbfs":
            area = d.get("covered_area")
            print("GB", json.dumps({"slug": d.get("slug"), "title": d.get("title"), "area": area, "url": r.get("original_url") or r.get("url")}, ensure_ascii=False))
