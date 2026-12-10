// Temps réel GTFS-RT : décodage protobuf minimal et positions des véhicules.
// networks.json : "realtime": {"vehicles": URL | [URL…], "cors": {"vehicles": bool}, …} (voir FORMAT.md).

// ---------- Protobuf ----------
const utf8 = new TextDecoder();

export function fields(buf, fn) {
  let pos = 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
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
  while (pos < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key & 7;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) { const len = varint(); value = buf.subarray(pos, pos + len); pos += len; }
    else if (wire === 1) { value = view.getFloat64(pos, true); pos += 8; }
    else if (wire === 5) { value = view.getFloat32(pos, true); pos += 4; }
    else throw new Error('protobuf invalide');
    fn({ field, wire, value });
  }
}

export const str = (v) => (v instanceof Uint8Array ? utf8.decode(v) : '');

// FeedMessage -> [VehiclePosition décodé]
export function decodeVehicles(buf) {
  const out = [];
  fields(buf, ({ field, value }) => {
    if (field !== 2) return; // FeedEntity
    let id = '';
    let vp = null;
    fields(value, (f) => {
      if (f.field === 1) id = str(f.value);
      else if (f.field === 4) vp = f.value;
    });
    if (!vp) return;
    const v = { id, tripId: '', routeId: '', directionId: null, lat: null, lon: null, bearing: null, speed: null, stopId: '', status: null, timestamp: 0, label: '', plate: '' };
    fields(vp, (f) => {
      if (f.field === 1) fields(f.value, (t) => {
        if (t.field === 1) v.tripId = str(t.value);
        else if (t.field === 5) v.routeId = str(t.value);
        else if (t.field === 6) v.directionId = t.value;
      });
      else if (f.field === 2) fields(f.value, (p) => {
        if (p.field === 1) v.lat = p.value;
        else if (p.field === 2) v.lon = p.value;
        else if (p.field === 3) v.bearing = p.value;
        else if (p.field === 5) v.speed = p.value;
      });
      else if (f.field === 4) v.status = f.value; // 0 INCOMING_AT, 1 STOPPED_AT, 2 IN_TRANSIT_TO
      else if (f.field === 5) v.timestamp = f.value;
      else if (f.field === 7) v.stopId = str(f.value);
      else if (f.field === 8) fields(f.value, (d) => {
        if (d.field === 1) v.vid = str(d.value);
        else if (d.field === 2) v.label = str(d.value);
        else if (d.field === 3) v.plate = str(d.value);
      });
    });
    if (v.lat == null || v.lon == null || (!v.lat && !v.lon)) return;
    v.id = v.vid || v.label || id;
    out.push(v);
  });
  return out;
}

// ---------- Positions des véhicules ----------
const asList = (x) => (Array.isArray(x) ? x : x ? [x] : []);
export const vehicleFeeds = (net) => (net?.realtime?.cors?.vehicles === false ? [] : asList(net?.realtime?.vehicles));
export const hasLiveVehicles = (net) => vehicleFeeds(net).length > 0;

const cache = new Map(); // url -> { at, promise }
const TTL = 8000;

async function fetchFeed(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.promise;
  const promise = fetch(url, { cache: 'no-store' }).then(async (res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return decodeVehicles(new Uint8Array(await res.arrayBuffer()));
  });
  promise.catch(() => cache.delete(url));
  cache.set(url, { at: Date.now(), promise });
  return promise;
}

// Véhicules en circulation sur une ligne (null si aucun flux lisible ou en cas d'échec).
export async function liveVehicles(net, routeId) {
  const feeds = vehicleFeeds(net);
  if (!feeds.length) return null;
  const results = await Promise.allSettled(feeds.map(fetchFeed));
  const ok = results.filter((r) => r.status === 'fulfilled');
  if (!ok.length) return null;
  const now = Date.now() / 1000;
  return ok.flatMap((r) => r.value).filter((v) => v.routeId === routeId && (!v.timestamp || now - v.timestamp < 600));
}

// ---------- Placement sur la liste des arrêts d'une direction ----------
const toRad = Math.PI / 180;
function local(lat0) {
  const kx = 111320 * Math.cos(lat0 * toRad);
  return (lon, lat) => [lon * kx, lat * 110540];
}

function bearingOf(a, b) {
  const y = Math.sin((b.lon - a.lon) * toRad) * Math.cos(b.lat * toRad);
  const x = Math.cos(a.lat * toRad) * Math.sin(b.lat * toRad) - Math.sin(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.cos((b.lon - a.lon) * toRad);
  return (Math.atan2(y, x) / toRad + 360) % 360;
}

// Projette le véhicule sur la suite d'arrêts : { seg, frac, dist, heading }
export function project(stops, v) {
  if (stops.length < 2) return null;
  const P = local(v.lat);
  const [px, py] = P(v.lon, v.lat);
  let best = null;
  for (let i = 0; i < stops.length - 1; i++) {
    const [ax, ay] = P(stops[i].lon, stops[i].lat);
    const [bx, by] = P(stops[i + 1].lon, stops[i + 1].lat);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (!best || d < best.dist) best = { seg: i, frac: t, dist: d, segLen: Math.sqrt(len2) };
  }
  best.heading = bearingOf(stops[best.seg], stops[best.seg + 1]);
  return best;
}

const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

// Place les véhicules temps réel sur la direction affichée, au même format que les estimations :
// { at, next, between, frac, live: true, vehicle }
export function placeLive(vehicles, directions, di) {
  const out = [];
  for (const v of vehicles) {
    // direction du véhicule : la plus proche, départagée par le cap quand il est connu
    let bestDir = -1;
    let bestScore = Infinity;
    let bestProj = null;
    directions.forEach((d, k) => {
      const p = project(d.stops, v);
      if (!p) return;
      let score = p.dist;
      if (v.bearing != null && v.bearing !== 0) score += angleDiff(v.bearing, p.heading) > 100 ? 500 : 0;
      // arrêt annoncé par le flux : s'il appartient à cette direction, bonus
      if (v.stopId && d.stops.some((s) => s.stop_ids?.includes(v.stopId))) score -= 30;
      if (score < bestScore) { bestScore = score; bestDir = k; bestProj = p; }
    });
    if (bestDir !== di || !bestProj || bestProj.dist > 800) continue;
    const d = directions[di];
    const { seg, frac, segLen } = bestProj;
    const nearA = frac * segLen < 40;
    const nearB = (1 - frac) * segLen < 40;
    let at = seg;
    let between = true;
    if (v.status === 1 && v.stopId) {
      const k = d.stops.findIndex((s) => s.stop_ids?.includes(v.stopId));
      if (k >= 0) { at = k; between = false; }
    }
    if (between && nearA) between = false;
    else if (between && nearB) { at = seg + 1; between = false; }
    out.push({ at, next: Math.min(at + 1, d.stops.length - 1), between, frac: between ? frac : 0, live: true, vehicle: v });
  }
  return out.sort((a, b) => a.at - b.at || a.frac - b.frac);
}
