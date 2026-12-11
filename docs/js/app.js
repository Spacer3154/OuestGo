// WestGo : application à écrans (accueil, horaires, fiches arrêt et ligne, carte, favoris…).
// Tous les réseaux sont fusionnés : on charge ceux autour de l'utilisateur ou de la carte.
import { loadCalendar, loadDepartures, loadFile, normalize } from './data.js';
import {
  nets, initNetworks, ensure, onNetworkLoaded, loadNear, loadAll, allLoaded, networksAt, networksInBounds,
  nearbyPlaces, searchPlaces, areaName, communeOf, searchStops, searchLines, placeFor, placeRoutes, distance, formatDistance,
} from './networks.js';
import {
  listFavorites, getFavorite, addFavorite, addLineFavorite, removeFavorite, favoriteKey, lineFavoriteKey,
  getSetting, setSetting, exportFavorites, importFavorites,
} from './db.js';
import { nextDepartures } from './schedule.js';
import { lineData, nextPassages, estimateVehicles, vehicleCoord, hhmm } from './lines.js';
import { checkForUpdate } from './update.js';
import { loadAlerts, alertsForRoute, hasAlertsSource, closedStops, isStopClosed } from './alerts.js';
import { liveVehicles, hasLiveVehicles, placeLive, liveDepartures, hasLiveDepartures } from './realtime.js';
import { presenceSupported, PRESENCE_LEVELS, getPresenceLevel, setPresenceLevel, setBrowsing } from './presence.js';
import { networkLogo } from './logos.js';
import {
  LEVELS, loadVigilance, departmentAt, vigilanceFor, trackVigilance, periodLabel, phenomenonEmoji,
  notifySupported, isNotifyEnabled, setNotifyEnabled,
} from './vigilance.js';
import { h, icon, badge, badges, waitLabel, isMajorType, isTramType, setDisruptedRoutes } from './ui.js';

const VERSION = '0.2.26';

// replaceChildren/append affichent « null » pour un enfant absent : on ignore null, undefined et false.
for (const proto of [Element.prototype, DocumentFragment.prototype]) {
  for (const name of ['replaceChildren', 'append']) {
    const orig = proto[name];
    proto[name] = function (...kids) { return orig.apply(this, kids.filter((k) => k != null && k !== false)); };
  }
}
const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const FALLBACK_STYLE = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#dfe6ee' } }],
};
const DEFAULT_CENTER = { lat: 48.1113, lon: -1.6800 }; // Rennes, si aucune position connue

const $ = (id) => document.getElementById(id);
const app = {
  position: null, // { lat, lon, accuracy, real: bool }
  map: null,
  mapReady: null,
  style: null,
  cleanup: [], // fonctions appelées en quittant l'écran courant
};

// ---------- Position ----------
const posListeners = new Set();
function setPosition(p) {
  app.position = p;
  posListeners.forEach((fn) => fn(p));
  updateMeMarker();
}

function locate({ fromUser = false } = {}) {
  if (!('geolocation' in navigator)) return Promise.resolve(null);
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const p = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, real: true };
        setSetting('position', { lat: p.lat, lon: p.lon, at: Date.now() }).catch(() => {});
        setPosition(p);
        resolve(p);
      },
      (err) => {
        if (fromUser) toast(err.code === 1 ? 'Localisation refusée : autorisez-la dans les réglages.' : 'Position introuvable pour le moment.');
        resolve(null);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  });
}

let watchId = null;
function watchPosition() {
  if (!('geolocation' in navigator) || watchId != null) return;
  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const p = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, real: true };
      if (pos.coords.speed > 1 && Number.isFinite(pos.coords.heading)) p.heading = pos.coords.heading;
      const old = app.position;
      app.position = p;
      updateMeMarker();
      if (!old?.real || distance(old.lat, old.lon, p.lat, p.lon) > 80) setPosition(p);
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 30000 },
  );
}

const here = () => app.position || DEFAULT_CENTER;

// ---------- Navigation ----------
const routes = [
  [/^$/, renderHome],
  [/^horaires(?:\/(arrets|lignes))?$/, renderSchedules],
  [/^arret\/([^/]+)\/([^/]+)$/, renderStop],
  [/^ligne\/([^/]+)\/([^/]+)(?:\/(ligne|plan|vehicules|info))?$/, renderLine],
  [/^reseau\/([^/]+)$/, renderNetwork],
  [/^carte$/, renderMap],
  [/^favoris$/, renderFavorites],
  [/^itineraire$/, renderItinerary],
  [/^ma-voiture$/, renderMyCarPage],
  [/^stations$/, renderStations],
  [/^reseaux$/, renderNetworks],
  [/^parametres$/, renderSettings],
  [/^a-propos$/, renderAbout],
];

// Statut Discord hors guidage (précisé ensuite par les fiches arrêt et ligne).
const BROWSING = [
  [/^$/, 'Sur l\'accueil'],
  [/^horaires/, 'Consulte les horaires'],
  [/^arret\//, 'Consulte un arrêt'],
  [/^ligne\//, 'Consulte une ligne'],
  [/^reseau\//, 'Explore un réseau'],
  [/^carte$/, 'Regarde la carte des transports'],
  [/^favoris$/, 'Consulte ses favoris'],
  [/^itineraire$/, 'Prépare un itinéraire'],
  [/^ma-voiture$/, 'Règle sa voiture'],
  [/^stations$/, 'Compare les prix des carburants'],
  [/^reseaux$/, 'Parcourt les réseaux'],
  [/^parametres$/, 'Dans les paramètres'],
];

export const go = (path, { replace = false } = {}) => {
  const url = `#/${path}`;
  if (replace) location.replace(url);
  else location.hash = url;
};

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  return { path: path.replace(/\/$/, ''), query: new URLSearchParams(qs || '') };
}

let renderSeq = 0;
async function router() {
  const { path, query } = parseHash();
  app.cleanup.splice(0).forEach((fn) => { try { fn(); } catch (e) { console.warn(e); } });
  parkMap();
  closeDrawer();
  const seq = ++renderSeq;
  const view = $('view');
  view.replaceChildren();
  view.className = 'view';
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (!m) continue;
    setBrowsing(BROWSING.find(([r]) => r.test(path))?.[1] || 'Dans WestGo');
    try {
      await fn(...m.slice(1).map((x) => (x == null ? x : decodeURIComponent(x))), query, () => seq === renderSeq);
    } catch (e) {
      console.error(e);
      if (seq === renderSeq) view.replaceChildren(h('p.empty', 'Une erreur est survenue. Réessayez avec une connexion.'));
    }
    highlightDrawer(path);
    return;
  }
  go('', { replace: true });
}

// En-tête : titre, retour ou menu, actions, onglets.
function header({ title = '', home = false, back = false, actions = [], tabs = null, compact = false, titleNode = null }) {
  const nav = $('nav-btn');
  nav.replaceChildren(icon(back ? 'back' : 'menu'));
  nav.setAttribute('aria-label', back ? 'Retour' : 'Menu');
  nav.onclick = back ? () => (history.length > 1 ? history.back() : go('')) : openDrawer;
  $('appbar-brand').hidden = !home;
  const t = $('appbar-title');
  t.replaceChildren(...(titleNode ? [titleNode] : title ? [h('h1', title)] : []));
  t.hidden = !title && !titleNode;
  $('appbar-actions').replaceChildren(...actions);
  $('appbar').classList.toggle('compact', compact);
  const tabsEl = $('tabs');
  tabsEl.hidden = !tabs;
  if (tabs) {
    // Changer d'onglet remplace l'entrée d'historique : le retour arrière quitte la page, pas l'onglet.
    tabsEl.replaceChildren(...tabs.map((tb) => h('a.tab', {
      href: `#/${tb.path}`, class: tb.active ? 'tab active' : 'tab', 'aria-current': tb.active ? 'page' : null,
      onclick: (e) => { e.preventDefault(); if (!tb.active) go(tb.path, { replace: true }); },
    }, tb.label, tb.dot ? h('span.tab-dot') : null)));
  }
  document.documentElement.style.setProperty('--appbar-h', `${$('appbar').offsetHeight}px`);
}

function actionBtn(name, label, onclick, { filled = false, pressed = null } = {}) {
  return h('button.icon-btn', { type: 'button', 'aria-label': label, title: label, onclick, 'aria-pressed': pressed == null ? null : String(pressed) }, icon(name, { filled }));
}

// ---------- Menu latéral ----------
const MENU = [
  ['', 'home', 'Accueil'],
  ['itineraire', 'route', 'Itinéraire'],
  ['ma-voiture', 'car', 'Ma voiture'],
  ['stations', 'fuel', 'Stations-service'],
  ['horaires/arrets', 'clock', 'Horaires'],
  ['carte', 'map', 'Carte'],
  ['favoris', 'star', 'Favoris'],
  ['reseaux', 'network', 'Réseaux'],
  ['parametres', 'settings', 'Paramètres'],
  ['a-propos', 'info', 'À propos'],
];

function setupDrawer() {
  $('drawer-list').replaceChildren(
    ...MENU.map(([path, ic, label]) => h('li', h('a', { href: `#/${path}`, dataset: { path } }, icon(ic), h('span', label)))),
  );
  $('scrim').addEventListener('click', closeDrawer);
  $('drawer').addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer());
}

function openDrawer() {
  $('drawer').classList.add('open');
  $('drawer').setAttribute('aria-hidden', 'false');
  $('scrim').hidden = false;
  $('drawer').querySelector('a')?.focus();
}

function closeDrawer() {
  if (!$('drawer').classList.contains('open')) return false;
  $('drawer').classList.remove('open');
  $('drawer').setAttribute('aria-hidden', 'true');
  $('scrim').hidden = true;
  return true;
}

function highlightDrawer(path) {
  const top = path.split('/')[0];
  $('drawer-list').querySelectorAll('a').forEach((a) => {
    const p = a.dataset.path.split('/')[0];
    a.classList.toggle('active', p === top || (top === 'arret' && p === 'horaires') || (top === 'ligne' && p === 'horaires'));
  });
}

// ---------- Composants ----------
function placeHref(place) {
  const m = place.members[0];
  return `#/arret/${encodeURIComponent(m.net.id)}/${encodeURIComponent(m.stop.id)}`;
}

function placeRow(place, { showDist = true } = {}) {
  const routes = placeRoutes(place).map((x) => x.route);
  const nets = [...new Set(place.members.map((m) => m.net.name))].join(', ');
  const city = areaName(place);
  const sub = [showDist && place.dist != null ? formatDistance(place.dist) : null, city, nets].filter(Boolean).join(' · ');
  return h('li', h('a.row', { href: placeHref(place) },
    h('div.row-main', h('div.row-title', place.name), h('div.row-sub', sub)),
    badges(routes, 4),
    icon('chevron', { cls: 'chev' }),
  ));
}

// « Brest · Bibus, BreizhGo » : commune (géocodage inverse, sinon ville du réseau urbain) puis réseaux.
function placeSubtitle(place, tag) {
  const nets = [...new Set(place.members.map((m) => m.net.name))].join(', ');
  const guess = areaName(place);
  const el = h(tag, guess ? `${guess} · ${nets}` : nets);
  communeOf(place.lat, place.lon).then((c) => { if (c) el.textContent = `${c} · ${nets}`; });
  return el;
}

function lineHref(netId, routeId, extra = '') {
  return `#/ligne/${encodeURIComponent(netId)}/${encodeURIComponent(routeId)}${extra}`;
}

function lineRow(net, route, { showNet = false } = {}) {
  return h('li', h('a.row', { href: lineHref(net.id, route.id) },
    badge(route),
    h('div.row-main', h('div.row-title', route.long_name || route.short_name), showNet ? h('div.row-sub', net.name + (net.city ? ` · ${net.city}` : '')) : null),
    icon('chevron', { cls: 'chev' }),
  ));
}

function locationNote(onLocated) {
  const p = app.position;
  const text = p?.real ? 'Autour de votre position' : 'Position inconnue : résultats autour du dernier lieu connu';
  return h('div.locnote', icon('locate', { size: 18 }), h('span', text),
    h('button.link', { type: 'button', onclick: async () => { const r = await locate({ fromUser: true }); if (r) onLocated?.(); } }, p?.real ? 'Actualiser' : 'Me localiser'));
}

function toast(text) {
  const b = $('info-banner');
  b.textContent = text;
  b.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { b.hidden = true; }, 4000);
}

function spinner(text = 'Chargement…') {
  return h('div.loading', h('span.spin'), text);
}

