// Itinéraires en voiture : jusqu'à 4 variantes, notées sur le temps (trafic estimé + événements
// routiers), le coût (carburant, péages, dénivelé) et le risque d'accident.
//
// Moteurs gratuits et sans clé, interrogés en parallèle :
//  - Géoplateforme IGN (BD TOPO®) : le plus rapide, sans autoroute, le plus court ;
//  - OSRM (OpenStreetMap, serveur de démonstration) : le plus rapide et ses variantes, avec les péages
//    (classes « toll » / « motorway » des intersections).
// Dénivelé : service altimétrique de la Géoplateforme (RGE ALTI®).
// Événements routiers (accidents, bouchons, travaux, fermetures) : fournis par roadhooks.js.
//
// planCar({ from, to, when, car, prices, passengers, avoid, signal }) -> { routes, errors }
// avoid : { toll, motorway, ferry, tunnel } (booléens) — options « Éviter… » de l'itinéraire.

import { roadEvents } from './roadhooks.js';
import { tripCost } from './car.js';

const IGN_ROUTE = 'https://data.geopf.fr/navigation/itineraire';
const IGN_ALTI = 'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevationLine.json';
const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const TIMEOUT_MS = 12000;
const MAX_ROUTES = 4;

// Charge le module trafic routier (fil « Radars et trafic ») s'il est présent : il s'enregistre dans roadhooks.js.
let trafficModule = null;
export function loadRoadModules() {
  if (!trafficModule) trafficModule = import('./roadtraffic.js').catch(() => null);
  return trafficModule;
}

// ---------------------------------------------------------------- géométrie

const R = 6371000;
const toRad = Math.PI / 180;
export function dist(a, b) { // [lon, lat]
  const dLat = (b[1] - a[1]) * toRad;
  const dLon = (b[0] - a[0]) * toRad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toRad) * Math.cos(b[1] * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Distances cumulées le long du tracé (m). */
export function cumulative(coords) {
  const out = new Float64Array(coords.length);
  for (let i = 1; i < coords.length; i++) out[i] = out[i - 1] + dist(coords[i - 1], coords[i]);
  return out;
}

/** Point du tracé à `m` mètres du début. */
export function pointAt(coords, cum, m) {
  if (m <= 0) return coords[0];
  let lo = 0;
  let hi = coords.length - 1;
  if (m >= cum[hi]) return coords[hi];
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] < m) lo = mid; else hi = mid; }
  const t = (m - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo]);
  return [coords[lo][0] + (coords[hi][0] - coords[lo][0]) * t, coords[lo][1] + (coords[hi][1] - coords[lo][1]) * t];
}

/** n points régulièrement espacés le long du tracé. */
export function sample(coords, cum, n) {
  const total = cum[cum.length - 1];
  const out = [];
  for (let k = 0; k < n; k++) out.push(pointAt(coords, cum, (total * k) / Math.max(1, n - 1)));
  return out;
}

// Projection d'un point sur [a, b] en mètres (approximation locale) : { t, d }
export function project(p, a, b) {
  const k = Math.cos(p[1] * toRad) * 111320;
  const ax = (a[0] - p[0]) * k;
  const ay = (a[1] - p[1]) * 110540;
  const dx = (b[0] - p[0]) * k - ax;
  const dy = (b[1] - p[1]) * 110540 - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return { t, d: Math.hypot(ax + t * dx, ay + t * dy) };
}

/**
 * Position sur le tracé : { i (segment), along (m depuis le début), d (écart en m) }.
 * Cherche d'abord autour de `fromI` (fenêtre de 400 m), puis sur tout le tracé si rien ne colle.
 */
export function locate(p, coords, cum, fromI = 0) {
  let best = null;
  const scan = (a, b) => {
    for (let i = a; i < b; i++) {
      const r = project(p, coords[i], coords[i + 1]);
      if (!best || r.d < best.d) best = { i, d: r.d, along: cum[i] + r.t * (cum[i + 1] - cum[i]) };
    }
  };
  const start = Math.max(0, fromI - 2);
  let end = start;
  while (end < coords.length - 1 && cum[end] - cum[start] < 400) end++;
  scan(start, Math.max(end, Math.min(coords.length - 1, start + 2)));
  if (!best || best.d > 60) { const near = best; best = null; scan(0, coords.length - 1); if (near && near.d <= best.d + 5) best = near; }
  return best;
}

