// Info trafic : perturbations publiées par les réseaux.
// Sources, par ordre de préférence (déclarées dans networks.json par le pipeline) :
//  - network.files.alerts : relais JSON {"generated_at", "alerts":[{"id","routes":[route_id…],"stops":[…],
//      "title","text","url","start","end"}]} (start/end en secondes Unix, optionnels) ;
//  - network.realtime.alerts_json : même format (+ cause, effect), URL absolue relayée par le pipeline
//      toutes les ~10 min, CORS ouvert (couvre aussi les réseaux dont le flux n'a pas de CORS) ;
//  - network.realtime.alerts : flux GTFS-RT ServiceAlerts (protobuf), lu directement si le serveur autorise le CORS.
import { loadFile, normalize } from './data.js';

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
        const data = await res.json();
        return withTemporary(normalizeList(data?.alerts || []), data?.temporary_stops);
      } catch (e) {
        if (!net.files?.alerts && !directAlerts(net)) throw e;
      }
    }
    if (net.files?.alerts) {
      try {
        const data = await loadFile(`${net.files.alerts}?t=${Math.floor(Date.now() / TTL)}`);
        return withTemporary(normalizeList(data?.alerts || []), data?.temporary_stops);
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

// Arrêts provisoires éventuellement relayés par le pipeline (portés par la liste d'alertes).
function withTemporary(list, temporary) {
  const now = Date.now() / 1000;
  list.temporaryStops = (temporary || []).filter((t) => t.lat != null && t.lon != null && (!t.end || t.end > now) && (!t.start || t.start <= now + 86400));
  return list;
}

// ---------- Arrêts non desservis ----------
const CLOSED_TEXT = /non[ -]desservi|n(?:e |')(?:sera|seront|est|sont) (?:plus |pas )?desservi|arr[êe]ts? (?:supprim|ferm|report|d[ée]plac)|fermeture de l'arr[êe]t/i;
const closes = (a) => a.current && (a.effect === 'NO_SERVICE' || a.effect === 'STOP_MOVED'
  || ((a.effect === 'DETOUR' || a.effect === 'MODIFIED_SERVICE' || a.effect === 'REDUCED_SERVICE' || !a.effect) && CLOSED_TEXT.test(`${a.title} ${a.text}`)));

// Beaucoup de réseaux ne citent les arrêts fermés que dans le texte :
// « Arrêts non desservis : Carpiquet Mairie et La Plaine », « L'arrêt "YQUELON - Haute-Lande" ne sera pas desservi »,
// « Les arrêts Kerbonne et Castel an Daol ne sont pas desservis ». Le relais les résout déjà côté serveur
// (y compris les plages « Arrêts de A à B non desservis ») : ceci n'est qu'un repli pour les flux lus en direct.
const VERB = String.raw`(?:ne\s+(?:sont|sera|seront|est)\s+(?:plus\s+|pas\s+)?desservi|n['’](?:est|sera)\s+(?:plus\s+|pas\s+)?desservi|non[ -]desservis?|(?:sont|est|seront|sera)\s+(?:supprim|ferm|d[ée]plac))`;
const LABEL_RE = /arr[êe]ts?\s+(?:non|pas)[ -]desservis?\s*[:\-–]\s*(.+)/i;
const NAMES_RE = new RegExp(String.raw`arr[êe]ts?\s*:?\s+(.+?)\s+` + VERB, 'gi');
const QUOTES = /^["'«»“”‘’\s]+|["'«»“”‘’\s.!:;]+$/g;
const key = (x) => normalize(x).replace(/œ/g, 'oe').replace(/[^a-z0-9]+/g, ' ').replace(/\bste\b/g, 'sainte').replace(/\bst\b/g, 'saint').trim();
const splitNames = (chunk) => chunk.split(/\.\s|\s[|▶➡→⚠]/)[0].replace(/\(.*?\)/g, '')
  .split(/\s*,\s*|\s+et\s+|\s+ou\s+|\s*\/\s*/)
  .map((n) => n.replace(QUOTES, '').replace(/^(?:l['’]|le |la |les )(?=\S)/, '').trim()).filter((n) => n.length > 1);
export function stopNamesInText(text) {
  const out = [];
  for (const raw of String(text || '').split(/\n|\.\s|\s\|\s/)) {
    const line = raw.replace(/^[\s⛔❌🚫⚠️▶️•*-]+/u, '');
    const lab = line.match(LABEL_RE);
    if (lab) { out.push(...splitNames(lab[1])); continue; }
    for (const m of line.matchAll(NAMES_RE)) out.push(...splitNames(m[1]));
  }
  return out;
}

// « YQUELON - Haute-Lande » ou « ANGERS Lorraine » : la commune en capitales devant le nom est facultative
const keysOf = (n) => {
  const base = n.replace(QUOTES, '');
  return [base, base.replace(/^\p{Lu}[\p{Lu}'’-]{2,}(?:\s+\p{Lu}[\p{Lu}'’-]+)*\s*(?:-\s+|\s+(?=\S*\p{Ll}))/u, ''), base.includes(' - ') ? base.split(' - ').slice(1).join(' - ') : base].map(key);
};
function stopsByName(net, names, routes) {
  if (!net?.stops || !names.length) return [];
  const wanted = new Set(names.flatMap(keysOf));
  return net.stops.filter((st) => keysOf(st.name).some((k) => wanted.has(k)) && (!routes.length || (st.routes || []).some((r) => routes.includes(r))));
}

// stop_id -> Set(route_id) des lignes qui ne le desservent plus, ou '*' pour toutes.
// net (facultatif) permet de retrouver les arrêts cités seulement dans le texte de l'alerte.
export function closedStops(alerts, net = null) {
  const out = new Map();
  const add = (stop, route) => {
    if (route == null) { out.set(stop, '*'); return; }
    const cur = out.get(stop);
    if (cur === '*') return;
    if (cur) cur.add(route); else out.set(stop, new Set([route]));
  };
  for (const a of alerts || []) {
    if (!closes(a)) continue;
    let pairs = a.entities?.length ? a.entities.filter((e) => e.stop) : a.stops.map((stop) => ({ stop, route: null }));
    if (!pairs.length && net) {
      const routes = a.entities?.length ? a.entities.filter((e) => e.route).map((e) => e.route) : a.routes;
      pairs = stopsByName(net, stopNamesInText(`${a.title}\n${a.text}`), routes)
        .flatMap((st) => (st.stop_ids || [st.id]).map((stop) => ({ stop, route: null })));
    }
    // lignes citées seules dans l'alerte : un arrêt cité seul est fermé pour ces lignes-là
    const lineOnly = a.entities?.length ? a.entities.filter((e) => e.route && !e.stop).map((e) => e.route) : a.routes;
    for (const e of pairs) {
      if (e.route) add(e.stop, e.route);
      else if (lineOnly.length) lineOnly.forEach((r) => add(e.stop, r));
      else add(e.stop, null);
    }
  }
  return out;
}

// Un arrêt (fusionné, plusieurs stop_ids) est-il fermé pour cette ligne ? pour toutes ses lignes si routeId est absent.
export function isStopClosed(closed, stop, routeId) {
  if (!closed?.size) return false;
  const sets = (stop.stop_ids || [stop.id]).map((id) => closed.get(id)).filter(Boolean);
  if (!sets.length) return false;
  if (sets.includes('*')) return true;
  const shut = new Set(sets.flatMap((x) => [...x]));
  if (routeId) return shut.has(routeId);
  return (stop.routes || []).length > 0 && stop.routes.every((r) => shut.has(r));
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

const EFFECTS = [null, 'NO_SERVICE', 'REDUCED_SERVICE', 'SIGNIFICANT_DELAYS', 'DETOUR', 'ADDITIONAL_SERVICE', 'MODIFIED_SERVICE', 'OTHER_EFFECT', 'UNKNOWN_EFFECT', 'STOP_MOVED', 'NO_EFFECT', 'ACCESSIBILITY_ISSUE'];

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
    const a = { id, routes: [], stops: [], entities: [], title: '', text: '', url: '', start: 0, end: 0, effect: null };
    fields(alert, (f) => {
      if (f.field === 1) { // active_period
        fields(f.value, (t) => {
          if (t.field === 1 && (!a.start || t.value < a.start)) a.start = t.value;
          if (t.field === 2 && t.value > a.end) a.end = t.value;
        });
      } else if (f.field === 5) { // informed_entity
        const ent = { route: null, stop: null };
        fields(f.value, (e) => {
          if (e.field === 2) ent.route = utf8.decode(e.value);
          else if (e.field === 5) ent.stop = utf8.decode(e.value);
          else if (e.field === 4) fields(e.value, (t) => { if (t.field === 5) ent.route = utf8.decode(t.value); }); // trip.route_id
        });
        if (ent.route) a.routes.push(ent.route);
        if (ent.stop) a.stops.push(ent.stop);
        a.entities.push(ent);
      } else if (f.field === 7) a.effect = EFFECTS[f.value] || null;
      else if (f.field === 8) a.url = translated(f.value);
      else if (f.field === 10) a.title = translated(f.value);
      else if (f.field === 11) a.text = translated(f.value);
    });
    out.push(a);
  });
  return out;
}