// ---------- Prochains départs d'un lieu ----------
async function placeDepartures(place, now = new Date()) {
  const groups = new Map();
  let anyLive = false;
  await Promise.all(place.members.map(async ({ net, stop }) => {
    const [cal, deps, live] = await Promise.all([
      loadCalendar(net).catch(() => null),
      loadDepartures(net, stop.id).catch(() => null),
      hasLiveDepartures(net) ? Promise.race([liveDepartures(net, stop.stop_ids || [stop.id], now).catch(() => null), new Promise((r) => setTimeout(() => r(null), 4000))]) : null,
    ]);
    // un bus en retard peut être « passé » en théorie : on regarde 20 min en arrière (sans changer de jour)
    const back = Math.min(20, now.getHours() * 60 + now.getMinutes());
    const list = nextDepartures(cal, deps, new Date(now.getTime() - back * 60000), 600);
    applyLive(list, live || [], now);
    if (live) anyLive = true;
    for (const d of list) {
      if (d.waitMin < 0) continue;
      if (d.waitMin > 240) continue;
      const key = `${net.id}|${d.routeId}|${d.headsign}`;
      if (!groups.has(key)) groups.set(key, { net, stop, route: net.routesById.get(d.routeId), routeId: d.routeId, headsign: d.headsign, times: [] });
      groups.get(key).times.push(d);
    }
  }));
  for (const g of groups.values()) g.times.sort((a, b) => a.rel - b.rel);
  const netOrder = new Map(place.members.map((m, i) => [m.net.id, i]));
  const out = [...groups.values()].sort((a, b) =>
    netOrder.get(a.net.id) - netOrder.get(b.net.id) ||
    (a.net.routeOrder.get(a.routeId) ?? 1e9) - (b.net.routeOrder.get(b.routeId) ?? 1e9) ||
    a.headsign.localeCompare(b.headsign, 'fr'));
  out.live = anyLive;
  return out;
}

// Remplace l'heure théorique par l'heure en direct quand le flux TripUpdates la donne.
function applyLive(list, live, now) {
  const nowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
  const used = new Set();
  const take = (d, k) => {
    used.add(k);
    d.rel = live[k].rel;
    d.live = true;
  };
  // 1) avec le retard : heure théorique identique (à la minute près)
  for (const d of list) {
    const k = live.findIndex((l, i) => !used.has(i) && l.routeId === d.routeId && l.sched != null && Math.abs(l.sched - d.rel) <= 1);
    if (k >= 0) take(d, k);
  }
  // 2) sans retard : passage en direct le plus proche de la même ligne (15 min au plus)
  for (const d of list) {
    if (d.live) continue;
    let best = -1;
    live.forEach((l, i) => {
      if (used.has(i) || l.routeId !== d.routeId || l.sched != null || Math.abs(l.rel - d.rel) > 15) return;
      if (best < 0 || Math.abs(l.rel - d.rel) < Math.abs(live[best].rel - d.rel)) best = i;
    });
    if (best >= 0) take(d, best);
  }
  const pad2 = (n) => String(n).padStart(2, '0');
  for (const d of list) {
    d.waitMin = Math.floor(d.rel - nowMin);
    const m = Math.round(d.rel);
    d.time = `${pad2(Math.floor(m / 60) % 24)}:${pad2(((m % 60) + 60) % 60)}`;
  }
}

// ---------- Accueil ----------
async function renderHome(_query, alive) {
  header({ home: true, actions: [actionBtn('map', 'Carte', () => go('carte'))] });
  const view = $('view');
  view.classList.add('home');

  const search = h('a.fake-search', { href: '#/horaires/arrets?focus=1' }, icon('search'), h('span', 'Rechercher un arrêt, une ligne…'));
  const tiles = h('div.tiles',
    tile('itineraire', 'route', 'Itinéraire', 'Aller d\'un point à un autre'),
    tile('horaires/arrets', 'clock', 'Horaires', 'Arrêts et lignes'),
    tile('carte', 'map', 'Carte', 'Arrêts autour de moi'),
    tile('favoris', 'star', 'Favoris', 'Mes arrêts et lignes'),
  );
  const favSection = h('section.section');
  const nearSection = h('section.section', h('h2', 'À proximité'), spinner());
  const vigilanceSlot = h('div.vigil-slot');
  view.append(h('div.hero', h('p.hello', greeting()), search), vigilanceSlot, tiles, favSection, nearSection);

  renderHomeFavorites(favSection, alive);

  const drawVigilance = async () => {
    const v = await checkVigilance();
    if (alive()) vigilanceSlot.replaceChildren(v ? vigilanceBanner(v) : null);
  };
  drawVigilance();
  posListeners.add(drawVigilance);
  app.cleanup.push(() => posListeners.delete(drawVigilance));

  const drawNear = async () => {
    const p = here();
    await loadNear(p.lon, p.lat);
    if (!alive()) return;
    const places = nearbyPlaces(p.lat, p.lon, { limit: 5, maxDist: 3000 });
    nearSection.replaceChildren(
      h('div.section-head', h('h2', 'À proximité'), h('a.link', { href: '#/horaires/arrets' }, 'Tout voir')),
      locationNote(drawNear),
      places.length ? h('ul.list', places.map((pl) => placeRow(pl))) : h('p.empty', 'Aucun arrêt à moins de 3 km.'),
    );
  };
  drawNear();
  posListeners.add(drawNear);
  app.cleanup.push(() => posListeners.delete(drawNear));
}

// ---------- Vigilance météo ----------
// Vigilance Météo-France du département où l'on se trouve (dernière position connue), suivie pour les
// notifications de hausse. Renvoie null sans position, hors de France ou sans données.
async function checkVigilance() {
  const p = app.position;
  if (!p) return null;
  try {
    const [data, dept] = await Promise.all([loadVigilance(), departmentAt(p)]);
    const v = vigilanceFor(data, dept);
    trackVigilance(v, dept).catch(() => {});
    return v;
  } catch (e) {
    console.warn('[WestGo] vigilance', e);
    return null;
  }
}

function vigilanceBanner(v) {
  const lvl = LEVELS[v.level];
  const time = (d) => d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const list = (items) => items.map((p) => h('li', h('span', { 'aria-hidden': 'true' }, phenomenonEmoji(p.id)), ' ',
    h('strong', p.name), p.level !== v.level ? ` (${LEVELS[p.level].color})` : '', ` · ${periodLabel(p)}`));
  const tomorrow = v.tomorrow && (v.tomorrow.level > 1 || v.level > 1) && v.tomorrow.level !== v.level
    ? h('p.vigil-more', `Demain : vigilance ${LEVELS[v.tomorrow.level].color}`,
      v.tomorrow.phenomena.length ? ` (${v.tomorrow.phenomena.map((p) => p.name).join(', ')})` : '', '.')
    : null;
  const coast = v.coast
    ? h('p.vigil-more', `Littoral : vigilance ${LEVELS[v.coast.level].color} (${v.coast.phenomena.map((p) => p.name).join(', ')}).`)
    : null;
  return h(`div.vigil.vigil-${lvl.key}`, { role: 'status' },
    h('div.vigil-head', h('span.vigil-dot'), h('strong', `Vigilance ${lvl.color}`), h('span.vigil-where', `${v.name} (${v.dept})`)),
    h('p.vigil-msg', lvl.message),
    v.phenomena.length ? h('ul.vigil-list', list(v.phenomena)) : null,
    coast, tomorrow,
    h('a.vigil-src', { href: 'https://vigilance.meteofrance.fr/fr', target: '_blank', rel: 'noopener' },
      'Source : Météo-France', v.updated ? ` · mise à jour à ${time(v.updated)}` : ''),
  );
}

function greeting() {
  const hr = new Date().getHours();
  return hr < 5 || hr >= 18 ? 'Bonsoir' : 'Bonjour';
}

function tile(path, ic, title, sub) {
  return h('a.tile', { href: `#/${path}` }, h('span.tile-ico', icon(ic, { size: 26 })), h('strong', title), h('span.small', sub));
}

async function renderHomeFavorites(section, alive) {
  const favs = await listFavorites();
  if (!alive()) return;
  if (!favs.length) {
    section.replaceChildren(h('h2', 'Mes favoris'), h('p.empty.small', 'Ajoutez un arrêt ou une ligne en favori avec l\'étoile : ses prochains départs s\'afficheront ici.'));
    return;
  }
  section.replaceChildren(h('div.section-head', h('h2', 'Mes favoris'), h('a.link', { href: '#/favoris' }, 'Gérer')));
  const lines = favs.filter((f) => f.type === 'line');
  const stops = favs.filter((f) => f.type !== 'line');
  const cards = h('div.fav-cards');
  section.append(cards);
  if (lines.length) {
    const chips = h('div.chips');
    section.append(chips);
    for (const f of lines) {
      ensure(f.networkId).then((net) => {
        const r = net.routesById.get(f.routeId);
        if (r) chips.append(h('a.chip', { href: lineHref(net.id, r.id) }, badge(r), h('span', r.long_name || '')));
      }).catch(() => {});
    }
  }
  for (const f of stops.slice(0, 6)) {
    const card = h('a.fav-card', { href: `#/arret/${encodeURIComponent(f.networkId)}/${encodeURIComponent(f.stopId)}` }, h('div.row-title', f.name), spinner(''));
    cards.append(card);
    (async () => {
      await ensure(f.networkId);
      const place = placeFor(f.networkId, f.stopId);
      if (!place || !alive()) return card.lastChild.replaceWith(h('span.small.muted', 'Arrêt introuvable'));
      const groups = await placeDepartures(place);
      const next = groups.flatMap((g) => g.times.slice(0, 1).map((t) => ({ g, t }))).sort((a, b) => a.t.rel - b.t.rel).slice(0, 3);
      card.lastChild.replaceWith(next.length
        ? h('ul.mini-deps', next.map(({ g, t }) => h('li', badge(g.route), h('span.headsign', g.headsign), h('span.wait', waitLabel(t.waitMin, t.time)))))
        : h('span.small.muted', 'Pas de départ prochainement'));
    })().catch(() => {});
  }
}

// ---------- Horaires : Arrêts / Lignes ----------
async function renderSchedules(tab = 'arrets', query, alive) {
  header({
    title: 'Horaires',
    tabs: [
      { path: 'horaires/arrets', label: 'Arrêts', active: tab === 'arrets' },
      { path: 'horaires/lignes', label: 'Lignes', active: tab === 'lignes' },
    ],
  });
  const view = $('view');
  if (tab === 'lignes') return renderLinesTab(view, query, alive);

  const input = h('input', { type: 'search', placeholder: 'Rechercher un arrêt', autocomplete: 'off', 'aria-label': 'Rechercher un arrêt', value: sessionStorage.getItem('q-stops') || '' });
  const results = h('div.results');
  view.append(h('div.searchbox', input, icon('search', { cls: 'searchbox-ico' })), results,
    h('a.fab', { href: '#/carte' }, icon('map', { size: 20 }), 'Carte'));

  const showNear = async () => {
    results.replaceChildren(h('h2.list-title', 'Arrêts à proximité'), spinner());
    const p = here();
    await loadNear(p.lon, p.lat);
    if (!alive() || input.value.trim()) return;
    const places = nearbyPlaces(p.lat, p.lon, { limit: 40, maxDist: 3000 });
    results.replaceChildren(
      h('h2.list-title', 'Arrêts à proximité'),
      locationNote(showNear),
      places.length ? h('ul.list', places.map((pl) => placeRow(pl))) : h('p.empty', 'Aucun arrêt à moins de 3 km. Utilisez la recherche.'),
    );
  };

  let progress = null;
  const runSearch = () => {
    const q = input.value.trim();
    sessionStorage.setItem('q-stops', q);
    if (!q) return showNear();
    const places = searchPlaces(q, { limit: 40, near: here() });
    const status = allLoaded() ? null : h('p.small.muted', progress ? `Recherche dans ${progress[0]}/${progress[1]} réseaux…` : 'Recherche dans tous les réseaux…');
    results.replaceChildren(
      h('h2.list-title', 'Résultats'),
      places.length ? h('ul.list', places.map((pl) => placeRow(pl))) : (allLoaded() ? h('p.empty', 'Aucun arrêt trouvé.') : null),
      status,
    );
  };
  let t = null;
  const debounced = () => { clearTimeout(t); t = setTimeout(runSearch, 120); };
  input.addEventListener('input', () => {
    debounced();
    if (!allLoaded()) loadAll((done, total) => { progress = [done, total]; });
  });
  // pendant le chargement de tous les réseaux, on rafraîchit les résultats au plus toutes les 800 ms
  let lastNet = 0;
  const onNet = () => {
    if (!input.value.trim()) return;
    clearTimeout(t);
    const wait = Math.max(120, 800 - (Date.now() - lastNet));
    t = setTimeout(() => { lastNet = Date.now(); runSearch(); }, wait);
  };
  const off = onNetworkLoaded(onNet);
  app.cleanup.push(off, () => clearTimeout(t));
  posListeners.add(showNear);
  app.cleanup.push(() => posListeners.delete(showNear));

  if (input.value.trim()) { runSearch(); loadAll((d, tot) => { progress = [d, tot]; }); } else showNear();
  if (query.get('focus')) setTimeout(() => input.focus(), 50);
}

