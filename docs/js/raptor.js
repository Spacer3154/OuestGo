// Moteur de calcul d'itinéraire (RAPTOR) sur les timetable.json du pipeline.
// Format des données : docs/data/FORMAT.md. Module pur (aucun accès DOM) : testable sous Node.
//
// Principe (Delling et al., « Round-Based Public Transit Routing ») : à chaque tour k, on
// parcourt les lignes desservant les arrêts améliorés au tour précédent et on obtient
// la meilleure heure d'arrivée avec au plus k véhicules ; puis on propage à pied vers les
// arrêts voisins (correspondances piétonnes, y compris entre réseaux différents).
//
// Les heures sont en minutes depuis minuit du jour J (heure locale de l'appareil, supposée
// celle de Paris comme dans schedule.js). Les courses de la veille (après minuit) et du
// lendemain sont prises en compte via des « instances » de pattern décalées de ±1440.

export const WALK_SPEED_M_PER_MIN = 75;   // ~4,5 km/h
export const WALK_DETOUR = 1.25;           // distance à vol d'oiseau -> distance à pied
export const TRANSFER_RADIUS_M = 450;      // correspondance à pied maximale entre deux arrêts
export const MIN_TRANSFER_MIN = 2;         // temps de correspondance minimal (même arrêt)
const INF = 1e9;

