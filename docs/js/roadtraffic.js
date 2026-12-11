// Trafic routier : accidents, bouchons, travaux et fermetures sur le réseau routier national non concédé
// (Bison Futé, DATEX II). Les données viennent du relais (pipeline/roads_relay.py, branche `realtime`,
// toutes les ~10 min), voir docs/data/ROADS.md.
//
// - fournit les événements au calcul d'itinéraire voiture (registerRoadEventsProvider de roadhooks.js) ;
// - trafficAlong(coords) : événements sur un tracé voiture, avec leur distance depuis le départ ;
// - pendant le guidage voiture, annonce les accidents, bouchons et fermetures à venir ;
// - couche de carte (addTrafficLayer).
import { getSetting, setSetting } from './db.js';
import { registerRoadEventsProvider, registerDriveHook } from './roadhooks.js';
import { prepareRoute, project, nearBbox, distLabel } from './roadgeo.js';

export const TRAFFIC_URL = 'https://raw.githubusercontent.com/spacer3154/westgo/realtime/roads/traffic.json';
const TTL = 3 * 60 * 1000;
const MAX_AGE = 2 * 3600 * 1000; // au-delà, l'info trafic est trop vieille pour être utilisée

export const TRAFFIC_KINDS = {
  accident: { label: 'Accident', emoji: '💥', color: '#d93025' },
  bouchon: { label: 'Bouchon', emoji: '🚗', color: '#e8710a' },
  fermeture: { label: 'Route fermée', emoji: '⛔', color: '#b3261e' },
  travaux: { label: 'Travaux', emoji: '🚧', color: '#f9ab00' },
  autre: { label: 'Danger', emoji: '⚠️', color: '#9334e6' },
};