async function renderLinesTab(view, _query, alive) {
  const input = h('input', { type: 'search', placeholder: 'Rechercher une ligne, un réseau', autocomplete: 'off', 'aria-label': 'Rechercher une ligne', value: sessionStorage.getItem('q-lines') || '' });
  const results = h('div.results');
  view.append(h('div.searchbox', input, icon('search', { cls: 'searchbox-ico' })), results);

  const showNear = async () => {
    results.replaceChildren(spinner());
    const p = here();
    const metas = await loadNear(p.lon, p.lat);
    if (!alive() || input.value.trim()) return;
    const near = metas.filter((m) => nets.loaded.has(m.id));
    const others = nets.index.networks.filter((n) => !near.includes(n));
    results.replaceChildren(
      ...near.map((m) => networkSection(nets.loaded.get(m.id), true)),
      h('h2.list-title', near.length ? 'Autres réseaux' : 'Tous les réseaux'),
      h('ul.list', others.map((n) => h('li', h('a.row', { href: `#/reseau/${encodeURIComponent(n.id)}` },
        h('div.row-main', h('div.row-title', n.name), h('div.row-sub', [n.city, n.counts?.routes ? `${n.counts.routes} lignes` : null].filter(Boolean).join(' · '))),
        icon('chevron', { cls: 'chev' }))))),
    );
  };
  const runSearch = () => {
    const q = input.value.trim();
    sessionStorage.setItem('q-lines', q);
    if (!q) return showNear();
    const found = searchLines(q, 80);
    results.replaceChildren(
      found.length ? h('ul.list', found.map(({ net, route }) => lineRow(net, route, { showNet: true }))) : (allLoaded() ? h('p.empty', 'Aucune ligne trouvée.') : null),
      allLoaded() ? null : spinner('Recherche dans tous les réseaux…'),
    );
  };
  let t = null;
  const debounced = () => { clearTimeout(t); t = setTimeout(runSearch, 150); };
  input.addEventListener('input', () => { debounced(); loadAll(); });
  let lastNet = 0;
  const off = onNetworkLoaded(() => {
    if (!input.value.trim()) return;
    clearTimeout(t);
    t = setTimeout(() => { lastNet = Date.now(); runSearch(); }, Math.max(150, 800 - (Date.now() - lastNet)));
  });
  app.cleanup.push(off, () => clearTimeout(t));
  if (input.value.trim()) { runSearch(); loadAll(); } else showNear();
}

function networkSection(net, open) {
  const list = h('ul.list', net.routes.map((r) => lineRow(net, r)));
  return h('details.netsec', { open },
    h('summary', netAvatar(net, true), h('span.netsec-name', net.name), h('span.small.muted', `${net.city ? `${net.city} · ` : ''}${net.routes.length} lignes`)),
    list);
}

const MODE_GROUPS = [
  ['Tram et métro', (t) => t === 0 || t === 1 || t === 5 || t === 7 || t === 12 || (t >= 400 && t < 500) || (t >= 900 && t < 1000)],
  ['Trains', (t) => t === 2 || (t >= 100 && t < 200)],
  ['Bateaux', (t) => t === 4 || (t >= 1000 && t < 1300)],
  ['Téléphérique', (t) => t === 6 || (t >= 1300 && t < 1400)],
  ['Cars', (t) => t >= 200 && t < 300],
  ['Bus', () => true],
];

async function renderNetwork(id, _q, alive) {
  const meta = nets.byId.get(id);
  header({ title: meta?.name || 'Réseau', back: true });
  const view = $('view');
  view.append(spinner());
  const net = await ensure(id);
  if (!alive()) return;
  const info = [
    net.city ? h('div', icon('pin', { size: 18 }), net.city) : null,
    h('div', icon('bus', { size: 18 }), `${net.routes.length} lignes · ${net.stops.length} arrêts`),
    net.feed_end ? h('div', icon('clock', { size: 18 }), `Horaires valables jusqu'au ${new Date(net.feed_end).toLocaleDateString('fr-FR')}`) : null,
    h('div', icon('info', { size: 18 }), hasRealtime(meta || net) ? 'Positions et passages en temps réel' : 'Horaires théoriques (pas de temps réel publié)'),
    hasTraffic(meta || net) ? h('div', icon('info', { size: 18 }), 'Info trafic disponible sur chaque ligne') : null,
  ];
  const q = h('input.search-input', { type: 'search', placeholder: 'Numéro ou nom de ligne', 'aria-label': 'Rechercher une ligne' });
  const body = h('div');
  view.replaceChildren(
    h('div.net-card', netAvatar(meta || net), h('div', h('h2', net.name), h('div.net-info', info))),
    h('div.search-bar.pad-x', icon('search', { size: 20 }), q),
    body);
  const draw = () => {
    const term = normalize(q.value.trim());
    const routes = term ? net.routes.filter((r) => normalize(`${r.short_name || ''} ${r.long_name || ''}`).includes(term)) : net.routes;
    const groups = new Map(MODE_GROUPS.map(([name]) => [name, []]));
    for (const r of routes) {
      const t = Number(r.type ?? 3);
      groups.get(MODE_GROUPS.find(([, test]) => test(t))[0]).push(r);
    }
    body.replaceChildren(...[...groups].filter(([, l]) => l.length).map(([name, l]) => h('section',
      h('div.section-head.pad-x', h('h2', name), h('span.count', String(l.length))),
      h('ul.list', l.map((r) => lineRow(net, r))))),
    routes.length ? null : h('p.empty', 'Aucune ligne ne correspond.'));
  };
  q.addEventListener('input', draw);
  draw();
}

// ---------- Fiche arrêt ----------
async function renderStop(netId, stopId, _query, alive) {
  header({ title: 'Arrêt', back: true });
  const view = $('view');
  view.append(spinner());
  await ensure(netId);
  // charge aussi les réseaux du secteur pour fusionner les arrêts homonymes
  const base = nets.loaded.get(netId)?.stopsById.get(stopId);
  if (!base) { view.replaceChildren(h('p.empty', 'Arrêt introuvable.')); return; }
  await Promise.allSettled(networksAt(base.lon, base.lat, 0).map((m) => ensure(m.id)));
  if (!alive()) return;
  const place = placeFor(netId, stopId);

  const key = favoriteKey(netId, stopId);
  let isFav = !!(await getFavorite(key));
  const favBtn = actionBtn('star', 'Favori', null, { filled: isFav, pressed: isFav });
  favBtn.onclick = async () => {
    if (isFav) await removeFavorite(key);
    else await addFavorite({ networkId: netId, stop: base });
    isFav = !isFav;
    favBtn.replaceChildren(icon('star', { filled: isFav }));
    favBtn.setAttribute('aria-pressed', String(isFav));
    toast(isFav ? 'Ajouté aux favoris' : 'Retiré des favoris');
  };
  {
    const netName = nets.loaded.get(netId)?.name;
    setBrowsing(`Arrêt ${place.name}`, `Prochains départs${netName ? ` · ${netName}` : ''}`,
      { details: 'Consulte un arrêt', state: netName ? `Réseau ${netName}` : 'WestGo, transports du Grand Ouest' });
  }
  header({
    titleNode: h('div', h('h1', `Arrêt ${place.name}`), placeSubtitle(place, 'div.appbar-sub')),
    back: true,
    actions: [favBtn],
  });

  const dist = app.position?.real ? distance(app.position.lat, app.position.lon, place.lat, place.lon) : null;
  const actions = h('div.actions-row',
    h('a.btn', { href: `#/itineraire?vers=${encodeURIComponent(`${netId}:${stopId}`)}` }, icon('route', { size: 18 }), 'Y aller'),
    h('a.btn.btn-ghost', { href: `#/carte?arret=${encodeURIComponent(`${netId}:${stopId}`)}` }, icon('pin', { size: 18 }), 'Sur la carte'),
    dist != null ? h('span.small.muted', `à ${formatDistance(dist)}`) : null,
  );
  const list = h('ul.list.deps');
  const note = h('p.small.muted.pad.dep-note', 'Horaires théoriques');
  view.replaceChildren(actions, h('div.deps-head', h('h2.list-title', 'Lignes'), h('div.waits', h('span', 'Prochain'), h('span', 'Suivant'))), list, note);

  const open = new Set();
  // arrêts non desservis d'après l'Info trafic : réseau -> Map(stop_id -> lignes fermées)
  const closedByNet = async (groups) => {
    const out = new Map();
    await Promise.all([...new Set(groups.map((g) => g.net))].filter(hasAlertsSource).map(async (net) => {
      const list = await loadAlerts(net).catch(() => null);
      if (list) out.set(net.id, closedStops(list, net));
    }));
    return out;
  };
  const draw = async () => {
    const groups = await placeDepartures(place);
    const closed = await closedByNet(groups);
    if (!alive()) return;
    note.replaceChildren(...(groups.live
      ? [liveIcon(), ' Horaires en direct quand l\'icône est affichée, sinon théoriques.']
      : ['Horaires théoriques']));
    if (!groups.length) {
      list.replaceChildren(h('li.empty', 'Aucun départ dans les 4 prochaines heures.'));
      const routes = placeRoutes(place);
      if (routes.length) list.append(...routes.map(({ net, route }) => lineRow(net, route)));
      return;
    }
    list.replaceChildren(...groups.map((g) => {
      const k = `${g.net.id}|${g.routeId}|${g.headsign}`;
      const [first, second] = g.times;
      const shut = isStopClosed(closed.get(g.net.id), g.stop, g.routeId);
      const row = h('li.dep' + (open.has(k) ? '.open' : '') + (shut ? '.closed' : ''),
        h('button.row', { type: 'button', 'aria-expanded': String(open.has(k)), onclick: () => { open.has(k) ? open.delete(k) : open.add(k); draw(); } },
          badge(g.route),
          h('div.row-main', h('div.row-title', '→ ', g.headsign),
            shut ? h('div.dep-closed', icon('close', { size: 14 }), 'Arrêt non desservi pour le moment') : null),
          shut ? null : h('div.waits', waitCell(first), waitCell(second)),
          icon('chevron', { cls: 'chev' }),
        ),
        open.has(k) ? h('div.dep-more',
          shut ? h('p.small.dep-closed-note', 'Cet arrêt n\'est pas desservi par cette ligne en ce moment (voir l\'Info trafic de la ligne). Horaires théoriques ci-dessous.') : null,
          timeGrid(g.times),
          h('a.link', { href: lineHref(g.net.id, g.routeId, `?arret=${encodeURIComponent(g.stop.id)}&dir=${encodeURIComponent(g.headsign)}`) }, 'Voir la ligne et les véhicules →'),
        ) : null,
      );
      return row;
    }));
  };
  await draw();
  const timer = setInterval(draw, 30_000);
  app.cleanup.push(() => clearInterval(timer));
}

// Icône « en direct » (ondes animées), comme dans les applis des réseaux.
function liveIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'live-ico');
  svg.setAttribute('aria-label', 'en direct');
  for (const [d, i] of [['M3 13a1 1 0 1 0 0 .01', 0], ['M3 9a4 4 0 0 1 4 4', 1], ['M3 5a8 8 0 0 1 8 8', 2]]) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('class', `w${i}`);
    svg.append(p);
  }
  return svg;
}

function waitCell(t) {
  if (!t) return h('span.wcell.empty');
  return h(`span.wcell${t.live ? '.live' : ''}${t.waitMin < 60 ? '.soon' : ''}`, waitLabel(t.waitMin, t.time), t.live ? liveIcon() : null);
}

// Grille des prochains passages : une ligne par heure, les minutes en colonnes.
function timeGrid(times) {
  const byHour = new Map();
  for (const t of times.slice(0, 40)) {
    const [hh, mm] = t.time.split(':');
    if (!byHour.has(hh)) byHour.set(hh, []);
    byHour.get(hh).push(h(`span.tg-min${t.live ? '.live' : ''}`, mm));
  }
  return h('div.tgrid', [...byHour].map(([hh, mins]) => h('div.tg-row', h('span.tg-h', `${hh} h`), h('div.tg-mins', mins))));
}

