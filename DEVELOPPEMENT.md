# Développer WestGo

La PWA est servie telle quelle par GitHub Pages depuis le dossier `docs/` : pas de build, pas de dépendance npm.

## Lancer en local

```bash
cd docs
python3 -m http.server 8000
# puis ouvrir http://localhost:8000
```

Le Service Worker fonctionne sur `localhost`. Pour voir une modification de la coquille, rechargez deux fois ou cochez « Update on reload » dans les DevTools (onglet Application).

## Structure

| Chemin | Rôle |
| :--- | :--- |
| `docs/index.html` | Page unique de l'app |
| `docs/css/app.css` | Styles (clair/sombre automatique) |
| `docs/js/app.js` | Carte MapLibre, fiche arrêt, recherche, favoris |
| `docs/js/data.js` | Chargement des JSON du pipeline (`docs/data/`, repli sur `docs/sample-data/`) |
| `docs/js/schedule.js` | Calcul des prochains départs théoriques (gère les horaires après minuit) |
| `docs/js/itinerary.js` | Écran Itinéraire : départ/arrivée (arrêts, GPS, adresses), heure, trajets, tracé sur la carte |
| `docs/js/guidance.js` | Guidage GPS pas à pas pendant un trajet : suivi de position, arrêts restants, alerte de descente (vibration, bip, voix), repli sur les horaires sans GPS |
| `docs/js/background.js` | APK Android : pont vers le service de guidage en arrière-plan (GPS écran éteint, notification « Guidage », alertes vibration/bip/voix natives) ; envoie aussi le plan du trajet au suivi natif (`GuidanceTracker.java`), qui fait vivre la notification, les étapes et les alertes de descente quand Android gèle le JavaScript de l'app en arrière-plan |
| `docs/js/raptor.js` | Calcul d'itinéraire (algorithme RAPTOR) sur les `timetable.json`, multi-réseaux, correspondances à pied |
| `docs/js/disruptions.js` | Info trafic dans le calcul d'itinéraire : arrêts non desservis (le véhicule passe sans s'arrêter), courses supprimées, fins de service anticipées, alertes affichées par tronçon |
| `docs/js/geocode.js` | Recherche d'adresses postales et de lieux (entreprises, supermarchés, institutions, monuments), gratuite et sans clé : Géoplateforme IGN (adresses + index `poi`) et Photon / OpenStreetMap |
| `docs/js/co2.js` | Empreinte carbone des trajets avec les facteurs d'émission de l'ADEME (Impact CO2, périmètre complet), comparée à la voiture thermique ; valeurs embarquées (hors-ligne) |
| `docs/js/car.js` | « Ma voiture » : profil du véhicule (modèle, catégorie, thermique / hybride / hybride rechargeable / bi-carburation Essence+GPL ou E85 / électrique), prix à la pompe (flux officiel data.economie.gouv.fr, moyenne à 25 km, repli sur des prix indicatifs), coût et CO2 d'un trajet en voiture, prix estimé des tickets de transport |
| `docs/js/mycar.js` | Écran « Ma voiture » (`#/ma-voiture`) |
| `docs/js/carroute.js` | Itinéraires voiture : options « Éviter » (péages, autoroutes, ferries, tunnels) et vitesses jeune permis ; jusqu’à 4 variantes (Géoplateforme IGN : le plus rapide, sans autoroute, le plus court ; OSRM : le plus rapide et ses variantes, péages), dénivelé (altimétrie IGN), trafic estimé selon l'heure, événements routiers, risque d'accident relatif, note et étiquettes (Recommandé, Le plus rapide…) |
| `docs/js/carguide.js` | Guidage voiture : consignes vocales, heure d'arrivée recalculée en continu (allure constatée), recalcul hors tracé, vérification toutes les 5 min (événements, itinéraire plus rapide) ; plan `mode: 'drive'` envoyé au natif (Android Auto) |
| `docs/js/roadhooks.js` | Points d'accroche partagés : fournisseurs d'événements routiers (`registerRoadEventsProvider`) et accroches du guidage voiture (`registerDriveHook`, pour les radars / zones de contrôle) |
| `docs/js/radars.js` | Voiture : zones de contrôle radar (jamais l'emplacement d'un radar) le long d'un tracé (`zonesAlong`), bandeau et annonce vocale pendant le guidage voiture, couche de carte |
| `docs/js/roadtraffic.js` | Voiture : trafic routier Bison Futé (accidents, bouchons, travaux, fermetures) pour le calcul et le guidage voiture, couche de carte |
| `docs/js/roadgeo.js` | Géométrie le long d'un tracé routier (projection, distances, découpe) |
| `docs/js/vigilance.js` | Vigilance Météo-France sur l'accueil (département de la position GPS), notifications à chaque hausse |
| `docs/css/itinerary.css` | Styles de l'écran Itinéraire (chargés par `itinerary.js`) |
| `docs/js/db.js` | IndexedDB : favoris, réglages, export/import JSON |
| `docs/sw.js` | Service Worker : coquille en cache, données en « réseau d'abord », tuiles en « cache d'abord » |
| `docs/manifest.webmanifest` | Manifest PWA (installable) |
| `docs/vendor/maplibre-gl/` | MapLibre GL JS 5.24.1 embarqué (fonctionne hors-ligne, licence BSD-3) |
| `docs/sample-data/` | Jeu d'exemple Bibus (approximatif) utilisé tant que `docs/data/networks.json` n'existe pas |