export function distanceM(lat1, lon1, lat2, lon2) {
  const r = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

// Correspondance au même arrêt regroupé : marche entre quais (tram ↔ bus…) au-delà de cette distance
export const PLATFORM_WALK_MIN_M = 40;
// Position d'un arrêt pour une ligne : le quai réel s'il est connu, sinon l'arrêt regroupé.
const platformDist = (graph, s, a, b) => {
  const st = graph.stops[s];
  const pa = a || st;
  const pb = b || st;
  return pa === pb ? 0 : distanceM(pa.lat, pa.lon, pb.lat, pb.lon);
};
export const walkMinutes = (m) => Math.max(1, Math.ceil((m * WALK_DETOUR) / WALK_SPEED_M_PER_MIN));

// Index spatial grossier (cellules de ~500 m) pour trouver les arrêts proches.
class Grid {
  constructor(cell = 0.005) {
    this.cell = cell;
    this.map = new Map();
  }
  key(lat, lon) {
    return `${Math.floor(lat / this.cell)}:${Math.floor(lon / (this.cell * 1.5))}`;
  }
  add(i, lat, lon) {
    const k = this.key(lat, lon);
    if (!this.map.has(k)) this.map.set(k, []);
    this.map.get(k).push(i);
  }
  *around(lat, lon, radiusM) {
    const n = Math.ceil(radiusM / 500) + 1;
    const cy = Math.floor(lat / this.cell);
    const cx = Math.floor(lon / (this.cell * 1.5));
    for (let y = cy - n; y <= cy + n; y++) {
      for (let x = cx - n; x <= cx + n; x++) {
        const l = this.map.get(`${y}:${x}`);
        if (l) yield* l;
      }
    }
  }
}

// Points fictifs des GTFS (aiguillages, points de régulation : « Aiguillage Ligne B vers A », id FIC_…) :
// le véhicule y passe sans prendre de voyageurs. Ils restent dans stops.json (les horaires y font référence
// par position) mais ne sont ni proposés, ni utilisés pour monter, descendre ou changer.
const FAKE_NAME = /^\s*(aiguillage|point fictif|arr[êe]t fictif|fictif|haut[- ]le[- ]pied|r[ée]gulation)\b/i;
export function isFakeStop(s) {
  if (!s) return false;
  if (s.fake === undefined) s.fake = FAKE_NAME.test(s.name || '') || /^FIC_/i.test(String(s.id || ''));
  return s.fake;
}

/**
 * Construit le graphe à partir des réseaux chargés.
 * networks : [{ id, name, stops (stops.json), routes (routes.json), timetable, shapes? }]
 */
export function buildGraph(networks) {
  const stops = [];
  const patterns = [];
  const grid = new Grid();
  for (const net of networks) {
    if (!net.timetable) continue;
    const base = stops.length;
    const routesById = net.routesById || new Map((net.routes || []).map((r) => [r.id, r]));
    net.stops.forEach((s, i) => {
      const fake = isFakeStop(s);
      stops.push({ i: base + i, net, stop: s, lat: s.lat, lon: s.lon, name: s.name, patterns: [], fake });
      if (!fake) grid.add(base + i, s.lat, s.lon); // ni départ, ni arrivée, ni correspondance à pied
    });
    const tt = net.timetable;
    for (const p of tt.patterns) {
      const noBoard = new Set(p.no_board || []);
      noBoard.add(p.stops.length - 1);
      p.stops.forEach((s, pos) => { if (stops[base + s]?.fake) noBoard.add(pos); });
      patterns.push({
        net,
        tt,
        route: routesById.get(p.route) || { id: p.route, short_name: p.route, color: '#808080', text_color: '#FFFFFF' },
        headsign: p.headsign,
        stops: p.stops.map((s) => base + s),
        offsets: p.offsets,
        trips: p.trips,
        noBoard,
        shape: p.shape,
        // quai réel quand l'arrêt regroupé (tram + bus…) en est loin : position -> { lat, lon }
        platforms: p.platforms?.length ? new Map(p.platforms.map(([k, lat, lon]) => [k, { lat, lon }])) : null,
      });
    }
  }
  patterns.forEach((p, pi) => p.stops.forEach((s, pos) => stops[s].patterns.push([pi, pos])));

  // Correspondances à pied entre arrêts proches (tous réseaux confondus).
  const footpaths = stops.map(() => []);
  for (const a of stops) {
    if (a.fake) continue;
    for (const j of grid.around(a.lat, a.lon, TRANSFER_RADIUS_M)) {
      if (j === a.i) continue;
      const b = stops[j];
      const d = distanceM(a.lat, a.lon, b.lat, b.lon);
      if (d <= TRANSFER_RADIUS_M) footpaths[a.i].push([j, Math.max(MIN_TRANSFER_MIN, walkMinutes(d)), Math.round(d)]);
    }
  }
  return { stops, patterns, footpaths, grid, networks };
}

/** Arrêts à moins de radiusM d'un point, triés par distance : [{stop: index, dist, walk}] */
export function nearbyStops(graph, lat, lon, radiusM = 800, limit = 40) {
  const out = [];
  for (const i of graph.grid.around(lat, lon, radiusM)) {
    const s = graph.stops[i];
    if (!s.patterns.length) continue;
    const d = distanceM(lat, lon, s.lat, s.lon);
    if (d <= radiusM) out.push({ stop: i, dist: Math.round(d), walk: walkMinutes(d) });
  }
  out.sort((a, b) => a.dist - b.dist);
  return out.slice(0, limit);
}

/** Index global d'un arrêt d'un réseau donné. */
export function stopIndex(graph, netId, stopId) {
  const s = graph.stops.find((x) => x.net.id === netId && x.stop.id === stopId);
  return s ? s.i : -1;
}

const pad = (n) => String(n).padStart(2, '0');
export const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const fmtTime = (min) => `${pad(Math.floor((((min % 1440) + 1440) % 1440) / 60))}:${pad(((min % 60) + 60) % 60)}`;

// Instances de patterns actives pour le jour J : courses de J-1 (décalées de -1440), J et J+1.
function dayInstances(graph, day, fromMin, horizon) {
  const actives = new Map(); // tt -> [Set J-1, Set J, Set J+1]
  const activeFor = (tt) => {
    if (!actives.has(tt)) {
      actives.set(tt, [-1, 0, 1].map((o) => {
        const d = new Date(day);
        d.setDate(d.getDate() + o);
        return new Set(tt.dates?.[isoDate(d)] || []);
      }));
    }
    return actives.get(tt);
  };
  const inst = [];
  graph.patterns.forEach((p, pi) => {
    const sets = activeFor(p.tt);
    const span = p.offsets.reduce((m, o) => Math.max(m, o[o.length - 1]), 0);
    [-1, 0, 1].forEach((off, k) => {
      const set = sets[k];
      if (!set.size) return;
      const shift = off * 1440;
      const start = [];
      const prof = [];
      for (const [t0, s, pr] of p.trips) {
        if (!set.has(s)) continue;
        const t = t0 + shift;
        if (t + span < fromMin || t > fromMin + horizon) continue;
        start.push(t);
        prof.push(pr);
      }
      if (start.length) inst.push({ p, pi, start, prof });
    });
  });
  // arrêt -> instances qui le desservent
  const byPattern = new Map();
  inst.forEach((x, ii) => {
    if (!byPattern.has(x.pi)) byPattern.set(x.pi, []);
    byPattern.get(x.pi).push(ii);
  });
  return { inst, byPattern };
}

// Première course de l'instance partant de la position pos à partir de t (courses FIFO).
function earliestTrip(x, pos, t) {
  const { start, prof } = x;
  const offs = x.p.offsets;
  let lo = 0;
  let hi = start.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (start[mid] + offs[prof[mid]][pos] >= t) hi = mid;
    else lo = mid + 1;
  }
  return lo < start.length ? lo : -1;
}