// ---------- Fiche ligne ----------
async function renderLine(netId, routeId, tab = 'ligne', query, alive) {
  if (tab === 'vehicules') tab = 'ligne'; // ancien onglet, fusionné dans « Ligne »
  header({ title: 'Ligne', back: true });
  const view = $('view');
  view.append(spinner());
  const net = await ensure(netId);
  const route = net.routesById.get(routeId);
  if (!route) { view.replaceChildren(h('p.empty', 'Ligne introuvable.')); return; }
  const data = await lineData(net, routeId);
  if (!alive()) return;
  setBrowsing(`Ligne ${route.short_name || route.long_name || ''} · ${net.name}`, route.long_name && route.short_name ? route.long_name : 'WestGo, transports du Grand Ouest',
    { details: 'Consulte une ligne', state: `Réseau ${net.name}` });
  // Info trafic : on attend au plus 2,5 s pour afficher la pastille de l'onglet
  const lineStopIds = [...new Set(data.directions.flatMap((d) => d.stops.flatMap((s) => s.stop_ids || [])))];
  const alertsP = loadAlerts(net).then((all) => alertsForRoute(all, route, lineStopIds));
  const alerts = await Promise.race([alertsP.catch(() => null), new Promise((r) => setTimeout(() => r(undefined), 2500))]);
  if (!alive()) return;
  // arrêts non desservis et arrêts provisoires de cette ligne (d'après l'Info trafic)
  const allAlerts = alerts === undefined ? null : await loadAlerts(net).catch(() => null);
  const disruption = {
    closed: closedStops(allAlerts, net),
    temps: (allAlerts?.temporaryStops || []).filter((t) => !t.routes?.length || t.routes.includes(routeId)),
  };
  let redraw = null; // l'Info trafic arrive après l'affichage (réseau lent) : on barre les arrêts dès qu'elle est là
  if (alerts === undefined) {
    loadAlerts(net).then((all) => {
      if (!alive() || !all) return;
      disruption.closed = closedStops(all, net);
      disruption.temps = (all.temporaryStops || []).filter((t) => !t.routes?.length || t.routes.includes(routeId));
      if (alertsForRoute(all, route, lineStopIds).some((a) => a.current)) { const t = $('tabs').lastElementChild; if (t && !t.querySelector('.tab-dot')) t.append(h('span.tab-dot')); }
      redraw?.();
    }).catch(() => {});
  }

  const key = lineFavoriteKey(netId, routeId);
  let isFav = !!(await getFavorite(key));
  const favBtn = actionBtn('star', 'Favori', null, { filled: isFav, pressed: isFav });
  favBtn.onclick = async () => {
    if (isFav) await removeFavorite(key);
    else await addLineFavorite({ networkId: netId, route });
    isFav = !isFav;
    favBtn.replaceChildren(icon('star', { filled: isFav }));
    toast(isFav ? 'Ligne ajoutée aux favoris' : 'Ligne retirée des favoris');
  };
  const qs = query.toString() ? `?${query}` : '';
  const base = `ligne/${encodeURIComponent(netId)}/${encodeURIComponent(routeId)}`;
  header({
    titleNode: h('div.line-title', badge(route, { big: true }), h('div', h('h1', route.long_name || `Ligne ${route.short_name}`), h('div.appbar-sub', net.name))),
    back: true,
    actions: [favBtn],
    tabs: [
      { path: `${base}${qs}`, label: 'Ligne', active: tab === 'ligne' },
      { path: `${base}/plan${qs}`, label: 'Plan', active: tab === 'plan' },
      { path: `${base}/info${qs}`, label: 'Info trafic', active: tab === 'info', dot: alerts?.some((a) => a.current) },
    ],
  });
  if (tab === 'info') {
    view.replaceChildren(h('div.alerts', spinner()));
    renderAlerts(view.firstChild, net, alerts === undefined ? alertsP : Promise.resolve(alerts));
    return;
  }

  if (!data.directions.length) { view.replaceChildren(h('p.empty', 'Aucun arrêt connu pour cette ligne.')); return; }
  // direction : celle demandée (?dir=headsign), sinon la mémorisée, sinon la principale
  const wanted = query.get('dir') || sessionStorage.getItem(`dir:${netId}:${routeId}`);
  const highlight = query.get('arret');
  // direction voulue (libellé exact, sinon destination) ; ligne en patte d'oie : la branche qui dessert l'arrêt demandé
  const serves = (d) => !highlight || d.stops.some((s) => s.id === highlight);
  let di = data.directions.findIndex((d) => (d.label || d.headsign) === wanted && serves(d));
  if (di < 0) di = data.directions.findIndex((d) => d.headsign === wanted && serves(d));
  if (di < 0) di = data.directions.findIndex((d) => d.headsign === wanted);
  di = Math.max(0, di);
  const live = hasLiveVehicles(net);
  const fleet = await loadFleet(net);
  if (!alive()) return;

  const dirBar = h('div.dirbar');
  const body = h('div.line-body');
  view.replaceChildren(dirBar, body);
  view.classList.toggle('with-map', tab === 'plan');
  const cd = countdown(25, () => refresh());

  const drawDir = () => {
    const d = data.directions[di];
    const select = data.directions.length > 2
      ? h('select.dir-select', { 'aria-label': 'Direction', onchange: (e) => { di = +e.target.value; changed(); } },
        data.directions.map((x, i) => h('option', { value: i, selected: i === di }, x.label || x.headsign)))
      : null;
    dirBar.replaceChildren(
      badge(route),
      h('div.dir-main', h('div.small.muted', 'Direction'), select || h('div.dir-name', '→ ', d.label || d.headsign)),
      actionBtn('refresh', 'Actualiser maintenant', () => cd.now()),
      cd.el,
      data.directions.length > 1 ? actionBtn('swap', 'Changer de direction', () => { di = (di + 1) % data.directions.length; changed(); }) : null,
    );
  };

  // Véhicules : temps réel si le réseau le publie (et que la lecture réussit), sinon estimation horaire.
  let state = { vs: [], all: [], live: false };
  const loadVehicles = async () => {
    const d = data.directions[di];
    const list = live ? await liveVehicles(net, routeId).catch(() => null) : null;
    if (list) return { vs: placeLive(list, data.directions, di), all: list, live: true };
    const vs = data.tt ? estimateVehicles(data.tt, d) : [];
    return { vs, all: vs.map((v) => ({ coord: vehicleCoord(d, v), id: `est-${v.departed}-${v.at}`, brg: segmentBearing(d, v) })), live: false };
  };

  let first = true;
  const draw = () => {
    const d = data.directions[di];
    if (tab === 'plan') drawLineMap(body, net, route, d, data, state, { refresh: !first, disruption });
    else {
      const sc = view.scrollTop;
      drawStopsList(body, net, route, d, data, { ...state, fleet, highlight, closed: disruption.closed });
      view.scrollTop = sc; // l'actualisation ne doit pas faire sauter la liste
    }
    first = false;
  };
  const refresh = async () => {
    const dirAtStart = di;
    const next = await loadVehicles();
    if (!alive() || dirAtStart !== di) return;
    state = next;
    draw();
  };
  const changed = async () => {
    sessionStorage.setItem(`dir:${netId}:${routeId}`, data.directions[di].label || data.directions[di].headsign);
    first = true;
    drawDir();
    draw();
    await refresh();
    cd.restart();
  };
  app.cleanup.push(() => cd.stop());
  redraw = draw;
  drawDir();
  draw();
  await refresh();
  cd.restart();
  if (highlight && tab !== 'plan') body.querySelector('.stop.hl')?.scrollIntoView({ block: 'center' });
}

// Compte à rebours circulaire avant la prochaine actualisation.
function countdown(seconds, onDone) {
  const R = 15;
  const C = 2 * Math.PI * R;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 36 36');
  svg.setAttribute('class', 'cd-ring');
  const mk = (cls) => { const c = document.createElementNS(NS, 'circle'); c.setAttribute('cx', 18); c.setAttribute('cy', 18); c.setAttribute('r', R); c.setAttribute('class', cls); svg.append(c); return c; };
  mk('cd-track');
  const arc = mk('cd-arc');
  arc.style.strokeDasharray = `${C}`;
  const num = h('span.cd-num');
  const el = h('button.cd', { type: 'button', title: 'Actualiser maintenant', 'aria-label': 'Actualiser maintenant', onclick: () => { left = 0; tick(); } }, svg, num);
  let left = seconds;
  let timer = null;
  let busy = false;
  const paint = () => {
    num.textContent = busy ? '…' : String(left);
    arc.style.strokeDashoffset = `${C * (1 - left / seconds)}`;
  };
  const tick = async () => {
    if (busy) return;
    if (left > 0) left--;
    if (left === 0) {
      busy = true;
      paint();
      try { await onDone(); } finally { busy = false; left = seconds; }
    }
    paint();
  };
  return {
    el,
    restart() { clearInterval(timer); left = seconds; paint(); timer = setInterval(tick, 1000); },
    now() { left = 0; tick(); },
    stop() { clearInterval(timer); },
  };
}

async function renderAlerts(box, net, alertsP) {
  let list = null;
  let failed = false;
  try { list = await alertsP; } catch { failed = true; }
  const updated = h('p.small.muted', `Mis à jour à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`);
  if (!hasAlertsSource(net)) {
    box.replaceChildren(h('div.alert-empty', icon('info', { size: 28 }), h('div', h('strong', 'Info trafic indisponible'), h('p.small.muted', `${net.name} ne publie pas encore ses perturbations en données ouvertes.`))));
    return;
  }
  if (failed || !list) {
    box.replaceChildren(h('div.alert-empty', icon('info', { size: 28 }), h('div', h('strong', 'Info trafic injoignable'), h('p.small.muted', 'Vérifiez votre connexion et réessayez.'))));
    return;
  }
  if (!list.length) {
    box.replaceChildren(h('div.alert-empty.ok', icon('info', { size: 28 }), h('div', h('strong', 'Aucune perturbation signalée'), updated)));
    return;
  }
  const fmt = (t) => new Date(t * 1000).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  box.replaceChildren(
    ...list.map((a) => h('article.alert' + (a.current ? '' : '.future'),
      h('h3', a.title || 'Perturbation'),
      a.start || a.end ? h('p.small.muted', a.current ? (a.end ? `Jusqu'au ${fmt(a.end)}` : 'En cours') : `À partir du ${fmt(a.start)}`) : null,
      a.text ? h('p.alert-text', a.text) : null,
      a.url ? h('a.link', { href: a.url, target: '_blank', rel: 'noopener' }, 'En savoir plus') : null,
    )),
    updated,
  );
}

// Nom du mode affiché à la place du numéro de véhicule (illisible pour les voyageurs).
function vehicleMode(route) {
  const name = `${route.short_name || ''} ${route.long_name || ''}`;
  if (/\bBHNS\b/i.test(name)) return 'BHNS';
  const t = Number(route.type);
  if (t === 0 || (t >= 900 && t < 1000)) return 'Tram';
  if (t === 1 || (t >= 400 && t < 500)) return 'Métro';
  if (t === 2 || (t >= 100 && t < 200)) return 'Train';
  if (t === 4 || (t >= 1000 && t < 1100) || t === 1200) return 'Bateau';
  if (t === 5) return 'Tramway à câble';
  if (t === 6 || (t >= 1300 && t < 1400)) return 'Téléphérique';
  if (t === 7 || t === 1400) return 'Funiculaire';
  if (t === 11 || (t >= 800 && t < 900)) return 'Trolleybus';
  if (t === 12) return 'Monorail';
  if (t >= 200 && t < 300) return 'Car';
  return 'Bus';
}

function vehicleName(v, fleet, route) {
  const info = v.vehicle ? fleetInfo(fleet, v.vehicle) : null;
  return { title: vehicleMode(route), info };
}

function fleetLine(info) {
  if (!info) return null;
  return h('div.veh-fleet', [info.model, info.length ? `${String(info.length).replace('.', ',')} m` : null, info.doors ? `${info.doors} portes` : null].filter(Boolean).join(' · '));
}

function drawStopsList(body, net, route, d, data, { vs = [], live = false, fleet = null, highlight = null, closed = null }) {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
  const passages = data.tt ? nextPassages(data.tt, d, now) : [];
  const color = route.color || '#2ec4b6';
  const items = [];
  const n = vs.length;
  const modeName = vehicleMode(route).toLowerCase();
  items.push(h('li.vnote', icon(live ? 'bus' : 'info', { size: 18 }), h('span',
    live ? `${n ? n : 'Aucun'} ${modeName}${n > 1 ? 's' : ''} en direct dans cette direction.`
      : data.tt ? `${n ? n : 'Aucun'} ${modeName}${n > 1 ? 's' : ''} dans cette direction. Positions estimées d'après les horaires (pas de temps réel pour ce réseau).`
        : 'Positions des véhicules indisponibles pour cette ligne.')));
  if (data.estimated) items.push(h('li.vnote', icon('info', { size: 18 }), h('span', 'Ordre des arrêts approximatif (données de courses indisponibles).')));
  d.stops.forEach((s, i) => {
    const at = vs.filter((v) => v.at === i && !v.between);
    const after = vs.filter((v) => v.at === i && v.between);
    if (s.fake && !at.length && !after.length) return; // aiguillage, point fictif : pas un arrêt pour les voyageurs
    const others = (s.routes || []).filter((r) => r !== route.id).map((r) => net.routesById.get(r)).filter(Boolean);
    const p = passages[i];
    const pass = p != null ? waitLabel(Math.floor(p - Math.floor(nowMin)), hhmm(p)) : '';
    const shut = isStopClosed(closed, s, route.id);
    const cls = ['stop', i === 0 ? 'first' : '', i === d.stops.length - 1 ? 'last' : '', s.id === highlight ? 'hl' : '', at.length ? 'has-veh' : '', shut ? 'closed' : ''].filter(Boolean).join('.');
    items.push(h(`li.${cls}`, { style: { '--lc': color } },
      h('a.row', { href: `#/arret/${encodeURIComponent(net.id)}/${encodeURIComponent(s.id)}` },
        h('span.rail', h('span.dot')),
        h('div.row-main', h('div.row-title', s.name), shut ? h('div.closed-tag', icon('close', { size: 14 }), 'Non desservi (voir Info trafic)') : null, others.length ? badges(others, 6) : null,
          ...at.map((v) => { const vn = vehicleName(v, fleet, route); return h('div.veh-tag', icon('bus', { size: 16 }), h('span', `${vn.title} à l'arrêt${live ? '' : ' (estimé)'}`, vn.info?.model ? h('span.veh-tag-sub', ` · ${vn.info.model}`) : null)); })),
        h('span.wait', shut ? '' : pass),
        icon('chevron', { cls: 'chev' }),
      )));
    if (after.length && i < d.stops.length - 1) {
      for (const v of after) {
        const vn = vehicleName(v, fleet, route);
        const eta = !live && v.arrive != null ? `arrivée ${waitLabel(Math.max(0, Math.round(v.arrive - nowMin)), hhmm(Math.round(v.arrive)))}` : null;
        items.push(h('li.veh-between', { style: { '--lc': color } },
          h('span.rail', h('span.veh-ico', icon('bus', { size: 16 }))),
          h('div.veh-box',
            h('div.veh-box-title', live ? vn.title : `${vn.title} (position estimée)`),
            h('div.small', `Entre ${s.name} et ${d.stops[v.next]?.name || ''}`),
            eta ? h('div.small.muted', eta) : null,
            fleetLine(vn.info),
            h('div.veh-progress', h('span', { style: { width: `${Math.round((v.frac || 0) * 100)}%` } })),
          )));
      }
    }
  });
  body.replaceChildren(h('ul.list.stops', items));
}

