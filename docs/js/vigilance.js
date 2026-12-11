// Vigilances météo Météo-France sur l'accueil, pour le département où se trouve l'utilisateur.
// Les données viennent du relais (pipeline/vigilance_relay.py, branche `realtime`, toutes les ~10 min) :
// l'API Météo-France demande une clé, qui reste côté GitHub. Le département est retrouvé à partir de la
// position GPS (Géoplateforme IGN, sans clé), et gardé pour le hors-ligne.
// Chaque hausse du niveau (jaune, orange, rouge) déclenche une notification :
//  - APK Android : plugin natif « Vigilance », qui vérifie aussi en arrière-plan (app fermée) ;
//  - navigateur : notification du service worker, quand l'app est ouverte et l'autorisation donnée.
import { getSetting, setSetting } from './db.js';

export const VIGILANCE_URL = 'https://raw.githubusercontent.com/spacer3154/westgo/realtime/vigilance.json';
const REVERSE = 'https://data.geopf.fr/geocodage/reverse';
const TTL = 5 * 60 * 1000;
const MAX_AGE = 36 * 3600 * 1000; // au-delà, les données sont trop vieilles pour être affichées

export const LEVELS = {
  1: { key: 'vert', color: 'verte', message: 'Pas de vigilance particulière.' },
  2: { key: 'jaune', color: 'jaune', message: 'Faites attention.' },
  3: { key: 'orange', color: 'orange', message: 'On vous invite à limiter vos déplacements et à faire preuve de la plus grande vigilance.' },
  4: { key: 'rouge', color: 'rouge', message: 'Ne paniquez pas, limitez vos déplacements au strict minimum et ne sortez que quand c\'est réellement nécessaire.' },
};

const PHENOMENON_EMOJI = { 1: '💨', 2: '🌧️', 3: '⛈️', 4: '🌊', 5: '❄️', 6: '🌡️', 7: '🥶', 8: '🏔️', 9: '🌊' };
export const phenomenonEmoji = (id) => PHENOMENON_EMOJI[id] || '⚠️';