let cache = null; // { at, promise }
/** { generated_at, events: [{ id, kind, severity, lat, lon, label, road?, text?, line?, until?, since? }] } ou null. */
export function loadTraffic() {
  if (cache && Date.now() - cache.at < TTL) return cache.promise;
  const promise = (async () => {
    try {
      const res = await fetch(`${TRAFFIC_URL}?t=${Math.floor(Date.now() / TTL)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setSetting('road-traffic', data).catch(() => {});
      return data;
    } catch {
      return getSetting('road-traffic').catch(() => null);
    }
  })().then((data) => {
    if (!Array.isArray(data?.events) || Date.now() - (data.generated_at || 0) * 1000 > MAX_AGE) return null;
    const now = Date.now() / 1000;
    return { ...data, events: data.events.filter((e) => !e.until || e.until > now) };
  });
  cache = { at: Date.now(), promise };
  return promise;
}

const inBbox = (e, [w, s, n2e, n]) => e.lon >= w && e.lon <= n2e && e.lat >= s && e.lat <= n;

/** Événements dans la bbox [o, s, e, n] (format de roadhooks.js). */
export async function trafficIn(bbox) {
  const data = await loadTraffic();
  return (data?.events || []).filter((e) => inBbox(e, bbox) || (e.line && e.line.some(([x, y]) => inBbox({ lon: x, lat: y }, bbox))));
}

/**
 * Événements sur un tracé voiture [[lon, lat], …] : [{ id, lat, lon, kind, severity, label, text?, atM, endM? }],
 * triés par distance depuis le départ. `route` peut être un tracé déjà préparé (prepareRoute).
 */
export async function trafficAlong(coords, { maxM = 60 } = {}) {
  const route = coords?.cum ? coords : prepareRoute(coords || []);
  if (route.coords.length < 2) return [];
  const data = await loadTraffic();
  const out = [];
  for (const e of data?.events || []) {
    const p = [e.lon, e.lat];
    const ends = e.line || [];
    if (!nearBbox(route, p, 2000) && !ends.some((q) => nearBbox(route, q, 200))) continue;
    let hits = project(route, p, maxM);
    if (!hits.length && ends.length) hits = ends.flatMap((q) => project(route, q, maxM));
    if (!hits.length) continue;
    // sens : un événement donné avec from/to n'est retenu que si le tracé va de from vers to
    let atM = hits[0].m;
    let endM;
    if (ends.length === 2) {
      const a = project(route, ends[0], maxM)[0];
      const b = project(route, ends[1], maxM)[0];
      if (a && b) {
        if (b.m < a.m && e.kind !== 'fermeture') continue; // autre sens de circulation
        atM = Math.min(a.m, b.m);
        endM = Math.max(a.m, b.m);
      }
    }
    out.push({ id: e.id, lat: e.lat, lon: e.lon, kind: e.kind, severity: e.severity, label: e.label, text: e.text, atM, endM });
  }
  return out.sort((a, b) => a.atM - b.atM);
}

registerRoadEventsProvider((bbox) => trafficIn(bbox).then((list) => list.map((e) => ({
  lat: e.lat, lon: e.lon, kind: e.kind, severity: e.severity, label: e.label, until: e.until, line: e.line,
}))));

// ---------------------------------------------------------------- guidage voiture

const ANNOUNCE = { accident: 2500, fermeture: 3000, bouchon: 2500, autre: 1500 }; // distance d'annonce (m)

const drive = { route: null, events: [], said: new Set(), ctx: null, timer: null };

async function refreshDrive() {
  if (!drive.route) return;
  try { drive.events = await trafficAlong(drive.route); } catch { drive.events = []; }
}

registerDriveHook({
  start(ctx) {
    drive.ctx = ctx;
    drive.route = prepareRoute(ctx?.route?.coords || []);
    // drive.said est gardé : pas de nouvelle annonce du même événement après un recalcul d'itinéraire
    refreshDrive();
    clearInterval(drive.timer);
    drive.timer = setInterval(refreshDrive, TTL);
  },
  position(p) {
    if (!drive.route || !Number.isFinite(p?.progressM)) return;
    for (const e of drive.events) {
      const ahead = e.atM - p.progressM;
      const limit = ANNOUNCE[e.kind];
      if (!limit || ahead < 0 || ahead > limit) continue;
      const key = `t-${e.id}`;
      if (drive.said.has(key)) continue;
      drive.said.add(key);
      const what = e.kind === 'bouchon' ? (e.severity >= 3 ? 'Bouchon' : 'Ralentissement') : TRAFFIC_KINDS[e.kind].label;
      drive.ctx?.speak?.(`${what} signalé dans ${distLabel(ahead).replace('km', 'kilomètres').replace(' m', ' mètres')}.`, `traffic-${e.id}`);
    }
  },
  stop() {
    clearInterval(drive.timer);
    Object.assign(drive, { route: null, events: [], said: new Set(), ctx: null, timer: null });
  },
});

// ---------------------------------------------------------------- carte

const empty = { type: 'FeatureCollection', features: [] };

/** Couche « trafic routier » sur une carte MapLibre (se met à jour toutes les 3 min). Renvoie une fonction d'arrêt. */
export function addTrafficLayer(map, { before } = {}) {
  if (map.getSource('road-traffic')) return () => {};
  map.addSource('road-traffic', { type: 'geojson', data: empty });
  map.addLayer({
    id: 'road-traffic-line', type: 'line', source: 'road-traffic', filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 5, 'line-opacity': 0.7 },
  }, before);
  map.addLayer({
    id: 'road-traffic', type: 'circle', source: 'road-traffic', filter: ['==', ['geometry-type'], 'Point'], minzoom: 7,
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 4, 13, 8], 'circle-color': ['get', 'color'],
      'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 },
  }, before);
  const update = async () => {
    const data = await loadTraffic();
    const features = [];
    for (const e of data?.events || []) {
      const props = { id: e.id, kind: e.kind, label: e.label, text: e.text || '', color: TRAFFIC_KINDS[e.kind]?.color || '#666' };
      features.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [e.lon, e.lat] } });
      if (e.line) features.push({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: e.line } });
    }
    map.getSource('road-traffic')?.setData({ type: 'FeatureCollection', features });
  };
  update();
  const timer = setInterval(update, TTL);
  return () => clearInterval(timer);
}

/** Texte d'un événement de la couche (clic sur la carte). */
export function trafficPopupText(props) {
  const k = TRAFFIC_KINDS[props.kind] || TRAFFIC_KINDS.autre;
  return `${k.emoji} ${props.label}${props.text ? ` : ${props.text}` : ''}`;
}