// ---------- Parc de véhicules (optionnel) ----------
// network.files.fleet : {"vehicles": {"<numéro de parc ou id GTFS-RT>": {"model","length","doors"}}}
async function loadFleet(net) {
  if (!net.files?.fleet) return null;
  try { return (await loadFile(net.files.fleet))?.vehicles || null; } catch { return null; }
}

function fleetInfo(fleet, v) {
  if (!fleet || !v) return null;
  return fleet[v.label] || fleet[v.vid] || fleet[v.id] || null;
}

// ---------- Carte ----------
async function ensureMap() {
  if (app.mapReady) return app.mapReady;
  app.mapReady = (async () => {
    const style = await loadStyle();
    app.style = style;
    const p = here();
    const map = new maplibregl.Map({
      container: 'map',
      style,
      center: [p.lon, p.lat],
      zoom: app.position?.real ? 15 : 12,
      maxBounds: [[-7.5, 45.5], [1.5, 50.5]],
      attributionControl: { compact: true },
    });
    app.map = map;
    window.westgo = { map, app, nets };
    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'bottom-right');
    await new Promise((r) => map.once('load', r));
    addMapLayers(map, style);
    addRoadLayers(map);
    refreshStopsSource();
    onNetworkLoaded(() => refreshStopsSource());
    map.on('moveend', () => loadInView());
    return map;
  })();
  return app.mapReady;
}

// Zones de contrôle radar et trafic routier (voiture), sous les arrêts et les lignes.
// Modules chargés à la demande : une erreur n'empêche pas la carte de s'afficher.
async function addRoadLayers(map) {
  if ((await getSetting('road-layers').catch(() => null)) === false) return;
  try {
    const [radars, traffic] = await Promise.all([import('./radars.js'), import('./roadtraffic.js')]);
    const before = map.getLayer('stops') ? 'stops' : undefined;
    radars.addRadarLayer(map, { before });
    traffic.addTrafficLayer(map, { before });
    // un arrêt touché passe avant : la zone autour n'affiche rien
    const onStop = (e) => map.queryRenderedFeatures(e.point, { layers: ['stops', 'line-stops'].filter((l) => map.getLayer(l)) }).length > 0;
    const show = (text) => (e) => { const f = e.features?.[0]; if (f && !onStop(e)) toast(text(f.properties)); };
    map.on('click', 'road-traffic', show(traffic.trafficPopupText));
    map.on('click', 'radar-zones-line', show(radars.zonePopupText));
    map.on('click', 'radar-zones-fill', (e) => {
      if (map.queryRenderedFeatures(e.point, { layers: ['road-traffic'] }).length) return; // l'événement trafic suffit
      show(radars.zonePopupText)(e);
    });
  } catch (e) {
    console.warn('[WestGo] radars et trafic routier', e);
  }
}

async function loadStyle() {
  try {
    const res = await fetch(STYLE_URL);
    if (!res.ok) throw new Error(res.status);
    return await res.json();
  } catch {
    return FALLBACK_STYLE;
  }
}

function addMapLayers(map, style) {
  const empty = { type: 'FeatureCollection', features: [] };
  map.addSource('stops', { type: 'geojson', data: empty });
  map.addSource('line', { type: 'geojson', data: empty });
  map.addSource('line-stops', { type: 'geojson', data: empty });
  map.addSource('vehicles', { type: 'geojson', data: empty });
  map.addSource('me', { type: 'geojson', data: empty });
  map.addSource('temp-stops', { type: 'geojson', data: empty });
  map.addImage('stop-x', stopCross(), { pixelRatio: 2 });
  map.addImage('stop-temp', stopTemp(), { pixelRatio: 2 });

  // Arrêts : gares et ports visibles de loin, tram/métro à partir du zoom 12, bus à partir du zoom 14.
  map.addLayer({
    id: 'stops', type: 'circle', source: 'stops',
    filter: ['any', ['==', ['get', 'kind'], 'major'], ['all', ['==', ['get', 'kind'], 'tram'], ['>=', ['zoom'], 12]], ['>=', ['zoom'], 14]],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, ['case', ['==', ['get', 'kind'], 'major'], 4, 3], 16, ['case', ['==', ['get', 'kind'], 'major'], 10, 8]],
      'circle-color': ['case', ['==', ['get', 'closed'], true], '#9aa5b4', ['get', 'color']],
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': ['case', ['==', ['get', 'kind'], 'major'], 2.5, 1.5],
    },
  });
  // Arrêt non desservi (Info trafic) : grisé et barré d'une croix
  map.addLayer({
    id: 'stops-closed', type: 'symbol', source: 'stops',
    filter: ['all', ['==', ['get', 'closed'], true], ['any', ['==', ['get', 'kind'], 'major'], ['all', ['==', ['get', 'kind'], 'tram'], ['>=', ['zoom'], 12]], ['>=', ['zoom'], 14]]],
    layout: { 'icon-image': 'stop-x', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.6, 16, 1] },
  });
  map.addLayer({
    id: 'stop-selected', type: 'circle', source: 'stops', filter: ['==', ['get', 'key'], ''],
    paint: { 'circle-radius': 16, 'circle-color': '#f5a524', 'circle-opacity': 0.45 },
  }, 'stops');
  map.addLayer({ id: 'line-casing', type: 'line', source: 'line', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 9 } });
  map.addLayer({ id: 'line', type: 'line', source: 'line', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 5 } });
  map.addLayer({
    id: 'line-stops', type: 'circle', source: 'line-stops',
    paint: { 'circle-radius': ['case', ['get', 'end'], 7, 5], 'circle-color': '#ffffff', 'circle-stroke-color': ['case', ['==', ['get', 'closed'], true], '#9aa5b4', ['get', 'color']], 'circle-stroke-width': 3 },
  });
  map.addLayer({
    id: 'line-stops-closed', type: 'symbol', source: 'line-stops', filter: ['==', ['get', 'closed'], true],
    layout: { 'icon-image': 'stop-x', 'icon-allow-overlap': true, 'icon-ignore-placement': true },
  });
  // Arrêts provisoires (relayés par le pipeline) : pastille orange cerclée de pointillés
  map.addLayer({
    id: 'temp-stops', type: 'symbol', source: 'temp-stops', minzoom: 12,
    layout: { 'icon-image': 'stop-temp', 'icon-allow-overlap': true, 'icon-ignore-placement': true },
  });
  // Véhicules : pastille à la couleur de la ligne, avec une pointe tournée dans le sens de la marche.
  map.on('styleimagemissing', (e) => {
    const m = /^veh:(.+):([01])$/.exec(e.id);
    if (m) map.addImage(e.id, vehicleImage(m[1], m[2] === '1'), { pixelRatio: 2 });
  });
  map.addImage('veh-bus', busGlyph(), { pixelRatio: 2 });
  map.addImage('me-dot', meDot(), { pixelRatio: 2 });
  map.addImage('me-cone', meCone(), { pixelRatio: 2 });
  const sym = { 'icon-allow-overlap': true, 'icon-ignore-placement': true };
  map.addLayer({
    id: 'vehicles', type: 'symbol', source: 'vehicles',
    layout: {
      ...sym,
      'icon-image': ['concat', 'veh:', ['get', 'color'], ':', ['case', ['>=', ['get', 'brg'], 0], '1', '0']],
      'icon-rotate': ['max', ['get', 'brg'], 0],
      'icon-rotation-alignment': 'map',
    },
  });
  map.addLayer({ id: 'vehicles-glyph', type: 'symbol', source: 'vehicles', layout: { ...sym, 'icon-image': 'veh-bus' } });
  // Position : point bleu cerclé de blanc, halo de précision et cône d'orientation (comme les GPS).
  map.addLayer({
    id: 'me-accuracy', type: 'circle', source: 'me',
    paint: {
      'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, ['/', ['get', 'acc'], 150], 20, ['*', ['get', 'acc'], 6.8]],
      'circle-color': '#1a73e8', 'circle-opacity': 0.12, 'circle-stroke-color': '#1a73e8', 'circle-stroke-opacity': 0.35, 'circle-stroke-width': 1,
    },
  });
  map.addLayer({ id: 'me-pulse', type: 'circle', source: 'me', paint: { 'circle-radius': 14, 'circle-color': '#1a73e8', 'circle-opacity': 0.3 } });
  pulseMe(map);
  map.addLayer({
    id: 'me-cone', type: 'symbol', source: 'me', filter: ['>=', ['get', 'hdg'], 0],
    layout: { ...sym, 'icon-image': 'me-cone', 'icon-rotate': ['get', 'hdg'], 'icon-rotation-alignment': 'map', 'icon-anchor': 'bottom', 'icon-offset': [0, 6] },
  });
  map.addLayer({ id: 'me', type: 'symbol', source: 'me', layout: { ...sym, 'icon-image': 'me-dot' } });
  if (style.glyphs) {
    map.addLayer({
      id: 'stops-label', type: 'symbol', source: 'stops',
      filter: ['any', ['==', ['get', 'kind'], 'major'], ['>=', ['zoom'], 15]],
      minzoom: 11,
      layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true },
      paint: { 'text-color': '#0b1526', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
    }, 'line-casing');
    map.addLayer({
      id: 'line-stops-label', type: 'symbol', source: 'line-stops', minzoom: 12, filter: ['!=', ['get', 'closed'], true],
      layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0.9, 0], 'text-anchor': 'left', 'text-optional': true },
      paint: { 'text-color': '#0b1526', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
    });
    // arrêt non desservi : nom en rouge, visible dès le zoom de la ligne entière
    map.addLayer({
      id: 'line-stops-closed-label', type: 'symbol', source: 'line-stops', filter: ['==', ['get', 'closed'], true],
      layout: { 'text-field': ['concat', ['get', 'name'], ' (non desservi)'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0.9, 0], 'text-anchor': 'left' },
      paint: { 'text-color': '#b3261e', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
    });
  }
  map.on('click', 'stops', (e) => {
    const f = e.features?.[0];
    if (f) onMapStop(f.properties.net, f.properties.id);
  });
  map.on('click', 'temp-stops', (e) => {
    const f = e.features?.[0];
    if (f) toast(`Arrêt provisoire : ${f.properties.name}${f.properties.lines ? ` (${f.properties.lines})` : ''}`);
  });
  map.on('click', 'line-stops', (e) => {
    const f = e.features?.[0];
    if (f) go(`arret/${encodeURIComponent(f.properties.net)}/${encodeURIComponent(f.properties.id)}`);
  });
  for (const l of ['stops', 'line-stops']) {
    map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
  }
  updateMeMarker();
}

// ---------- Pictogrammes dessinés (pixelRatio 2) ----------
function canvas(w, hgt) {
  const c = document.createElement('canvas');
  c.width = w; c.height = hgt;
  return [c, c.getContext('2d')];
}
const imageOf = (c, ctx) => ({ width: c.width, height: c.height, data: new Uint8Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer) });

function vehicleImage(color, withArrow) {
  const S = 92; // 46 px à l'écran
  const [c, ctx] = canvas(S, S);
  const cx = S / 2;
  const R = 23; // rayon de la pastille (px image)
  // goutte : cercle prolongé d'une pointe vers le haut (le nord), tournée ensuite selon le cap
  const drop = (r, tip) => {
    ctx.beginPath();
    if (!withArrow) { ctx.arc(cx, cx, r, 0, 2 * Math.PI); return; }
    const a = Math.asin(Math.min(1, r / (cx - tip))); // tangentes depuis la pointe
    ctx.moveTo(cx, tip);
    ctx.arc(cx, cx, r, -Math.PI / 2 + (Math.PI / 2 - a), -Math.PI / 2 - (Math.PI / 2 - a) + 2 * Math.PI);
    ctx.closePath();
  };
  ctx.shadowColor = 'rgba(0,0,0,.45)';
  ctx.shadowBlur = 6;
  ctx.fillStyle = '#ffffff';
  drop(R + 5, 2);
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = color;
  drop(R, 9);
  ctx.fill();
  return imageOf(c, ctx);
}

function busGlyph() {
  const S = 92;
  const [c, ctx] = canvas(S, S);
  const rr = (x, y, w, hh, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, hh, r); };
  const o = S / 2;
  ctx.fillStyle = '#ffffff';
  rr(o - 13, o - 15, 26, 28, 5); ctx.fill();
  ctx.fillRect(o - 10, o + 12, 5, 5); ctx.fillRect(o + 5, o + 12, 5, 5);
  ctx.fillStyle = 'rgba(0,0,0,.55)';
  rr(o - 9, o - 10, 18, 10, 2); ctx.fill();
  ctx.beginPath(); ctx.arc(o - 6.5, o + 6, 2.2, 0, 7); ctx.arc(o + 6.5, o + 6, 2.2, 0, 7); ctx.fill();
  return imageOf(c, ctx);
}

