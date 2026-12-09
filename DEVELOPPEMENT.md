# Développer OuestGo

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
| `docs/js/db.js` | IndexedDB : favoris, réglages, export/import JSON |
| `docs/sw.js` | Service Worker : coquille en cache, données en « réseau d'abord », tuiles en « cache d'abord » |
| `docs/manifest.webmanifest` | Manifest PWA (installable) |
| `docs/vendor/maplibre-gl/` | MapLibre GL JS 5.24.1 embarqué (fonctionne hors-ligne, licence BSD-3) |
| `docs/sample-data/` | Jeu d'exemple Bibus (approximatif) utilisé tant que `docs/data/networks.json` n'existe pas |

## Données

Le pipeline GTFS nocturne écrit dans `docs/data/` (format décrit dans `docs/data/FORMAT.md`) :
`networks.json`, puis par réseau `stops.json`, `routes.json`, `calendar.json` et `departures/<stop_id>.json`.
Dès que `docs/data/networks.json` est publié, l'app l'utilise à la place du jeu d'exemple.

## Mise en ligne

Settings → Pages → *Deploy from a branch* → `main` / `docs`. L'app est alors servie sur `https://<compte>.github.io/OuestGo/`.

À chaque modification des fichiers de la coquille, incrémentez `VERSION` dans `docs/sw.js`.

## Application Android (APK)

La même PWA est emballée en app Android avec [Capacitor](https://capacitorjs.com/) (dossier `android/`). Version minimale : **Android 8.0** (API 26).

- **Publier une version** : changez `"version"` dans `package.json` (ex. `0.2.0`) et fusionnez sur `main`. Le workflow *APK Android* construit l'APK, crée le tag `v0.2.0` et la release GitHub avec l'APK.
- **Chaque PR** qui touche l'app produit une APK de test, téléchargeable dans les artefacts du run.
- **Signature** : sans secrets, l'APK est signée avec une clé de debug jetable (il faut désinstaller avant chaque mise à jour). Pour une signature stable, ajoutez dans *Settings → Secrets and variables → Actions* :
  - `ANDROID_KEYSTORE_BASE64` : le keystore encodé en base64 (alias de clé `ouestgo`) ;
  - `ANDROID_KEYSTORE_PASSWORD` : son mot de passe (même mot de passe pour la clé).
- **Données** : l'APK lit les horaires publiés chaque nuit sur GitHub Pages (`https://spacer3154.github.io/OuestGo/data/`), avec repli sur les données embarquées au moment du build.
- **En local** (Node 24, JDK 21, SDK Android) : `npm ci && npx cap sync android && cd android && ./gradlew assembleDebug`.
