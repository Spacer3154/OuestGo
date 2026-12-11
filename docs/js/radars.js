// Zones de contrôle radar, pour la voiture.
//
// Comme le veut la loi (code de la route, art. R. 413-15), l'app ne signale jamais un radar : elle signale
// des zones de contrôle, dans lesquelles le radar se trouve quelque part (au milieu). Règles :
//  - radar de vitesse (fixe, discriminant, tourelle, urbain) : zone centrée sur le radar, de 600 m en ville
//    à 4 km sur autoroute (longueur donnée par le relais selon la vitesse contrôlée) ;
//  - radar tronçon : de 700 m avant l'entrée du tronçon à 700 m après sa sortie ;
//  - radar feu rouge ou passage à niveau : « carrefour contrôlé » / « passage à niveau contrôlé », de
//    250 m avant à 50 m après ;
//  - itinéraires à radars déplaçables (radars autonomes, de chantier, zones sécurisées comme la D650 dans
//    la Manche) : toute la portion de route concernée ;
//  - chantiers en cours (Bison Futé) : « zone de chantier, contrôle possible ».
// Une zone n'est signalée que dans le sens contrôlé quand il est connu (sens 1), dans les deux sinon
// (double sens ou sens inconnu).
//
// Les zones viennent du relais (pipeline/roads_relay.py, branche `realtime`), format dans docs/data/ROADS.md.
//
// API :
//  - zonesAlong(coords) -> [{ id, kind, label, speed, startM, endM, coords }] (async) : zones sur un tracé ;
//  - accroche de guidage voiture (roadhooks.js) : zones sur la carte, bandeau, annonce vocale à l'entrée ;
//  - addRadarLayer(map) : zones de la vue sur une carte MapLibre, tracées le long des routes.
import { getSetting, setSetting } from './db.js';
import { registerDriveHook } from './roadhooks.js';
import {
  prepareRoute, project, nearBbox, capDiff, slice, pointAt, distToLine, lineBbox, bboxOverlap, distM, distLabel,
} from './roadgeo.js';
import { trafficAlong } from './roadtraffic.js';

export const RADARS_URL = 'https://raw.githubusercontent.com/spacer3154/westgo/realtime/roads/radars.json';
const TTL = 6 * 3600 * 1000;
const MAX_AGE = 30 * 86400 * 1000;

export const ZONE_KINDS = {
  zone: { label: 'Zone de contrôle', color: '#e8710a' },
  troncon: { label: 'Zone de contrôle tronçon', color: '#d93025' },
  carrefour: { label: 'Carrefour contrôlé', color: '#c5221f' },
  itineraire: { label: 'Zone sécurisée, radars déplaçables', color: '#9334e6' },
  chantier: { label: 'Zone de chantier, contrôle possible', color: '#f9ab00' },
};

const labelOf = (z) => (z.kind === 'carrefour' && z.sub === 'passage-niveau' ? 'Passage à niveau contrôlé' : ZONE_KINDS[z.kind]?.label || 'Zone de contrôle');

