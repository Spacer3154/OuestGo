import json, urllib.request, sys
UA = {"User-Agent": "WestGo-gtfs-pipeline/1.0"}
def get(url, headers=None, n=None):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.headers, (r.read(n) if n else r.read())
_, raw = get("https://transport.data.gouv.fr/api/datasets")
data = json.loads(raw)
REG = {"53", "28", "52"}  # Bretagne, Normandie, Pays de la Loire
DEPS = {"22","29","35","56","14","27","50","61","76","44","49","53","72","85"}
def in_west(d):
    s = json.dumps(d.get("covered_area"), ensure_ascii=False)
    for a in d.get("covered_area") or []:
        ins = str(a.get("insee", ""))
        if a.get("type") == "region" and ins in REG: return True
        if a.get("type") == "departement" and ins in DEPS: return True
        if a.get("type") in ("commune",) and ins[:2] in DEPS: return True
        if a.get("type") == "epci": return None
    return False
for d in data:
    rt = [r for r in d.get("resources", []) if (r.get("format") or "").lower() in ("gtfs-rt", "gtfs_rt", "siri", "siri lite")]
    if not rt: continue
    w = in_west(d)
    if w is False: continue
    gtfs = [r.get("original_url") or r.get("url") for r in d.get("resources", []) if (r.get("format") or "").lower() == "gtfs"]
    for r in rt:
        url = r.get("original_url") or r.get("url")
        info = {"slug": d.get("slug"), "title": d.get("title"), "area": [a.get("nom") for a in d.get("covered_area") or []],
                "format": r.get("format"), "rtitle": r.get("title"), "features": r.get("features"), "url": url, "gtfs": gtfs[:1]}
        if (r.get("format") or "").lower().startswith("gtfs"):
            try:
                h, body = get(url, {"Origin": "https://spacer3154.github.io"}, 200000)
                info["cors"] = h.get("Access-Control-Allow-Origin")
                info["bytes"] = len(body)
            except Exception as e:
                info["err"] = str(e)[:120]
        print("RT", json.dumps(info, ensure_ascii=False))
