# Format des données WestGo (`docs/data/`)

Fichiers générés chaque nuit par `pipeline/build.py` (workflow `.github/workflows/gtfs-nightly.yml`)
à partir des GTFS listés dans `pipeline/sources.toml`.

**Ces fichiers ne sont pas dans git** (~250 Mo pour ~70 réseaux) : le workflow les génère puis publie
`docs/` sur GitHub Pages. Ils sont lisibles sur `https://spacer3154.github.io/WestGo/data/…`.
En local, lancer `python pipeline/build.py --only bibus` pour en produire (sinon la PWA utilise
`docs/sample-data/`).

Tous les fichiers sont du JSON UTF-8 compact. Les chemins sont relatifs à `docs/data/`.
GitHub Pages les sert compressés (gzip), le poids réel transféré est environ 5 fois plus faible.

## `networks.json` — index des réseaux

```json
{
  "format_version": 1,
  "generated_at": "2026-12-09T02:15:00Z",
  "networks": [{
    "id": "bibus",
    "name": "Bibus",
    "city": "Brest",
    "region": "bretagne",
    "center": [-4.48086, 48.3994],
    "bbox": [-4.62233, 48.34168, -4.3394, 48.45712],
    "files": {
      "stops": "bibus/stops.json",
      "routes": "bibus/routes.json",
      "calendar": "bibus/calendar.json",
      "departures": "bibus/departures/",
      "timetable": "bibus/timetable.json",
      "shapes": "bibus/shapes.json"
    },
    "feed_start": "2026-12-08",
    "feed_end": "2027-01-03",
    "source": "https://…/medias.zip",
    "updated_at": "2026-12-09T02:15:03Z",
    "counts": {"routes": 69, "stops": 540, "departures": 142341},
    "feed": "bibus"
  }]
}
```

- `region` : `bretagne`, `normandie`, `pays-de-la-loire` ou `national` (SNCF). La liste est triée
  par région puis par nom.
