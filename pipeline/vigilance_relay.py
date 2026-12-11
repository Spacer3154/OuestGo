#!/usr/bin/env python3
"""Relais des vigilances météo : API Météo-France « DPVigilance » -> JSON statique lisible par l'app.

Lancé toutes les ~10 minutes par .github/workflows/alerts-relay.yml, à côté du relais d'info trafic.
L'API demande un compte sur portail-api.meteofrance.fr ; la clé reste dans les secrets GitHub et
n'est jamais embarquée dans l'app. Deux façons de s'authentifier :
  - METEOFRANCE_API_KEY : clé d'API (« API Key ») générée sur le portail, envoyée dans l'en-tête apikey ;
  - METEOFRANCE_APPLICATION_ID : identifiant d'application (« Application ID », base64), échangé contre
    un jeton OAuth2 d'une heure à chaque passage.
Sans l'un des deux, le script ne fait rien (le fichier précédent reste publié).

Écrit <sortie>/vigilance.json :

    {"generated_at": 1765350000, "update_time": "2026-12-11T06:00:00Z", "source": "Météo-France",
     "domains": {
       "29":   {"name": "Finistère", "today": {"level": 2, "phenomena": [
                   {"id": 1, "name": "Vent violent", "level": 2, "begin": "…Z", "end": "…Z"}]},
                "tomorrow": {"level": 1, "phenomena": []}},
       "2910": {"name": "Finistère (littoral)", …}}}

level : 1 vert, 2 jaune, 3 orange, 4 rouge. `domains` : départements (« 29 », « 2A ») et bandes
littorales (« 2910 » = département + « 10 »). begin/end : début et fin de la période où le
phénomène est au moins jaune ce jour-là (UTC). `tomorrow` est absent entre 0 h et 6 h (Météo-France
ne publie alors que la carte du jour).

Usage : python pipeline/vigilance_relay.py SORTIE [--fixture fichier.json]
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

USER_AGENT = "WestGo-vigilance-relay/1.0"
CARTE_URL = "https://public-api.meteofrance.fr/public/DPVigilance/v1/cartevigilance/encours"
TOKEN_URL = "https://portail-api.meteofrance.fr/token"

PHENOMENA = {1: "Vent violent", 2: "Pluie-inondation", 3: "Orages", 4: "Crues", 5: "Neige-verglas",
             6: "Canicule", 7: "Grand froid", 8: "Avalanches", 9: "Vagues-submersion"}

DEPARTMENTS = {
    "01": "Ain", "02": "Aisne", "03": "Allier", "04": "Alpes-de-Haute-Provence", "05": "Hautes-Alpes",
    "06": "Alpes-Maritimes", "07": "Ardèche", "08": "Ardennes", "09": "Ariège", "10": "Aube", "11": "Aude",
    "12": "Aveyron", "13": "Bouches-du-Rhône", "14": "Calvados", "15": "Cantal", "16": "Charente",
    "17": "Charente-Maritime", "18": "Cher", "19": "Corrèze", "2A": "Corse-du-Sud", "2B": "Haute-Corse",
    "21": "Côte-d'Or", "22": "Côtes-d'Armor", "23": "Creuse", "24": "Dordogne", "25": "Doubs", "26": "Drôme",
    "27": "Eure", "28": "Eure-et-Loir", "29": "Finistère", "30": "Gard", "31": "Haute-Garonne", "32": "Gers",
    "33": "Gironde", "34": "Hérault", "35": "Ille-et-Vilaine", "36": "Indre", "37": "Indre-et-Loire",
    "38": "Isère", "39": "Jura", "40": "Landes", "41": "Loir-et-Cher", "42": "Loire", "43": "Haute-Loire",
    "44": "Loire-Atlantique", "45": "Loiret", "46": "Lot", "47": "Lot-et-Garonne", "48": "Lozère",
    "49": "Maine-et-Loire", "50": "Manche", "51": "Marne", "52": "Haute-Marne", "53": "Mayenne",
    "54": "Meurthe-et-Moselle", "55": "Meuse", "56": "Morbihan", "57": "Moselle", "58": "Nièvre", "59": "Nord",
    "60": "Oise", "61": "Orne", "62": "Pas-de-Calais", "63": "Puy-de-Dôme", "64": "Pyrénées-Atlantiques",
    "65": "Hautes-Pyrénées", "66": "Pyrénées-Orientales", "67": "Bas-Rhin", "68": "Haut-Rhin", "69": "Rhône",
    "70": "Haute-Saône", "71": "Saône-et-Loire", "72": "Sarthe", "73": "Savoie", "74": "Haute-Savoie",
    "75": "Paris", "76": "Seine-Maritime", "77": "Seine-et-Marne", "78": "Yvelines", "79": "Deux-Sèvres",
    "80": "Somme", "81": "Tarn", "82": "Tarn-et-Garonne", "83": "Var", "84": "Vaucluse", "85": "Vendée",
    "86": "Vienne", "87": "Haute-Vienne", "88": "Vosges", "89": "Yonne", "90": "Territoire de Belfort",
    "91": "Essonne", "92": "Hauts-de-Seine", "93": "Seine-Saint-Denis", "94": "Val-de-Marne", "95": "Val-d'Oise",
    "99": "Andorre",
}


def _http(url: str, headers: dict, data: bytes | None = None) -> bytes:
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **headers})
    with urllib.request.urlopen(req, timeout=40) as res:
        return res.read()


def auth_headers() -> dict | None:
    key = os.environ.get("METEOFRANCE_API_KEY", "").strip()
    if key:
        return {"apikey": key}
    app_id = os.environ.get("METEOFRANCE_APPLICATION_ID", "").strip()
    if app_id:
        body = urllib.parse.urlencode({"grant_type": "client_credentials"}).encode()
        tok = json.loads(_http(TOKEN_URL, {"Authorization": f"Basic {app_id}"}, body))["access_token"]
        return {"Authorization": f"Bearer {tok}"}
    return None


def domain_name(did: str) -> str | None:
    if did in DEPARTMENTS:
        return DEPARTMENTS[did]
    if len(did) == 4 and did.endswith("10") and did[:2] in DEPARTMENTS:
        return f"{DEPARTMENTS[did[:2]]} (littoral)"
    return None


def summarize_domain(dom: dict) -> dict:
    phenomena = []
    for ph in dom.get("phenomenon_items") or []:
        level = int(ph.get("phenomenon_max_color_id") or 1)
        if level < 2:
            continue
        pid = int(ph.get("phenomenon_id") or 0)
        slots = [t for t in ph.get("timelaps_items") or [] if int(t.get("color_id") or 1) >= 2]
        phenomena.append({
            "id": pid, "name": PHENOMENA.get(pid, "Phénomène"), "level": level,
            "begin": min((t["begin_time"] for t in slots if t.get("begin_time")), default=None),
            "end": max((t["end_time"] for t in slots if t.get("end_time")), default=None),
        })
    phenomena.sort(key=lambda p: (-p["level"], p["id"]))
    level = max([int(dom.get("max_color_id") or 1)] + [p["level"] for p in phenomena])
    return {"level": level, "phenomena": phenomena}


def convert(carte: dict) -> dict:
    product = carte.get("product") or carte
    domains: dict[str, dict] = {}
    for period in product.get("periods") or []:
        which = "today" if period.get("echeance") == "J" else "tomorrow" if period.get("echeance") == "J1" else None
        if not which:
            continue
        timelaps = period.get("timelaps") or {}
        for dom in timelaps.get("domain_ids") or []:
            did = str(dom.get("domain_id") or "")
            name = domain_name(did)
            if not name:
                continue  # France, zones de défense
            domains.setdefault(did, {"name": name})[which] = summarize_domain(dom)
    return {
        "generated_at": int(time.time()),
        "update_time": product.get("update_time"),
        "source": "Météo-France",
        "domains": dict(sorted(domains.items())),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--fixture", help="carte JSON déjà téléchargée (tests)")
    args = ap.parse_args()
    if args.fixture:
        carte = json.loads(Path(args.fixture).read_text("utf-8"))
    else:
        headers = auth_headers()
        if not headers:
            print("Vigilance : pas de clé Météo-France (METEOFRANCE_API_KEY), rien à faire.")
            return 0
        try:
            carte = json.loads(_http(CARTE_URL, {**headers, "Accept": "application/json"}))
        except Exception as e:  # le fichier précédent reste publié
            print(f"Vigilance : API Météo-France indisponible ({e}).", file=sys.stderr)
            return 0
    data = convert(carte)
    if not data["domains"]:
        print("Vigilance : carte vide, fichier précédent conservé.", file=sys.stderr)
        return 0
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "vigilance.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    worst = max((d.get("today", {}).get("level", 1) for d in data["domains"].values()), default=1)
    print(f"Vigilance : {len(data['domains'])} zones, niveau maximal aujourd'hui {worst}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
