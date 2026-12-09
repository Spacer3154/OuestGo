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
      "departures": "bibus/departures/"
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

## `bikes.json` — vélos et trottinettes en libre-service

```json
{"generated_at": "…", "systems": [
  {"id": "velozef", "name": "VéloZef", "city": "Brest", "gbfs": "https://…/gbfs.json"}]}
```

Seulement la liste des flux : l'app lit le `gbfs` (temps réel, CORS selon l'opérateur) pour
trouver `station_information` / `station_status` ou `free_bike_status`.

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
