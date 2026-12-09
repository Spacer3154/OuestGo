import { loadNetworks, loadNetwork, loadCalendar, loadDepartures, stopsToGeoJSON, normalize } from './data.js';
import { listFavorites, getFavorite, addFavorite, removeFavorite, favoriteKey, getSetting, setSetting } from './db.js';
import { nextDepartures } from './schedule.js';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
// Style de secours si la carte n'a jamais été mise en cache et qu'on est hors-ligne :
// fond uni, les arrêts restent affichés et cliquables.
const FALLBACK_STYLE = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#dfe6ee' } }],
};

const $ = (id) => document.getElementById(id);
const state = { network: null, calendar: null, stop: null, refreshTimer: null };

// ---------- Utilitaires UI ----------
function badge(route) {
  const el = document.createElement('span');
  el.className = 'badge';
  el.textContent = route?.short_name || '?';
  el.style.background = route?.color || '#5b6b80';
  el.style.color = route?.text_color || '#fff';
  if (route?.long_name) el.title = route.long_name;
  return el;
}

function li(...children) {
  const el = document.createElement('li');
  el.append(...children);
  return el;
}

function span(cls, text) {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = text;
  return el;
}

// ---------- Carte ----------
async function loadStyle() {
  try {
    const res = await fetch(STYLE_URL);
    if (!res.ok) throw new Error(res.status);
    return await res.json();
  } catch {
    return FALLBACK_STYLE;
  }
}

function addStopLayers(map, network, style) {
  map.addSource('stops', { type: 'geojson', data: stopsToGeoJSON(network) });
  // Halo autour de l'arrêt sélectionné (sous les points).
  map.addLayer({
    id: 'stop-selected',
    type: 'circle',
    source: 'stops',
    filter: ['==', ['get', 'id'], ''],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 10, 16, 18],
      'circle-color': '#f5a524',
      'circle-opacity': 0.45,
    },
  });
  map.addLayer({
    id: 'stops',
    type: 'circle',
    source: 'stops',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 4, 16, 9],
      'circle-color': ['get', 'color'],
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 2,
    },
  });
  // Les étiquettes demandent des polices (glyphs) : seulement avec le style complet.
  if (style.glyphs) {
    map.addLayer({
      id: 'stops-label',
      type: 'symbol',
      source: 'stops',
      minzoom: 13,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 12,
        'text-offset': [0, 1.2],
        'text-anchor': 'top',
        'text-optional': true,
      },
      paint: { 'text-color': '#0b1526', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
    });
  }
  map.on('click', 'stops', (e) => {
    const id = e.features?.[0]?.properties?.id;
    const stop = network.stops.find((s) => s.id === id);
    if (stop) openStop(stop);
  });
  map.on('mouseenter', 'stops', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'stops', () => { map.getCanvas().style.cursor = ''; });
}

// ---------- Fiche arrêt ----------
async function openStop(stop, { fly = false } = {}) {
  const net = state.network;
  state.stop = stop;
  $('stop-name').textContent = stop.name;
  $('stop-routes').replaceChildren(...(stop.routes || []).map((id) => badge(net.routesById.get(id))));
  $('sheet').hidden = false;
  setSelected(stop.id);
  if (fly) {
    // Décale le centre pour que l'arrêt ne soit pas caché par la fiche (mobile).
    // La fiche occupe au plus 55 % de la hauteur : on remonte l'arrêt d'environ un quart d'écran.
    const dy = window.innerWidth < 720 ? -window.innerHeight * 0.25 : 0;
    map.easeTo({ center: [stop.lon, stop.lat], zoom: Math.max(map.getZoom(), 15), offset: [0, dy] });
  }

  const fav = await getFavorite(favoriteKey(net.id, stop.id));
  setFavButton(!!fav);
  renderDepartures();
  clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(renderDepartures, 30_000);
}

function setSelected(id) {
  if (map?.getLayer('stop-selected')) map.setFilter('stop-selected', ['==', ['get', 'id'], id || '']);
}

function closeSheet() {
  $('sheet').hidden = true;
  setSelected(null);
  state.stop = null;
  clearInterval(state.refreshTimer);
}

function setFavButton(on) {
  const b = $('stop-fav');
  b.textContent = on ? '★' : '☆';
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', on ? 'Retirer des favoris' : 'Ajouter aux favoris');
}

async function renderDepartures() {
  const { network: net, stop } = state;
  const list = $('departures');
  if (!stop) return;
  let deps = null;
  try {
    deps = await loadDepartures(net, stop.id);
  } catch {
    // pas de fichier pour cet arrêt, ou hors-ligne sans cache
  }
  if (state.stop !== stop) return; // l'utilisateur a changé d'arrêt entre-temps
  const next = nextDepartures(state.calendar, deps);
  if (!next.length) {
    list.replaceChildren(li(span('muted', deps ? 'Aucun départ prévu prochainement.' : 'Horaires indisponibles pour cet arrêt.')));
    return;
  }
  list.replaceChildren(
    ...next.map((d) =>
      li(
        badge(net.routesById.get(d.routeId)),
        span('headsign', d.headsign),
        span('time', d.time),
        span('wait', d.waitMin <= 0 ? 'à quai' : d.waitMin < 60 ? `${d.waitMin} min` : ''),
      ),
    ),
  );
}

// ---------- Favoris ----------
async function toggleFavorite() {
  const { network: net, stop } = state;
  if (!stop) return;
  const key = favoriteKey(net.id, stop.id);
  if (await getFavorite(key)) {
    await removeFavorite(key);
    setFavButton(false);
  } else {
    await addFavorite({ networkId: net.id, stop });
    setFavButton(true);
  }
  renderFavorites();
}

