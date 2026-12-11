// Tous les réseaux fusionnés : plus de sélecteur, on charge les réseaux utiles autour de
// l'utilisateur (ou de la carte) et on cherche dans tous à la fois.
import { loadNetworks, loadNetwork, normalize, isFakeStop } from './data.js';

const MERGE_RADIUS_M = 300; // arrêts de même nom à moins de 300 m (réseaux différents) = un seul lieu
const CONCURRENCY = 4;

export const nets = {
  index: null, // contenu de networks.json
  byId: new Map(), // id -> entrée networks.json
  loaded: new Map(), // id -> réseau chargé (stops, routes…)
  loading: new Map(), // id -> Promise
  listeners: new Set(),
};

export async function initNetworks() {
  nets.index = await loadNetworks();
  nets.byId = new Map(nets.index.networks.map((n) => [n.id, n]));
  return nets.index;
}

export const onNetworkLoaded = (fn) => {
  nets.listeners.add(fn);
  return () => nets.listeners.delete(fn);
};

export function ensure(id) {
  if (nets.loaded.has(id)) return Promise.resolve(nets.loaded.get(id));
  if (!nets.loading.has(id)) {
    const meta = nets.byId.get(id);
    if (!meta) return Promise.reject(new Error(`Réseau inconnu : ${id}`));
    const p = loadNetwork(meta)
      .then((net) => {
        net.stopsById = new Map(net.stops.map((s) => [s.id, s]));
        net.routeOrder = new Map(net.routes.map((r, i) => [r.id, i]));
        for (const s of net.stops) {
          s.n = normalize(s.name);
          // « BREST Hôtel de Ville » (car régional) ~ « Hôtel de Ville » (réseau urbain)
          s.k = normalize(s.name.replace(/^\p{Lu}{3,}(?:[ -]\p{Lu}{2,})*\s+(?=\S*\p{Ll})/u, ''));
        }
        nets.loaded.set(id, net);
        nets.loading.delete(id);
        nets.listeners.forEach((fn) => fn(net));
        return net;
      })
      .catch((e) => {
        nets.loading.delete(id);
        throw e;
      });
    nets.loading.set(id, p);
  }
  return nets.loading.get(id);
}

// ---------- Géographie ----------
export function distance(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export const formatDistance = (m) => (m < 1000 ? `${Math.round(m / 10) * 10 || 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',')} km`);

const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);

// Réseaux dont l'emprise (élargie de margin degrés, ~2 km) contient le point, du plus local au plus étendu.
export function networksAt(lon, lat, margin = 0.02) {
  return (nets.index?.networks || [])
    .filter((n) => n.bbox && lon >= n.bbox[0] - margin && lon <= n.bbox[2] + margin && lat >= n.bbox[1] - margin && lat <= n.bbox[3] + margin)
    .sort((a, b) => area(a.bbox) - area(b.bbox));
}

export function networksInBounds([w, s, e, n]) {
  return (nets.index?.networks || []).filter((m) => m.bbox && m.bbox[0] <= e && m.bbox[2] >= w && m.bbox[1] <= n && m.bbox[3] >= s);
}

export async function loadNear(lon, lat) {
  const metas = networksAt(lon, lat);
  await Promise.allSettled(metas.map((m) => ensure(m.id)));
  return metas;
}

let allPromise = null;
export function loadAll(onProgress) {
  if (!allPromise) {
    const ids = (nets.index?.networks || []).map((n) => n.id);
    let i = 0;
    let done = 0;
    const worker = async () => {
      while (i < ids.length) {
        const id = ids[i++];
        await ensure(id).catch(() => {});
        done++;
        onProgress?.(done, ids.length);
        // laisse passer la frappe et le défilement entre deux réseaux (lecture JSON sur le fil principal)
        await new Promise((r) => setTimeout(r, 16));
      }
    };
    allPromise = Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }
  return allPromise;
}

export const allLoaded = () => nets.index && nets.loaded.size >= nets.index.networks.length;

// ---------- Lieux (arrêts fusionnés entre réseaux) ----------
// Un lieu = un ou plusieurs arrêts de même nom, proches, éventuellement de réseaux différents.
function makePlaces(members) {
  const groups = new Map();
  const places = [];
  for (const m of members) {
    const key = m.stop.k;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    let place = list.find((p) => distance(p.lat, p.lon, m.stop.lat, m.stop.lon) < MERGE_RADIUS_M &&
      !p.members.some((x) => x.net.id === m.net.id));
    if (!place) {
      place = { name: m.stop.name, lat: m.stop.lat, lon: m.stop.lon, members: [], dist: m.dist };
      list.push(place);
      places.push(place);
    }
    place.members.push(m);
    if (m.dist != null && (place.dist == null || m.dist < place.dist)) place.dist = m.dist;
  }
  // Réseau le plus local d'abord dans chaque lieu
  const order = new Map((nets.index?.networks || []).map((n) => [n.id, area(n.bbox || [0, 0, 9, 9])]));
  places.forEach((p) => p.members.sort((a, b) => order.get(a.net.id) - order.get(b.net.id)));
  return places;
}

export function nearbyPlaces(lat, lon, { limit = 30, maxDist = 2000 } = {}) {
  const dLat = maxDist / 111000;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  const found = [];
  for (const net of nets.loaded.values()) {
    for (const s of net.stops) {
      if (isFakeStop(s)) continue;
      if (Math.abs(s.lat - lat) > dLat || Math.abs(s.lon - lon) > dLon) continue;
      const d = distance(lat, lon, s.lat, s.lon);
      if (d <= maxDist) found.push({ net, stop: s, dist: d });
    }
  }
  found.sort((a, b) => a.dist - b.dist);
  return makePlaces(found).sort((a, b) => a.dist - b.dist).slice(0, limit);
}