// ---------- Données ----------
let cache = null; // { at, promise }
export function loadVigilance() {
  if (cache && Date.now() - cache.at < TTL) return cache.promise;
  const promise = (async () => {
    try {
      const res = await fetch(`${VIGILANCE_URL}?t=${Math.floor(Date.now() / TTL)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setSetting('vigilance-data', data).catch(() => {});
      return data;
    } catch {
      return getSetting('vigilance-data').catch(() => null); // hors-ligne : dernière carte connue
    }
  })().then((data) => (data?.domains && Date.now() - (data.generated_at || 0) * 1000 < MAX_AGE ? data : null));
  cache = { at: Date.now(), promise };
  return promise;
}

// ---------- Département de la position ----------
const toRad = (d) => (d * Math.PI) / 180;
function km(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

/** Code INSEE de commune -> département (« 29 », « 2A », « 971 »). */
export const deptFromCitycode = (code) => (!code ? null : /^97/.test(code) ? code.slice(0, 3) : code.slice(0, 2));

/** Département sous la position (null en mer, à Jersey ou Guernesey). Gardé tant qu'on bouge de moins de 1,5 km. */
export async function departmentAt(pos) {
  if (!pos) return null;
  const saved = await getSetting('vigilance-place').catch(() => null);
  if (saved && km(saved, pos) < 1.5) return saved.dept;
  try {
    const p = new URLSearchParams({ lat: pos.lat.toFixed(5), lon: pos.lon.toFixed(5), index: 'address', limit: '1' });
    const res = await fetch(`${REVERSE}?${p}`);
    if (!res.ok) throw new Error(`${res.status}`);
    const data = await res.json();
    const dept = deptFromCitycode(data.features?.[0]?.properties?.citycode);
    setSetting('vigilance-place', { lat: pos.lat, lon: pos.lon, dept }).catch(() => {});
    return dept;
  } catch {
    return saved?.dept ?? null; // hors-ligne : dernier département connu
  }
}

/** Vigilance du jour pour un département : { dept, name, level, phenomena, tomorrow, coast }. */
export function vigilanceFor(data, dept) {
  const dom = dept && data?.domains?.[dept];
  if (!dom?.today) return null;
  const coast = data.domains[`${dept}10`]?.today;
  return {
    dept,
    name: dom.name,
    level: dom.today.level || 1,
    phenomena: dom.today.phenomena || [],
    tomorrow: dom.tomorrow || null,
    coast: coast && coast.level > 1 ? coast : null,
    updated: data.update_time ? new Date(data.update_time) : null,
  };
}

/** Vigilance à la position donnée (null si indisponible). */
export async function vigilanceAt(pos) {
  const [data, dept] = await Promise.all([loadVigilance(), departmentAt(pos)]);
  return vigilanceFor(data, dept);
}

/** « de 14 h à 23 h », « jusqu'à 6 h »… pour un phénomène du jour. */
export function periodLabel(p) {
  const fmt = (s) => {
    const d = new Date(s);
    return `${d.getHours()} h${d.getMinutes() ? ` ${String(d.getMinutes()).padStart(2, '0')}` : ''}`;
  };
  const b = p.begin ? new Date(p.begin) : null;
  const e = p.end ? new Date(p.end) : null;
  const midnight = (d) => d.getHours() === 0 && d.getMinutes() === 0;
  const fromStart = !b || midnight(b);
  const toEnd = !e || midnight(e) || (e.getHours() === 23 && e.getMinutes() >= 59);
  if (fromStart && toEnd) return 'toute la journée';
  if (fromStart) return `jusqu'à ${fmt(p.end)}`;
  if (toEnd) return `à partir de ${fmt(p.begin)}`;
  return `de ${fmt(p.begin)} à ${fmt(p.end)}`;
}

export function notificationText(v) {
  const lvl = LEVELS[v.level];
  const what = v.phenomena.map((p) => p.name).join(', ');
  return {
    title: `Vigilance ${lvl.color} — ${v.name}`,
    body: what ? `${lvl.message} (${what})` : lvl.message,
  };
}

// ---------- Notifications ----------
let plugin;
function nativePlugin() {
  if (plugin !== undefined) return plugin;
  const cap = globalThis.Capacitor;
  plugin = (cap?.isNativePlatform?.() && cap.isPluginAvailable?.('Vigilance'))
    ? (cap.Plugins?.Vigilance || cap.registerPlugin('Vigilance'))
    : null;
  return plugin;
}

export const notifySupported = () => !!nativePlugin() || ('Notification' in globalThis && 'serviceWorker' in navigator);
export const isNotifyEnabled = async () => (await getSetting('vigilance-notify').catch(() => null)) !== false;

/** Active ou coupe les alertes. Demande l'autorisation de notifier à l'activation. */
export async function setNotifyEnabled(on) {
  await setSetting('vigilance-notify', on).catch(() => {});
  if (on) await askPermission();
  const p = nativePlugin();
  if (p) await p.configure({ enabled: on, url: VIGILANCE_URL }).catch(() => {});
}

async function askPermission() {
  const p = nativePlugin();
  if (p) {
    try {
      const st = await p.checkPermissions();
      if (st.notifications !== 'granted') await p.requestPermissions({ permissions: ['notifications'] });
    } catch { /* Android < 13 : rien à demander */ }
    return;
  }
  if ('Notification' in globalThis && Notification.permission === 'default') {
    await Notification.requestPermission().catch(() => {});
  }
}

/**
 * À appeler après chaque calcul de la vigilance locale. dept : département de la position (null = inconnu).
 * Notifie si le niveau monte (et est au moins jaune) par rapport à la dernière vérification.
 */
let tracking = Promise.resolve();
export function trackVigilance(v, dept) {
  // Les vérifications (démarrage, accueil, position) peuvent se croiser : une à la fois.
  tracking = tracking.then(() => track(v, dept)).catch(() => {});
  return tracking;
}

async function track(v, dept) {
  const enabled = await isNotifyEnabled();
  const p = nativePlugin();
  if (p) {
    // Le plugin garde l'état (niveau précédent) et vérifie aussi en arrière-plan.
    if (!(await getSetting('vigilance-asked').catch(() => null))) {
      setSetting('vigilance-asked', true).catch(() => {});
      if (enabled) await askPermission();
    }
    await p.configure({ enabled, dept: dept || '', url: VIGILANCE_URL }).catch(() => {});
    if (enabled && dept) p.check().catch(() => {});
    return;
  }
  if (!v) return;
  const last = await getSetting('vigilance-last').catch(() => null);
  await setSetting('vigilance-last', { dept: v.dept, level: v.level, at: Date.now() }).catch(() => {});
  const rose = v.level >= 2 && v.level > (last?.level || 1);
  if (!rose || !enabled || !('Notification' in globalThis) || Notification.permission !== 'granted') return;
  const { title, body } = notificationText(v);
  try {
    const reg = await navigator.serviceWorker?.ready;
    if (reg) await reg.showNotification(title, { body, icon: 'icons/icon-192.png', badge: 'icons/favicon-32.png', tag: 'vigilance' });
    else new Notification(title, { body, icon: 'icons/icon-192.png' });
  } catch (e) {
    console.warn('[WestGo] notification vigilance', e);
  }
}
