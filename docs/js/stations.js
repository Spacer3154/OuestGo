// Stations-service et leurs prix, d'après le flux officiel « Prix des carburants en France – flux
// instantané v2 » (data.economie.gouv.fr, API Opendatasoft, sans clé, mis à jour toutes les 10 min).
//
// stationsNear({ lat, lon }, km)      -> stations à moins de `km` km
// stationsAlong(route, fuel, maxKm)   -> stations à moins de maxKm du tracé d'un itinéraire voiture,
//                                        les moins chères d'abord, avec leur position sur le trajet

import { sample, project } from './carroute.js';

const API = 'https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/prix-des-carburants-en-france-flux-instantane-v2/records';
export const SOURCE_URL = 'https://www.prix-carburants.gouv.fr/';

// carburant de l'app -> préfixe des champs du flux
export const FIELD = { gazole: 'gazole', e10: 'e10', sp95: 'sp95', sp98: 'sp98', e85: 'e85', gpl: 'gplc' };
export const FUEL_LABEL = { gazole: 'Gazole', e10: 'SP95-E10', sp95: 'SP95', sp98: 'SP98', e85: 'E85', gpl: 'GPL' };

const cache = new Map(); // requête -> { at, data }
const TTL = 10 * 60 * 1000;

async function query(params) {
  const key = params.toString();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch(`${API}?${params}`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = ((await res.json())?.results || []).map(normalize).filter(Boolean);
    cache.set(key, { at: Date.now(), data });
    return data;
  } finally { clearTimeout(t); }
}

function num(v) {
  let x = Number(v);
  if (!Number.isFinite(x) || x <= 0) return null;
  if (x > 20) x /= 1000; // millièmes d'euro dans certains exports
  return x > 0.3 && x < 5 ? Math.round(x * 1000) / 1000 : null;
}

const cap = (s) => String(s || '').toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase());

function normalize(r) {
  const g = r.geom || r.geo_point || {};
  let lat = Number(g.lat ?? g[0]);
  let lon = Number(g.lon ?? g[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) { lat = Number(r.latitude) / 100000; lon = Number(r.longitude) / 100000; }
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !lat) return null;
  const prices = {};
  const updated = {};
  for (const [k, f] of Object.entries(FIELD)) {
    const p = num(r[`${f}_prix`]);
    if (p) { prices[k] = p; updated[k] = r[`${f}_maj`] || null; }
  }
  const services = Array.isArray(r.services_service) ? r.services_service : typeof r.services_service === 'string' ? r.services_service.split('//') : [];
  return {
    id: String(r.id ?? `${lat},${lon}`), lat, lon,
    address: cap(r.adresse), city: cap(r.ville), cp: r.cp || '',
    prices, updated, h24: /oui/i.test(r.horaires_automate_24_24 || ''),
    services: services.map((s) => s.trim()).filter(Boolean),
    missing: (Array.isArray(r.carburants_indisponibles) ? r.carburants_indisponibles : String(r.carburants_indisponibles || '').split(/[;,]/)).map((s) => s.trim()).filter(Boolean),
  };
}

const SELECT = 'id,adresse,ville,cp,geom,horaires_automate_24_24,services_service,carburants_indisponibles,'
  + Object.values(FIELD).map((f) => `${f}_prix,${f}_maj`).join(',');

/** Stations à moins de `km` km de `p` (100 au plus, les plus proches d'abord). */
export function stationsNear(p, km = 8) {
  const params = new URLSearchParams({
    select: SELECT, limit: '100',
    where: `within_distance(geom, geom'POINT(${p.lon.toFixed(4)} ${p.lat.toFixed(4)})', ${km}km)`,
    order_by: `distance(geom, geom'POINT(${p.lon.toFixed(4)} ${p.lat.toFixed(4)})')`,
  });
  return query(params);
}

/**
 * Stations à moins de `maxKm` du tracé (route = { coords, cum, distM }) qui vendent `fuel`,
 * triées par prix : [{ ...station, price, alongM (position sur le trajet), offM (écart au tracé) }].
 */
export async function stationsAlong(route, fuel, maxKm = 1) {
  const f = FIELD[fuel];
  if (!f) return [];
  const pts = sample(route.coords, route.cum, Math.min(400, Math.max(30, Math.round(route.distM / 250))));
  // le flux limite une requête à 100 résultats : on découpe les longs trajets en tronçons d'environ 40 km
  const chunks = Math.max(1, Math.min(6, Math.ceil(route.distM / 40000)));
  const per = Math.ceil(pts.length / chunks);
  const pad = maxKm / 100;
  const lists = await Promise.all(Array.from({ length: chunks }, (_, c) => {
    const part = pts.slice(c * per, (c + 1) * per + 1);
    if (!part.length) return [];
    const lons = part.map((x) => x[0]); const lats = part.map((x) => x[1]);
    const params = new URLSearchParams({
      select: SELECT, limit: '100', order_by: `${f}_prix`,
      where: `${f}_prix is not null and in_bbox(geom, ${Math.min(...lats) - pad}, ${Math.min(...lons) - pad * 1.5}, ${Math.max(...lats) + pad}, ${Math.max(...lons) + pad * 1.5})`,
    });
    return query(params).catch(() => []);
  }));
  const seen = new Set();
  const step = route.distM / Math.max(1, pts.length - 1);
  const out = [];
  for (const s of lists.flat()) {
    if (seen.has(s.id) || !s.prices[fuel]) continue;
    seen.add(s.id);
    let best = null;
    for (let k = 1; k < pts.length; k++) {
      const r = project([s.lon, s.lat], pts[k - 1], pts[k]);
      if (!best || r.d < best.d) best = { d: r.d, along: (k - 1 + r.t) * step };
    }
    if (best && best.d <= maxKm * 1000) out.push({ ...s, price: s.prices[fuel], alongM: best.along, offM: best.d });
  }
  return out.sort((a, b) => a.price - b.price || a.offM - b.offM);
}

/** « il y a 3 h », « il y a 2 j » */
export function freshness(iso) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const h = (Date.now() - t) / 3600000;
  if (h < 1) return 'il y a moins d\'1 h';
  if (h < 48) return `il y a ${Math.round(h)} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

export const priceLabel = (p) => (p ? `${p.toFixed(3).replace('.', ',')} €` : '–');
