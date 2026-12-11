// Service Worker WestGo : coquille de l'app en cache, données réseau et carte disponibles hors-ligne.
// Pensez à incrémenter VERSION à chaque modification des fichiers de la coquille.
const VERSION = 'v45';
const SHELL_CACHE = `westgo-shell-${VERSION}`;
const DATA_CACHE = 'westgo-data';
const MAP_CACHE = 'westgo-map';
const MAP_CACHE_MAX = 3000; // tuiles, polices, sprites

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/data.js',
  'js/db.js',
  'js/schedule.js',
  'js/networks.js',
  'js/lines.js',
  'js/ui.js',
  'js/update.js',
  'js/alerts.js',
  'js/realtime.js',
  'js/itinerary.js',
  'js/guidance.js',
  'js/presence.js',
  'js/background.js',
  'js/raptor.js',
  'js/disruptions.js',
  'js/geocode.js',
  'js/co2.js',
  'js/logos.js',
  'js/vigilance.js',
  'js/car.js',
  'js/carroute.js',
  'js/carguide.js',
  'js/roadhooks.js',
  'js/mycar.js',
  'js/stations.js',
  'js/stationspage.js',
  'js/roadgeo.js',
  'js/roadtraffic.js',
  'js/radars.js',
  'css/itinerary.css',
  'vendor/maplibre-gl/maplibre-gl.js',
  'vendor/maplibre-gl/maplibre-gl.css',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/favicon-32.png',
];

// Fichiers mis en cache s'ils existent (un échec n'empêche pas l'installation).
const OPTIONAL = [];

const MAP_HOSTS = ['tiles.openfreemap.org'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((c) => c.addAll(SHELL).then(() => Promise.allSettled(OPTIONAL.map((f) => c.add(f)))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('westgo-shell-') && k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (MAP_HOSTS.includes(url.hostname)) {
    // Tuiles, polices et sprites (URL versionnées) : cache d'abord.
    // Style et TileJSON : réseau d'abord, pour suivre les mises à jour d'OpenFreeMap.
    const immutable = /\.(pbf|png|webp)$/.test(url.pathname) || url.pathname.startsWith('/sprites/');
    event.respondWith(immutable ? cacheFirst(req, MAP_CACHE, MAP_CACHE_MAX) : networkFirst(req, MAP_CACHE));
    return;
  }

  // App Android : données fraîches lues sur GitHub Pages, gardées pour le hors-ligne.
  if (url.hostname === 'spacer3154.github.io' && url.pathname.includes('/data/')) {
    event.respondWith(networkFirst(req, DATA_CACHE));
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Données GTFS : réseau d'abord (horaires frais), cache en secours hors-ligne.
  if (url.pathname.includes('/data/') || url.pathname.includes('/sample-data/')) {
    event.respondWith(networkFirst(req, DATA_CACHE));
    return;
  }

  // Navigation : renvoie la coquille hors-ligne.
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match('index.html', { ignoreSearch: true })));
    return;
  }

  // Coquille : réseau d'abord (dans l'APK, les fichiers sont locaux et instantanés ; en ligne, on a
  // toujours la dernière version), cache en secours hors-ligne. Avec « cache d'abord », une APK mise à
  // jour continuait d'afficher l'ancienne interface gardée en cache.
  event.respondWith(networkFirst(req, SHELL_CACHE));
});

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (e) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw e;
  }
}

async function cacheFirst(req, cacheName, max) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    trim(cache, max);
  }
  return res;
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const update = fetch(req)
    .then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => hit);
  return hit || update;
}

// Supprime les entrées les plus anciennes au-delà de max (ordre d'insertion).
async function trim(cache, max) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}
