# Radars et trafic routier (branche `realtime`, dossier `roads/`)

Publiés toutes les ~10 min par `pipeline/roads_relay.py` (workflow *Relais info trafic*) et lus par l'app sur
`https://raw.githubusercontent.com/spacer3154/westgo/realtime/roads/…`.

## `traffic.json` — trafic routier

Source : Bison Futé, DATEX II « Évènementiel DIR » (réseau routier national **non concédé** : routes nationales
et autoroutes gratuites ; pas les autoroutes à péage ni les routes départementales).

```json
{"generated_at": 1765450000, "source": "Bison Futé …",
 "events": [{"id": "R1", "kind": "accident", "severity": 3, "lat": 49.11, "lon": -1.22,
             "label": "Accident sur N174", "road": "N174", "text": "Accident, voie de gauche neutralisée",
             "line": [[-1.25, 49.12], [-1.2, 49.1]], "since": 1765440000, "until": 1765460000}]}
```

`kind` : `accident`, `bouchon`, `travaux`, `fermeture`, `autre` ; `severity` : 1 (gêne) à 3 (bloquant).
`line` (facultatif) : début et fin de l'événement, dans le sens de circulation concerné.

## `radars.json` — zones de contrôle

La loi interdit de signaler l'emplacement d'un radar : l'app ne montre que des **zones de contrôle**.
Chaque zone donne un point de référence et ses dimensions ; l'app trace la zone le long de la route
(`docs/js/radars.js`, `zonesAlong`) et ne montre jamais le point lui-même.

```json
{"generated_at": 1765450000, "format_version": 1, "counts": {"zone": 3000, "troncon": 120, …},
 "zones": [
  {"id": "12001", "kind": "zone", "sub": "etd", "road": "RN88", "speed": 90, "p": [4.2526, 45.361], "len": 2000,
   "cap": 52, "sens": "1", "sens_src": "officiel+ign", "dir": "St Ferreol D Auroure Vers St Etienne"},
  {"id": "20006", "kind": "troncon", "p": [6.0104, 47.2155], "p2": [6.03, 47.23], "len": 1800, "margin": 700, …},
  {"id": "13000", "kind": "carrefour", "sub": "feu", "p": […], "before": 250, "after": 50, "sens": "inconnu"},
  {"id": "I_01_001", "kind": "itineraire", "sub": "itineraire", "line": [[lon, lat], …]}]}
```

| `kind` | Radars | Zone signalée |
| :--- | :--- | :--- |
| `zone` | fixes, discriminants, tourelles, urbains (`sub` : `etf`, `etd`, `ett`, `etu`, `osm` = connu d'OpenStreetMap seulement) | `len` mètres centrés sur `p` (600 m à ≤ 50 km/h, 1,2 km à 70, 2 km à 80-90, 3 km à 110, 4 km à 130) |
| `troncon` | vitesse moyenne | de `margin` (700 m) avant l'entrée `p` à 700 m après la sortie `p2` (ou `p` + `len` si la sortie est inconnue) |
| `carrefour` | feux rouges (`feu`), passages à niveau (`passage-niveau`) | de `before` (250 m) avant à `after` (50 m) après : « carrefour contrôlé » |
| `itineraire` | itinéraires à radars déplaçables (autonomes, de chantier, zones sécurisées) | toute la route `line` |

L'app ajoute des zones `chantier` (« contrôle possible ») sur les travaux de `traffic.json`.

**Sens contrôlé** : `sens` = `"1"` (un seul sens, de cap `cap` en degrés), `"double"` ou `"inconnu"` (signalé dans
les deux sens). `sens_src` dit d'où il vient, par ordre de confiance : `osm` (relation `type=enforcement`
from → device, ou tag `direction`), `officiel+ign` (libellé « A vers B » de la fiche officielle, communes
géocodées par la Géoplateforme IGN), `officiel` (« double sens »).

Sources : carte des radars de la Sécurité routière (liste, fiches, itinéraires), data.gouv.fr « Liste des radars
fixes en France » (ministère de l'Intérieur), © contributeurs OpenStreetMap (ODbL), Géoplateforme IGN.
Les fiches officielles (une requête par radar) sont lues petit à petit et gardées dans `radars-cache.json` :
après le premier passage, il faut une à deux heures pour que tous les sens soient connus.