function stopCross() {
  const S = 40; // 20 px
  const [c, ctx] = canvas(S, S);
  ctx.lineCap = 'round';
  for (const [w, col] of [[9, '#ffffff'], [5, '#d62d20']]) {
    ctx.strokeStyle = col; ctx.lineWidth = w;
    ctx.beginPath(); ctx.moveTo(9, 9); ctx.lineTo(S - 9, S - 9); ctx.moveTo(S - 9, 9); ctx.lineTo(9, S - 9); ctx.stroke();
  }
  return imageOf(c, ctx);
}

function stopTemp() {
  const S = 44; // 22 px
  const [c, ctx] = canvas(S, S);
  ctx.fillStyle = '#f5a524';
  ctx.beginPath(); ctx.arc(S / 2, S / 2, 14, 0, 7); ctx.fill();
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 3; ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.arc(S / 2, S / 2, 17, 0, 7); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 18px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('P', S / 2, S / 2 + 1);
  return imageOf(c, ctx);
}

function meDot() {
  const S = 64; // 32 px
  const [c, ctx] = canvas(S, S);
  ctx.shadowColor = 'rgba(0,0,0,.45)';
  ctx.shadowBlur = 7;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath(); ctx.arc(S / 2, S / 2, 22, 0, 7); ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = '#1a73e8';
  ctx.beginPath(); ctx.arc(S / 2, S / 2, 15, 0, 7); ctx.fill();
  return imageOf(c, ctx);
}

function meCone() {
  const W = 96; const H = 96; // cône de 48 px, sommet en bas (sur le point)
  const [c, ctx] = canvas(W, H);
  const g = ctx.createRadialGradient(W / 2, H, 4, W / 2, H, H);
  g.addColorStop(0, 'rgba(26,115,232,.55)');
  g.addColorStop(1, 'rgba(26,115,232,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(W / 2, H);
  ctx.arc(W / 2, H, H, -Math.PI / 2 - 0.55, -Math.PI / 2 + 0.55);
  ctx.closePath();
  ctx.fill();
  return imageOf(c, ctx);
}

// Onde qui s'élargit autour du point bleu : on reconnaît sa position au premier coup d'œil.
function pulseMe(map) {
  let last = 0;
  const frame = (t) => {
    requestAnimationFrame(frame);
    if (t - last < 50 || !getMapEl().isConnected || getMapEl().parentElement === $('map-park') || !app.position?.real) return;
    last = t;
    const k = (t % 2000) / 2000;
    map.setPaintProperty('me-pulse', 'circle-radius', 14 + 22 * k);
    map.setPaintProperty('me-pulse', 'circle-opacity', 0.35 * (1 - k));
  };
  requestAnimationFrame(frame);
}

// Orientation du téléphone (boussole) pour le cône de la position.
let compass = null;
let compassAt = 0;
function startCompass() {
  const onOrient = (e) => {
    let hdg = null;
    if (typeof e.webkitCompassHeading === 'number') hdg = e.webkitCompassHeading;
    else if (e.absolute && typeof e.alpha === 'number') hdg = (360 - e.alpha + (screen.orientation?.angle || 0)) % 360;
    if (hdg == null) return;
    const now = Date.now();
    if (now - compassAt < 250 && compass != null && Math.abs(((hdg - compass + 540) % 360) - 180) < 3) return;
    compass = hdg;
    compassAt = now;
    updateMeMarker();
  };
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient);
  else window.addEventListener('deviceorientation', onOrient);
}

function stopKind(net, stop) {
  const types = (stop.routes || []).map((r) => net.routesById.get(r)?.type ?? 3);
  if (types.some(isMajorType)) return 'major';
  if (types.some(isTramType)) return 'tram';
  return 'bus';
}

// Info trafic de chaque réseau chargé sur la carte : arrêts fermés et arrêts provisoires (relu toutes les 5 min).
const disruptions = new Map(); // net id -> { at, closed, temps }
let lineMapOn = false; // la carte montre une ligne ou un itinéraire : arrêts provisoires de la ligne seulement
function refreshDisruptions() {
  for (const net of nets.loaded.values()) {
    if (!hasAlertsSource(net)) continue;
    const cur = disruptions.get(net.id);
    if (cur && Date.now() - cur.at < 5 * 60 * 1000) continue;
    const entry = { at: Date.now(), closed: cur?.closed || null, temps: cur?.temps || [], net };
    disruptions.set(net.id, entry);
    loadAlerts(net).then((list) => {
      entry.closed = closedStops(list, net);
      entry.temps = list?.temporaryStops || [];
      if (entry.closed.size || entry.temps.length || cur?.closed?.size || cur?.temps?.length) {
        refreshStopsSource();
        if (!lineMapOn) app.map?.getSource('temp-stops')?.setData(tempStopsGeo(allTempStops()));
      }
    }).catch(() => {});
  }
}

const allTempStops = () => [...disruptions.values()].flatMap((e) => e.temps.map((t) => ({ ...t, net: e.net })));
function tempStopsGeo(list) {
  return {
    type: 'FeatureCollection',
    features: (list || []).map((t) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [t.lon, t.lat] },
      properties: { name: t.name || 'Arrêt provisoire', lines: (t.routes || []).map((r) => t.net?.routesById?.get(r)?.short_name || r).join(', ') },
    })),
  };
}

let stopsRefresh = null;
// Reconstruire la couche de tous les arrêts est coûteux (des dizaines de milliers de points) :
// pendant le chargement de tous les réseaux (recherche), on ne le fait pas tant que la carte est cachée,
// et on regroupe les arrivées de réseaux. La carte se met à jour quand elle réapparaît.
let stopsDirty = false;
function refreshStopsSource() {
  clearTimeout(stopsRefresh);
  stopsRefresh = setTimeout(() => {
    const src = app.map?.getSource('stops');
    if (!src) return;
    if (!getMapEl()?.isConnected || !getMapEl().offsetParent) { stopsDirty = true; return; }
    stopsDirty = false;
    refreshDisruptions();
    const features = [];
    for (const net of nets.loaded.values()) {
      for (const s of net.stops) {
        if (s.kind == null) s.kind = stopKind(net, s);
        const first = net.routesById.get(s.routes?.[0]);
        features.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
          properties: { id: s.id, net: net.id, key: `${net.id}:${s.id}`, name: s.name, kind: s.kind, color: first?.color || '#2ec4b6', closed: isStopClosed(disruptions.get(net.id)?.closed, s) },
        });
      }
    }
    src.setData({ type: 'FeatureCollection', features });
  }, allLoaded() ? 100 : 700);
}

function updateMeMarker() {
  const src = app.map?.getSource('me');
  if (!src) return;
  const p = app.position;
  src.setData({
    type: 'FeatureCollection',
    features: p?.real ? [{ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { acc: Math.min(p.accuracy || 30, 2000), hdg: p.heading ?? compass ?? -1 } }] : [],
  });
}

function loadInView() {
  const map = app.map;
  if (!map || map.getZoom() < 11) return;
  const b = map.getBounds();
  const metas = networksInBounds([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]).filter((m) => !nets.loaded.has(m.id));
  metas.slice(0, 8).forEach((m) => ensure(m.id).catch(() => {}));
}

// La carte est déplacée d'un écran à l'autre : on garde une référence à son élément, car
// getElementById ne la retrouve plus si son conteneur vient d'être retiré du document.
let mapEl = null;
const getMapEl = () => (mapEl ||= $('map'));

function showMapIn(container) {
  const el = getMapEl();
  container.append(el);
  app.map?.resize();
  if (stopsDirty) refreshStopsSource();
}

function hideStops(map) {
  for (const l of ['stops', 'stops-label', 'stop-selected', 'stops-closed']) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', 'none');
}

function parkMap() {
  cancelAnimationFrame(vehAnim);
  const el = getMapEl();
  if (el.parentElement !== $('map-park')) $('map-park').append(el);
  const map = app.map;
  if (map?.getSource('line')) {
    const empty = { type: 'FeatureCollection', features: [] };
    for (const s of ['line', 'line-stops', 'vehicles']) map.getSource(s).setData(empty);
    lineMapOn = false;
    map.getSource('temp-stops').setData(tempStopsGeo(allTempStops()));
    map.setFilter('stop-selected', ['==', ['get', 'key'], '']);
    for (const l of ['stops', 'stops-label', 'stop-selected', 'stops-closed']) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', 'visible');
  }
}

async function renderMap(query, alive) {
  const locBtn = actionBtn('locate', 'Ma position', async () => {
    const p = (await locate({ fromUser: true })) || (app.position?.real ? app.position : null);
    if (p) app.map?.easeTo({ center: [p.lon, p.lat], zoom: Math.max(app.map.getZoom(), 15) });
  });
  header({ title: 'Carte', compact: true, actions: [locBtn, actionBtn('search', 'Rechercher', () => go('horaires/arrets?focus=1'))] });
  const view = $('view');
  view.classList.add('with-map');
  const holder = h('div.map-holder');
  const card = h('div.map-card', { hidden: true });
  view.append(holder, card);
  showMapIn(holder);
  const map = await ensureMap();
  if (!alive()) return;
  map.resize();

  const target = query.get('arret');
  if (target) {
    const [n, s] = target.split(':');
    const net = await ensure(n).catch(() => null);
    const stop = net?.stopsById.get(s);
    if (stop) {
      map.jumpTo({ center: [stop.lon, stop.lat], zoom: 16 });
      onMapStop(n, s);
    }
  } else if (!app.mapCentered) {
    // Premier affichage : centré sur la position de l'utilisateur
    app.mapCentered = true;
    const p = app.position?.real ? app.position : await Promise.race([locate(), new Promise((r) => setTimeout(() => r(null), 6000))]);
    if (p && alive()) map.jumpTo({ center: [p.lon, p.lat], zoom: 15 });
  }
  const p = here();
  loadNear(p.lon, p.lat);
  loadInView();
}

function onMapStop(netId, stopId) {
  const place = placeFor(netId, stopId);
  const card = document.querySelector('.map-card');
  if (!place || !card) return go(`arret/${encodeURIComponent(netId)}/${encodeURIComponent(stopId)}`);
  app.map.setFilter('stop-selected', ['in', ['get', 'key'], ['literal', place.members.map((m) => `${m.net.id}:${m.stop.id}`)]]);
  const sub = placeSubtitle(place, 'div.row-sub');
  card.hidden = false;
  card.replaceChildren(
    h('div.map-card-head', h('div', h('div.row-title', place.name), sub),
      actionBtn('close', 'Fermer', () => { card.hidden = true; app.map.setFilter('stop-selected', ['==', ['get', 'key'], '']); })),
    badges(placeRoutes(place).map((x) => x.route), 10),
    h('div.actions-row', h('a.btn', { href: placeHref(place) }, icon('clock', { size: 18 }), 'Horaires'),
      h('a.btn.btn-ghost', { href: `#/itineraire?vers=${encodeURIComponent(`${netId}:${stopId}`)}` }, icon('route', { size: 18 }), 'Y aller')),
  );
}

async function drawLineMap(body, net, route, d, data, state, { refresh = false, disruption = null } = {}) {
  if (!refresh) {
    const holder = h('div.map-holder');
    body.replaceChildren(holder, h('p.map-foot.small', state.live ? 'Véhicules en direct' : data.tt ? 'Véhicules : positions estimées d\'après les horaires théoriques' : 'Tracé approximatif'));
    showMapIn(holder);
  } else {
    const foot = body.querySelector('.map-foot');
    if (foot) foot.textContent = state.live ? 'Véhicules en direct' : 'Véhicules : positions estimées d\'après les horaires théoriques';
  }
  const map = await ensureMap();
  const color = route.color || '#2ec4b6';
  // arrêts non desservis : barrés sur le plan et rappelés sous la carte
  const shut = d.stops.filter((s) => isStopClosed(disruption?.closed, s, route.id));
  map.getSource('line-stops').setData({
    type: 'FeatureCollection',
    features: d.stops.map((s, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lon, s.lat] }, properties: { id: s.id, net: net.id, name: s.name, color, end: i === 0 || i === d.stops.length - 1, closed: shut.includes(s) } })),
  });
  map.getSource('temp-stops').setData(tempStopsGeo(disruption?.temps));
  let note = body.querySelector('.map-closed');
  if (shut.length) {
    const content = [icon('close', { size: 16 }), h('span', h('strong', shut.length > 1 ? 'Arrêts non desservis : ' : 'Arrêt non desservi : '), shut.map((s) => s.name).join(', '))];
    if (note) note.replaceChildren(...content);
    else body.querySelector('.map-holder')?.after(h('div.map-closed', content));
  } else note?.remove();
  if (!refresh) {
    map.resize();
    map.getSource('line').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: d.coords }, properties: { color } });
    lineMapOn = true;
    hideStops(map);
    // On cadre la ligne une seule fois : les actualisations ne touchent pas au zoom de l'utilisateur.
    const lons = d.coords.map((c) => c[0]);
    const lats = d.coords.map((c) => c[1]);
    map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 40, duration: 0, maxZoom: 16 });
  }
  const targets = state.live
    ? state.vs.map(({ vehicle: v }) => ({ id: v.id, coord: [v.lon, v.lat], label: v.label || '', brg: v.bearing || null })) // direction choisie seulement
    : state.all.filter((v) => v.coord).map((v) => ({ id: v.id, coord: v.coord, label: '', brg: v.brg ?? null }));
  animateVehicles(map, targets, color, { jump: !refresh });
}