export function searchPlaces(query, { limit = 30, near = null } = {}) {
  const q = normalize(query.trim());
  if (!q) return [];
  const words = q.split(/\s+/);
  const found = [];
  for (const net of nets.loaded.values()) {
    for (const s of net.stops) {
      if (isFakeStop(s)) continue;
      if (!words.every((w) => s.n.includes(w))) continue;
      const rank = s.n === q ? 0 : s.n.startsWith(q) ? 1 : s.n.split(/[\s'-]/).some((w) => w.startsWith(words[0])) ? 2 : 3;
      const dist = near ? distance(near.lat, near.lon, s.lat, s.lon) : null;
      found.push({ net, stop: s, rank, dist });
    }
  }
  // Une recherche courte (« a », « gare ») trouve des milliers d'arrêts : on ne regroupe que les meilleurs
  // (le regroupement par lieu compare les distances, coûteux sur tout le Grand Ouest).
  if (found.length > limit * 8) {
    found.sort((a, b) => a.rank - b.rank || (a.dist ?? 0) - (b.dist ?? 0) || a.stop.name.length - b.stop.name.length);
    found.length = limit * 8;
  }
  const places = makePlaces(found);
  for (const p of places) p.rank = Math.min(...p.members.map((m) => m.rank));
  places.sort((a, b) => a.rank - b.rank || (a.dist ?? 0) - (b.dist ?? 0) || a.name.length - b.name.length || a.name.localeCompare(b.name, 'fr'));
  return places.slice(0, limit);
}

// Interface simple pour les autres modules (itinéraire) : [{net, stop}]
export function searchStops(query, limit = 20) {
  return searchPlaces(query, { limit }).flatMap((p) => p.members.map(({ net, stop }) => ({ net, stop })));
}

export function searchLines(query, limit = 50) {
  const q = normalize(query.trim());
  if (!q) return [];
  const out = [];
  for (const net of nets.loaded.values()) {
    const netName = normalize(`${net.name} ${net.city || ''}`);
    for (const r of net.routes) {
      const short = normalize(r.short_name || '');
      const long = normalize(r.long_name || '');
      let rank = -1;
      if (short === q) rank = 0;
      else if (short.startsWith(q)) rank = 1;
      else if (long.includes(q)) rank = 2;
      else if (netName.includes(q)) rank = 3;
      if (rank >= 0) out.push({ net, route: r, rank });
    }
  }
  out.sort((a, b) => a.rank - b.rank || (a.route.short_name || '').length - (b.route.short_name || '').length);
  return out.slice(0, limit);
}

// Lieu contenant un arrêt donné (avec les arrêts homonymes proches des autres réseaux chargés).
export function placeFor(netId, stopId) {
  const net = nets.loaded.get(netId);
  const stop = net?.stopsById.get(stopId);
  if (!stop) return null;
  const members = [{ net, stop }];
  for (const other of nets.loaded.values()) {
    if (other.id === netId) continue;
    let best = null;
    for (const s of other.stops) {
      if (s.k !== stop.k) continue;
      const d = distance(stop.lat, stop.lon, s.lat, s.lon);
      if (d < MERGE_RADIUS_M && (!best || d < best.d)) best = { s, d };
    }
    if (best) members.push({ net: other, stop: best.s });
  }
  return { name: stop.name, lat: stop.lat, lon: stop.lon, members };
}

// Lignes d'un lieu, triées (réseau local d'abord, puis ordre du réseau).
export function placeRoutes(place) {
  return place.members.flatMap(({ net, stop }) => (stop.routes || []).map((id) => ({ net, route: net.routesById.get(id) })).filter((x) => x.route)
    .sort((a, b) => net.routeOrder.get(a.route.id) - net.routeOrder.get(b.route.id)));
}

// Ville la plus probable d'un lieu (pour distinguer les « Gare », « Mairie »… des cars régionaux).
export function areaName(place) {
  const own = new Set(place.members.map((m) => m.net.id));
  const urban = networksAt(place.lon, place.lat, 0).find((n) => n.city && !own.has(n.id) && area(n.bbox) < 0.5);
  if (urban) return urban.city;
  const local = place.members.find((m) => m.net.city && area(m.net.bbox || [0, 0, 9, 9]) < 0.5);
  return local?.net.city || null;
}

// Commune d'un point (géocodage inverse IGN, mis en cache sur l'appareil).
const communeCache = new Map(Object.entries(JSON.parse(localStorage.getItem('westgo-communes') || '{}')));
export async function communeOf(lat, lon) {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  if (communeCache.has(key)) return communeCache.get(key);
  try {
    const res = await fetch(`https://data.geopf.fr/geocodage/reverse?lon=${lon}&lat=${lat}&index=address&limit=1`);
    if (!res.ok) return null;
    const city = (await res.json()).features?.[0]?.properties?.city || null;
    if (city) {
      communeCache.set(key, city);
      if (communeCache.size > 2000) communeCache.delete(communeCache.keys().next().value);
      localStorage.setItem('westgo-communes', JSON.stringify(Object.fromEntries(communeCache)));
    }
    return city;
  } catch {
    return null;
  }
}