/**
 * Calcule les meilleurs trajets (front de Pareto heure d'arrivée / nombre de véhicules).
 * q = { day: Date (minuit du jour J), depMin, origins: [{stop, walk, dist}], targets: [{stop, walk, dist}],
 *       maxRounds = 5, horizon = 720, blocked? }
 * blocked (perturbations, cf. disruptions.js) : { stops: Map(index pattern -> Set(position)) où le véhicule
 *   passe sans s'arrêter (arrêt non desservi), trips: Map(index pattern -> (départ en min, profil) -> vrai si la course est supprimée) }
 * Retourne [{ depMin, arrMin, legs: [...], transfers }]
 */
export function route(graph, q, days = null) {
  const maxRounds = q.maxRounds ?? 5;
  const n = graph.stops.length;
  const { inst, byPattern } = days || dayInstances(graph, q.day, q.depMin, q.horizon ?? 720);
  const shutStops = q.blocked?.stops;
  const cancelled = q.blocked?.trips;
  const best = new Float64Array(n).fill(INF);        // meilleure arrivée, tous tours confondus
  const ready = [new Float64Array(n).fill(INF)];      // heure à partir de laquelle on peut monter
  const arr = [new Float64Array(n).fill(INF)];
  const labels = [new Array(n)];
  const at = [new Array(n).fill(null)];              // quai où l'on se trouve à l'arrêt (null = arrêt regroupé)
  let marked = new Set();
  for (const o of q.origins) {
    const t = q.depMin + o.walk;
    if (t < arr[0][o.stop]) {
      arr[0][o.stop] = t;
      ready[0][o.stop] = t;
      best[o.stop] = Math.min(best[o.stop], t);
      labels[0][o.stop] = { type: 'access', walk: o.walk, dist: o.dist };
      marked.add(o.stop);
    }
  }
  const targetArr = (k) => {
    let bestT = INF;
    let bestS = -1;
    for (const tg of q.targets) {
      const t = arr[k][tg.stop] + tg.walk;
      if (t < bestT) { bestT = t; bestS = tg.stop; }
    }
    return [bestT, bestS];
  };
  const journeys = [];
  let bound = targetArr(0)[0];

  for (let k = 1; k <= maxRounds && marked.size; k++) {
    ready.push(new Float64Array(ready[k - 1]));
    arr.push(new Float64Array(arr[k - 1]));
    labels.push(new Array(n));
    at.push(at[k - 1].slice());
    // instances à parcourir, depuis la première position marquée
    const queue = new Map();
    for (const s of marked) {
      for (const [pi, pos] of graph.stops[s].patterns) {
        for (const ii of byPattern.get(pi) || []) {
          const cur = queue.get(ii);
          if (cur === undefined || pos < cur) queue.set(ii, pos);
        }
      }
    }
    const newly = new Set();
    for (const [ii, from] of queue) {
      const x = inst[ii];
      const { p } = x;
      const shut = shutStops?.get(x.pi);
      const gone = cancelled?.get(x.pi);
      let trip = -1;
      let boardPos = -1;
      for (let pos = from; pos < p.stops.length; pos++) {
        const s = p.stops[pos];
        if (shut?.has(pos)) continue; // arrêt non desservi : le véhicule passe sans s'arrêter
        if (trip >= 0) {
          const t = x.start[trip] + p.offsets[x.prof[trip]][pos];
          if (t < Math.min(best[s], bound) && t < arr[k][s]) {
            arr[k][s] = t;
            ready[k][s] = t + MIN_TRANSFER_MIN;
            best[s] = t;
            labels[k][s] = { type: 'ride', ii, trip, boardPos, alightPos: pos };
            at[k][s] = p.platforms?.get(pos) || null;
            newly.add(s);
          }
        }
        let r = ready[k - 1][s];
        // changer de quai au même arrêt (descente du bus, montée dans le tram…) prend le temps de marcher
        if (r < INF && (at[k - 1][s] || p.platforms)) {
          const d = platformDist(graph, s, at[k - 1][s], p.platforms?.get(pos));
          if (d > PLATFORM_WALK_MIN_M) r += walkMinutes(d);
        }
        if (r < INF && !p.noBoard.has(pos)) {
          const curT = trip >= 0 ? x.start[trip] + p.offsets[x.prof[trip]][pos] : INF;
          if (r <= curT) {
            let et = earliestTrip(x, pos, r);
            while (gone && et >= 0 && gone(x.start[et], x.prof[et])) et = et + 1 < x.start.length ? et + 1 : -1; // course supprimée
            if (et >= 0 && (trip < 0 || x.start[et] + p.offsets[x.prof[et]][pos] < curT || et !== trip)) {
              if (trip < 0 || x.start[et] + p.offsets[x.prof[et]][pos] <= curT) {
                trip = et;
                boardPos = pos;
              }
            }
          }
        }
      }
    }
    // correspondances à pied depuis les arrêts atteints en véhicule à ce tour, du plus tôt au plus tard :
    // un arrêt déjà parcouru ne peut plus être amélioré, donc les étiquettes restent cohérentes
    // (une marche peut en prolonger une autre si l'arrêt intermédiaire a été rejoint plus tôt à pied)
    for (const s of [...newly].sort((x, y) => arr[k][x] - arr[k][y])) {
      for (const [j, w, d] of graph.footpaths[s]) {
        const t = arr[k][s] + w;
        if (t < arr[k][j] && t < Math.min(best[j], bound)) {
          arr[k][j] = t;
          ready[k][j] = t;
          best[j] = t;
          labels[k][j] = { type: 'walk', from: s, walk: w, dist: d };
          at[k][j] = null;
          newly.add(j);
        }
      }
    }
    marked = newly;
    const [t, s] = targetArr(k);
    if (t < bound && s >= 0) {
      bound = t;
      journeys.push(reconstruct(graph, inst, labels, arr, k, s, q));
    }
  }
  return journeys;
}