- `city` : texte libre (ville, zone ou type de service), peut être vide.
- `feed` : nom de la source dans `sources.toml` (plusieurs réseaux peuvent venir d'un même agrégat).
- `realtime` (optionnel) : flux GTFS-RT (protobuf) du réseau, vérifiés chaque nuit :
  ```json
  "realtime": {
    "alerts": "https://…",                      // ServiceAlerts : une URL
    "vehicles": "https://…" | ["https://…", …], // VehiclePositions : une URL ou une liste
    "trip_updates": "https://…" | [ … ],        // TripUpdates : idem
    "cors": {"alerts": true, "vehicles": false, "trip_updates": true}
  }
  ```
  Seuls les flux joignables dont les `route_id` / `trip_id` / `stop_id` existent dans ce réseau sont
  publiés (ils correspondent donc aux `id` de `routes.json` et aux `stop_ids` de `stops.json`).
  `cors[k]` = `false` : le serveur n'autorise pas la lecture depuis un navigateur, il faut un relais.
  Un flux peut être partagé par plusieurs réseaux d'un même agrégat (Atoumod) : filtrer par `route_id`.
  Détail par flux (erreurs, flux écartés) : `realtime-report.json`.
- `realtime.alerts_json` (optionnel) : **relais JSON de l'info trafic**, rafraîchi toutes les ~10 min
  par le workflow `alerts-relay.yml` et servi par raw.githubusercontent.com (CORS ouvert, donc
  lisible même quand le flux d'origine ne l'est pas) :
  ```json
  {"generated_at": 1765350000, "source": "https://…", "alerts": [
    {"id": "…", "routes": ["02"], "stops": [], "entities": [{"route": "02", "stop": null}], "title": "Ligne 2 - Déviation", "text": "…",
     "url": "", "start": 1765000000, "end": null, "cause": "CONSTRUCTION", "effect": "DETOUR"}],
   "temporary_stops": [
    {"id": "TMP1", "name": "Arrêt provisoire Liberté", "lat": 48.39, "lon": -4.48, "routes": [],
     "replaces": ["LIBE1"], "start": 1765321200, "end": 1765580399, "alert_id": "…"}]}
  ```
  La source est le plus souvent un flux GTFS-RT ServiceAlerts ; pour les réseaux sans GTFS-RT elle
  peut être un flux **SIRI SituationExchange** officiel (Okina, open data) ou le **scraping SSR** de la
  page info-trafic publique du réseau (rendu côté serveur, pas d'API privée ni de navigateur), les
  lignes affichées étant rattachées aux `routes.json[].id` via `routes_url`. Plusieurs sources d'un
  même réseau sont fusionnées (ex. Twisto : SIRI Okina + page publique `start.twisto.fr`), déduplication
  par contenu. `start` / `end` en secondes Unix (`null` = sans borne), alertes terminées déjà retirées.
  `routes` / `stops` = identifiants GTFS (`routes.json[].id`, `stops.json[].stop_ids`).
  `entities` : couples `informed_entity` tels que cités par le flux (`route` et/ou `stop`, l'autre à `null`),
  pour savoir quel arrêt est touché sur quelle ligne. `routes` / `stops` restent les unions à plat.
  `temporary_stops` (absent si aucun) : arrêts provisoires tirés des entités GTFS-RT expérimentales
  `Stop` + `TripModifications` (flux d'alertes et autres flux temps réel du réseau). `replaces` = arrêts
  GTFS non desservis, `start` / `end` = premier et dernier jour concerné (heure de Paris), `alert_id` =
  alerte liée ou `null`. `routes` est vide quand le flux ne cite que des courses : le déduire au besoin.
  `cause` / `effect` : valeurs GTFS-RT (`DETOUR`, `NO_SERVICE`, `STRIKE`, `WEATHER`…) ou `null`.
  Autre source possible : un **flux RSS public** du réseau (`[rss.<id>]`, ex. Astuce
  `https://www.myastuce.fr/fr/rss/rss-feed/disruptions`), lignes rattachées comme pour le scraping.
  **Arrêts non desservis cités seulement dans le texte** (« Arrêts non desservis : A et B »,
  « L'arrêt "COMMUNE - Nom" ne sera pas desservi », « Arrêts de A à B non desservis ») : le relais les
  retrouve dans `stops.json` (et, pour une plage, dans l'ordre des arrêts de `timetable.json`) et les
  ajoute à `entities` / `stops` ; `closed_from_text` liste alors les noms d'arrêts retenus.

- `center`, `bbox` : ordre **[lon, lat]** (convention MapLibre / GeoJSON).
- `feed_start` / `feed_end` : validité du GTFS source. Si `feed_end` est dépassée, afficher un avertissement.
- Un réseau dont la mise à jour a échoué garde les données de la veille (son `updated_at` ne bouge pas).

## `<id>/routes.json` — lignes

```json
[{"id": "A", "short_name": "A", "long_name": "Porte de PLOUZANÉ - Portes de GOUESNOU / GUIPAVAS",
  "type": 0, "color": "#DE007E", "text_color": "#FFFFFF"}]
```

- Trié dans l'ordre d'affichage (`route_sort_order` puis tri naturel du nom court).
- `type` : `route_type` GTFS (0 tram, 1 métro, 2 train, 3 bus, 4 bateau, 6 téléphérique, …).
- Couleurs toujours au format `#RRGGBB` (défaut `#808080` / `#FFFFFF`).

## `<id>/stops.json` — arrêts

```json
[{"id": "4MOULI", "name": "4 Moulins", "lat": 48.3826, "lon": -4.51241,
  "routes": ["06", "N2"], "stop_ids": ["4MOULI_1", "4MOULI_2"]}]
```

- Un élément = un **arrêt regroupé** : la `parent_station` GTFS si elle existe, sinon les quais
  de même nom à moins de 400 m (ex. les deux sens d'un arrêt de bus, ou tram + bus).
- `id` : identifiant stable, uniquement `[A-Za-z0-9_-]`, utilisable tel quel comme nom de fichier.
- `lat`, `lon` : 5 décimales (~1 m).
- `routes` : `id` des lignes desservant l'arrêt.
- `stop_ids` : `stop_id` GTFS d'origine des quais (utile pour rapprocher le temps réel GTFS-RT / SIRI).

## `<id>/calendar.json` — jours de circulation

```json
{"services": ["02-Dimanche-1-B_SEPT26-0000001-", "…"],
 "dates": {"2026-12-09": [2, 3, 5, 9], "2026-12-10": [2, 3, 9]}}
```

- `services` : liste des services, référencés **par index** dans les fichiers de départs.
  Un service peut regrouper plusieurs `service_id` GTFS séparés par `|` (un même départ publié
  sous plusieurs calendriers n'est écrit qu'une fois). L'app n'a pas besoin de lire ces textes.
- `dates` : pour chaque jour (heure de Paris) des 60 prochains jours, index des services actifs.
  Un jour absent = aucun service.
- Seuls les départs qui circulent au moins un jour de cette fenêtre sont publiés.

## `<id>/departures/<stop_id>.json` — départs d'un arrêt

```json
{"stop_id": "4MOULI",
 "headsigns": ["Lantel", "Porte de Gouesnou"],
 "d": [[408, "15", 0, 41], [409, "15", 1, 44]]}
```

Chaque ligne de `d` = `[minutes, route_id, headsign_index, service_index]`, triée par heure :

- `minutes` : minutes depuis minuit **du jour de service**. Peut dépasser 1440 (ex. 1505 = 01:05
  le lendemain, pour un service de la veille).
- `route_id` : `id` dans `routes.json`.
- `headsign_index` : index dans `headsigns` (direction affichée).
- `service_index` : index dans `calendar.json.services`.

Les arrêts de terminus (descente seule) et les quais à montée interdite ne génèrent pas de départ.
Un arrêt sans aucun départ n'a pas de fichier.

### Algorithme côté app : « prochains départs à l'arrêt X maintenant »

```js
const now = new Date();                       // supposé à l'heure de Paris
const iso = d => d.toLocaleDateString('sv-SE', {timeZone: 'Europe/Paris'});
const today = iso(now);
const yesterday = iso(new Date(now - 864e5));
const nowMin = now.getHours() * 60 + now.getMinutes();
const active = day => new Set(calendar.dates[day] || []);
const [aT, aY] = [active(today), active(yesterday)];
const next = file.d.filter(([m, , , s]) =>
  (aT.has(s) && m >= nowMin) ||              // services du jour
  (aY.has(s) && m - 1440 >= nowMin)          // services de la veille après minuit
).slice(0, 10);
```

## `<id>/fleet.json` — parc de véhicules (facultatif)

```json
{"vehicles": {"T008": {"model": "Alstom Citadis", "length": 33, "doors": 6, "energy": "électrique"}}}
```

Clé = numéro de parc (`vehicle.label` du GTFS-RT, à défaut `vehicle.id`). Présent seulement si
`pipeline/fleet/<id>.toml` existe ; `networks.json` le déclare alors dans `files.fleet`.

## `bikes.json` — vélos et trottinettes en libre-service

```json
{"generated_at": "…", "systems": [
  {"id": "velozef", "name": "VéloZef", "city": "Brest", "gbfs": "https://…/gbfs.json"}]}
```

Seulement la liste des flux : l'app lit le `gbfs` (temps réel, CORS selon l'opérateur) pour
trouver `station_information` / `station_status` ou `free_bike_status`.

## `<id>/timetable.json` — courses (calcul d'itinéraire, fiches ligne)

```json
{"services": ["WK", "SAM"],
 "dates": {"2026-12-09": [0], "2026-12-12": [1]},
 "patterns": [{
   "route": "A", "headsign": "Porte de Gouesnou",
   "stops": [12, 40, 41, 87],
   "offsets": [[0, 2, 3, 6], [0, 2, 4, 8]],
   "trips": [[408, 0, 0], [416, 0, 1]],
   "no_board": [2],
   "shape": 3,
   "platforms": [[1, 48.39112, -4.48602]]
 }]}
```

- `services` / `dates` : calendrier **propre à ce fichier** (un `service_id` GTFS par entrée, pas de
  service combiné), même fenêtre de 60 jours que `calendar.json`.
- Un **pattern** = une ligne (`route`, id de `routes.json`) + une direction (`headsign`) + une suite
  d'arrêts. `stops` contient des **index dans `stops.json`** (le fichier écrit le même jour).
- `trips` : `[minute de départ au 1er arrêt, index de service, index de profil]`, triés par heure.
  Minutes depuis minuit du jour de service (peuvent dépasser 1440, comme pour les départs).
- `offsets[profil][k]` : minutes écoulées entre le 1er arrêt et le k-ième (heure de départ, ou
  d'arrivée si absente ; heures manquantes interpolées). Heure à l'arrêt k = `trip[0] + offsets[trip[2]][k]`.
- Les courses d'un pattern ne se doublent jamais (si une course en double une autre, elle part dans
  un autre pattern de même ligne et direction) : à chaque arrêt, l'ordre des courses est celui de `trips`.
- `no_board` (optionnel) : positions dans `stops` où la montée est interdite. Le dernier arrêt n'est
  jamais un point de montée.
- `shape` (optionnel) : index du tracé dans `shapes.json`.
- `platforms` (optionnel) : `[[position, lat, lon], …]`, position réelle du quai desservi quand elle est à
  plus de 20 m de l'arrêt regroupé de `stops.json` (ex. quai de tram fusionné avec les arrêts de bus du
  même nom). Le guidage et le tracé du trajet utilisent ces positions.

## `<id>/shapes.json` — tracés des lignes

Tableau de chaînes au format [Encoded Polyline](https://developers.google.com/maps/documentation/utilities/polylinealgorithm)
(précision 5, ordre lat/lon), simplifiées à ~8 m. Présent seulement si le GTFS a un `shapes.txt` ;
`networks.json` le déclare alors dans `files.shapes`. Sans tracé, relier les arrêts du pattern.

## Ajouter un réseau

Éditer `pipeline/sources.toml` (une source + un bloc `[[networks]]`), puis lancer :

```sh
python pipeline/build.py --only <id>
python -m unittest discover -s pipeline/tests
```

Les agrégats régionaux (KorriGo Bretagne, Atoumod Normandie, Destinéo Pays de la Loire) sont
déclarés en `[[aggregates]]` et découpés automatiquement en un réseau par agence : une nouvelle
agence publiée dans l'agrégat apparaît d'elle-même. `python pipeline/discover.py` liste les jeux
GTFS et GBFS de transport.data.gouv.fr pour le Grand Ouest.
