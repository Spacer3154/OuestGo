import json, urllib.request, re
UA={"User-Agent":"WestGo-gtfs-pipeline/1.0"}
def get(u, n=3000, h=None):
    try:
        r=urllib.request.urlopen(urllib.request.Request(u,headers={**UA,**(h or {})}),timeout=40)
        b=r.read(2_000_000)
        print("OK",r.status,u,r.headers.get("Content-Type"),len(b),"CORS=",r.headers.get("Access-Control-Allow-Origin"))
        return b
    except Exception as e:
        print("ERR",u,str(e)[:150]); return b""
b=get("https://www.korrigo.bzh/ftp/OPENDATA/gtfsrt/")
print(b[:4000].decode("utf-8","replace"))
b=get("https://www.korrigo.bzh/ftp/OPENDATA/")
for m in sorted(set(re.findall(rb'href="([^"]+)"',b))): print("  ",m.decode())
for u in ["https://api.okina.fr/gateway/pdl/realtime/anshar/rest/sx",
          "https://api.okina.fr/gateway/pdl/realtime/anshar/rest/sx?datasetId=NAOLIB",
          "https://api.okina.fr/gateway/cae/realtime/anshar/rest/sx",
          "https://api.okina.fr/gateway/sem/realtime/anshar/rest/sx",
          "https://api.okina.fr/gateway/sem/realtime/siri?api-key=transportdatagouv",
          "https://api.okina.fr/gateway/sem/realtime/siri/2.0/general-message.json?api-key=transportdatagouv",
          "https://ara-api.enroute.mobi/bibus/siri/2.0/general-message.json",
          "https://ara-api.enroute.mobi/bibus/siri/2.0/situation-exchange.json",
          "https://proxy.transport.data.gouv.fr/resource/atoumod-gtfs-rt-alerts",
          "https://proxy.transport.data.gouv.fr/resource/atoumod-gtfs-rt-service-alert",
          ]:
    b=get(u, h={"Origin":"https://spacer3154.github.io"})
    if b: print("   ", b[:600].decode("utf-8","replace").replace("\n"," "))
data=json.loads(urllib.request.urlopen(urllib.request.Request("https://transport.data.gouv.fr/api/datasets",headers=UA),timeout=300).read())
for d in data:
    t=(d.get("title","")+d.get("slug","")).lower()
    if any(k in t for k in ["atoumod","korrigo","aleop","aléop","destineo","normands","breizhgo","twisto","bibus","star","nomad"]):
        for r in d.get("resources",[]):
            print("RES",d["slug"][:50],"|",r.get("format"),"|",r.get("title"),"|",(r.get("original_url") or r.get("url"))[:150])
