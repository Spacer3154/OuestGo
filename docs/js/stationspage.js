// Écran « Stations-service » (#/stations) : carte des stations autour de la carte affichée, prix du
// carburant choisi en étiquette, liste triée par prix, fiche de la station (tous les prix, fraîcheur,
// services) et bouton « Y aller » (itinéraire voiture).

import { stationsNear, FUEL_LABEL, freshness, priceLabel, SOURCE_URL } from './stations.js';
import { getCar } from './car.js';
import { getSetting, setSetting } from './db.js';
import { whenStyleReady } from './guidance.js';

const FUEL_KEY = 'stations-fuel';
const LAYERS = ['stations-dot', 'stations-price', 'stations-sel'];

export async function renderStationsPage({ view, h, map, holder, position, alive, onCleanup, go }) {
  const car = await getCar().catch(() => null);
  const fromCar = car && car.powertrain !== 'elec' ? (car.powertrain === 'bicarbu' && car.useFuel2 ? car.fuel2 : car.fuel) : null;
  let fuel = (await getSetting(FUEL_KEY).catch(() => null)) || fromCar || 'gazole';
  let stations = [];
  let selected = null;
  let center = position || { lat: map.getCenter().lat, lon: map.getCenter().lng };

  const chips = h('div.st-fuels', { role: 'radiogroup', 'aria-label': 'Carburant' });
  const status = h('p.small.muted.st-status');
  const list = h('ul.list.st-list');
  const card = h('div.st-card', { hidden: true });
  const panel = h('div.st-panel', chips, card, status, list,
    h('p.small.muted.st-src', 'Prix officiels : ', h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener' }, 'prix-carburants.gouv.fr'), ', mis à jour par les stations.'));
  view.append(panel);

  const drawChips = () => chips.replaceChildren(...Object.entries(FUEL_LABEL).map(([k, l]) => h('button', {
    class: `itin-chip${k === fuel ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(k === fuel),
    onclick: () => { fuel = k; setSetting(FUEL_KEY, k).catch(() => {}); drawChips(); draw(); },
  }, l)));
  drawChips();

  const geo = () => ({ type: 'FeatureCollection', features: stations.filter((s) => s.prices[fuel]).map((s) => ({
    type: 'Feature', properties: { id: s.id, price: s.prices[fuel].toFixed(3).replace('.', ','), cheap: s.cheap ? 1 : 0, sel: s === selected ? 1 : 0 },
    geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
  })) });

  function setupLayers() {
    if (!map.getSource('stations')) map.addSource('stations', { type: 'geojson', data: geo() });
    if (!map.getLayer('stations-dot')) {
      map.addLayer({ id: 'stations-dot', type: 'circle', source: 'stations',
        paint: { 'circle-radius': 7, 'circle-color': ['case', ['==', ['get', 'cheap'], 1], '#16a34a', '#0b3d91'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'stations-price', type: 'symbol', source: 'stations',
        layout: { 'text-field': ['get', 'price'], 'text-font': ['Noto Sans Bold', 'Noto Sans Regular'], 'text-size': 12, 'text-offset': [0, -1.3], 'text-allow-overlap': false, 'text-optional': true },
        paint: { 'text-color': ['case', ['==', ['get', 'cheap'], 1], '#166534', '#0b1526'], 'text-halo-color': '#fff', 'text-halo-width': 2 } });
      map.addLayer({ id: 'stations-sel', type: 'circle', source: 'stations', filter: ['==', ['get', 'sel'], 1],
        paint: { 'circle-radius': 12, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#f59e0b', 'circle-stroke-width': 3 } });
      map.on('click', 'stations-dot', onClick);
      map.on('mouseenter', 'stations-dot', () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', 'stations-dot', () => { map.getCanvas().style.cursor = ''; });
    }
  }
  function onClick(e) {
    const id = e.features?.[0]?.properties?.id;
    const s = stations.find((x) => x.id === String(id));
    if (s) select(s, false);
  }

  function select(s, fly = true) {
    selected = s;
    map.getSource('stations')?.setData(geo());
    if (fly) map.easeTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 14) });
    const rows = Object.entries(FUEL_LABEL).filter(([k]) => s.prices[k]).map(([k, l]) => h('li', { class: k === fuel ? 'st-cur' : null },
      h('span', l), h('strong', priceLabel(s.prices[k])), h('small.muted', freshness(s.updated[k]))));
    card.replaceChildren(
      h('div.st-card-head',
        h('div', h('strong', s.address || 'Station-service'), h('div.small.muted', [s.cp, s.city].filter(Boolean).join(' '), s.h24 ? ' · automate 24 h/24' : '')),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Fermer', onclick: () => { selected = null; card.hidden = true; map.getSource('stations')?.setData(geo()); } }, '✕')),
      h('ul.st-prices', rows),
      s.missing.length ? h('p.small.muted', `En rupture : ${s.missing.join(', ')}`) : null,
      s.services.length ? h('p.small.muted', s.services.slice(0, 8).join(' · ')) : null,
      h('button.btn', { type: 'button', onclick: () => go(`itineraire?vers-pos=${s.lat.toFixed(6)},${s.lon.toFixed(6)}&vers-nom=${encodeURIComponent(`Station ${s.address || ''} ${s.city || ''}`.trim())}&mode=car`) }, '🚗 Y aller'));
    card.hidden = false;
    panel.scrollTop = 0;
  }

  function draw() {
    const withFuel = stations.filter((s) => s.prices[fuel]);
    const sorted = [...withFuel].sort((a, b) => a.prices[fuel] - b.prices[fuel]);
    const cheapest = sorted[0]?.prices[fuel];
    for (const s of stations) s.cheap = !!(cheapest && s.prices[fuel] && s.prices[fuel] <= cheapest + 0.02);
    map.getSource('stations')?.setData(geo());
    status.textContent = !stations.length ? status.textContent
      : withFuel.length ? `${withFuel.length} station${withFuel.length > 1 ? 's' : ''} avec du ${FUEL_LABEL[fuel]} dans le secteur, la moins chère à ${priceLabel(cheapest)}.`
        : `Aucune station ne propose du ${FUEL_LABEL[fuel]} dans le secteur.`;
    const dist = (s) => {
      const d = Math.hypot((s.lon - center.lon) * 75, (s.lat - center.lat) * 111);
      return d < 1 ? `${Math.round(d * 1000 / 10) * 10} m` : `${d.toFixed(1).replace('.', ',')} km`;
    };
    list.replaceChildren(...sorted.slice(0, 40).map((s) => h('li', h('button.row.st-row', { type: 'button', onclick: () => select(s) },
      h('div.row-main', h('div.row-title', s.address || 'Station-service'), h('div.row-sub', `${s.city} · ${dist(s)} · ${freshness(s.updated[fuel])}`)),
      h('strong', { class: s.cheap ? 'st-price st-cheap' : 'st-price' }, priceLabel(s.prices[fuel]))))));
  }

  let token = 0;
  async function load() {
    const my = ++token;
    const c = map.getCenter();
    center = { lat: c.lat, lon: c.lng };
    const km = Math.min(20, Math.max(3, (map.getBounds().getNorth() - map.getBounds().getSouth()) * 111 / 1.6));
    status.textContent = 'Recherche des stations…';
    try {
      const got = await stationsNear(center, Math.round(km));
      if (my !== token || !alive()) return;
      stations = got;
      if (!got.length) status.textContent = 'Aucune station dans ce secteur. Déplacez la carte.';
    } catch (e) {
      if (my !== token) return;
      console.warn('[WestGo] stations', e);
      status.textContent = navigator.onLine ? 'Prix des carburants indisponibles pour le moment.' : 'Hors-ligne : prix des carburants indisponibles.';
    }
    draw();
  }

  let moveTimer;
  const onMove = () => { clearTimeout(moveTimer); moveTimer = setTimeout(load, 600); };
  whenStyleReady(map, () => {
    if (!alive()) return;
    setupLayers();
    if (position) map.jumpTo({ center: [position.lon, position.lat], zoom: 13 });
    load();
    map.on('moveend', onMove);
  });
  onCleanup(() => {
    clearTimeout(moveTimer);
    map.off('moveend', onMove);
    map.off('click', 'stations-dot', onClick);
    for (const id of LAYERS) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource('stations')) map.removeSource('stations');
  });
  void holder;
}
