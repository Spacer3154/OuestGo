import sys, urllib.request
sys.path.insert(0, "pipeline")
from realtime import _sub, parse_ids
from alerts_relay import parse_alerts
for n in "ARBUS AXEOBUS BIBUS BREIZHGO_CAR_35 BREIZHGO_CAR_NS BREIZHGO_CAR_RLP CTRL DISTRIBUS KICEO MAT QUB STAR SURF TBK TIBUS".split():
    u=f"https://www.korrigo.bzh/ftp/OPENDATA/gtfsrt/{n}.GtfsRt.pb"
    try:
        b=urllib.request.urlopen(urllib.request.Request(u,headers={"User-Agent":"WestGo"}),timeout=30).read()
        ents=_sub(b,2); al=parse_alerts(b); ids=parse_ids(b)
        print("KOR",n,"entities",len(ents),"alerts",len(al),"routes",sorted(ids["route"])[:5],"trips",sorted(ids["trip"])[:3], [a["title"][:60] for a in al[:3]])
    except Exception as e: print("KOR",n,"ERR",e)