function reconstruct(graph, inst, labels, arr, k, target, q) {
  const legs = [];
  const tg = q.targets.find((x) => x.stop === target);
  let s = target;
  for (let r = k; r >= 0; r--) {
    let lab = labels[r][s];
    while (lab?.type === 'walk') {
      legs.push({ mode: 'walk', from: lab.from, to: s, dep: arr[r][lab.from], arr: arr[r][lab.from] + lab.walk, minutes: lab.walk, dist: lab.dist });
      s = lab.from;
      lab = labels[r][s];
    }
    if (lab?.type === 'ride') {
      const x = inst[lab.ii];
      const { p } = x;
      const t0 = x.start[lab.trip];
      const offs = p.offsets[x.prof[lab.trip]];
      const stops = [];
      const shut = q.blocked?.stops?.get(x.pi);
      for (let pos = lab.boardPos; pos <= lab.alightPos; pos++) if (pos === lab.boardPos || pos === lab.alightPos || !graph.stops[p.stops[pos]].fake) stops.push({ stop: p.stops[pos], time: t0 + offs[pos], pos, closed: !!shut?.has(pos), plat: p.platforms?.get(pos) || null });
      legs.push({
        mode: 'transit', pattern: p, route: p.route, net: p.net, headsign: p.headsign,
        from: p.stops[lab.boardPos], to: p.stops[lab.alightPos],
        dep: t0 + offs[lab.boardPos], arr: t0 + offs[lab.alightPos], stops, t0, offs,
      });
      s = p.stops[lab.boardPos];
      continue;
    }
    if (lab?.type === 'access') break;
  }
  legs.reverse();
  // correspondance au même arrêt regroupé mais sur un autre quai : étape à pied entre les deux quais
  for (let i = legs.length - 1; i > 0; i--) {
    const a = legs[i - 1];
    const b = legs[i];
    if (a.mode !== 'transit' || b.mode !== 'transit' || a.to !== b.from) continue;
    const pa = a.stops[a.stops.length - 1].plat;
    const pb = b.stops[0].plat;
    const d = pa || pb ? platformDist(graph, a.to, pa, pb) : 0;
    if (d > PLATFORM_WALK_MIN_M) {
      const minutes = walkMinutes(d);
      legs.splice(i, 0, { mode: 'walk', from: a.to, to: b.from, dep: a.arr, arr: a.arr + minutes, minutes, dist: Math.round(d * WALK_DETOUR) });
    }
  }
  const first = legs.find((l) => l.mode === 'transit');
  const access = q.origins.find((o) => o.stop === s);
  const out = [];
  if (access && access.walk > 0 && access.dist > 0) {
    const dep = (first ? first.dep : arr[0][s]) - access.walk;
    out.push({ mode: 'walk', from: null, to: s, dep, arr: dep + access.walk, minutes: access.walk, dist: access.dist });
  }
  // les marches intermédiaires partent au plus tard (on attend au départ plutôt qu'à l'arrêt suivant)
  for (let i = 0; i < legs.length; i++) {
    const l = legs[i];
    if (l.mode === 'walk' && legs[i + 1]?.mode === 'transit' && i > 0) {
      const latest = legs[i + 1].dep - l.minutes;
      if (latest > l.dep) { l.dep = latest; l.arr = latest + l.minutes; }
    }
    out.push(l);
  }
  const last = out[out.length - 1];
  const endT = last ? last.arr : arr[k][target];
  if (tg && tg.walk > 0 && tg.dist > 0) out.push({ mode: 'walk', from: target, to: null, dep: endT, arr: endT + tg.walk, minutes: tg.walk, dist: tg.dist });
  // marches consécutives (correspondance en deux temps) : une seule étape à pied
  for (let i = out.length - 1; i > 0; i--) {
    const a = out[i - 1];
    const b = out[i];
    if (a.mode !== 'walk' || b.mode !== 'walk') continue;
    out.splice(i - 1, 2, { mode: 'walk', from: a.from, to: b.to, dep: a.dep, arr: b.arr, minutes: b.arr - a.dep, dist: a.dist + b.dist });
  }
  const transit = out.filter((l) => l.mode === 'transit');
  return {
    depMin: out[0]?.dep ?? q.depMin,
    arrMin: out[out.length - 1]?.arr ?? q.depMin,
    legs: out,
    transfers: Math.max(0, transit.length - 1),
  };
}