function bboxOf(coords, pad = 0.01) {
  let w = Infinity; let s = Infinity; let e = -Infinity; let n = -Infinity;
  for (const [x, y] of coords) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; }
  return [w - pad, s - pad, e + pad, n + pad];
}

// ---------------------------------------------------------------- consignes en français

const SIDE = {
  left: 'à gauche', right: 'à droite', 'slight left': 'légèrement à gauche', 'slight right': 'légèrement à droite',
  'sharp left': 'franchement à gauche', 'sharp right': 'franchement à droite', straight: 'tout droit', uturn: 'demi-tour',
};
const ORD = ['', '1re', '2e', '3e', '4e', '5e', '6e', '7e', '8e'];

/** Consigne d'une manœuvre au format OSRM : « Tournez à droite sur Rue de Siam ». */
export function maneuverText({ type, modifier, exit, name }, { last = false } = {}) {
  const on = name ? ` sur ${name}` : '';
  const side = SIDE[modifier] || '';
  switch (type) {
    case 'depart': return `Partez${name ? ` par ${name}` : ''}`;
    case 'arrive': return last ? 'Vous êtes arrivé à destination' : 'Vous êtes arrivé à l\'étape';
    case 'roundabout': case 'rotary': case 'exit roundabout': case 'exit rotary': case 'roundabout turn':
      return exit ? `Au rond-point, prenez la ${ORD[exit] || `${exit}e`} sortie${on}` : `Au rond-point, continuez${on}`;
    case 'merge': return `Insérez-vous ${side || ''}${on}`.replace(/\s+/g, ' ').trim();
    case 'on ramp': return `Prenez la bretelle ${side}${on}`.replace(/\s+/g, ' ').trim();
    case 'off ramp': return `Prenez la sortie ${side}${on}`.replace(/\s+/g, ' ').trim();
    case 'fork': return `À l'embranchement, restez ${side || 'sur votre voie'}${on}`;
    case 'end of road': return `Au bout de la route, tournez ${side}${on}`;
    case 'continue': case 'new name': case 'notification':
      return modifier === 'uturn' ? 'Faites demi-tour' : modifier && modifier !== 'straight' ? `Continuez ${side}${on}` : `Continuez${on}`;
    default:
      if (modifier === 'uturn') return 'Faites demi-tour';
      if (modifier === 'straight') return `Continuez tout droit${on}`;
      return side ? `Tournez ${side}${on}` : `Continuez${on}`;
  }
}

/** Flèche d'une manœuvre. */
export function maneuverArrow({ type, modifier }) {
  if (type === 'arrive') return '🏁';
  if (/roundabout|rotary/.test(type || '')) return '⟳';
  return { left: '←', 'sharp left': '↰', 'slight left': '↖', right: '→', 'sharp right': '↱', 'slight right': '↗', uturn: '⤺', straight: '↑' }[modifier] || '↑';
}

// ---------------------------------------------------------------- moteurs

async function fetchJson(url, signal) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal?.addEventListener('abort', stop);
  const t = setTimeout(stop, TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
    signal?.removeEventListener('abort', stop);
  }
}

/** Options « Éviter… » proposées dans l'itinéraire : [clé, libellé court, explication]. */
export const AVOID_OPTIONS = [
  ['toll', 'Péages', 'Évite les autoroutes à péage'],
  ['motorway', 'Autoroutes', 'Évite autoroutes et voies express à chaussées séparées classées autoroute'],
  ['ferry', 'Ferries et bacs', 'Évite les traversées en bateau (bacs de Loire, de Seine…)'],
  ['tunnel', 'Tunnels', 'Évite les tunnels (matières dangereuses, gabarit, claustrophobie)'],
];
export const avoidCount = (avoid) => AVOID_OPTIONS.filter(([k]) => avoid?.[k]).length;