// Cap (degrés) du tronçon où se trouve un véhicule estimé.
function segmentBearing(d, v) {
  const i = v.next !== v.at ? v.at : Math.min(v.at, d.stops.length - 2);
  const a = d.stops[i];
  const b = d.stops[i + 1];
  return a && b ? bearing([a.lon, a.lat], [b.lon, b.lat]) : null;
}

function bearing([lon1, lat1], [lon2, lat2]) {
  const r = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

// Déplace les véhicules en douceur de leur ancienne position à la nouvelle (sans toucher à la vue).
const vehPos = new Map();
const vehBrg = new Map();
let vehAnim = null;
function animateVehicles(map, targets, color, { jump = false } = {}) {
  cancelAnimationFrame(vehAnim);
  const from = new Map(targets.map((t) => [t.id, (!jump && vehPos.get(t.id)) || t.coord]));
  // sans cap fourni par le flux : on le déduit du déplacement depuis la dernière position
  for (const t of targets) {
    const a = from.get(t.id);
    if (t.brg == null && a && distance(a[1], a[0], t.coord[1], t.coord[0]) > 8) t.brg = bearing(a, t.coord);
    if (t.brg == null) t.brg = vehBrg.get(t.id) ?? null;
    if (t.brg != null) vehBrg.set(t.id, t.brg);
  }
  const t0 = performance.now();
  const D = 1200;
  const frame = (t) => {
    const k = Math.min(1, (t - t0) / D);
    const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    const feats = targets.map((v) => {
      const a = from.get(v.id);
      const c = [a[0] + (v.coord[0] - a[0]) * e, a[1] + (v.coord[1] - a[1]) * e];
      vehPos.set(v.id, c);
      return { type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties: { color, label: v.label, brg: v.brg ?? -1 } };
    });
    map.getSource('vehicles')?.setData({ type: 'FeatureCollection', features: feats });
    if (k < 1) vehAnim = requestAnimationFrame(frame);
  };
  vehAnim = requestAnimationFrame(frame);
}

// ---------- Favoris ----------
async function renderFavorites(_query, alive) {
  header({ title: 'Mes favoris' });
  const view = $('view');
  const favs = await listFavorites();
  if (!alive()) return;
  const stops = favs.filter((f) => f.type !== 'line');
  const lines = favs.filter((f) => f.type === 'line');
  const removeBtn = (f, el) => h('button.icon-btn.fav-remove', {
    type: 'button', 'aria-label': `Retirer ${f.name} des favoris`, title: 'Retirer des favoris',
    onclick: async (e) => {
      e.preventDefault(); e.stopPropagation();
      await removeFavorite(f.key);
      el.remove();
      toast(`${f.name} retiré des favoris`);
    },
  }, icon('star', { filled: true, size: 20 }));

  // Arrêts : carte avec les prochains passages de chaque ligne (en direct quand c'est possible)
  const stopCards = h('div.fav-grid');
  const refreshers = [];
  for (const f of stops) {
    const body = h('div.fav-deps', spinner(''));
    const sub = h('div.row-sub', nets.byId.get(f.networkId)?.name || '');
    const card = h('section.fav-stop',
      h('div.fav-head',
        h('span.fav-ico', icon('pin', { size: 20 })),
        h('a.fav-title', { href: `#/arret/${encodeURIComponent(f.networkId)}/${encodeURIComponent(f.stopId)}` }, h('div.row-title', f.name), sub),
      ),
      body,
    );
    card.querySelector('.fav-head').append(removeBtn(f, card));
    stopCards.append(card);
    const fill = async () => {
      try {
        await ensure(f.networkId);
        const place = placeFor(f.networkId, f.stopId);
        if (!place) { body.replaceChildren(h('p.small.muted', 'Arrêt introuvable dans les données actuelles.')); return; }
        if (!sub.dataset.done) { sub.replaceWith(placeSubtitle(place, 'div.row-sub')); sub.dataset.done = '1'; }
        const groups = await placeDepartures(place);
        if (!alive()) return;
        body.replaceChildren(groups.length
          ? h('ul.fav-dep-list', groups.slice(0, 5).map((g) => h('li', h('a.fav-dep', { href: lineHref(g.net.id, g.routeId, `?arret=${encodeURIComponent(g.stop.id)}&dir=${encodeURIComponent(g.headsign)}`) },
            badge(g.route), h('span.headsign', '→ ', g.headsign), h('div.waits', waitCell(g.times[0]), waitCell(g.times[1]))))))
          : h('p.small.muted', 'Aucun départ dans les 4 prochaines heures.'),
          groups.length > 5 ? h('a.link.small', { href: `#/arret/${encodeURIComponent(f.networkId)}/${encodeURIComponent(f.stopId)}` }, `Voir les ${groups.length} directions →`) : null);
      } catch { body.replaceChildren(h('p.small.muted', 'Horaires indisponibles.')); }
    };
    refreshers.push(fill);
    fill();
  }
  const timer = setInterval(() => refreshers.forEach((fn) => fn()), 30_000);
  app.cleanup.push(() => clearInterval(timer));

  // Lignes : carte avec accès direct aux onglets et pastille Info trafic
  const lineCards = h('div.fav-grid');
  for (const f of lines) {
    const b = h('span.badge', f.name);
    const title = h('div.row-title', f.name);
    const alertBox = h('span.fav-alert');
    const card = h('section.fav-line',
      h('div.fav-head', b, h('a.fav-title', { href: lineHref(f.networkId, f.routeId) }, title, h('div.row-sub', nets.byId.get(f.networkId)?.name || ''))),
      h('div.fav-actions',
        h('a.fav-act', { href: lineHref(f.networkId, f.routeId) }, icon('clock', { size: 18 }), 'Horaires'),
        h('a.fav-act', { href: lineHref(f.networkId, f.routeId, '/plan') }, icon('map', { size: 18 }), 'Plan'),
        h('a.fav-act', { href: lineHref(f.networkId, f.routeId, '/info') }, icon('info', { size: 18 }), 'Info trafic', alertBox),
      ),
    );
    card.querySelector('.fav-head').append(removeBtn(f, card));
    lineCards.append(card);
    ensure(f.networkId).then(async (net) => {
      const r = net.routesById.get(f.routeId);
      if (!r) return;
      b.replaceWith(badge(r, { big: true }));
      title.textContent = r.long_name || `Ligne ${r.short_name}`;
      const all = await loadAlerts(net).catch(() => null);
      const n = alertsForRoute(all, r).filter((a) => a.current).length;
      if (n) { alertBox.textContent = String(n); alertBox.classList.add('on'); }
    }).catch(() => {});
  }

  const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  file.addEventListener('change', async () => {
    try {
      const n = await importFavorites(await file.files[0].text());
      toast(`${n} favori(s) importé(s)`);
      router();
    } catch (e) { toast(`Import impossible : ${e.message}`); }
  });
  const empty = (ic, title, text, href, cta) => h('div.fav-empty', h('span.fav-empty-ico', icon(ic, { size: 28 })), h('div', h('strong', title), h('p.small.muted', text), h('a.link', { href }, cta)));
  view.append(
    h('div.section-head.pad-x', h('h2', 'Arrêts'), h('span.count', String(stops.length))),
    stops.length ? stopCards : empty('pin', 'Aucun arrêt favori', 'Touchez l\'étoile en haut d\'une fiche arrêt : ses prochains passages s\'afficheront ici.', '#/horaires/arrets', 'Chercher un arrêt →'),
    h('div.section-head.pad-x', h('h2', 'Lignes'), h('span.count', String(lines.length))),
    lines.length ? lineCards : empty('bus', 'Aucune ligne favorite', 'Touchez l\'étoile d\'une fiche ligne pour y accéder en un geste.', '#/horaires/lignes', 'Voir les lignes →'),
    h('section.fav-backup',
      h('h3', 'Sauvegarde'),
      h('p.small.muted', 'Vos favoris restent sur ce téléphone. Exportez-les pour les garder ou les copier sur un autre appareil.'),
      h('div.actions-row',
        h('button.btn.btn-ghost', { type: 'button', onclick: async () => {
          const blob = new Blob([await exportFavorites()], { type: 'application/json' });
          h('a', { href: URL.createObjectURL(blob), download: 'westgo-favoris.json' }).click();
        } }, icon('download', { size: 18 }), 'Exporter'),
        h('button.btn.btn-ghost', { type: 'button', onclick: () => file.click() }, icon('upload', { size: 18 }), 'Importer'),
        file)),
  );
}

// ---------- Itinéraire (module fourni séparément) ----------
async function renderItinerary(query, alive) {
  header({ title: 'Itinéraire' });
  const view = $('view');
  view.classList.add('itin');
  const container = h('div.itin-host');
  view.append(container);
  let mod = null;
  try {
    mod = await import('./itinerary.js');
  } catch {
    container.append(h('div.empty-state', icon('route', { size: 48 }), h('h2', 'Bientôt disponible'), h('p', 'Le calcul d\'itinéraire arrive dans une prochaine version.')));
    return;
  }
  if (!alive()) return;
  const ref = async (v) => {
    if (!v) return null;
    const [n, s] = v.split(':');
    const net = await ensure(n).catch(() => null);
    const stop = net?.stopsById.get(s);
    return stop ? { net: nets.byId.get(n), stop } : null;
  };
  const p = app.position?.real ? { lat: app.position.lat, lon: app.position.lon } : null;
  if (p) loadNear(p.lon, p.lat);
  loadAll();
  const ctx = {
    nets: { searchStops, index: nets.index, ensure, loaded: nets.loaded, byId: nets.byId, loadAll },
    get map() { return app.map; },
    ensureMap,
    showMap: async () => {
      // affiche la carte au-dessus de l'itinéraire (le module y a dessiné ses couches itin-*)
      const holder = h('div.map-holder.itin-map');
      container.prepend(holder);
      showMapIn(holder);
      await ensureMap();
      app.map.resize();
      hideStops(app.map);
      return app.map;
    },
    position: p,
    close: () => (history.length > 1 ? history.back() : go('')),
    openStop: (net, stop) => go(`arret/${encodeURIComponent(net.id)}/${encodeURIComponent(stop.id)}`),
    from: await ref(query.get('depuis')),
    to: await ref(query.get('vers')),
    // lieu quelconque (ex. « Y aller » d'une station-service) : vers-pos=lat,lon & vers-nom=…
    toPlace: (() => {
      const [lat, lon] = (query.get('vers-pos') || '').split(',').map(Number);
      return Number.isFinite(lat) && Number.isFinite(lon) ? { kind: 'place', icon: '⛽', label: query.get('vers-nom') || 'Destination', lat, lon } : null;
    })(),
    travel: query.get('mode') || null,
  };
  await ensureMap().catch(() => {});
  if (!alive()) return;
  if (app.map) hideStops(app.map); // sur l'itinéraire, seuls ses arrêts apparaissent
  const result = await mod.openItinerary(container, ctx);
  app.cleanup.push(() => {
    if (typeof result === 'function') result();
    else (result?.close || result?.destroy)?.call(result);
    const map = app.map;
    if (map) {
      for (const l of map.getStyle().layers.filter((x) => x.id.startsWith('itin-'))) map.removeLayer(l.id);
      for (const s of Object.keys(map.getStyle().sources).filter((x) => x.startsWith('itin-'))) map.removeSource(s);
    }
  });
}

// ---------- Réseaux et À propos ----------
const REGIONS = { bretagne: 'Bretagne', normandie: 'Normandie', 'pays-de-la-loire': 'Pays de la Loire', national: 'National' };
const hasRealtime = (n) => !!(n.realtime?.vehicles || n.realtime?.trip_updates);
const hasTraffic = (n) => !!(n.realtime?.alerts_json || n.realtime?.alerts || n.files?.alerts);

// Logo officiel du réseau (docs/img/networks/, voir js/logos.js), sinon pastille aux initiales.
function netAvatar(n, small = false) {
  const letters = (n.name || '?').replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean);
  const txt = (letters.length > 1 ? letters[0][0] + letters[1][0] : (letters[0] || '?').slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const ch of n.id) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  const cls = small ? 'span.net-avatar.net-avatar-sm' : 'span.net-avatar';
  const initials = () => h(cls, { style: { background: `hsl(${hash} 55% 38%)` } }, txt);
  const logo = networkLogo(n.id);
  if (!logo) return initials();
  const img = h('img', { src: logo.src, alt: '', loading: 'lazy', decoding: 'async' });
  const el = h(`${cls}.net-logo`, { title: n.name, style: logo.bg ? { background: logo.bg } : null }, img);
  img.addEventListener('error', () => el.replaceWith(initials()), { once: true });
  return el;
}

