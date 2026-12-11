// Géométrie le long d'un tracé routier ([[lon, lat], …]) : distances cumulées, projection d'un point,
// cap de la route, découpe d'une portion. Partagé par radars.js et roadtraffic.js.

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;

export function distM(a, b) { // a, b : [lon, lat]
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, x)));
}

export function bearingDeg(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Écart entre deux caps, 0 à 180°. */
export const capDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/** Tracé préparé : { coords, cum (distance cumulée à chaque sommet), total, bbox [o, s, e, n] }. */
export function prepareRoute(coords) {
  const cum = [0];
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (let i = 0; i < coords.length; i++) {
    const [x, y] = coords[i];
    if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y;
    if (i) cum.push(cum[i - 1] + distM(coords[i - 1], coords[i]));
  }
  return { coords, cum, total: cum[cum.length - 1] || 0, bbox: [w, s, e, n] };
}

/** La bbox du tracé, élargie de `m` mètres, contient-elle le point ? */
export function nearBbox(route, p, m = 200) {
  const dy = m / 111320;
  const dx = m / (111320 * Math.cos(rad(p[1])));
  const [w, s, e, n] = route.bbox;
  return p[0] >= w - dx && p[0] <= e + dx && p[1] >= s - dy && p[1] <= n + dy;
}

/**
 * Projections du point p sur le tracé à moins de maxM mètres : [{ m (distance depuis le départ), d (écart),
 * cap (cap de la route à cet endroit) }], une par passage (un tracé peut repasser au même endroit).
 */
export function project(route, p, maxM = 40) {
  const { coords, cum } = route;
  const kx = 111320 * Math.cos(rad(p[1]));
  const ky = 110540;
  const hits = [];
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    // tri rapide : segment trop loin en latitude/longitude
    if (Math.min(a[1], b[1]) * ky > p[1] * ky + maxM || Math.max(a[1], b[1]) * ky < p[1] * ky - maxM) continue;
    if (Math.min(a[0], b[0]) * kx > p[0] * kx + maxM || Math.max(a[0], b[0]) * kx < p[0] * kx - maxM) continue;
    const ax = (a[0] - p[0]) * kx; const ay = (a[1] - p[1]) * ky;
    const bx = (b[0] - p[0]) * kx; const by = (b[1] - p[1]) * ky;
    const dx = bx - ax; const dy = by - ay;
    const L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d > maxM) continue;
    const m = cum[i - 1] + t * (cum[i] - cum[i - 1]);
    const prev = hits[hits.length - 1];
    if (prev && m - prev.m < 3 * maxM) { // même passage, sommets voisins
      if (d < prev.d) Object.assign(prev, { m, d, cap: bearingDeg(a, b) });
      continue;
    }
    hits.push({ m, d, cap: bearingDeg(a, b) });
  }
  return hits;
}

/** Point du tracé à la distance m. */
export function pointAt(route, m) {
  const { coords, cum } = route;
  if (m <= 0) return coords[0];
  for (let i = 1; i < coords.length; i++) {
    if (cum[i] >= m) {
      const t = (m - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
      return [coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0]), coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1])];
    }
  }
  return coords[coords.length - 1];
}

/** Portion du tracé entre les distances m1 et m2. */
export function slice(route, m1, m2) {
  const { coords, cum } = route;
  const out = [pointAt(route, m1)];
  for (let i = 0; i < coords.length; i++) if (cum[i] > m1 && cum[i] < m2) out.push(coords[i]);
  out.push(pointAt(route, m2));
  return out.map(([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]);
}

/** Distance (m) du point p à une polyligne [[lon, lat], …]. */
export function distToLine(line, p) {
  const kx = 111320 * Math.cos(rad(p[1]));
  const ky = 110540;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - p[0]) * kx; const ay = (line[i - 1][1] - p[1]) * ky;
    const bx = (line[i][0] - p[0]) * kx; const by = (line[i][1] - p[1]) * ky;
    const dx = bx - ax; const dy = by - ay;
    const L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) best = d;
  }
  return best;
}

/** Bbox [o, s, e, n] d'une polyligne. */
export function lineBbox(line) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of line) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; }
  return [w, s, e, n];
}

export const bboxOverlap = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

/** « 1,2 km » / « 300 m », arrondi pour les annonces. */
export function distLabel(m) {
  if (m >= 950) return `${(Math.round(m / 100) / 10).toLocaleString('fr-FR')} km`;
  return `${Math.max(50, Math.round(m / 50) * 50)} m`;
}