let cache = null; // { at, promise }
/** { generated_at, zones: [...] } ou null (voir docs/data/ROADS.md). */
export function loadRadars() {
  if (cache && Date.now() - cache.at < TTL) return cache.promise;
  const promise = (async () => {
    try {
      const res = await fetch(`${RADARS_URL}?t=${Math.floor(Date.now() / TTL)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setSetting('road-radars', data).catch(() => {});
      return data;
    } catch {
      return getSetting('road-radars').catch(() => null); // hors-ligne : dernière liste connue
    }
  })().then((data) => (Array.isArray(data?.zones) && Date.now() - (data.generated_at || 0) * 1000 < MAX_AGE ? data : null));
  cache = { at: Date.now(), promise };
  return promise;
}

// ---------------------------------------------------------------- zones le long d'un tracé

/** Le tracé passe-t-il dans le sens contrôlé ? (cap de la route au point de projection) */
const sameWay = (z, cap) => z.cap == null || z.sens === 'double' || capDiff(cap, z.cap) <= 100;

function pointZones(z, route) {
  const out = [];
  const hits = project(route, z.p, z.kind === 'carrefour' ? 35 : 45);
  for (const h of hits) {
    if (!sameWay(z, h.cap)) continue;
    let s;
    let e;
    if (z.kind === 'carrefour') {
      s = h.m - (z.before || 250);
      e = h.m + (z.after || 50);
    } else if (z.kind === 'troncon') {
      const margin = z.margin || 700;
      const len = z.len || 0;
      if (z.p2) {
        const ends = project(route, z.p2, 60).filter((x) => x.m > h.m && x.m - h.m < Math.max(3000, len * 2));
        if (ends.length) {
          s = h.m - margin;
          e = ends[0].m + margin;
        } else if (project(route, z.p2, 60).some((x) => x.m < h.m && h.m - x.m < Math.max(3000, len * 2))) {
          continue; // le tracé parcourt le tronçon dans l'autre sens
        }
      }
      if (s == null) { // extrémité inconnue ou hors du tracé : longueur officielle depuis l'entrée
        s = h.m - margin;
        e = h.m + len + margin;
      }
    } else {
      const half = (z.len || 2000) / 2;
      s = h.m - half;
      e = h.m + half;
    }
    out.push({ src: z, s, e });
  }
  return out;
}

function lineZones(z, route) {
  // itinéraire : portions du tracé à moins de 35 m de la route concernée, d'au moins 300 m
  const lb = lineBbox(z.line);
  const pad = 0.001;
  if (!bboxOverlap([lb[0] - pad, lb[1] - pad, lb[2] + pad, lb[3] + pad], route.bbox)) return [];
  const out = [];
  let run = null;
  const step = 50;
  for (let m = 0; m <= route.total + step; m += step) {
    const mm = Math.min(m, route.total);
    const p = pointAt(route, mm);
    const near = p[0] >= lb[0] - pad && p[0] <= lb[2] + pad && p[1] >= lb[1] - pad && p[1] <= lb[3] + pad
      && distToLine(z.line, p) <= 35;
    if (near) {
      if (!run) run = { s: mm, e: mm };
      else run.e = mm;
    }
    if ((!near || mm >= route.total) && run) {
      if (run.e - run.s >= 300) out.push({ src: z, s: run.s, e: run.e });
      run = null;
    }
    if (mm >= route.total) break;
  }
  return out;
}

/**
 * Zones de contrôle sur un tracé voiture [[lon, lat], …], du départ vers l'arrivée :
 * [{ id, kind ('zone' | 'troncon' | 'carrefour' | 'itineraire' | 'chantier'), label, speed (km/h ou null),
 *    startM, endM (distances depuis le départ), coords ([[lon, lat], …] de la portion) }].
 * Jamais la position d'un radar. `coords` peut être un tracé déjà préparé (prepareRoute).
 */
export async function zonesAlong(coords, { chantiers = true } = {}) {
  const route = coords?.cum ? coords : prepareRoute(coords || []);
  if (route.coords.length < 2) return [];
  const data = await loadRadars();
  let raw = [];
  for (const z of data?.zones || []) {
    if (z.line) raw.push(...lineZones(z, route));
    else if (z.p && nearBbox(route, z.p, 300)) raw.push(...pointZones(z, route));
  }
  if (chantiers) {
    const works = await trafficAlong(route).catch(() => []);
    for (const w of works) {
      if (w.kind !== 'travaux') continue;
      raw.push({ src: { id: `chantier-${w.id}`, kind: 'chantier' }, s: w.atM - 300, e: (w.endM ?? w.atM) + 300 });
    }
  }
  raw = raw
    .map((r) => ({ ...r, s: Math.max(0, r.s), e: Math.min(route.total, r.e) }))
    .filter((r) => r.e - r.s > 20)
    .sort((a, b) => a.s - b.s);

  // zones de même nature qui se chevauchent : une seule zone (une seule annonce)
  const merged = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && last.kind === r.src.kind && r.s <= last.endM) {
      last.endM = Math.max(last.endM, r.e);
      last.ids.push(r.src.id);
      if (r.src.speed && (!last.speed || r.src.speed < last.speed)) last.speed = r.src.speed;
      continue;
    }
    merged.push({ ids: [r.src.id], kind: r.src.kind, label: labelOf(r.src), speed: r.src.speed || null, startM: r.s, endM: r.e });
  }
  return merged.map((z) => ({
    id: `${z.ids[0]}-${Math.round(z.startM / 100)}`,
    kind: z.kind,
    label: z.label,
    speed: z.speed,
    startM: Math.round(z.startM),
    endM: Math.round(z.endM),
    coords: slice(route, z.startM, z.endM),
  }));
}

// ---------------------------------------------------------------- guidage voiture

// Jeune permis (ctx.young) : 130 -> 110, 110 -> 100, 90 -> 80 km/h.
const YOUNG = { 130: 110, 110: 100, 90: 80 };
const speedFor = (z) => (z.speed && drive.ctx?.young ? YOUNG[z.speed] || z.speed : z.speed);

const drive = { ctx: null, route: null, zones: [], inside: null, said: new Set(), seq: 0 };
const empty = { type: 'FeatureCollection', features: [] };

function drawDriveZones(map, zones) {
  if (!map) return;
  try {
    if (!map.getSource('drive-zones')) {
      map.addSource('drive-zones', { type: 'geojson', data: empty });
      map.addLayer({
        id: 'drive-zones', type: 'line', source: 'drive-zones',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': 12, 'line-opacity': 0.45 },
      });
    }
    map.getSource('drive-zones').setData({
      type: 'FeatureCollection',
      features: zones.map((z) => ({ type: 'Feature', properties: { color: ZONE_KINDS[z.kind]?.color || '#e8710a' }, geometry: { type: 'LineString', coordinates: z.coords } })),
    });
  } catch (e) { console.warn('[WestGo] zones radar sur la carte', e); }
}

function zoneBanner(z, remainingM, speedKmh) {
  const over = z.speed && speedKmh != null && speedKmh > z.speed + 2;
  const el = document.createElement('div');
  el.className = `zone-banner zone-${z.kind}${over ? ' zone-over' : ''}`;
  el.setAttribute('role', 'status');
  const title = document.createElement('strong');
  title.textContent = `⚠️ ${z.label}`;
  const info = document.createElement('span');
  info.textContent = [z.speed ? `${z.speed} km/h` : null, `encore ${distLabel(remainingM)}`].filter(Boolean).join(' · ');
  el.append(title, info);
  return el;
}

registerDriveHook({
  async start(ctx) {
    const seq = ++drive.seq;
    drive.ctx = ctx;
    drive.route = prepareRoute(ctx?.route?.coords || []);
    drive.inside = null;
    if (!(await radarAlertsEnabled())) { drawDriveZones(ctx?.map, []); drive.zones = []; return; }
    const zones = await zonesAlong(drive.route).catch(() => []);
    if (seq !== drive.seq) return; // un recalcul plus récent est en cours
    drive.zones = zones;
    drawDriveZones(ctx?.map, zones);
  },
  position(p) {
    if (!drive.route || !Number.isFinite(p?.progressM)) return;
    const m = p.progressM;
    const z = drive.zones.find((x) => m >= x.startM && m < x.endM) || null;
    const kmh = Number.isFinite(p.speed) ? p.speed * 3.6 : null;
    if (z && z !== drive.inside) {
      const key = `zone-${z.id}`;
      if (!drive.said.has(key)) {
        drive.said.add(key);
        const sp = speedFor(z);
        const limit = sp ? ` Vitesse limitée à ${sp}.` : '';
        drive.ctx?.speak?.(`${z.label}.${limit}`, key);
      }
    }
    drive.inside = z;
    drive.ctx?.banner?.(z ? zoneBanner({ ...z, speed: speedFor(z) }, z.endM - m, kmh) : null);
  },
  stop() {
    drawDriveZones(drive.ctx?.map, []);
    drive.ctx?.banner?.(null);
    Object.assign(drive, { ctx: null, route: null, zones: [], inside: null, said: new Set(), seq: drive.seq + 1 });
  },
});

/** Réglage « Signaler les zones de contrôle pendant le guidage voiture » (activé par défaut). */
export async function radarAlertsEnabled() {
  return (await getSetting('radar-alerts').catch(() => null)) !== false;
}
export const setRadarAlertsEnabled = (on) => setSetting('radar-alerts', !!on);

// ---------------------------------------------------------------- carte
//
// Sur la carte générale (sans tracé d'itinéraire), une zone suit la route : le point de référence est
// accroché à la route la plus proche des tuiles vectorielles de la carte (couche « transportation »
// d'OpenMapTiles), puis on avance et on recule le long de cette route, de carrefour en carrefour, en
// gardant la direction la plus droite (et la même catégorie de route), jusqu'à la longueur de la zone.
// Sans route trouvée (tuiles pas encore chargées), la zone n'est pas dessinée : jamais de point ni de disque.

const ROAD_CLASSES = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'busway'];
const CLASS_RANK = { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4, minor: 5, service: 6, busway: 6 };

/** Index des segments de route chargés dans les tuiles de la vue. */
function roadIndex(map) {
  const style = map.getStyle?.();
  const src = Object.entries(style?.sources || {}).find(([, v]) => v.type === 'vector')?.[0];
  if (!src) return null;
  let feats = [];
  try {
    feats = map.querySourceFeatures(src, { sourceLayer: 'transportation', filter: ['in', ['get', 'class'], ['literal', ROAD_CLASSES]] });
  } catch { return null; }
  const cells = new Map();
  const K = 500; // cases de ~0,002° (~150-200 m)
  const key = (x, y) => `${Math.floor(x * K)}:${Math.floor(y * K)}`;
  let n = 0;
  const addSeg = (a, b, rank) => {
    if (a[0] === b[0] && a[1] === b[1]) return;
    const seg = { a, b, rank };
    const ks = new Set([key(a[0], a[1]), key(b[0], b[1]), key((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)]);
    for (const k of ks) { if (!cells.has(k)) cells.set(k, []); cells.get(k).push(seg); }
    n++;
  };
  for (const f of feats) {
    const rank = CLASS_RANK[f.properties?.class] ?? 7;
    const g = f.geometry;
    const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const line of lines) for (let i = 1; i < line.length; i++) addSeg(line[i - 1], line[i], rank);
  }
  if (!n) return null;
  const near = (p, r = 1) => {
    const cx = Math.floor(p[0] * K); const cy = Math.floor(p[1] * K);
    const out = new Set();
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (const sg of cells.get(`${cx + dx}:${cy + dy}`) || []) out.add(sg);
    return out;
  };
  return { near };
}

const kxOf = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);
/** Projection de p sur le segment [a, b] : { t, d (m), q (point) }. */
function projSeg(p, a, b) {
  const kx = kxOf(p[1]); const ky = 110540;
  const ax = (a[0] - p[0]) * kx; const ay = (a[1] - p[1]) * ky;
  const bx = (b[0] - p[0]) * kx; const by = (b[1] - p[1]) * ky;
  const dx = bx - ax; const dy = by - ay;
  const L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
  return { t, d: Math.hypot(ax + t * dx, ay + t * dy), q: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] };
}

/** Avance de `len` mètres le long des routes depuis p, cap de départ `cap`. Renvoie les points parcourus. */
function walk(idx, p, cap, len, rank) {
  const pts = [p];
  let pos = p; let heading = cap; let left = len; let guard = 0;
  let prevSeg = null;
  while (left > 1 && guard++ < 400) {
    // segment qui part de pos dans la direction la plus proche du cap actuel
    let best = null;
    for (const sg of idx.near(pos)) {
      if (sg === prevSeg) continue;
      const pr = projSeg(pos, sg.a, sg.b);
      if (pr.d > 6) continue;
      for (const [from, to] of [[sg.a, sg.b], [sg.b, sg.a]]) {
        const end = to;
        const remain = distM(pr.q, end);
        if (remain < 0.5) continue;
        const turn = capDiff(heading, bearingOf(pr.q, end));
        if (turn > 75) continue;
        const score = turn + Math.abs(sg.rank - rank) * 15 + pr.d;
        if (!best || score < best.score) best = { score, q: pr.q, end, sg, remain };
      }
    }
    if (!best) break;
    const stepLen = Math.min(best.remain, left);
    const next = stepLen < best.remain
      ? [best.q[0] + (best.end[0] - best.q[0]) * (stepLen / best.remain), best.q[1] + (best.end[1] - best.q[1]) * (stepLen / best.remain)]
      : best.end;
    if (distM(pts[pts.length - 1], best.q) > 0.5) pts.push(best.q);
    pts.push(next);
    heading = bearingOf(best.q, best.end);
    left -= stepLen;
    pos = next;
    prevSeg = best.sg;
  }
  return pts;
}

const bearingOf = (a, b) => {
  const r = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r);
  const x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
};

/** Tracé d'une zone le long de la route, ou null si aucune route n'est trouvée près du point. */
function roadZoneLine(idx, z) {
  let snap = null;
  for (const sg of idx.near(z.p, 1)) {
    const pr = projSeg(z.p, sg.a, sg.b);
    if (pr.d > 60) continue;
    const score = pr.d + sg.rank * 4;
    if (!snap || score < snap.score) snap = { score, q: pr.q, sg };
  }
  if (!snap) return null;
  // sens de la route au point : celui du sens contrôlé quand il est connu
  let cap = bearingOf(snap.sg.a, snap.sg.b);
  const target = z.cap ?? (z.kind === 'troncon' && z.p2 ? bearingOf(z.p, z.p2) : null);
  if (target != null && capDiff(cap, target) > 90) cap = (cap + 180) % 360;
  let back; let fwd;
  if (z.kind === 'carrefour') { back = z.before || 250; fwd = z.cap != null ? (z.after || 50) : (z.before || 250); }
  else if (z.kind === 'troncon') {
    const len = z.p2 ? Math.max(z.len || 0, distM(z.p, z.p2) * 1.1) : (z.len || 0);
    back = z.margin || 700; fwd = len + (z.margin || 700);
  } else { back = fwd = (z.len || 2000) / 2; }
  const rank = snap.sg.rank;
  const b = walk(idx, snap.q, (cap + 180) % 360, back, rank).reverse();
  const f = walk(idx, snap.q, cap, fwd, rank);
  const line = [...b, ...f.slice(1)];
  return line.length >= 2 ? line.map(([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]) : null;
}

function zoneProps(z) {
  return { kind: z.kind, label: labelOf(z), speed: z.speed || 0, dir: z.dir || '', sens: z.sens || '', color: ZONE_KINDS[z.kind]?.color || '#e8710a' };
}

/** Couche « zones de contrôle » sur une carte MapLibre (zones de la vue, à partir du zoom 11), le long des routes. Renvoie une fonction d'arrêt. */
export function addRadarLayer(map, { before } = {}) {
  if (map.getSource('radar-zones')) return () => {};
  map.addSource('radar-zones', { type: 'geojson', data: empty });
  map.addLayer({
    id: 'radar-zones-casing', type: 'line', source: 'radar-zones', minzoom: 11,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 6, 16, 14], 'line-opacity': 0.8 },
  }, before);
  map.addLayer({
    id: 'radar-zones-line', type: 'line', source: 'radar-zones', minzoom: 11,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 4, 16, 10], 'line-opacity': 0.75 },
  }, before);
  const done = new Map(); // id -> { zoom, feature|null } : tracé gardé (null = pas de route), refait en zoomant
  let grid = null; // zones par case de 0,1° (recherche de la vue sans parcourir toute la France)
  let gridData = null;
  let alive = true;
  let busy = false;
  let again = null;
  const buildGrid = (data) => {
    grid = new Map();
    const put = (k, z) => { if (!grid.has(k)) grid.set(k, []); grid.get(k).push(z); };
    for (const z of data?.zones || []) {
      if (z.p) put(`${Math.floor(z.p[0] * 10)}:${Math.floor(z.p[1] * 10)}`, z);
      else if (z.line) {
        const [w, so, e, n] = lineBbox(z.line);
        for (let x = Math.floor(w * 10); x <= Math.floor(e * 10); x++) for (let y = Math.floor(so * 10); y <= Math.floor(n * 10); y++) put(`${x}:${y}`, z);
      }
    }
    gridData = data;
  };
  // on ne calcule pas pendant une saisie (recherche, clavier) ni quand la carte est cachée
  const userBusy = () => document.hidden || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')
    || !map.getContainer()?.offsetParent;
  const later = (ms) => { clearTimeout(again); again = setTimeout(update, ms); };
  async function update() {
    if (!alive || busy) return;
    const zoom = Math.floor(map.getZoom());
    if (zoom < 11) return;
    if (userBusy()) { later(1500); return; }
    busy = true;
    try {
      const data = await loadRadars();
      if (!data) return;
      if (gridData !== data) buildGrid(data);
      const b = map.getBounds();
      const view = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
      const inView = (q) => q[0] >= view[0] && q[0] <= view[2] && q[1] >= view[1] && q[1] <= view[3];
      const seen = new Set();
      const todo = [];
      let changed = false;
      for (let x = Math.floor(view[0] * 10); x <= Math.floor(view[2] * 10); x++) {
        for (let y = Math.floor(view[1] * 10); y <= Math.floor(view[3] * 10); y++) {
          for (const z of grid.get(`${x}:${y}`) || []) {
            if (seen.has(z)) continue;
            seen.add(z);
            const prev = done.get(z.id);
            if (z.line) {
              if (!prev && bboxOverlap(lineBbox(z.line), view)) {
                done.set(z.id, { zoom: 99, feature: { type: 'Feature', properties: zoneProps(z), geometry: { type: 'LineString', coordinates: z.line } } });
                changed = true;
              }
            } else if (inView(z.p) && !(prev && prev.zoom >= Math.min(zoom, 14))) todo.push(z);
          }
        }
      }
      // par petits lots, pour ne jamais bloquer l'écran
      const batch = todo.slice(0, 25);
      const idx = batch.length ? roadIndex(map) : null;
      for (const z of idx ? batch : []) {
        const line = roadZoneLine(idx, z);
        done.set(z.id, { zoom: Math.min(zoom, 14), feature: line ? { type: 'Feature', properties: zoneProps(z), geometry: { type: 'LineString', coordinates: line } } : null });
        if (line) changed = true;
      }
      if (changed) map.getSource('radar-zones')?.setData({ type: 'FeatureCollection', features: [...done.values()].map((d) => d.feature).filter(Boolean) });
      if (idx && todo.length > batch.length) later(60);
    } finally { busy = false; }
  }
  map.on('idle', update);
  update();
  return () => { alive = false; clearTimeout(again); map.off('idle', update); };
}

/** Texte d'une zone de la couche (clic sur la carte). */
export function zonePopupText(props) {
  const sens = props.sens === 'double' ? 'les deux sens' : props.dir ? `sens ${props.dir}` : '';
  return [`⚠️ ${props.label}`, props.speed ? `${props.speed} km/h` : null, sens || null].filter(Boolean).join(' · ');
}
