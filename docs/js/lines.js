// Fiche ligne : directions, ordre des arrêts, prochains passages et véhicules estimés.
// Source : <réseau>/timetable.json (files.timetable), produit par le pipeline itinéraire :
// {"services":[…], "dates":{"AAAA-MM-JJ":[idx…]},
//  "patterns":[{"route":"A","headsign":"…","stops":[index dans stops.json…],
//               "offsets":[[0,2,3,…]], "trips":[[minute de départ, index service, index offsets]…], "shape":idx?}]}
// Sans ce fichier (données anciennes), on reconstitue un ordre approximatif des arrêts.
import { loadTimetable, loadShapes, isFakeStop } from './data.js';
import { distance } from './networks.js';

const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const hhmm = (min) => `${pad(Math.floor(min / 60) % 24)}:${pad(((min % 60) + 60) % 60)}`;

export async function lineData(net, routeId) {
  const tt = await loadTimetable(net).catch(() => null);
  if (tt?.patterns) {
    const pats = tt.patterns.filter((p) => p.route === routeId && p.stops?.length > 1);
    if (pats.length) {
      const byHs = new Map();
      for (const p of pats) {
        const key = p.headsign || net.stops[p.stops[p.stops.length - 1]]?.name || '';
        if (!byHs.has(key)) byHs.set(key, []);
        byHs.get(key).push(p);
      }
      // Ligne en patte d'oie : une même destination (A → Porte de Plouzané) peut partir de branches
      // différentes (Porte de Gouesnou ou Porte de Guipavas). Chaque branche devient sa propre direction ;
      // les services partiels (sous-partie d'un parcours) restent avec le parcours complet.
      // (comparaison sans les points fictifs : un départ du dépôt passe par un aiguillage que les autres n'ont pas)
      const real = (seq) => seq.filter((i) => !isFakeStop(net.stops[i]));
      const contains = (bigSeq, smallSeq) => {
        const big = real(bigSeq);
        const small = real(smallSeq);
        if (!small.length) return true;
        const i = big.indexOf(small[0]);
        return i >= 0 && small.every((x, k) => big[i + k] === x);
      };
      const groups = [];
      for (const [headsign, list] of byHs) {
        list.sort((a, b) => b.stops.length - a.stops.length || b.trips.length - a.trips.length);
        const clusters = [];
        for (const p of list) {
          const c = clusters.find((x) => contains(x[0].stops, p.stops));
          if (c) c.push(p); else clusters.push([p]);
        }
        const branchName = (c) => net.stops[c[0].stops[0]]?.name || '';
        const named = clusters.length > 1 && new Set(clusters.map(branchName)).size === clusters.length;
        for (const c of clusters) groups.push([headsign, c, named ? `${headsign} (depuis ${branchName(c)})` : headsign]);
      }
      const directions = groups.map(([headsign, patterns, label]) => {
        patterns.sort((a, b) => b.trips.length - a.trips.length);
        const main = patterns.reduce((a, b) => (b.stops.length > a.stops.length ? b : a));
        return {
          headsign,
          label,
          patterns,
          // quai réel (tram séparé des bus du même nom) quand le pattern le donne
          stops: main.stops.map((i, k) => {
            const s = net.stops[i];
            const pl = s && main.platforms?.find((x) => x[0] === k);
            return pl ? { ...s, lat: pl[1], lon: pl[2] } : s;
          }).filter(Boolean),
          stopIdx: main.stops,
          shape: main.shape,
          trips: patterns.reduce((n, p) => n + p.trips.length, 0),
        };
      });
      // Branches d'une même destination : sur le tronc commun, les trams de l'autre branche passent aussi
      // (ex. A vers Porte de Plouzané après Pontanézen, qu'ils viennent de Gouesnou ou de Guipavas).
      for (const d of directions) d.siblings = directions.filter((x) => x !== d && x.headsign === d.headsign).flatMap((x) => x.patterns);
      directions.sort((a, b) => b.trips - a.trips);
      // Directions dont l'arrêt de départ est le terminus de l'autre : on les met côte à côte (aller/retour)
      let shapes = null;
      if (directions.some((d) => d.shape != null)) shapes = await loadShapes(net).catch(() => null);
      for (const d of directions) d.coords = shapeCoords(shapes, d) || d.stops.map((s) => [s.lon, s.lat]);
      return { tt, directions, estimated: false };
    }
  }
  // Repli : arrêts desservis par la ligne, ordonnés par plus proche voisin depuis une extrémité.
  const stops = net.stops.filter((s) => s.routes?.includes(routeId));
  const ordered = orderStops(stops);
  return {
    tt: null,
    estimated: true,
    directions: ordered.length
      ? [{ headsign: ordered[ordered.length - 1].name, stops: ordered, coords: ordered.map((s) => [s.lon, s.lat]) },
         { headsign: ordered[0].name, stops: [...ordered].reverse(), coords: [...ordered].reverse().map((s) => [s.lon, s.lat]) }]
      : [],
  };
}

function shapeCoords(shapes, dir) {
  if (!shapes || dir.shape == null) return null;
  const s = Array.isArray(shapes) ? shapes[dir.shape] : shapes.shapes?.[dir.shape];
  const coords = typeof s === 'string' ? decodePolyline(s) : s;
  return Array.isArray(coords) && coords.length > 1 ? coords : null;
}