## Données

Le pipeline GTFS nocturne écrit dans `docs/data/` (format décrit dans `docs/data/FORMAT.md`) :
`networks.json`, puis par réseau `stops.json`, `routes.json`, `calendar.json`, `departures/<stop_id>.json`,
`timetable.json` (courses, pour l'itinéraire et les fiches ligne) et `shapes.json` (tracés).

### Calcul d'itinéraire

Tout se passe sur l'appareil, sans serveur : `itinerary.js` charge les `timetable.json` des réseaux dont la zone
contient le départ ou l'arrivée (réseau urbain + cars régionaux + TER/SNCF), puis `raptor.js` cherche les trajets
(au plus 5 véhicules, correspondances à pied jusqu'à 450 m, y compris entre deux réseaux). L'info trafic
du moment (`alerts.js`) est appliquée par `disruptions.js` : arrêts non desservis évités, courses supprimées retirées. Seule la recherche
d'adresses passe par Internet (Géoplateforme IGN, Photon) ; les arrêts et le calcul fonctionnent hors-ligne
une fois les horaires en cache.
Dès que `docs/data/networks.json` est publié, l'app l'utilise à la place du jeu d'exemple.

### Vigilance météo

Le relais `pipeline/vigilance_relay.py` (workflow *Relais info trafic*, toutes les ~10 min) lit la carte de
vigilance de l'API Météo-France « DPVigilance » et publie `vigilance.json` sur la branche `realtime`.
L'API demande un compte gratuit sur [portail-api.meteofrance.fr](https://portail-api.meteofrance.fr) :
s'abonner à l'API *Données Publiques Vigilance*, générer une clé (« API Key ») et l'ajouter dans
*Settings → Secrets and variables → Actions* sous le nom `METEOFRANCE_API_KEY` (ou bien l'identifiant
d'application OAuth2 sous `METEOFRANCE_APPLICATION_ID`). Sans clé, l'accueil n'affiche simplement pas de bandeau.

L'app retrouve le département à partir de la position (Géoplateforme IGN) et notifie chaque hausse de
niveau. Dans l'APK, `VigilancePlugin` / `VigilanceWorker` refont la vérification toutes les ~30 min app fermée.

### Radars et trafic routier

Le relais `pipeline/roads_relay.py` (même workflow, toutes les ~10 min) publie `roads/traffic.json` (Bison Futé,
réseau national non concédé) et `roads/radars.json` (zones de contrôle) sur la branche `realtime`. Format et
règles des zones : `docs/data/ROADS.md`. Aucune clé n'est nécessaire.

## Mise en ligne

Settings → Pages → *Deploy from a branch* → `main` / `docs`. L'app est alors servie sur `https://<compte>.github.io/WestGo/`.

À chaque modification des fichiers de la coquille, incrémentez `VERSION` dans `docs/sw.js`.

## Application Android (APK)

La même PWA est emballée en app Android avec [Capacitor](https://capacitorjs.com/) (dossier `android/`). Version minimale : **Android 8.0** (API 26).

- **Publier une version** : changez `"version"` dans `package.json` (ex. `0.2.0`) et fusionnez sur `main`. Le workflow *APK Android* construit l'APK, crée le tag `v0.2.0` et la release GitHub avec l'APK.
- **Chaque PR** qui touche l'app produit une APK de test, téléchargeable dans les artefacts du run.
- **Signature** : sans secrets, l'APK est signée avec une clé de debug jetable (il faut désinstaller avant chaque mise à jour). Pour une signature stable, ajoutez dans *Settings → Secrets and variables → Actions* :
  - `ANDROID_KEYSTORE_BASE64` : le keystore encodé en base64 (alias de clé `westgo`) ;
  - `ANDROID_KEYSTORE_PASSWORD` : son mot de passe (même mot de passe pour la clé).
- **Données** : l'APK lit les horaires publiés chaque nuit sur GitHub Pages (`https://spacer3154.github.io/WestGo/data/`), avec repli sur les données embarquées au moment du build.
- **En local** (Node 24, JDK 21, SDK Android) : `npm ci && npx cap sync android && cd android && ./gradlew assembleDebug`.

### Android Auto

L'APK déclare un écran Android Auto de catégorie *navigation* (bibliothèque `androidx.car.app`) :

| Fichier | Rôle |
| :--- | :--- |
| `CarEntryService.java` / `CarNavSession.java` | Point d'entrée Android Auto (manifeste) et session |
| `CarNavScreen.java` | Gabarit de navigation : manœuvre voiture, prochain arrêt en transports, heure d'arrivée, alertes, bouton « Arrêter », tableau de bord du véhicule |
| `CarMap.java` | Carte dessinée sur la surface de la voiture : Plan IGN (Géoplateforme, sans clé, cache disque), tracé, zones de contrôle, incidents, position |
| `CarHub.java` | Relais entre le guidage du téléphone (plugin `BackgroundGuidance`, `GuidanceService`) et l'écran de la voiture |
| `CarDrive.java` | Guidage voiture natif : calage GPS sur le tracé, prochaine manœuvre, zones à venir ; prend le relais de la notification et de la voix quand le JavaScript est gelé |

Le guidage reste lancé depuis le téléphone ; la voiture affiche le trajet en cours. Pour un trajet en voiture,
le plan natif (`setNativePlan`) porte `mode: 'drive'` et une étape `{ kind: 'drive', geom: [[lat, lon]], maneuvers: [{ i, type, modifier, exit, name, text }] }`
(format OSRM), plus `zones` (zones de contrôle de `radars.js`, jamais de position de radar) et `traffic` (`roadtraffic.js`).
Les alertes natives à clé (`man-<n>-far`, `man-<n>-near`, `zone-<id>`) ne sont dites qu'une fois, que ce soit par le JavaScript ou par le natif.

**Activer WestGo dans Android Auto** (application hors Play Store) :
1. Sur le téléphone, ouvrir les paramètres d'Android Auto (*Paramètres → Appareils connectés → Préférences de connexion → Android Auto*).
2. Toucher dix fois *Version* (en bas) pour débloquer les paramètres développeur, accepter.
3. Menu ⋮ → *Paramètres pour les développeurs* → cocher **Sources inconnues**.
4. Rebrancher le téléphone à la voiture : WestGo apparaît dans le lanceur d'Android Auto (sinon : *Personnaliser le lanceur* dans les paramètres d'Android Auto).

Pour tester sans voiture : l'émulateur *Desktop Head Unit* (DHU) du SDK Android, avec une APK de test (non signée en release, tous les hôtes sont acceptés).