/**
 * Plusieurs propositions : on relance la recherche juste après le départ de la précédente.
 * Retourne au plus `count` trajets triés par heure de départ, sans doublon.
 */
export function plan(graph, q, count = 5) {
  const horizon = q.horizon ?? 720;
  const days = dayInstances(graph, q.day, q.depMin, horizon + 240);
  // j est dominé par o si o part au plus tôt aussi tard, arrive au plus tard aussi tôt, avec au plus
  // autant de correspondances (et fait strictement mieux sur un point)
  const dominates = (o, j) => o.depMin >= j.depMin && o.arrMin <= j.arrMin && o.transfers <= j.transfers
    && (o.depMin > j.depMin || o.arrMin < j.arrMin || o.transfers < j.transfers);
  const seen = new Set();
  let out = [];
  let dep = q.depMin;
  // Chaque passe part juste après le départ du trajet précédent : avec un bus de rabattement
  // fréquent, plusieurs passes retombent sur la même arrivée (le trajet partant le plus tard la garde).
  for (let iter = 0; iter < count * 8; iter++) {
    const js = route(graph, { ...q, depMin: dep }, days);
    if (!js.length) break;
    let nextDep = INF;
    for (const j of js) {
      if (!j.legs.some((l) => l.mode === 'transit')) continue;
      nextDep = Math.min(nextDep, j.depMin + 1);
      const key = j.legs.filter((l) => l.mode === 'transit').map((l) => `${l.route.id}@${l.dep}`).join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      if (out.some((o) => dominates(o, j))) continue;
      out = out.filter((o) => !dominates(j, o));
      out.push(j);
    }
    const arrivals = new Set(out.map((o) => o.arrMin));
    if (arrivals.size > count || nextDep >= INF || nextDep > q.depMin + horizon) break;
    dep = Math.max(dep + 1, nextDep);
  }
  out.sort((a, b) => a.arrMin - b.arrMin || a.transfers - b.transfers);
  return out.slice(0, count).sort((a, b) => a.depMin - b.depMin || a.arrMin - b.arrMin);
}