// Encoded Polyline (précision 5, lat/lon) -> [[lon, lat]…]
export function decodePolyline(str) {
  const out = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = () => {
    let shift = 0;
    let result = 0;
    let b;
    do {
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && i < str.length);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push([lon / 1e5, lat / 1e5]);
  }
  return out;
}

function orderStops(stops) {
  if (stops.length < 3) return stops;
  // extrémité : l'arrêt le plus éloigné du premier, puis le plus éloigné de celui-ci
  const far = (from, list) => list.reduce((best, s) => (distance(from.lat, from.lon, s.lat, s.lon) > distance(from.lat, from.lon, best.lat, best.lon) ? s : best), list[0]);
  const start = far(far(stops[0], stops), stops);
  const left = new Set(stops);
  const out = [start];
  left.delete(start);
  while (left.size) {
    const last = out[out.length - 1];
    let best = null;
    let bd = Infinity;
    for (const s of left) {
      const d = distance(last.lat, last.lon, s.lat, s.lon);
      if (d < bd) { bd = d; best = s; }
    }
    out.push(best);
    left.delete(best);
  }
  return out;
}

// Courses (de ces patterns) qui roulent aujourd'hui, avec leurs heures relatives à minuit aujourd'hui.
function* activeTrips(tt, patterns, now) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (const dayOffset of [-1, 0, 1]) {
    const day = new Date(today);
    day.setDate(day.getDate() + dayOffset);
    const active = new Set(tt.dates?.[isoDate(day)] || []);
    if (!active.size) continue;
    for (const p of patterns) {
      const seen = new Set(); // même course publiée sous deux services actifs le même jour
      for (const [start, svc, prof] of p.trips) {
        if (!active.has(svc) || seen.has(start * 1000 + prof)) continue;
        seen.add(start * 1000 + prof);
        yield { p, start: start + dayOffset * 1440, offsets: p.offsets[prof] || p.offsets[0] };
      }
    }
  }
}

const nowMinutes = (now) => now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;

// Prochain passage à chaque arrêt de la direction (pattern principal et variantes).
export function nextPassages(tt, dir, now = new Date()) {
  const out = new Array(dir.stopIdx.length).fill(null);
  if (!tt) return out;
  const nowMin = nowMinutes(now);
  const pos = new Map(dir.stopIdx.map((s, i) => [s, i]));
  for (const { p, start, offsets } of activeTrips(tt, [...dir.patterns, ...(dir.siblings || [])], now)) {
    if (start + offsets[offsets.length - 1] < nowMin) continue;
    const noBoard = new Set(p.no_board || []);
    for (let k = 0; k < p.stops.length - 1; k++) { // pas de départ au terminus
      if (noBoard.has(k)) continue;
      const i = pos.get(p.stops[k]);
      if (i == null) continue;
      const t = start + offsets[k];
      if (t >= Math.floor(nowMin) && (out[i] == null || t < out[i])) out[i] = t;
    }
  }
  return out;
}

// Véhicules en circulation (position estimée d'après l'horaire théorique).
// Chaque véhicule : { at: index d'arrêt (dans la direction), between: bool, next: index, arrive: minute }
export function estimateVehicles(tt, dir, now = new Date()) {
  if (!tt) return [];
  const nowMin = nowMinutes(now);
  const pos = new Map(dir.stopIdx.map((s, i) => [s, i]));
  const out = [];
  const own = new Set(dir.patterns);
  for (const { p, start, offsets } of activeTrips(tt, [...dir.patterns, ...(dir.siblings || [])], now)) {
    const first = start + offsets[0];
    const last = start + offsets[offsets.length - 1];
    if (nowMin < first || nowMin > last + 0.5) continue;
    let k = 0;
    while (k < offsets.length - 1 && start + offsets[k + 1] <= nowMin) k++;
    const tk = start + offsets[k];
    const atStop = nowMin - tk < 1 || k === offsets.length - 1;
    // ramène sur les arrêts de la direction affichée
    let i = pos.get(p.stops[k]);
    let j = k + 1 < p.stops.length ? pos.get(p.stops[k + 1]) : null;
    if (i == null && j == null) continue;
    // autre branche : affiché seulement une fois arrivé sur le tronc commun
    if (i == null && !own.has(p)) continue;
    const tNext = k + 1 < offsets.length ? start + offsets[k + 1] : tk;
    const frac = atStop || tNext === tk ? 0 : Math.min(1, (nowMin - tk) / (tNext - tk));
    out.push({
      at: i ?? j,
      next: j ?? i,
      between: !atStop && i != null && j != null,
      frac,
      arrive: tNext,
      departed: first,
      terminus: dir.stops[dir.stops.length - 1]?.name,
    });
  }
  out.sort((a, b) => a.at - b.at || a.frac - b.frac);
  return out;
}

// Coordonnée interpolée d'un véhicule (entre deux arrêts).
export function vehicleCoord(dir, v) {
  const a = dir.stops[v.at];
  const b = dir.stops[v.next] || a;
  if (!a) return null;
  return [a.lon + (b.lon - a.lon) * v.frac, a.lat + (b.lat - a.lat) * v.frac];
}
