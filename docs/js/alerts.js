// Info trafic : perturbations publiées par les réseaux.
// Sources, par ordre de préférence (déclarées dans networks.json par le pipeline) :
//  - network.files.alerts : relais JSON {"generated_at", "alerts":[{"id","routes":[route_id…],"stops":[…],
//      "title","text","url","start","end"}]} (start/end en secondes Unix, optionnels) ;
//  - network.realtime.alerts_json : même format (+ cause, effect), URL absolue relayée par le pipeline
//      toutes les ~10 min, CORS ouvert (couvre aussi les réseaux dont le flux n'a pas de CORS) ;
//  - network.realtime.alerts : flux GTFS-RT ServiceAlerts (protobuf), lu directement si le serveur autorise le CORS.
import { loadFile } from './data.js';

const TTL = 2 * 60 * 1000; // on relit au plus toutes les 2 minutes
const cache = new Map(); // network id -> { at, promise }

// Un flux sans en-tête CORS (realtime.cors.alerts === false) n'est pas lisible depuis l'app.
const directAlerts = (net) => (net?.realtime?.alerts && net.realtime.cors?.alerts !== false ? net.realtime.alerts : null);
export const hasAlertsSource = (net) => !!(net?.realtime?.alerts_json || net?.files?.alerts || directAlerts(net));

export function loadAlerts(net) {
  if (!hasAlertsSource(net)) return Promise.resolve(null);
  const hit = cache.get(net.id);
  if (hit && Date.now() - hit.at < TTL) return hit.promise;
  const promise = (async () => {
    const relay = net.realtime?.alerts_json;
    if (relay) {
      try {
        const res = await fetch(`${relay}${relay.includes('?') ? '&' : '?'}t=${Math.floor(Date.now() / TTL)}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return normalizeList((await res.json())?.alerts || []);
      } catch (e) {
        if (!net.files?.alerts && !directAlerts(net)) throw e;
      }
    }
    if (net.files?.alerts) {
      try {
        const data = await loadFile(`${net.files.alerts}?t=${Math.floor(Date.now() / TTL)}`);
        return normalizeList(data?.alerts || []);
      } catch {
        if (!directAlerts(net)) throw new Error('indisponible');
      }
    }
    const res = await fetch(directAlerts(net), { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return normalizeList(decodeAlerts(new Uint8Array(await res.arrayBuffer())));
  })();
  promise.catch(() => cache.delete(net.id));
  cache.set(net.id, { at: Date.now(), promise });
  return promise;
}

function normalizeList(list) {
  const now = Date.now() / 1000;
  return list
    .filter((a) => (a.title || a.text) && (!a.end || a.end > now))
    .map((a) => ({ ...a, routes: a.routes || [], stops: a.stops || [], current: !a.start || a.start <= now }));
}

// Alertes qui concernent une ligne (ou tout le réseau si l'alerte ne cible aucune ligne ni arrêt).
// stopIds : stop_id GTFS des arrêts de la ligne (champ stop_ids de stops.json).
export function alertsForRoute(alerts, route, stopIds = []) {
  if (!alerts) return [];
  const stops = new Set(stopIds);
  return alerts.filter((a) => a.routes.includes(route.id) || (!a.routes.length && (!a.stops.length || a.stops.some((s) => stops.has(s)))));
}

// ---------- Décodeur protobuf minimal (GTFS-RT FeedMessage -> alertes) ----------
function reader(buf) {
  let pos = 0;
  const varint = () => {
    let result = 0;
    let mul = 1;
    for (;;) {
      const b = buf[pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
  };
  return {
    get done() { return pos >= buf.length; },
    next() {
      const key = varint();
      const field = Math.floor(key / 8);
      const wire = key & 7;
      let value;
      if (wire === 0) value = varint();
      else if (wire === 2) { const len = varint(); value = buf.subarray(pos, pos + len); pos += len; }
      else if (wire === 1) { pos += 8; }
      else if (wire === 5) { pos += 4; }
      else throw new Error('protobuf invalide');
      return { field, wire, value };
    },
  };
}

function fields(buf, fn) {
  const r = reader(buf);
  while (!r.done) fn(r.next());
}

const utf8 = new TextDecoder();

function translated(buf) {
  // TranslatedString { repeated Translation translation = 1 { text = 1; language = 2 } } : on préfère le français
  let best = '';
  let bestLang = null;
  fields(buf, ({ field, value }) => {
    if (field !== 1) return;
    let text = '';
    let lang = '';
    fields(value, (f) => {
      if (f.field === 1) text = utf8.decode(f.value);
      else if (f.field === 2) lang = utf8.decode(f.value);
    });
    if (!best || (lang.startsWith('fr') && !(bestLang || '').startsWith('fr'))) { best = text; bestLang = lang; }
  });
  return best.trim();
}

export function decodeAlerts(buf) {
  const out = [];
  fields(buf, ({ field, value }) => {
    if (field !== 2) return; // FeedEntity
    let id = '';
    let alert = null;
    fields(value, (f) => {
      if (f.field === 1) id = utf8.decode(f.value);
      else if (f.field === 5) alert = f.value;
    });
    if (!alert) return;
    const a = { id, routes: [], stops: [], title: '', text: '', url: '', start: 0, end: 0 };
    fields(alert, (f) => {
      if (f.field === 1) { // active_period
        fields(f.value, (t) => {
          if (t.field === 1 && (!a.start || t.value < a.start)) a.start = t.value;
          if (t.field === 2 && t.value > a.end) a.end = t.value;
        });
      } else if (f.field === 5) { // informed_entity
        fields(f.value, (e) => {
          if (e.field === 2) a.routes.push(utf8.decode(e.value));
          else if (e.field === 5) a.stops.push(utf8.decode(e.value));
          else if (e.field === 4) fields(e.value, (t) => { if (t.field === 5) a.routes.push(utf8.decode(t.value)); }); // trip.route_id
        });
      } else if (f.field === 8) a.url = translated(f.value);
      else if (f.field === 10) a.title = translated(f.value);
      else if (f.field === 11) a.text = translated(f.value);
    });
    out.push(a);
  });
  return out;
}