async function renderFavorites() {
  const favs = await listFavorites();
  $('fav-empty').hidden = favs.length > 0;
  $('fav-list').replaceChildren(
    ...favs.map((f) => {
      const stop = state.network?.id === f.networkId && state.network.stops.find((s) => s.id === f.stopId);
      const item = li(span('name', f.name), ...(stop ? (stop.routes || []).map((id) => badge(state.network.routesById.get(id))) : []));
      item.tabIndex = 0;
      const go = () => {
        $('favorites').hidden = true;
        $('fav-toggle').setAttribute('aria-expanded', 'false');
        if (stop) openStop(stop, { fly: true });
        else if (f.networkId && f.networkId !== state.network?.id) switchNetwork(f.networkId);
        else map.easeTo({ center: [f.lon, f.lat], zoom: 15 });
      };
      item.addEventListener('click', go);
      item.addEventListener('keydown', (e) => e.key === 'Enter' && go());
      return item;
    }),
  );
}

// ---------- Réseaux ----------
async function switchNetwork(id) {
  await setSetting('network', id);
  location.reload();
}

function setupNetworkPicker(index, current) {
  const select = $('network');
  const nets = [...index.networks].sort((a, b) => (a.city || a.name).localeCompare(b.city || b.name, 'fr'));
  if (nets.length < 2) return;
  select.replaceChildren(
    ...nets.map((n) => {
      const o = document.createElement('option');
      o.value = n.id;
      o.textContent = n.city && n.city !== n.name ? `${n.name} (${n.city})` : n.name;
      o.selected = n.id === current.id;
      return o;
    }),
  );
  select.hidden = false;
  select.addEventListener('change', () => switchNetwork(select.value));
}

// ---------- Recherche ----------
function setupSearch() {
  const input = $('search');
  const results = $('search-results');
  let matches = [];
  let active = -1;

  const pick = (stop) => {
    results.hidden = true;
    input.value = '';
    input.blur();
    openStop(stop, { fly: true });
  };

  const highlight = () => {
    [...results.children].forEach((el, i) => el.setAttribute('aria-selected', String(i === active)));
  };

  input.addEventListener('input', () => {
    const q = normalize(input.value.trim());
    if (!q || !state.network) { results.hidden = true; return; }
    // Classement : nom exact, puis début de nom, puis nom le plus court.
    const rank = (n) => (n === q ? 0 : n.startsWith(q) ? 1 : 2);
    matches = state.network.stops
      .map((s) => ({ s, n: normalize(s.name) }))
      .filter(({ n }) => n.includes(q))
      .sort((a, b) => rank(a.n) - rank(b.n) || a.n.length - b.n.length)
      .slice(0, 12)
      .map(({ s }) => s);
    active = -1;
    results.replaceChildren(
      ...matches.map((s) => {
        const item = li(span('name', s.name), ...(s.routes || []).map((id) => badge(state.network.routesById.get(id))));
        item.setAttribute('role', 'option');
        item.addEventListener('mousedown', (e) => { e.preventDefault(); pick(s); });
        return item;
      }),
    );
    if (!matches.length) results.replaceChildren(li(span('muted', 'Aucun arrêt trouvé')));
    results.hidden = false;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { active = Math.min(active + 1, matches.length - 1); highlight(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); highlight(); e.preventDefault(); }
    else if (e.key === 'Enter' && matches.length) pick(matches[Math.max(active, 0)]);
    else if (e.key === 'Escape') results.hidden = true;
  });
  input.addEventListener('blur', () => setTimeout(() => { results.hidden = true; }, 100));
}

// ---------- Hors-ligne ----------
function setupOnlineStatus() {
  const update = () => { $('offline-banner').hidden = navigator.onLine; };
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('[OuestGo] SW non enregistré', e));
  }
}

// ---------- Démarrage ----------
let map;

async function main() {
  setupOnlineStatus();
  registerServiceWorker();
  setupSearch();

  $('fav-toggle').addEventListener('click', () => {
    const panel = $('favorites');
    panel.hidden = !panel.hidden;
    $('fav-toggle').setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) renderFavorites();
  });
  $('stop-fav').addEventListener('click', toggleFavorite);
  document.querySelectorAll('[data-close]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.dataset.close === 'sheet') closeSheet();
      else $(b.dataset.close).hidden = true;
    }),
  );
  document.addEventListener('keydown', (e) => e.key === 'Escape' && closeSheet());

  const [index, style] = await Promise.all([loadNetworks(), loadStyle()]);
  const wanted = (await getSetting('network')) || 'bibus';
  const meta = index.networks.find((n) => n.id === wanted) || index.networks[0];
  state.network = await loadNetwork(meta);
  state.calendar = await loadCalendar(meta).catch(() => null);
  await setSetting('network', meta.id);
  setupNetworkPicker(index, meta);

  if (index.sample) {
    const b = $('sample-banner');
    b.textContent = 'Données d\'exemple (approximatives) ✕';
    b.hidden = false;
    b.addEventListener('click', () => { b.hidden = true; }, { once: true });
  }

  map = new maplibregl.Map({
    container: 'map',
    style,
    center: meta.center,
    zoom: 13,
    maxBounds: [[-6.5, 46.0], [0.5, 50.2]], // Grand Ouest + îles Anglo-Normandes
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'bottom-right');
  map.addControl(
    new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }),
    'bottom-right',
  );
  map.on('load', () => addStopLayers(map, state.network, style));
  window.ouestgo = { map, state }; // pratique pour déboguer depuis la console
}

main().catch((e) => {
  console.error(e);
  const b = $('sample-banner');
  b.textContent = 'Impossible de charger les données. Réessayez avec une connexion.';
  b.hidden = false;
});