function netRow(n) {
  const tags = [
    hasRealtime(n) ? h('span.net-tag.live', 'Temps réel') : null,
    hasTraffic(n) ? h('span.net-tag', 'Info trafic') : null,
  ];
  return h('li', h('a.row.net-row', { href: `#/reseau/${encodeURIComponent(n.id)}` },
    netAvatar(n),
    h('div.row-main',
      h('div.row-title', n.name),
      h('div.row-sub', [n.city, n.counts ? `${n.counts.routes} lignes · ${n.counts.stops} arrêts` : null].filter(Boolean).join(' · ')),
      h('div.net-tags', tags)),
    icon('chevron', { cls: 'chev' })));
}

function renderNetworks(_query, alive) {
  header({ title: 'Réseaux' });
  const view = $('view');
  const all = nets.index.networks;
  const q = h('input.search-input', { type: 'search', placeholder: 'Rechercher un réseau ou une ville', 'aria-label': 'Rechercher un réseau' });
  const near = h('div');
  const body = h('div');
  const nLive = all.filter(hasRealtime).length;
  view.append(
    h('div.net-hero',
      h('p', h('strong', `${all.length} réseaux`), ' réunis dans WestGo : pas besoin d\'en choisir un, l\'app passe de l\'un à l\'autre toute seule.'),
      h('div.net-stats',
        h('div', h('strong', String(all.length)), h('span', 'réseaux')),
        h('div', h('strong', String(all.reduce((t, n) => t + (n.counts?.routes || 0), 0))), h('span', 'lignes')),
        h('div', h('strong', String(nLive)), h('span', 'en temps réel')))),
    h('div.search-bar.pad-x', icon('search', { size: 20 }), q),
    near, body);

  const p = app.position?.real ? app.position : null;
  if (p) {
    const here = networksAt(p.lon, p.lat, 0.02);
    if (here.length) near.append(h('h2.list-title', 'Autour de vous'), h('ul.list', here.map(netRow)));
  }
  const draw = () => {
    const term = normalize(q.value.trim());
    const list = term ? all.filter((n) => normalize(`${n.name} ${n.city || ''} ${n.id}`).includes(term)) : all;
    near.hidden = !!term;
    const byRegion = new Map();
    for (const n of list) {
      const r = REGIONS[n.region] || 'Autres';
      if (!byRegion.has(r)) byRegion.set(r, []);
      byRegion.get(r).push(n);
    }
    body.replaceChildren(...(list.length ? [...byRegion].map(([r, l]) => h('details.netsec', { open: true },
      h('summary', h('span.netsec-name', r), h('span.count', String(l.length))),
      h('ul.list', l.sort((a, b) => a.name.localeCompare(b.name, 'fr')).map(netRow)))) : [h('p.empty', 'Aucun réseau ne correspond.')]));
  };
  q.addEventListener('input', draw);
  draw();
}

function renderAbout() {
  header({ title: 'À propos' });
  const gen = nets.index?.generated_at ? new Date(nets.index.generated_at).toLocaleString('fr-FR') : 'inconnue';
  $('view').append(h('div.prose',
    h('p', h('strong', `WestGo ${VERSION}`), ' : horaires, lignes et itinéraires des transports du Grand Ouest (Bretagne, Normandie, Pays de la Loire), réunis dans une seule application.'),
    h('p', 'Gratuit, sans compte ni publicité. Vos favoris restent sur votre appareil. L\'application fonctionne hors-ligne avec les horaires théoriques déjà consultés.'),
    h('p', `Données : GTFS publiés par les réseaux et transport.data.gouv.fr (Licence Ouverte / ODbL), mises à jour chaque nuit. Dernière mise à jour : ${gen}.`),
    h('p', 'Carte : © OpenStreetMap contributors, OpenFreeMap, MapLibre.'),
    h('p.small.muted', 'Les horaires affichés sont théoriques. Les positions des véhicules sont estimées à partir de ces horaires.'),
    h('p', 'Développé par ', h('a', { href: 'https://github.com/Spacer3154', target: '_blank', rel: 'noopener' }, 'Spacer3154'),
      ' · ', h('a', { href: 'https://github.com/Spacer3154/WestGo', target: '_blank', rel: 'noopener' }, 'code source sur GitHub'), '.'),
    h('p.small.muted', 'Statut Discord, guidage vocal et recherches récentes : voir ', h('a', { href: '#/parametres' }, 'Paramètres'), '.'),
  ));
}

// ---------- Ma voiture ----------
async function renderMyCarPage() {
  header({ title: 'Ma voiture', back: true });
  const { renderMyCar } = await import('./mycar.js');
  const p = app.position ? { lat: app.position.lat, lon: app.position.lon } : null;
  await renderMyCar($('view'), { h, toast, position: p });
}

// ---------- Stations-service ----------
async function renderStations(query, alive) {
  const locBtn = actionBtn('locate', 'Ma position', async () => {
    const p = (await locate({ fromUser: true })) || (app.position?.real ? app.position : null);
    if (p) app.map?.easeTo({ center: [p.lon, p.lat], zoom: Math.max(app.map.getZoom(), 13) });
  });
  header({ title: 'Stations-service', compact: true, actions: [locBtn] });
  const view = $('view');
  view.classList.add('with-map');
  const holder = h('div.map-holder');
  view.append(holder);
  showMapIn(holder);
  const [map, { renderStationsPage }] = await Promise.all([ensureMap(), import('./stationspage.js')]);
  if (!alive()) return;
  map.resize();
  hideStops(map);
  await renderStationsPage({
    view, h, map, holder, alive, go,
    position: app.position?.real ? { lat: app.position.lat, lon: app.position.lon } : null,
    onCleanup: (fn) => app.cleanup.push(fn),
  });
}

// ---------- Paramètres ----------
async function renderSettings() {
  header({ title: 'Paramètres' });
  const view = $('view');

  // Statut Discord (APK Android avec le plugin seulement).
  const discord = h('div.prose', h('h2', 'Statut Discord'));
  if (presenceSupported()) {
    const radios = PRESENCE_LEVELS.map(([key, label, desc]) => {
      const input = h('input', { type: 'radio', name: 'discord-level', value: key });
      input.addEventListener('change', () => { if (input.checked) setPresenceLevel(key); });
      return [input, h('label.presence-level', input, h('span', h('strong', label), h('span.small.muted', desc)))];
    });
    getPresenceLevel().then((lvl) => radios.forEach(([input]) => { input.checked = input.value === lvl; }));
    discord.append(
      h('p', 'Ce que WestGo affiche de votre activité (page consultée, trajet en guidage) dans votre statut Discord :'),
      h('div.presence-levels', { role: 'radiogroup', 'aria-label': 'Niveau de détail du statut Discord' }, radios.map(([, l]) => l)),
      h('p.small.muted', 'Passe par l\'application Discord installée sur ce téléphone. Aucun identifiant n\'est demandé.'),
    );
  } else {
    discord.append(h('p.small.muted', 'Disponible dans l\'application Android, avec l\'application Discord installée sur le téléphone.'));
  }

  // Guidage vocal : même réglage que le bouton haut-parleur du guidage.
  const voice = h('input', { type: 'checkbox' });
  getSetting('guide-voice').then((v) => { voice.checked = v !== false; }).catch(() => { voice.checked = true; });
  voice.addEventListener('change', () => setSetting('guide-voice', voice.checked).catch(() => {}));
  const guide = h('div.prose',
    h('h2', 'Guidage'),
    h('label.setting-row', voice, ' Annonces vocales pendant le guidage'),
    h('p.small.muted', 'Modifiable aussi pendant un guidage avec le bouton haut-parleur.'),
  );

  // Alertes vigilance météo.
  const vigil = h('input', { type: 'checkbox' });
  isNotifyEnabled().then((on) => { vigil.checked = on; });
  vigil.addEventListener('change', () => setNotifyEnabled(vigil.checked).then(() => checkVigilance()));
  const weather = h('div.prose',
    h('h2', 'Vigilance météo'),
    notifySupported()
      ? h('label.setting-row', vigil, ' Me prévenir quand la vigilance monte (jaune, orange, rouge)')
      : h('p.small.muted', 'Les notifications ne sont pas disponibles sur cet appareil.'),
    h('p.small.muted', 'Vigilances Météo-France du département où vous vous trouvez, affichées sur l\'accueil. '
      + 'Dans l\'application Android, la vérification continue même app fermée (toutes les 30 minutes environ).'),
  );

  // Voiture : zones de contrôle radar et trafic routier.
  const roadLayers = h('input', { type: 'checkbox' });
  getSetting('road-layers').then((v) => { roadLayers.checked = v !== false; }).catch(() => { roadLayers.checked = true; });
  roadLayers.addEventListener('change', () => setSetting('road-layers', roadLayers.checked)
    .then(() => toast('Pris en compte au prochain lancement de l\'app')).catch(() => {}));
  const radarAlerts = h('input', { type: 'checkbox' });
  getSetting('radar-alerts').then((v) => { radarAlerts.checked = v !== false; }).catch(() => { radarAlerts.checked = true; });
  radarAlerts.addEventListener('change', () => setSetting('radar-alerts', radarAlerts.checked).catch(() => {}));
  const road = h('div.prose',
    h('h2', 'Radars et trafic routier'),
    h('label.setting-row', radarAlerts, ' Signaler les zones de contrôle pendant le guidage en voiture'),
    h('label.setting-row', roadLayers, ' Afficher les zones de contrôle et le trafic routier sur la carte'),
    h('p.small.muted', 'Comme le prévoit la loi, WestGo ne montre jamais l\'emplacement d\'un radar : il signale des zones de '
      + 'contrôle (le radar est quelque part dans la zone), des carrefours et passages à niveau contrôlés (250 m avant), '
      + 'les tronçons (700 m avant l\'entrée jusqu\'à 700 m après la sortie), les zones sécurisées à radars déplaçables '
      + 'et les chantiers. Sources : Sécurité routière, data.gouv.fr, OpenStreetMap, Bison Futé (routes nationales).'),
  );

  // Recherches récentes de l'itinéraire.
  const clearBtn = h('button.btn', { type: 'button' }, 'Effacer les recherches récentes');
  const syncRecent = async () => {
    const recent = (await getSetting('itinerary-recent').catch(() => null)) || [];
    clearBtn.disabled = !recent.length;
  };
  clearBtn.addEventListener('click', async () => {
    await setSetting('itinerary-recent', []).catch(() => {});
    toast('Recherches récentes effacées');
    syncRecent();
  });
  syncRecent();
  const data = h('div.prose',
    h('h2', 'Données sur cet appareil'),
    h('p', 'Les lieux recherchés dans l\'itinéraire sont gardés sur ce téléphone pour être proposés à nouveau.'),
    clearBtn,
  );

  view.append(discord, guide, road, weather, data);
}

// ---------- Hors-ligne, retour Android ----------
function setupOnlineStatus() {
  const update = () => { $('offline-banner').hidden = navigator.onLine; };
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    // Une nouvelle version du service worker prend la main : on recharge une fois pour afficher le nouveau code.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js').then((r) => r.update()).catch((e) => console.warn('[WestGo] SW non enregistré', e));
  }
}

function setupBackButton() {
  const cap = globalThis.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  const App = cap.Plugins?.App || cap.registerPlugin?.('App');
  if (!App?.addListener) return;
  App.addListener('backButton', () => {
    if (closeDrawer()) return;
    if (parseHash().path === '') App.exitApp();
    else history.back();
  });
}

// Pastille orange sur le badge des lignes perturbées, partout dans l'app (relue toutes les 5 min).
function markDisruptedLines(net) {
  if (!hasAlertsSource(net)) return;
  loadAlerts(net).then((list) => {
    const hit = new Set((list || []).filter((a) => a.current).flatMap((a) => a.routes));
    setDisruptedRoutes(net.routes, hit);
  }).catch(() => {});
}
function setupLineAlertBadges() {
  onNetworkLoaded(markDisruptedLines);
  setInterval(() => { if (!document.hidden) nets.loaded.forEach(markDisruptedLines); }, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) nets.loaded.forEach(markDisruptedLines); });
}

// ---------- Démarrage ----------
async function main() {
  setupLineAlertBadges();
  setupOnlineStatus();
  registerServiceWorker();
  setupDrawer();
  setupBackButton();
  $('info-banner').addEventListener('click', () => { $('info-banner').hidden = true; });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer());

  const saved = await Promise.race([getSetting('position').catch(() => null), new Promise((r) => setTimeout(r, 3000, null))]);
  if (saved?.lat) app.position = { lat: saved.lat, lon: saved.lon, real: false };

  await initNetworks();
  if (!app.position) {
    const first = nets.byId.get('star') || nets.index.networks[0];
    app.position = first?.center ? { lat: first.center[1], lon: first.center[0], real: false } : null;
  }
  if (nets.index.sample) toast('Données d\'exemple (approximatives)');

  window.addEventListener('hashchange', router);
  await router();
  globalThis.__westgoBooted?.();
  locate().then((p) => p && watchPosition());
  // Vigilance météo : vérifiée au démarrage (même hors accueil), puis toutes les 15 min app ouverte.
  checkVigilance();
  setInterval(() => { if (!document.hidden) checkVigilance(); }, 15 * 60 * 1000);
  startCompass();
  checkForUpdate().catch(() => {});
}

main().catch((e) => {
  console.error(e);
  globalThis.__westgoBooted?.();
  $('view').replaceChildren(h('p.empty', 'Impossible de charger les données. Réessayez avec une connexion.'));
});