// ---------------------------------------------------------------- correspondances intelligentes

/**
 * Prochain départ de la même ligne au même arrêt, vers le même arrêt de descente, après `leg` (même jour de service), en minutes,
 * ou null s'il n'y en a plus : la course de `leg` est alors le dernier départ.
 */
export function nextDepartureAfter(graph, leg, day) {
  const iso = isoDate(day);
  let best = null;
  for (const [pi, pos] of graph.stops[leg.from].patterns) {
    const p = graph.patterns[pi];
    if (p.route.id !== leg.route.id || p.noBoard.has(pos)) continue;
    // même sens et même branche : la course doit desservir ensuite l'arrêt de descente
    // (ligne en patte d'oie : une A vers Porte de Guipavas n'amène pas à Porte de Gouesnou)
    if (p.stops.indexOf(leg.to, pos + 1) < 0) continue;
    const active = new Set(p.tt.dates?.[iso] || []);
    for (const [t0, s, pr] of p.trips) {
      if (!active.has(s)) continue;
      const t = t0 + p.offsets[pr][pos];
      if (t > leg.dep + 0.5 && (best == null || t < best)) best = t;
    }
  }
  return best;
}

/**
 * Battement de chaque correspondance d'un trajet : attente réelle à l'arrêt, marche déduite.
 * delays(leg) (facultatif) : retard connu d'un tronçon en minutes (temps réel / mesuré au GPS).
 * -> [{ k (index du tronçon suivant), prev, next, walk, margin, level ('ok' ≥ 5 min, 'warn' 2-4, 'risk' < 2),
 *       last (dernier départ de la ligne), alt (prochain départ suivant, minutes ou null) }]
 */
export function transferChecks(graph, j, day, delays = null) {
  const out = [];
  const d = (l) => (delays ? delays(l) || 0 : 0);
  let prev = -1;
  j.legs.forEach((l, k) => {
    if (l.mode !== 'transit') return;
    if (prev >= 0) {
      const a = j.legs[prev];
      const walk = j.legs.slice(prev + 1, k).reduce((n, w) => n + walkMinutes(w.dist), 0);
      const margin = Math.floor(l.dep + d(l) - (a.arr + d(a)) - walk);
      const level = margin >= 5 ? 'ok' : margin >= 2 ? 'warn' : 'risk';
      const alt = nextDepartureAfter(graph, l, day);
      out.push({ k, prev: a, next: l, walk, margin, level, last: alt == null, alt });
    }
    prev = k;
  });
  return out;
}
