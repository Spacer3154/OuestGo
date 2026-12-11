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
//  - addRadarLayer(map) : zones autour de la vue sur une carte MapLibre.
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

const circle = ([lon, lat], r, n = 28) => {
  const pts = [];
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * 2 * Math.PI;
    pts.push([lon + (r * Math.cos(a)) / kx, lat + (r * Math.sin(a)) / 110540]);
  }
  return [pts];
};

/** Zone d'un radar sur la carte générale (sans tracé) : disque de la longueur de la zone autour de son centre. */
function zoneFeature(z) {
  const props = { kind: z.kind, label: labelOf(z), speed: z.speed || 0, dir: z.dir || '', sens: z.sens || '', color: ZONE_KINDS[z.kind]?.color || '#e8710a' };
  if (z.line) return { type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: z.line } };
  let center = z.p;
  let r = (z.len || 2000) / 2;
  if (z.kind === 'carrefour') r = z.before || 250;
  if (z.kind === 'troncon') {
    const len = z.p2 ? distM(z.p, z.p2) : (z.len || 0);
    if (z.p2) center = [(z.p[0] + z.p2[0]) / 2, (z.p[1] + z.p2[1]) / 2];
    r = len / 2 + (z.margin || 700);
  }
  return { type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: circle(center, r) } };
}

/** Couche « zones de contrôle » sur une carte MapLibre (zones de la vue, à partir du zoom 9). Renvoie une fonction d'arrêt. */
export function addRadarLayer(map, { before } = {}) {
  if (map.getSource('radar-zones')) return () => {};
  map.addSource('radar-zones', { type: 'geojson', data: empty });
  map.addLayer({
    id: 'radar-zones-fill', type: 'fill', source: 'radar-zones', minzoom: 9, filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.12 },
  }, before);
  map.addLayer({
    id: 'radar-zones-line', type: 'line', source: 'radar-zones', minzoom: 9,
    paint: { 'line-color': ['get', 'color'], 'line-width': ['case', ['==', ['geometry-type'], 'LineString'], 5, 1.5], 'line-opacity': 0.6 },
  }, before);
  let alive = true;
  const update = async () => {
    if (!alive) return;
    if (map.getZoom() < 9) { map.getSource('radar-zones')?.setData(empty); return; }
    const data = await loadRadars();
    const b = map.getBounds();
    const view = [b.getWest() - 0.05, b.getSouth() - 0.05, b.getEast() + 0.05, b.getNorth() + 0.05];
    const inView = (p) => p[0] >= view[0] && p[0] <= view[2] && p[1] >= view[1] && p[1] <= view[3];
    const features = (data?.zones || [])
      .filter((z) => (z.line ? bboxOverlap(lineBbox(z.line), view) : z.p && inView(z.p)))
      .map(zoneFeature);
    map.getSource('radar-zones')?.setData({ type: 'FeatureCollection', features });
  };
  map.on('moveend', update);
  update();
  return () => { alive = false; map.off('moveend', update); };
}

/** Texte d'une zone de la couche (clic sur la carte). */
export function zonePopupText(props) {
  const sens = props.sens === 'double' ? 'les deux sens' : props.dir ? `sens ${props.dir}` : '';
  return [`⚠️ ${props.label}`, props.speed ? `${props.speed} km/h` : null, sens || null].filter(Boolean).join(' · ');
}