const ll = (p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`;

// Nom de rue d'une étape IGN : « Rue de Siam », « D 650 »…
function ignName(a) {
  const n = a?.name || a || {};
  const s = n.nom_1_droite || n.nom_1_gauche || n.cpx_toponyme || n.cpx_toponyme_route_nommee || '';
  const num = n.cpx_numero || '';
  return s && num ? `${s} (${num})` : s || num;
}

async function ignRoute(from, to, { optimization = 'fastest', resource = 'bdtopo-osrm', noMotorway = false, avoid = {}, vias = [] } = {}, signal) {
  const p = new URLSearchParams({
    resource, profile: 'car', optimization, start: ll(from), end: ll(to),
    ...(vias.length ? { intermediates: vias.map(ll).join('|') } : {}),
    geometryFormat: 'geojson', getSteps: 'true', getBbox: 'false', distanceUnit: 'meter', timeUnit: 'second',
  });
  // Géoplateforme : pas de contrainte « péage » ; éviter les autoroutes évite aussi les péages
  const banned = [];
  if (noMotorway || avoid.motorway || avoid.toll) banned.push('autoroute');
  if (avoid.tunnel) banned.push('tunnel');
  const cons = banned.map((value) => ({ constraintType: 'banned', key: 'waytype', operator: '=', value }));
  if (cons.length) p.set('constraints', JSON.stringify(cons.length === 1 ? cons[0] : cons));
  const r = await fetchJson(`${IGN_ROUTE}?${p}`, signal);
  const coords = r?.geometry?.coordinates;
  if (!coords?.length) throw new Error('IGN : pas de tracé');
  const steps = [];
  for (const portion of r.portions || []) {
    for (const s of portion.steps || []) {
      const g = typeof s.geometry === 'object' ? s.geometry?.coordinates : null;
      const ins = s.instruction || {};
      steps.push({
        type: ins.type || 'turn', modifier: ins.modifier || '', exit: ins.exit || null,
        name: ignName(s.attributes), at: g?.[0] || null, distM: +s.distance || 0, durS: +s.duration || 0, classes: [],
      });
    }
  }
  return { source: 'ign', coords, distM: +r.distance, durS: +r.duration, steps, tollKnown: false, ferryKnown: false };
}

async function osrmRoutes(from, to, signal, avoid = {}, vias = []) {
  const ex = ['toll', 'motorway', 'ferry'].filter((k) => avoid[k]);
  const url = `${OSRM}${[from, ...vias, to].map(ll).join(';')}?alternatives=${vias.length ? 'false' : '3'}&steps=true&overview=full&geometries=geojson&annotations=maxspeed${ex.length ? `&exclude=${ex.join(',')}` : ''}`;
  const r = await fetchJson(url, signal);
  if (r?.code !== 'Ok' || !r.routes?.length) throw new Error(`OSRM : ${r?.code || 'pas de tracé'}`);
  return r.routes.map((rt) => {
    const steps = [];
    for (const leg of rt.legs || []) {
      for (const s of leg.steps || []) {
        const m = s.maneuver || {};
        const classes = [...new Set((s.intersections || []).flatMap((x) => x.classes || []))];
        steps.push({
          type: m.type, modifier: m.modifier || '', exit: m.exit || null,
          name: [s.name, s.ref].filter(Boolean).join(' · ') || s.destinations || '', at: m.location || null,
          distM: +s.distance || 0, durS: +s.duration || 0, classes, ferry: s.mode === 'ferry' || classes.includes('ferry'),
          tunnel: classes.includes('tunnel'),
        });
      }
    }
    // limitations de vitesse OSM par segment du tracé (km/h, null si inconnue)
    const maxspeed = (rt.legs || []).flatMap((leg) => (leg.annotation?.maxspeed || []).map((m) => (
      m && Number.isFinite(m.speed) ? (m.unit === 'mph' ? Math.round(m.speed * 1.609) : m.speed) : null)));
    return { source: 'osm', maxspeed: maxspeed.length ? maxspeed : null, coords: rt.geometry.coordinates, distM: +rt.distance, durS: +rt.duration, steps, tollKnown: true, ferryKnown: true };
  });
}

// ---------------------------------------------------------------- enrichissement

// Raccroche chaque manœuvre à son point sur le tracé (index i, distance depuis le début).
function anchorSteps(route) {
  const { coords, cum } = route;
  let from = 0;
  let acc = 0;
  for (const s of route.steps) {
    if (s.at) {
      let best = from;
      let bd = Infinity;
      for (let i = from; i < coords.length; i++) {
        const d = Math.abs(coords[i][0] - s.at[0]) + Math.abs(coords[i][1] - s.at[1]);
        if (d < bd) { bd = d; best = i; }
        if (bd < 1e-7) break;
        if (cum[i] - cum[from] > Math.max(3000, s.distM * 3 + 500) && bd < 0.001) break;
      }
      s.i = best;
      from = best;
    } else s.i = from;
    s.alongM = route.cum[s.i] ?? acc;
    acc += s.distM;
    s.text = maneuverText(s, { last: s === route.steps[route.steps.length - 1] });
  }
}

// Kilomètres par type de voie, d'après les classes OSRM ou la vitesse moyenne des étapes.
function roadMix(route) {
  let motorway = 0; let toll = 0; let urban = 0; let rural = 0; let ferry = 0; let tunnel = 0;
  for (const s of route.steps) {
    const km = s.distM / 1000;
    if (s.ferry) ferry += km;
    if (s.tunnel) tunnel += km;
    const kmh = s.durS > 0 ? (s.distM / s.durS) * 3.6 : 50;
    const isMw = s.classes.includes('motorway') || (!route.tollKnown && kmh >= 95);
    if (s.classes.includes('toll')) toll += km;
    if (isMw) motorway += km;
    else if (kmh < 55) urban += km;
    else rural += km;
  }
  Object.assign(route, { motorwayKm: motorway, tollKm: toll, urbanKm: urban, ruralKm: rural, ferryKm: ferry, tunnelKm: tunnel });
}

// Trafic estimé selon le jour et l'heure (heures de pointe en ville, départs en week-end sur les axes).
export function trafficFactor(when, kmh) {
  const d = when.getDay();
  const h = when.getHours() + when.getMinutes() / 60;
  const weekday = d >= 1 && d <= 5;
  const fast = kmh >= 85;
  const urban = kmh < 55;
  let f = 1;
  if (weekday && ((h >= 7.25 && h < 9.25) || (h >= 16.5 && h < 19))) f = urban ? 1.35 : fast ? 1.06 : 1.15;
  else if (weekday && h >= 12 && h < 14) f = urban ? 1.1 : 1;
  else if (h >= 22 || h < 6) f = urban ? 0.9 : 0.97;
  if (d === 5 && h >= 15 && h < 20 && fast) f = Math.max(f, 1.1); // vendredi soir
  if (d === 0 && h >= 16 && h < 21 && fast) f = Math.max(f, 1.08); // retours du dimanche
  return f;
}

function applyTraffic(route, when) {
  let t = 0;
  let slow = 0;
  for (const s of route.steps) {
    const kmh = s.durS > 0 ? (s.distM / s.durS) * 3.6 : 50;
    const f = trafficFactor(new Date(when.getTime() + t * 1000), kmh);
    s.trafficDurS = s.durS * f;
    t += s.trafficDurS;
    if (f > 1.1) slow += s.distM;
  }
  if (!route.steps.length) t = route.durS * trafficFactor(when, (route.distM / Math.max(1, route.durS)) * 3.6);
  route.trafficDurS = t;
  route.stopGo = route.distM ? slow / route.distM : 0;
}

// Événements routiers à moins de 80 m du tracé : retard ajouté et pénalité de risque.
const EVENT_DELAY_MIN = { bouchon: [3, 8, 15], accident: [5, 12, 25], travaux: [2, 5, 10], fermeture: [5, 20, 60], autre: [1, 3, 6] };
function applyEvents(route, events) {
  route.events = [];
  if (!events.length) return;
  const pts = sample(route.coords, route.cum, Math.min(600, Math.max(50, Math.round(route.distM / 150))));
  const bb = bboxOf(route.coords, 0.002);
  for (const e of events) {
    if (e.lon < bb[0] || e.lon > bb[2] || e.lat < bb[1] || e.lat > bb[3]) continue;
    const p = [e.lon, e.lat];
    let near = false;
    for (let k = 1; k < pts.length && !near; k++) near = project(p, pts[k - 1], pts[k]).d < 80;
    if (!near) continue;
    const sev = Math.min(3, Math.max(1, e.severity | 0 || 1));
    route.events.push(e);
    route.trafficDurS += (EVENT_DELAY_MIN[e.kind] || EVENT_DELAY_MIN.autre)[sev - 1] * 60;
    if (e.kind === 'fermeture' && sev >= 3) route.closed = true;
  }
}

// Risque d'accident relatif : tués+blessés par km parcouru, d'après les ordres de grandeur de l'ONISR
// (autoroutes ~3 fois plus sûres que les routes bidirectionnelles hors agglomération), plus les
// accidents signalés sur le tracé.
function applyRisk(route) {
  route.risk = route.motorwayKm * 0.35 + route.ruralKm * 1.0 + route.urbanKm * 0.8
    + route.events.filter((e) => e.kind === 'accident').length * 5;
}

async function applyElevation(route, signal) {
  try {
    const pts = sample(route.coords, route.cum, Math.min(150, Math.max(20, Math.round(route.distM / 400))));
    const p = new URLSearchParams({
      lon: pts.map((x) => x[0].toFixed(5)).join('|'), lat: pts.map((x) => x[1].toFixed(5)).join('|'),
      resource: 'ign_rge_alti_wld', delimiter: '|', indent: 'false', measures: 'false', zonly: 'true', profile_mode: 'simple', sampling: String(pts.length),
    });
    const r = await fetchJson(`${IGN_ALTI}?${p}`, signal);
    const zs = (r?.elevations || []).map((e) => (typeof e === 'number' ? e : e?.z)).filter((z) => Number.isFinite(z) && z > -100);
    if (zs.length < 2) return;
    let gain = 0; let loss = 0;
    for (let k = 1; k < zs.length; k++) { const d = zs[k] - zs[k - 1]; if (d > 0) gain += d; else loss -= d; }
    route.gainM = Math.round(gain);
    route.lossM = Math.round(loss);
    route.profile = zs;
  } catch { /* pas de dénivelé : le coût l'ignore */ }
}

// Deux tracés quasi identiques ? (90 % des points de l'un à moins de 120 m de l'autre, distances voisines)
function similar(a, b) {
  if (Math.abs(a.distM - b.distM) / Math.max(a.distM, b.distM) > 0.06) return false;
  const pa = sample(a.coords, a.cum, 40);
  const pb = sample(b.coords, b.cum, 200);
  let hit = 0;
  for (const p of pa) {
    let ok = false;
    for (let k = 1; k < pb.length && !ok; k++) ok = project(p, pb[k - 1], pb[k]).d < 120;
    if (ok) hit++;
  }
  return hit / pa.length >= 0.9;
}

// ---------------------------------------------------------------- calcul

/** Prépare un tracé brut (enrichissement sans réseau : consignes, types de voie, trafic estimé). */
// Jeune permis (permis probatoire) : 110 au lieu de 130, 100 au lieu de 110, 80 au lieu de 90.
export function youngLimit(limit) {
  if (!limit) return limit;
  if (limit >= 130) return 110;
  if (limit >= 110) return 100;
  if (limit >= 90) return 80;
  return limit;
}

/** Limitation de vitesse (km/h) au segment i du tracé, ou null si inconnue. */
export function limitAt(route, i, young = false) {
  const v = route.maxspeed?.[Math.max(0, Math.min(i, (route.maxspeed?.length || 1) - 1))] ?? null;
  return young ? youngLimit(v) : v;
}

// Temps de parcours recalculés avec les vitesses jeune permis : limitation OSM de l'étape si connue,
// sinon déduite de la vitesse moyenne (≥ 100 km/h : autoroute à 130 ; 85-100 : voie express à 110 ;
// 70-85 : route à 90).
function applyYoung(route) {
  const steps = route.steps;
  steps.forEach((s, k) => {
    if (!(s.durS > 0) || !(s.distM > 0)) return;
    const kmh = (s.distM / s.durS) * 3.6;
    let limit = null;
    if (route.maxspeed) {
      const end = steps[k + 1]?.i ?? route.coords.length - 1;
      const counts = new Map();
      for (let i = s.i ?? 0; i < end; i++) { const v = route.maxspeed[i]; if (v) counts.set(v, (counts.get(v) || 0) + 1); }
      limit = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
    if (!limit) limit = kmh >= 100 ? 130 : kmh >= 85 ? 110 : kmh >= 70 ? 90 : null;
    const yl = youngLimit(limit);
    if (!limit || yl >= limit) return;
    const newKmh = Math.min(kmh, yl * 0.95); // on roule un peu sous la limite en moyenne
    s.durS = (s.distM / (newKmh / 3.6));
  });
  route.durS = steps.reduce((n, s) => n + s.durS, 0) || route.durS;
}

export function prepare(raw, when, { young = false } = {}) {
  const route = { ...raw };
  route.cum = cumulative(route.coords);
  if (!route.distM) route.distM = route.cum[route.cum.length - 1];
  anchorSteps(route);
  roadMix(route);
  if (young) { applyYoung(route); route.young = true; }
  applyTraffic(route, when);
  route.events = [];
  applyRisk(route);
  return route;
}

/** Un seul itinéraire, le plus rapide (recalcul pendant le guidage). */
export async function fastestRoute(from, to, when = new Date(), signal, avoid = {}, vias = []) {
  const young = !!avoid.young;
  const tries = [
    () => osrmRoutes(from, to, signal, avoid, vias).then((l) => l.find((r) => respects(prepareQuick(r), avoid)) || Promise.reject(new Error('options'))),
    () => ignRoute(from, to, { avoid, vias }, signal),
  ];
  let last;
  for (const t of tries) {
    try { return prepare(await t(), when, { young }); } catch (e) { last = e; if (signal?.aborted) throw e; }
  }
  throw last;
}

// Un tracé respecte-t-il les options ? (péages et ferries connus avec OSRM seulement)
function prepareQuick(raw) { const r = { ...raw }; roadMix(r); return r; }
export function respects(r, avoid = {}) {
  if (avoid.toll && r.tollKm >= 0.3) return false;
  if (avoid.motorway && r.tollKnown && r.motorwayKm >= 0.5) return false;
  if (avoid.ferry && r.ferryKm > 0) return false;
  if (avoid.tunnel && r.tunnelKm > 0) return false;
  return true;
}

export async function planCar({ from, to, when = new Date(), car = null, prices = null, passengers = 1, avoid = {}, vias = [], signal } = {}) {
  await loadRoadModules();
  const errors = [];
  const noMw = avoid.motorway || avoid.toll;
  const tasks = [
    ['osm', osrmRoutes(from, to, signal, avoid, vias)],
    ['fastest', ignRoute(from, to, { avoid, vias }, signal)],
    // sans autoroute : variante utile seulement si les autoroutes ne sont pas déjà évitées
    ['nomotorway', noMw ? Promise.reject(new Error('déjà sans autoroute')) : ignRoute(from, to, { noMotorway: true, avoid, vias }, signal)],
    ['shortest', ignRoute(from, to, { optimization: 'shortest', resource: 'bdtopo-valhalla', avoid, vias }, signal)],
  ];
  const settled = await Promise.allSettled(tasks.map(([, p]) => p));
  const byKind = {};
  settled.forEach((s, k) => {
    if (s.status === 'fulfilled') byKind[tasks[k][0]] = s.value;
    else errors.push(`${tasks[k][0]} : ${s.reason?.message || s.reason}`);
  });
  if (signal?.aborted) throw new DOMException('Annulé', 'AbortError');
  // ordre de préférence : OSRM (péages connus, consignes complètes), puis les variantes IGN
  const order = [];
  const osm = byKind.osm || [];
  if (osm[0]) order.push({ raw: osm[0], kind: 'fastest' });
  if (byKind.fastest) order.push({ raw: byKind.fastest, kind: 'fastest' });
  if (byKind.nomotorway) order.push({ raw: byKind.nomotorway, kind: 'nomotorway' });
  if (byKind.shortest) order.push({ raw: byKind.shortest, kind: 'shortest' });
  for (const alt of osm.slice(1)) order.push({ raw: alt, kind: 'alt' });

  const routes = [];
  for (const { raw, kind } of order) {
    const r = prepare(raw, when, { young: !!avoid.young });
    r.kind = kind;
    if (!respects(r, avoid)) continue;
    const dup = routes.find((o) => similar(o, r));
    if (dup) { // même tracé : on garde les consignes OSRM mais on retient la nature de la variante
      if (kind === 'nomotorway' && dup.motorwayKm < 1) dup.kind = dup.kind === 'fastest' ? 'fastest' : 'nomotorway';
      continue;
    }
    routes.push(r);
    if (routes.length >= MAX_ROUTES) break;
  }
  if (!routes.length) throw Object.assign(new Error('Aucun itinéraire voiture'), { errors, avoided: avoidCount(avoid) > 0 });

  // événements routiers et dénivelé, en parallèle
  const bbox = bboxOf(routes.flatMap((r) => [r.coords[0], r.coords[r.coords.length - 1], ...sample(r.coords, r.cum, 20)]), 0.05);
  const [events] = await Promise.all([
    roadEvents(bbox).catch(() => []),
    ...routes.map((r) => applyElevation(r, signal)),
  ]);
  for (const r of routes) { applyEvents(r, events); applyRisk(r); }
  score(routes, { car, prices, passengers });
  return { routes, errors, events };
}

// Coût, note globale et étiquettes (« Recommandé », « Le plus rapide »…).
export function score(routes, { car, prices, passengers }) {
  for (const r of routes) {
    r.cost = tripCost(car, prices, r, passengers);
  }
  const minRisk = Math.min(...routes.map((r) => r.risk / Math.max(1, r.distM / 1000)));
  for (const r of routes) {
    const relRisk = r.risk / Math.max(1, r.distM / 1000) / Math.max(0.01, minRisk) - 1;
    // minutes équivalentes : temps + coût (1 € ≈ 4 min) + risque (jusqu'à 10 min) + route fermée
    r.score = r.trafficDurS / 60 + r.cost.eur * 4 + Math.min(10, relRisk * 6) + (r.closed ? 120 : 0) + (r.gainM || 0) / 200;
    r.tags = [];
  }
  const by = (f) => routes.reduce((a, b) => (f(b) < f(a) ? b : a));
  by((r) => r.score).tags.push('Recommandé');
  if (routes.length > 1) {
    by((r) => r.trafficDurS).tags.push('Le plus rapide');
    by((r) => r.distM).tags.push('Le plus court');
    by((r) => r.cost.eur).tags.push('Le moins cher');
    const safest = by((r) => r.risk / Math.max(1, r.distM));
    if (!safest.tags.includes('Recommandé')) safest.tags.push('Le plus sûr');
  }
  for (const r of routes) {
    if (r.kind === 'nomotorway' || (r.motorwayKm < 0.5 && routes.some((o) => o.motorwayKm >= 5))) r.tags.push('Sans autoroute');
    if (r.tollKm < 0.5 && routes.some((o) => o.tollKm >= 1)) r.tags.push('Sans péage');
    if (r.ferryKm > 0) r.tags.push('⛴ Traversée en bateau');
    r.label = r.tags[0] || 'Variante';
  }
  routes.sort((a, b) => a.score - b.score);
  return routes;
}

/** Principales routes empruntées (« via N12, D712 »), pour distinguer les variantes. */
export function viaLabel(route, n = 3) {
  const km = new Map();
  for (const s of route.steps) {
    const ref = (s.name.match(/\b([ANDMEC]\s?\d+[a-z]?)\b/) || [])[1]?.replace(/\s/, '');
    const key = ref || s.name;
    if (!key) continue;
    km.set(key, (km.get(key) || 0) + s.distM);
  }
  return [...km.entries()].filter(([, m]) => m > 1500).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k).join(', ');
}

/**
 * Point où poser la bulle de durée d'un itinéraire : le plus éloigné des autres tracés,
 * entre 15 % et 85 % du trajet (là où les variantes se séparent).
 */
export function labelPoint(route, others) {
  const pts = sample(route.coords, route.cum, 40).slice(6, 35);
  if (!others.length) return pts[Math.floor(pts.length / 2)];
  const ref = others.map((o) => sample(o.coords, o.cum || cumulative(o.coords), 120));
  let best = pts[Math.floor(pts.length / 2)];
  let bd = -1;
  for (const p of pts) {
    let d = Infinity;
    for (const r of ref) for (let k = 1; k < r.length; k++) d = Math.min(d, project(p, r[k - 1], r[k]).d);
    if (!ref.length) d = 0;
    if (d > bd + 1) { bd = d; best = p; }
  }
  return best;
}
