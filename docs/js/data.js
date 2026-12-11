// Chargement des données produites par le pipeline GTFS (docs/data/).
// Format : voir docs/data/FORMAT.md (produit par le pipeline).
// Tant que le pipeline n'a pas publié docs/data/networks.json,
// l'app retombe sur le jeu d'exemple de docs/sample-data/.
// Dans l'APK Android (Capacitor), les données embarquées vieillissent :
// on tente d'abord celles publiées chaque nuit sur GitHub Pages
// (URL du dépôt renommé WestGo, puis l'ancienne OuestGo).
import { isFakeStop } from './raptor.js';

export { isFakeStop };
const PAGES_DATA = ['https://spacer3154.github.io/WestGo/data/', 'https://spacer3154.github.io/OuestGo/data/'];
const isNative = !!globalThis.Capacitor?.isNativePlatform?.();
const DATA_ROOTS = isNative ? [...PAGES_DATA, 'data/', 'sample-data/'] : ['data/', 'sample-data/'];

let root = null;
const cache = new Map();

// timeoutMs : un réseau qui ne répond pas (Wi-Fi faible, portail captif) ne doit pas bloquer l'app.
async function fetchJson(url, timeoutMs = 0) {
  const ctl = timeoutMs && typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function loadNetworks() {
  for (const r of DATA_ROOTS) {
    try {
      const index = await fetchJson(`${r}networks.json`, PAGES_DATA.includes(r) ? 8000 : 0);
      root = r;
      return { ...index, sample: index.sample || r === 'sample-data/' };
    } catch {
      // essaie la racine suivante
    }
  }
  throw new Error('Aucune donnée réseau disponible');
}

async function load(path) {
  const url = root + path;
  if (!cache.has(url)) {
    cache.set(url, fetchJson(url).catch((e) => { cache.delete(url); throw e; }));
  }
  return cache.get(url);
}

export async function loadNetwork(network) {
  const [stops, routes] = await Promise.all([load(network.files.stops), load(network.files.routes)]);
  const routesById = new Map(routes.map((r) => [r.id, r]));
  stops.forEach(isFakeStop);
  return { ...network, stops, routes, routesById };
}

export function loadCalendar(network) {
  return network.files.calendar ? load(network.files.calendar) : Promise.resolve(null);
}

export function loadDepartures(network, stopId) {
  if (!network.files.departures) return Promise.resolve(null);
  return load(`${network.files.departures}${encodeURIComponent(stopId)}.json`);
}

export function stopsToGeoJSON(network) {
  return {
    type: 'FeatureCollection',
    features: network.stops.map((s) => {
      const first = network.routesById.get(s.routes?.[0]);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
        properties: { id: s.id, name: s.name, color: first?.color || '#2ec4b6' },
      };
    }),
  };
}

// Recherche tolérante aux accents et à la casse.
export const normalize = (s) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

// Courses par ligne (patterns), produit par le pipeline itinéraire : files.timetable (optionnel).
export function loadTimetable(network) {
  return network.files?.timetable ? load(network.files.timetable) : Promise.resolve(null);
}

export function loadShapes(network) {
  return network.files?.shapes ? load(network.files.shapes) : Promise.resolve(null);
}

// Fichier quelconque d'un réseau (ex. network.files.timetable), mis en cache comme les autres.
export async function loadFile(path) {
  if (root === null) await loadNetworks();
  return load(path);
}
