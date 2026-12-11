// Écran « Itinéraire » : recherche départ/arrivée, calcul (raptor.js) et affichage des trajets.
//
// Utilisation (depuis app.js) :
//   import { openItinerary } from './itinerary.js';
//   const view = await openItinerary(container, ctx);   // view.close() pour nettoyer la carte
// ctx (tout est optionnel) :
//   nets      : { index, searchStops(q) -> [{net, stop}] }   (index = networks.json ou sa liste)
//   map       : carte MapLibre, où le trajet est dessiné (sources et couches préfixées « itin- »)
//   showMap() : affiche l'écran carte (bouton « Voir sur la carte »)
//   position  : { lat, lon } connue de l'app
//   close()   : bouton retour géré par l'app
//   from, to  : { net, stop } pour préremplir (ex. bouton « Y aller » d'une fiche arrêt)

import { loadNetworks, loadFile, normalize } from './data.js';
import { buildGraph, plan, nearbyStops, distanceM, walkMinutes, fmtTime, TRANSFER_RADIUS_M, transferChecks } from './raptor.js';
import { geocode } from './geocode.js';
import { journeyCo2, co2Label, carComparison, legKm, SOURCE_URL as CO2_SOURCE } from './co2.js';
import { getCar, fuelPrices, tripCost, transitFare, carLabel, euros, FUELS } from './car.js';
import { planCar, viaLabel, score as scoreCarRoutes, AVOID_OPTIONS, avoidCount, labelPoint } from './carroute.js';
import { startCarGuidance } from './carguide.js';
import { stationsAlong, FUEL_LABEL, priceLabel, freshness } from './stations.js';
import { getSetting, setSetting } from './db.js';
import { startGuidance, whenStyleReady } from './guidance.js';
import { loadAlerts, hasAlertsSource } from './alerts.js';
import { buildBlocked, activeBetween, legAlerts, cleanTitle } from './disruptions.js';

const RECENT_KEY = 'itinerary-recent';
const MODE = { 0: 'Tram', 1: 'Métro', 2: 'Train', 3: 'Bus', 4: 'Bateau', 5: 'Tram', 6: 'Téléphérique', 7: 'Funiculaire', 11: 'Trolley', 12: 'Monorail' };
const ICON = { 0: '🚊', 1: '🚇', 2: '🚆', 3: '🚌', 4: '⛴️', 5: '🚋', 6: '🚡', 7: '🚞', 11: '🚎', 12: '🚝' };
const LAYERS = ['itin-walk', 'itin-casing', 'itin-line', 'itin-inner', 'itin-labels', 'itin-points', 'itin-ends', 'itin-target', 'itin-me-acc', 'itin-me'];
const SOURCES = ['itin-lines', 'itin-points', 'itin-target', 'itin-me'];
const MODES_KEY = 'itinerary-modes';
const MAX_VIAS = 5;
const LONG_PRESS_MS = 550;
const PAX_KEY = 'itinerary-passengers';
const CAR_OPTS_KEY = 'car-options'; // { toll, motorway, ferry, tunnel, young }
const TRAVEL_MODES = [['all', 'Tous'], ['transit', '🚌 Transports'], ['car', '🚗 Voiture']];
const CAR_LAYERS = ['itin-carp-alt', 'itin-carp-hit', 'itin-carp-casing', 'itin-carp-line', 'itin-carp-ends', 'itin-carp-st', 'itin-carp-st-label'];
const CAR_SOURCES = ['itin-carp', 'itin-carp-pts', 'itin-carp-st'];
const SORTS = [['dep', 'Départ'], ['dur', 'Plus rapide'], ['transfers', 'Moins de changements'], ['walk', 'Moins de marche']];

// Libellé d'une correspondance (voir transferChecks)
export function transferLabel(tc) {
  const m = Math.max(0, tc.margin);
  if (tc.level === 'ok') return `Correspondance assurée · ${m} min d'attente`;
  if (tc.level === 'warn') return `Correspondance serrée · ${m} min`;
  return m > 0 ? `Correspondance risquée · ${m} min` : 'Correspondance risquée';
}

// ---------------------------------------------------------------- petits utilitaires DOM

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') for (const [prop, val] of Object.entries(v)) { if (prop.startsWith('--')) el.style.setProperty(prop, val); else if (val != null) el.style[prop] = val; }
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

function badge(route) {
  return h('span', {
    class: 'itin-badge',
    title: route?.long_name || '',
    style: { background: route?.color || '#5b6b80', color: route?.text_color || '#fff' },
  }, route?.short_name || route?.long_name || '?');
}

// Pictogramme piéton (même tracé que l'icône « directions_walk » de Material, Apache 2.0)
const WALK_SVG = '<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" focusable="false"><path fill="currentColor" d="M13.5 5.5c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM9.8 8.9 7 23h2.1l1.8-8 2.1 2v6h2v-7.5l-2.1-2 .6-3C14.8 12 16.8 13 19 13v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1L6 8.3V13h2V9.6l1.8-.7"/></svg>';
function walkIcon(cls = 'itin-walk-ico') {
  const el = h('span', { class: cls, role: 'img', 'aria-label': 'À pied' });
  el.innerHTML = WALK_SVG;
  return el;
}

// Info trafic des réseaux du graphe, alertes actives entre fromSec et toSec : Map(id réseau -> alertes).
// Chaque réseau a 3 s pour répondre : sans réseau (ou relais lent), on calcule sans perturbations.
async function loadTraffic(nets, fromSec, toSec) {
  const out = new Map();
  await Promise.all(nets.filter(hasAlertsSource).map(async (net) => {
    const list = await Promise.race([loadAlerts(net), new Promise((r) => setTimeout(r, 3000, null))]).catch(() => null);
    if (list?.length) out.set(net.id, activeBetween(list, fromSec, toSec));
  }));
  return out;
}

const duration = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`);
const timeLabel = (min) => fmtTime(min) + (min >= 1440 ? ' (+1 j)' : min < 0 ? ' (veille)' : '');
const walkDist = (j) => j.legs.reduce((acc, l) => acc + (l.mode === 'walk' ? l.dist * 1.25 : 0), 0);
const toLocalInput = (d) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const distLabel = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`);

function ensureCss() {
  if (document.getElementById('itinerary-css')) return;
  document.head.append(h('link', { id: 'itinerary-css', rel: 'stylesheet', href: new URL('../css/itinerary.css', import.meta.url).href }));
}

function decodePolyline(str) {
  const pts = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0;
      let result = 0;
      let b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d; else lon += d;
    }
    pts.push([lon / 1e5, lat / 1e5]);
  }
  return pts;
}

// ---------------------------------------------------------------- données

const netCache = new Map(); // id -> Promise<réseau chargé>
const graphCache = new Map(); // ids triés -> graphe

function loadNet(meta) {
  if (!netCache.has(meta.id)) {
    const p = (async () => {
      if (!meta.files?.timetable) return null;
      const [stops, routes, timetable] = await Promise.all([
        loadFile(meta.files.stops), loadFile(meta.files.routes), loadFile(meta.files.timetable),
      ]);
      return { ...meta, meta, stops, routes, routesById: new Map(routes.map((r) => [r.id, r])), timetable };
    })().catch((e) => { netCache.delete(meta.id); throw e; });
    netCache.set(meta.id, p);
  }
  return netCache.get(meta.id);
}

async function loadShapes(net) {
  if (!net.meta.files?.shapes) return null;
  if (!net.shapes) net.shapes = loadFile(net.meta.files.shapes).catch(() => null);
  return net.shapes;
}

const inBox = (b, p, m = 0.02) => b && p.lon >= b[0] - m && p.lon <= b[2] + m && p.lat >= b[1] - m && p.lat <= b[3] + m;

// ---------------------------------------------------------------- voiture : petits utilitaires

const EVENT_ICON = { accident: '💥', bouchon: '🚗', travaux: '🚧', fermeture: '⛔', autre: '⚠' };
const EVENT_LABEL = { accident: 'Accident', bouchon: 'Bouchon', travaux: 'Travaux', fermeture: 'Route fermée', autre: 'Événement' };
function maneuverArrowLite({ type, modifier }) {
  if (type === 'arrive') return '🏁';
  if (/roundabout|rotary/.test(type || '')) return '⟳';
  return { left: '←', 'sharp left': '↰', 'slight left': '↖', right: '→', 'sharp right': '↱', 'slight right': '↗', uturn: '⤺' }[modifier] || '↑';
}

// Profil d'altitude (SVG) d'un itinéraire voiture.
function elevationSvg(zs) {
  const w = 300; const hgt = 70;
  const min = Math.min(...zs); const max = Math.max(...zs);
  const span = Math.max(20, max - min);
  const pts = zs.map((z, k) => `${((k / (zs.length - 1)) * w).toFixed(1)},${(hgt - 4 - ((z - min) / span) * (hgt - 14)).toFixed(1)}`);
  const el = document.createElement('div');
  el.className = 'itin-elev';
  el.innerHTML = `<svg viewBox="0 0 ${w} ${hgt}" preserveAspectRatio="none" role="img" aria-label="Profil d'altitude de ${Math.round(min)} à ${Math.round(max)} m">`
    + `<polygon points="0,${hgt} ${pts.join(' ')} ${w},${hgt}" fill="rgba(59,130,246,.18)"/><polyline points="${pts.join(' ')}" fill="none" stroke="#3b82f6" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`
    + `<small class="itin-muted">${Math.round(min)} m – ${Math.round(max)} m</small>`;
  return el;
}

// ---------------------------------------------------------------- vue

class ItineraryView {
  constructor(container, ctx) {
    this.c = container;
    this.ctx = ctx;
    this.from = null;
    this.to = null;
    this.results = [];
    this.graph = null;
    this.searchAbort = null;
    this.mapDrawn = false;
  }

  async networks() {
    const ix = this.ctx.nets?.index;
    const list = Array.isArray(ix) ? ix : ix?.networks;
    if (list?.length) return list;
    if (!this.index) this.index = loadNetworks();
    return (await this.index).networks;
  }

  // ---------- écran 1 : formulaire
  render() {
    this.fromInput = h('input', { type: 'search', class: 'itin-input', placeholder: 'Départ : arrêt, adresse, lieu…', autocomplete: 'off', 'aria-label': 'Départ' });
    this.toInput = h('input', { type: 'search', class: 'itin-input', placeholder: 'Arrivée : arrêt, adresse, lieu…', autocomplete: 'off', 'aria-label': 'Arrivée' });
    const now = new Date();
    now.setSeconds(0, 0);
    this.when = h('input', { type: 'datetime-local', class: 'itin-when', value: toLocalInput(now), 'aria-label': 'Date et heure' });
    this.mode = h('select', { class: 'itin-mode-select', 'aria-label': 'Partir ou arriver' },
      h('option', { value: 'dep' }, 'Départ'), h('option', { value: 'arr' }, 'Arrivée'));
    this.sort = 'dep';
    this.vias = []; // étapes : [{ id, place, input, row }]
    this.viaSeq = 0;
    this.viaBox = h('div', { class: 'itin-vias' });
    this.addViaBtn = h('button', { class: 'itin-icon itin-addvia', type: 'button', 'aria-label': 'Ajouter une étape', title: 'Ajouter une étape', onclick: () => this.addVia() }, '+');
    this.travel = 'all';
    this.passengers = 1;
    this.paxLabel = h('span', { class: 'itin-pax-n', 'aria-live': 'polite' }, '1');
    const paxBtn = (d, label, txt) => h('button', { class: 'itin-pax-btn', type: 'button', 'aria-label': label, onclick: () => this.setPassengers(this.passengers + d) }, txt);
    this.paxBox = h('div', { class: 'itin-pax', title: 'Nombre de personnes (coût du trajet)' },
      h('span', { 'aria-hidden': 'true' }, '👥'), paxBtn(-1, 'Une personne de moins', '−'), this.paxLabel, paxBtn(1, 'Une personne de plus', '+'));
    this.travelBox = h('div', { class: 'itin-travel', role: 'radiogroup', 'aria-label': 'Modes de transport' });
    this.drawTravel();
    getSetting(MODES_KEY).then((v) => { if (v && v !== this.travel && !this.ctx.travel) { this.travel = v; this.drawTravel(); } }).catch(() => {});
    getSetting(PAX_KEY).then((v) => { if (v > 1) this.setPassengers(v, { silent: true }); }).catch(() => {});
    this.carBox = h('div', { class: 'itin-carbox', hidden: true });
    this.carOpts = {};
    getSetting(CAR_OPTS_KEY).then((v) => { if (v && typeof v === 'object') this.carOpts = v; }).catch(() => {});
    this.suggest = h('ul', { class: 'itin-suggest', role: 'listbox', hidden: true });
    this.status = h('p', { class: 'itin-status', role: 'status' });
    this.list = h('div', { class: 'itin-results' });

    const back = this.ctx.close ? h('button', { class: 'itin-icon', type: 'button', 'aria-label': 'Retour', onclick: () => this.ctx.close() }, '‹') : null;
    this.header = h('div', { class: 'itin-head' },
      h('div', { class: 'itin-title' }, back, h('h1', {}, 'Itinéraire')),
      h('div', { class: 'itin-fields' },
        h('div', { class: 'itin-dots', 'aria-hidden': 'true' }, h('span', { class: 'dot-from' }), h('span', { class: 'dot-line' }), h('span', { class: 'dot-to' })),
        h('div', { class: 'itin-inputs' }, this.fromInput, this.viaBox, this.toInput),
        h('div', { class: 'itin-field-btns' },
          h('button', { class: 'itin-icon itin-swap', type: 'button', 'aria-label': 'Inverser départ et arrivée', onclick: () => this.swap() }, '⇅'),
          this.addViaBtn),
      ),
      h('div', { class: 'itin-row' },
        h('div', { class: 'itin-when-label' }, this.mode, this.when),
        h('button', { class: 'itin-now', type: 'button', title: 'Partir maintenant', 'aria-label': 'Partir maintenant', onclick: () => { this.mode.value = 'dep'; this.when.value = toLocalInput(new Date()); this.search(); } }, '⟳'),
      ),
      h('div', { class: 'itin-row' }, this.travelBox, this.paxBox),
      h('button', { class: 'itin-expand', type: 'button', onclick: () => this.root.classList.remove('itin-compact') }, 'Heure, personnes, modes… ▾'),
      h('button', { class: 'itin-go', type: 'button', onclick: () => this.search() }, 'Rechercher'),
    );
    this.body = h('div', { class: 'itin-body' }, this.suggest, this.status, this.list, this.carBox);
    this.root = h('div', { class: 'itin' }, this.header, this.body);
    this.c.replaceChildren(this.root);

    this.bindInput(this.fromInput, 'from');
    this.bindInput(this.toInput, 'to');
    this.when.addEventListener('change', () => this.from && this.to && this.search());
    this.mode.addEventListener('change', () => this.from && this.to && this.search());
  }

  bindInput(input, which) {
    {
      input.addEventListener('focus', () => { this.root.classList.remove('itin-detail', 'itin-compact'); this.showSuggestions(input, which); });
      input.addEventListener('input', () => {
        this.assignPlace(which, null);
        // frappe : on attend une courte pause avant de chercher (évite de recalculer à chaque lettre)
        // et on abandonne tout de suite la recherche d'adresses en cours, devenue inutile
        clearTimeout(this.typeTimer);
        clearTimeout(this.geoTimer);
        this.searchAbort?.abort();
        this.typeTimer = setTimeout(() => this.showSuggestions(input, which), input.value.trim() ? 140 : 0);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const first = this.suggest.querySelector('li[data-pick]');
          if (first) first.dispatchEvent(new Event('pick'));
        } else if (e.key === 'Escape') this.suggest.hidden = true;
      });
      input.addEventListener('blur', () => setTimeout(() => {
        if (!this.c.contains(document.activeElement) || !document.activeElement?.classList.contains('itin-input')) {
          this.suggest.hidden = true;
          this.showLists();
        }
      }, 150));
    }
  }

  // ---------- étapes (voiture)
  viaOf(which) { return this.vias.find((v) => v.id === which) || null; }

  assignPlace(which, place) {
    if (which === 'from' || which === 'to') this[which] = place;
    else { const v = this.viaOf(which); if (v) v.place = place; }
  }

  inputOf(which) { return which === 'from' ? this.fromInput : which === 'to' ? this.toInput : this.viaOf(which)?.input; }

  /** Ajoute une ligne d'étape (vide, ou avec un lieu) ; index : position parmi les étapes. */
  addVia({ place = null, index = this.vias.length, focus = !place } = {}) {
    if (this.vias.length >= MAX_VIAS) return null;
    const id = `via${++this.viaSeq}`;
    const input = h('input', { type: 'search', class: 'itin-input itin-input-via', placeholder: 'Étape : adresse, lieu…', autocomplete: 'off', 'aria-label': 'Étape' });
    const row = h('div', { class: 'itin-via' }, input,
      h('button', { class: 'itin-via-del', type: 'button', 'aria-label': 'Retirer l\'étape', title: 'Retirer l\'étape', onclick: () => this.removeVia(id) }, '×'));
    const v = { id, place, input, row };
    this.vias.splice(Math.max(0, Math.min(index, this.vias.length)), 0, v);
    this.viaBox.replaceChildren(...this.vias.map((x) => x.row));
    this.bindInput(input, id);
    if (place) input.value = place.label;
    this.addViaBtn.disabled = this.vias.length >= MAX_VIAS;
    this.root?.classList.toggle('itin-has-vias', this.vias.length > 0);
    if (focus) input.focus();
    return v;
  }

  removeVia(id) {
    const had = this.viaOf(id)?.place;
    this.vias = this.vias.filter((v) => v.id !== id);
    this.viaBox.replaceChildren(...this.vias.map((x) => x.row));
    this.addViaBtn.disabled = false;
    this.root?.classList.toggle('itin-has-vias', this.vias.length > 0);
    if (had && this.from && this.to) this.search();
  }

  viaPlaces() { return this.vias.map((v) => v.place).filter((p) => p && Number.isFinite(p.lat)); }

  // Appui long sur la carte : étape insérée là où elle rallonge le moins le trajet, puis recalcul.
  async addViaAt(lat, lon) {
    if (!this.from || !this.to || this.vias.length >= MAX_VIAS) return;
    const seq = [this.from, ...this.viaPlaces(), this.to].filter((p) => Number.isFinite(p?.lat));
    const d = (a, b) => distanceM(a.lat, a.lon, b.lat, b.lon);
    let best = 0;
    let bestCost = Infinity;
    for (let k = 0; k < seq.length - 1; k++) {
      const cost = d(seq[k], { lat, lon }) + d({ lat, lon }, seq[k + 1]) - d(seq[k], seq[k + 1]);
      if (cost < bestCost) { bestCost = cost; best = k; }
    }
    const place = { kind: 'place', icon: '📍', label: 'Point sur la carte', lat, lon };
    const v = this.addVia({ place, index: best, focus: false });
    if (!v) return;
    navigator.vibrate?.(30);
    this.search();
    // nom de la rue (Géoplateforme), sans bloquer le recalcul
    try {
      const res = await fetch(`https://data.geopf.fr/geocodage/reverse?lon=${lon}&lat=${lat}&index=address&limit=1`);
      const f = (await res.json())?.features?.[0]?.properties;
      const label = f ? (f.street ? `${f.street}, ${f.city || ''}`.replace(/,\s*$/, '') : f.label) : null;
      if (label && v.place === place) { place.label = label; v.input.value = label; }
    } catch { /* garde « Point sur la carte » */ }
  }

  showLists() {
    this.list.hidden = false;
    this.carBox.hidden = !this.carBox.childElementCount || this.travel === 'transit' || this.root.classList.contains('itin-detail');
  }

  drawTravel() {
    this.travelBox.replaceChildren(...TRAVEL_MODES.map(([key, label]) => h('button', {
      class: `itin-chip itin-chip-dark${this.travel === key ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(this.travel === key),
      onclick: () => {
        if (this.travel === key) return;
        this.travel = key;
        setSetting(MODES_KEY, key).catch(() => {});
        this.drawTravel();
        if (this.from && this.to) this.search();
      },
    }, label)));
  }

  setPassengers(n, { silent = false } = {}) {
    this.passengers = Math.max(1, Math.min(9, n | 0));
    this.paxLabel.textContent = String(this.passengers);
    this.paxBox.title = `${this.passengers} personne${this.passengers > 1 ? 's' : ''} (coût du trajet)`;
    if (silent) return;
    setSetting(PAX_KEY, this.passengers).catch(() => {});
    // le coût se recalcule sans relancer la recherche
    if (this.carRoutes?.length) { scoreCarRoutes(this.carRoutes, { car: this.car, prices: this.prices, passengers: this.passengers }); this.renderCar(); }
    if (this.lastRender && !this.root.classList.contains('itin-detail')) this.renderResults(...this.lastRender);
  }

  setPlace(which, place) {
    this.assignPlace(which, place);
    const input = this.inputOf(which);
    if (input) input.value = place ? place.label : '';
  }

  swap() {
    const [f, t] = [this.from, this.to];
    this.setPlace('from', t);
    this.setPlace('to', f);
    if (this.from && this.to) this.search();
  }

  // ---------- suggestions
  async showSuggestions(input, which) {
    const q = input.value.trim();
    const items = [];
    const pick = (place) => {
      // une recherche d'adresses encore en route ne doit pas rouvrir la liste après le choix
      clearTimeout(this.typeTimer);
      clearTimeout(this.geoTimer);
      this.searchAbort?.abort();
      this.setPlace(which, place);
      this.suggest.hidden = true;
      this.showLists();
      if (which === 'from' && !this.to) this.toInput.focus();
      else if (which.startsWith('via') && !this.to) this.toInput.focus();
      else if (this.from && this.to) { input.blur(); this.search(); }
    };
    const row = (icon, label, detail, place, extra = null) => {
      const li = h('li', { 'data-pick': '', role: 'option', tabindex: '-1' },
        h('span', { class: 'itin-sicon' }, icon),
        h('span', { class: 'itin-stext' }, h('strong', {}, label), detail ? h('small', {}, detail) : null),
        extra);
      li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(place()); });
      li.addEventListener('pick', () => pick(place()));
      return li;
    };

    if (!q) {
      if ('geolocation' in navigator || this.ctx.position) {
        items.push(row('◎', 'Ma position', 'Position GPS actuelle', () => ({ kind: 'position', label: 'Ma position', pending: true })));
      }
      const recent = (await getSetting(RECENT_KEY).catch(() => null)) || [];
      for (const r of recent.slice(0, 6)) items.push(row(r.kind === 'stop' ? '🚏' : r.icon || '🕘', r.label, r.detail, () => r));
      this.renderSuggest(items);
      return;
    }

    // arrêts (tous réseaux)
    const stops = await this.searchStops(q);
    if (input.value.trim() !== q) return;
    for (const { net, stop } of stops.slice(0, 8)) {
      const routes = net.routesById ? (stop.routes || []).slice(0, 5).map((id) => badge(net.routesById.get(id))) : [];
      items.push(row('🚏', stop.name, `Arrêt · ${net.name}${net.city && net.city !== net.name ? ` (${net.city})` : ''}`,
        () => ({ kind: 'stop', label: stop.name, detail: `Arrêt · ${net.name}`, lat: stop.lat, lon: stop.lon, netId: net.id, stopId: stop.id }),
        h('span', { class: 'itin-sbadges' }, routes)));
    }
    this.renderSuggest(items, q.length >= 3 ? 'Recherche des adresses et des lieux…' : null);

    // adresses (après une courte pause de frappe)
    clearTimeout(this.geoTimer);
    if (q.length < 3) return;
    this.geoTimer = setTimeout(async () => {
      this.searchAbort?.abort();
      this.searchAbort = new AbortController();
      let addrs = [];
      let failed = false;
      // classe les résultats près de l'autre extrémité si elle est connue, sinon près de la position GPS
      const other = which === 'from' ? this.to : which === 'to' ? this.from : (this.from || this.to);
      const near = [other, this.ctx.position].find((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) || null;
      try {
        addrs = await geocode(q, near, this.searchAbort.signal);
      } catch (e) {
        if (e?.name !== 'AbortError') { failed = true; console.warn('[WestGo] recherche d\'adresses', e, e?.causes); }
      }
      if (input.value.trim() !== q) return;
      for (const a of addrs) items.push(row(a.icon || '📍', a.label, a.detail, () => ({ ...a })));
      this.renderSuggest(items, addrs.length ? null
        : !navigator.onLine ? 'Hors-ligne : seuls les arrêts sont proposés'
          : failed ? 'Recherche d\'adresses indisponible pour le moment. Réessayez dans un instant.'
            : stops.length ? null : 'Aucun résultat');
    }, 300);
  }

  renderSuggest(items, note = null) {
    this.root.classList.remove('itin-has-results');
    this.suggest.replaceChildren(...items, ...(note ? [h('li', { class: 'itin-snote' }, note)] : []));
    this.suggest.hidden = false;
    this.list.hidden = true;
    this.carBox.hidden = true;
  }

  async searchStops(q) {
    if (this.ctx.nets?.searchStops) {
      try {
        const r = await this.ctx.nets.searchStops(q);
        return (r || []).map(({ net, stop }) => ({ net, stop }));
      } catch { /* repli ci-dessous */ }
    }
    // Repli autonome : recherche dans les arrêts des réseaux déjà chargés pour l'itinéraire
    // (ou de tous les réseaux si aucun ne l'est encore).
    const metas = await this.networks();
    if (!this.allStops) {
      this.allStops = Promise.all(metas.map(async (m) => {
        try {
          const [stops, routes] = await Promise.all([loadFile(m.files.stops), loadFile(m.files.routes)]);
          const net = { ...m, routesById: new Map(routes.map((r) => [r.id, r])) };
          return stops.map((stop) => ({ net, stop, n: normalize(stop.name) }));
        } catch { return []; }
      })).then((l) => l.flat());
    }
    const all = await this.allStops;
    const nq = normalize(q);
    const rank = (n) => (n === nq ? 0 : n.startsWith(nq) ? 1 : 2);
    return all.filter((x) => x.n.includes(nq)).sort((a, b) => rank(a.n) - rank(b.n) || a.n.length - b.n.length).slice(0, 12);
  }

  async remember(place) {
    if (place.kind === 'position') return;
    const recent = ((await getSetting(RECENT_KEY).catch(() => null)) || []).filter((r) => r.label !== place.label);
    recent.unshift({ kind: place.kind, icon: place.icon, label: place.label, detail: place.detail, lat: place.lat, lon: place.lon, netId: place.netId, stopId: place.stopId });
    await setSetting(RECENT_KEY, recent.slice(0, 10)).catch(() => {});
  }

  async resolvePosition(place) {
    if (!place?.pending) return place;
    const p = this.ctx.position;
    if (p) return { ...place, lat: p.lat, lon: p.lon, pending: false };
    const pos = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }));
    return { ...place, lat: pos.coords.latitude, lon: pos.coords.longitude, pending: false };
  }

  // ---------- calcul
  async search() {
    this.suggest.hidden = true;
    this.showLists();
    if (!this.from || !this.to) {
      this.status.textContent = 'Choisissez un départ et une arrivée.';
      return;
    }
    const token = (this.token = {});
    this.list.replaceChildren();
    this.status.textContent = 'Calcul en cours…';
    try {
      this.from = await this.resolvePosition(this.from);
      this.to = await this.resolvePosition(this.to);
    } catch {
      this.status.textContent = 'Position GPS indisponible : autorisez la localisation ou choisissez un arrêt.';
      return;
    }
    this.remember(this.from);
    this.remember(this.to);
    const { from, to } = this;
    // les étapes ne sont gérées qu'en voiture
    if (this.viaPlaces().length && this.travel !== 'car') { this.travel = 'car'; this.drawTravel(); }
    this.searchCar(token);
    if (this.travel === 'car') {
      this.results = [];
      this.lastRender = null;
      this.status.textContent = '';
      return;
    }

    // réseaux couvrant le départ ou l'arrivée (urbains + régionaux + SNCF)
    const metas = (await this.networks()).filter((m) => m.files?.timetable
      && (inBox(m.bbox, from) || inBox(m.bbox, to) || m.id === from.netId || m.id === to.netId));
    if (!metas.length) {
      const any = (await this.networks()).some((m) => m.files?.timetable);
      this.status.textContent = any
        ? 'Aucun réseau de WestGo ne dessert ce secteur.'
        : 'Les données d\'itinéraire ne sont pas encore publiées. Elles arrivent avec la prochaine mise à jour nocturne.';
      return;
    }
    const key = metas.map((m) => `${m.id}@${m.updated_at || ''}`).sort().join(',');
    let graph = graphCache.get(key);
    if (!graph) {
      this.status.textContent = `Chargement des horaires (${metas.length} réseau${metas.length > 1 ? 'x' : ''})…`;
      const nets = (await Promise.all(metas.map((m) => loadNet(m).catch(() => null)))).filter(Boolean);
      if (token !== this.token) return;
      if (!nets.length) {
        this.status.textContent = 'Horaires indisponibles hors-ligne pour ce secteur. Réessayez avec une connexion.';
        return;
      }
      graph = buildGraph(nets);
      graphCache.clear();
      graphCache.set(key, graph);
    }
    this.graph = graph;

    const ends = (place) => {
      let list;
      if (place.kind === 'stop') {
        const s = graph.stops.find((x) => x.net.id === place.netId && x.stop.id === place.stopId);
        list = nearbyStops(graph, place.lat, place.lon, TRANSFER_RADIUS_M, 30);
        if (s) list = [{ stop: s.i, walk: 0, dist: 0 }, ...list.filter((x) => x.stop !== s.i)];
      } else {
        list = nearbyStops(graph, place.lat, place.lon, 900, 40);
        if (!list.length) list = nearbyStops(graph, place.lat, place.lon, 2500, 20);
      }
      return list;
    };
    const origins = ends(from);
    const targets = ends(to);
    const when = new Date(this.when.value || Date.now());
    const day = new Date(when.getFullYear(), when.getMonth(), when.getDate());
    const depMin = when.getHours() * 60 + when.getMinutes();
    const direct = distanceM(from.lat, from.lon, to.lat, to.lon);

    const arriveBy = this.mode.value === 'arr';

    this.status.textContent = 'Calcul en cours…';
    // perturbations : arrêts non desservis, courses supprimées, fins de service anticipées
    const windowStart = (day.getTime() + (depMin - (arriveBy ? 480 : 0)) * 60000) / 1000;
    const traffic = await loadTraffic(graph.networks, windowStart, windowStart + 18 * 3600);
    if (token !== this.token) return;
    const blocked = traffic.size ? buildBlocked(graph, traffic, day) : null;
    this.traffic = traffic;
    this.blocked = blocked;
    this.legAlertCache = new WeakMap();
    await new Promise((r) => setTimeout(r, 0)); // laisse le navigateur afficher « Calcul en cours »
    let journeys = [];
    if (origins.length && targets.length && !arriveBy) {
      journeys = plan(graph, { day, depMin, origins, targets, maxRounds: 6, horizon: 18 * 60, blocked }, 5);
      if (this.late) journeys = this.withLateTrip(graph, { day, depMin, origins, targets, blocked }, journeys);
    } else if (origins.length && targets.length) {
      // « Arriver avant » : on cherche sur une fenêtre qui précède l'heure voulue (de plus en plus large)
      // (la première qui donne un trajet arrivé à temps) et on garde ceux qui partent le plus tard.
      for (const back of [30, 60, 120, 240, 480]) {
        const start = Math.max(0, depMin - back);
        const js = plan(graph, { day, depMin: start, origins, targets, maxRounds: 6, horizon: depMin - start, blocked }, 6)
          .filter((j) => j.arrMin <= depMin);
        if (js.length) {
          journeys = js.sort((a, b) => b.depMin - a.depMin || a.arrMin - b.arrMin).slice(0, 4).sort((a, b) => a.depMin - b.depMin);
          break;
        }
        if (token !== this.token || start === 0) break;
      }
    }
    this.late = null;
    if (token !== this.token) return;
    this.results = journeys;
    this.day = day;
    this.arriveBy = arriveBy;
    const walk = walkMinutes(direct);
    const walkOnly = direct <= 2500 ? { walk, dist: direct, depMin: arriveBy ? depMin - walk : depMin } : null;
    this.renderResults(journeys, walkOnly, { origins, targets });
  }

  // Recalcul après un retard : le bus attendu (heure théorique déjà passée) reste proposé s'il peut encore
  // passer, avec son retard (temps réel, ou estimé quand on l'attend à l'arrêt), à côté des trajets suivants.
  withLateTrip(graph, q, journeys) {
    const L = this.late;
    const start = Math.max(0, Math.floor(L.dep) - 20); // laisse le temps de marcher jusqu'à l'arrêt
    if (Math.floor(L.dep) - 1 >= q.depMin) return journeys;
    const isLate = (l) => l.mode === 'transit' && l.route.id === L.routeId && Math.abs(l.dep - L.dep) < 0.5
      && graph.stops[l.from].net.id === L.netId && graph.stops[l.from].stop.id === L.stopId;
    const extra = plan(graph, { ...q, depMin: start, maxRounds: 6, horizon: q.depMin - start + 1 }, 5).filter((j) => {
      const first = j.legs.find((l) => l.mode === 'transit');
      if (!first || !isLate(first)) return false;
      // on doit pouvoir rejoindre l'arrêt avant le passage (retardé) du bus
      const k0 = j.legs.indexOf(first);
      const walkTo = j.legs.slice(0, k0).reduce((n, l) => n + l.minutes, 0);
      if (q.depMin + walkTo > first.dep + L.delay + 0.5) return false;
      // correspondance suivante encore possible avec le retard ?
      const k = j.legs.indexOf(first);
      let t = first.arr + L.delay;
      for (const l of j.legs.slice(k + 1)) {
        if (l.mode === 'walk') t += l.minutes;
        else return t <= l.dep + 0.01;
      }
      return true;
    });
    for (const j of extra) {
      const first = j.legs.find((l) => l.mode === 'transit');
      const k = j.legs.indexOf(first);
      first.lateBy = L.delay;
      j.lateBy = L.delay;
      j.lateLive = L.live;
      // la marche d'accès part avec le retard ; l'arrivée aussi si ce bus est le dernier véhicule
      j.legs.slice(0, k).forEach((l) => { l.dep += L.delay; l.arr += L.delay; });
      j.depMin += L.delay;
      if (!j.legs.slice(k + 1).some((l) => l.mode === 'transit')) {
        j.legs.slice(k + 1).forEach((l) => { l.dep += L.delay; l.arr += L.delay; });
        j.arrMin += L.delay;
      }
    }
    const key = (j) => j.legs.filter((l) => l.mode === 'transit').map((l) => `${l.route.id}@${l.dep}`).join('|');
    const seen = new Set(extra.map(key));
    return [...extra, ...journeys.filter((j) => !seen.has(key(j)))].sort((a, b) => a.arrMin - b.arrMin || a.transfers - b.transfers);
  }

  // ---------- voiture (carroute.js)
  async searchCar(token) {
    this.carAbort?.abort();
    this.carRoutes = null;
    this.carError = null;
    this.carOpen = this.travel === 'car';
    if (this.travel === 'transit') { this.carBox.replaceChildren(); this.showLists(); return; }
    this.carBox.replaceChildren(h('p', { class: 'itin-car-wait' }, '🚗 Calcul des itinéraires en voiture…'));
    this.showLists();
    const ctl = (this.carAbort = new AbortController());
    const when = new Date(this.when.value || Date.now());
    try {
      const [car, prices] = await Promise.all([getCar(), fuelPrices(this.from)]);
      this.car = car;
      this.prices = prices;
      // « Arriver avant » : on part de l'heure voulue moins une durée estimée (corrigée ensuite)
      const res = await planCar({ from: this.from, to: this.to, when, car, prices, passengers: this.passengers, avoid: this.carOpts, vias: this.viaPlaces(), signal: ctl.signal });
      if (token !== this.token || ctl.signal.aborted) return;
      this.carRoutes = res.routes;
      this.carSel = 0;
      this.carWhen = when;
      this.carArriveBy = this.mode.value === 'arr';
    } catch (e) {
      if (token !== this.token || ctl.signal.aborted) return;
      console.warn('[WestGo] itinéraire voiture', e, e?.errors);
      this.carError = !navigator.onLine ? 'Itinéraire en voiture indisponible hors-ligne.'
        : e?.avoided ? 'Aucun itinéraire en voiture ne respecte ces options. Essayez d\'en retirer une.'
          : 'Itinéraire en voiture indisponible pour le moment.';
    }
    this.renderCar();
  }

  // heures de départ et d'arrivée d'un itinéraire voiture
  carTimes(r) {
    const d = r.trafficDurS * 1000;
    const t = this.carWhen?.getTime() || Date.now();
    return this.carArriveBy ? { dep: t - d, arr: t } : { dep: t, arr: t + d };
  }

  renderCar() {
    if (this.travel === 'transit') { this.carBox.replaceChildren(); this.showLists(); return; }
    if (this.travel === 'car' && this.carRoutes?.length && (this.ctx.map || this.ctx.showMap)) { this.renderCarMap(); return; }
    this.carMapActive = false;
    this.clearBubbles();
    const routes = this.carRoutes || [];
    const out = [];
    const head = h('div', { class: 'itin-car-head' },
      h('h2', {}, '🚗 En voiture'),
      h('a', { class: 'itin-car-profile', href: '#/ma-voiture' }, this.car ? carLabel(this.car) : 'Renseigner ma voiture'));
    out.push(head, this.carOptionsRow());
    if (this.carError) out.push(h('p', { class: 'itin-car-wait' }, this.carError));
    const shown = this.carOpen || this.travel === 'car' ? routes : routes.slice(0, 1);
    shown.forEach((r, i) => out.push(this.carCard(r, i)));
    if (!this.carOpen && this.travel !== 'car' && routes.length > 1) {
      out.push(h('button', { class: 'itin-more', type: 'button', onclick: () => { this.carOpen = true; this.renderCar(); } }, `Voir les ${routes.length} itinéraires en voiture`));
    }
    if (routes.length) {
      const p = this.prices;
      out.push(h('p', { class: 'itin-car-note' },
        `Coûts estimés pour ${this.passengers} personne${this.passengers > 1 ? 's' : ''} : `,
        p?.source === 'live' ? `prix moyens à la pompe autour du départ (${p.n} stations)` : 'prix moyens indicatifs (flux des prix indisponible)',
        ', péages au km, dénivelé compris. Trafic estimé selon l\'heure',
        routes.some((r) => r.events?.length) ? ' et les événements routiers signalés.' : '.'));
      if (!this.car) out.push(h('p', { class: 'itin-car-note' }, 'Profil de voiture par défaut (compacte essence). ', h('a', { href: '#/ma-voiture' }, 'Renseignez votre voiture'), ' pour un coût plus juste.'));
    }
    this.carBox.replaceChildren(...out);
    this.showLists();
    this.drawStations([]);
    if (this.travel === 'car' && routes.length) this.drawCarOnMap(routes[0], { fit: false });
  }

  // ---------- vue carte des itinéraires voiture : on choisit l'itinéraire en touchant la carte
  renderCarMap() {
    const routes = this.carRoutes;
    if (!(this.carSel >= 0 && this.carSel < routes.length)) this.carSel = 0;
    const r = routes[this.carSel];
    const { dep, arr } = this.carTimes(r);
    const hm = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const c = r.cost;
    const nOpts = avoidCount(this.carOpts) + (this.carOpts.young ? 1 : 0);
    const optsPanel = h('div', { class: 'itin-cmap-opts', hidden: !this.carOptsShown }, this.carOptionsInner());
    const optsBtn = h('button', { class: `itin-cmap-btn${nOpts ? ' on' : ''}`, type: 'button', 'aria-expanded': String(!!this.carOptsShown),
      onclick: () => { this.carOptsShown = !this.carOptsShown; optsPanel.hidden = !this.carOptsShown; optsBtn.setAttribute('aria-expanded', String(this.carOptsShown)); } },
    `Éviter${nOpts ? ` (${nOpts})` : ''} ▾`);
    this.carMapSlot = h('div', { class: 'itin-cmap' },
      h('div', { class: 'itin-cmap-over' }, optsBtn, optsPanel),
      h('div', { class: 'itin-cmap-hint' }, 'Appui long sur une route : ajouter une étape'));
    const evs = (r.events || []).filter((e) => e.kind !== 'fermeture');
    const panel = h('div', { class: 'itin-cmap-panel' },
      h('div', { class: 'itin-card-top' },
        h('span', { class: 'itin-cmap-dur' }, duration(Math.round(r.trafficDurS / 60))),
        h('span', { class: 'itin-muted' }, `${distLabel(r.distM)} · ${hm(dep)} → ${hm(arr)}`)),
      viaLabel(r) ? h('strong', { class: 'itin-cmap-via' }, `Via ${viaLabel(r)}`) : null,
      h('div', { class: 'itin-tags' }, r.tags.map((t, k) => h('span', { class: `itin-tag${k ? ' itin-tag-soft' : ''}` }, t)),
        r.closed ? h('span', { class: 'itin-tag itin-tag-closed' }, '⛔ Route fermée signalée') : null,
        evs.length ? h('span', { class: 'itin-tag itin-tag-traffic' }, `⚠ ${evs.length} événement${evs.length > 1 ? 's' : ''}`) : null,
        r.young ? h('span', { class: 'itin-tag itin-tag-soft' }, '🔰 Jeune permis') : null),
      h('div', { class: 'itin-car-sum' },
        h('span', {}, '💶 ', h('strong', {}, euros(c.eur)), this.passengers > 1 ? ` (${euros(c.perPerson)} / pers.)` : ''),
        r.gainM != null ? h('span', {}, `⛰ ↗ ${r.gainM} m`) : null,
        h('span', {}, `🌱 ${co2Label(c.kgPerPerson)} / pers.`)),
      h('div', { class: 'itin-cmap-actions' },
        h('button', { class: 'itin-cmap-more', type: 'button', onclick: () => this.renderCarDetail(r) }, 'Détails'),
        h('button', { class: 'itin-go', type: 'button', onclick: () => this.startCarGuide(r) }, '➤ Y aller')));
    const others = routes.map((o, i) => (i === this.carSel ? null : h('button', { class: 'itin-cmap-alt', type: 'button', onclick: () => this.selectCar(i) },
      h('strong', {}, duration(Math.round(o.trafficDurS / 60))),
      h('span', {}, `${o.label} · ${distLabel(o.distM)}${viaLabel(o, 2) ? ` · via ${viaLabel(o, 2)}` : ''}`),
      h('span', { class: 'itin-muted' }, euros(o.cost.eur))))).filter(Boolean);
    const p = this.prices;
    this.carBox.replaceChildren(this.carMapSlot, panel,
      others.length ? h('div', { class: 'itin-cmap-others' }, h('small', { class: 'itin-muted' }, 'Autres itinéraires (touchez-les aussi sur la carte)'), others) : null,
      this.carError ? h('p', { class: 'itin-car-wait' }, this.carError) : null,
      h('p', { class: 'itin-car-note' }, h('a', { class: 'itin-car-profile', href: '#/ma-voiture' }, this.car ? carLabel(this.car) : 'Renseigner ma voiture'),
        ` · coûts pour ${this.passengers} pers., `, p?.source === 'live' ? `prix à la pompe (${p.n} stations)` : 'prix indicatifs', ', trafic estimé.'));
    this.showLists();
    this.root.classList.add('itin-compact'); // en-tête réduit : la carte tient dans l'écran
    this.carMapActive = true;
    const slot = this.carMapSlot;
    const first = !this.carMapShown;
    this.carMapShown = true;
    this.showMapOnly({ into: slot }).then(() => {
      if (slot !== this.carMapSlot || !slot.isConnected) return;
      // la carte se glisse sous les boutons posés dessus
      const holder = slot.querySelector('.itin-map');
      if (holder) slot.prepend(holder);
      this.ctx.map?.resize();
      this.drawStations([]);
      this.drawCarOnMap(r, { fit: first || this.carFitNext, bubbles: true });
      this.carFitNext = false;
      this.bindCarMap();
    }).catch(() => {});
  }

  selectCar(i) {
    if (i === this.carSel || !this.carRoutes?.[i]) return;
    this.carSel = i;
    this.renderCarMap();
  }

  // Clic sur un tracé (ou sa bulle) et appui long (étape), une seule fois par carte
  bindCarMap() {
    const map = this.ctx.map;
    if (!map || map.__westgoCarBound === this) return;
    map.__westgoCarBound = this;
    map.on('click', 'itin-carp-hit', (e) => {
      if (!this.carMapActive) return;
      const i = Number(e.features?.[0]?.properties?.idx);
      if (Number.isFinite(i)) this.selectCar(i);
    });
    const el = map.getCanvasContainer();
    let timer = null;
    let start = null;
    const cancel = () => { clearTimeout(timer); timer = null; };
    const fire = (x, y) => {
      if (!this.carMapActive) return;
      const r = el.getBoundingClientRect();
      const ll = map.unproject([x - r.left, y - r.top]);
      this.carFitNext = false;
      this.addViaAt(ll.lat, ll.lng);
    };
    el.addEventListener('pointerdown', (e) => {
      if (!this.carMapActive || (e.pointerType === 'mouse' && e.button !== 0)) return;
      start = [e.clientX, e.clientY];
      cancel();
      timer = setTimeout(() => { timer = null; fire(start[0], start[1]); }, LONG_PRESS_MS);
    });
    el.addEventListener('pointermove', (e) => { if (timer && start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 10) cancel(); });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, cancel);
    map.on('movestart', (e) => { if (e.originalEvent && e.originalEvent.touches?.length > 1) cancel(); });
    el.addEventListener('contextmenu', (e) => { if (this.carMapActive) { e.preventDefault(); if (timer) cancel(); else fire(e.clientX, e.clientY); } });
  }

  // Bulles de durée posées sur chaque itinéraire (là où il se sépare des autres)
  drawBubbles(sel) {
    this.clearBubbles();
    const map = this.ctx.map;
    const ML = globalThis.maplibregl;
    if (!map || !ML?.Marker) return;
    const routes = this.carRoutes || [];
    const best = Math.min(...routes.map((o) => o.trafficDurS));
    this.carMarkers = routes.map((o, i) => {
      const at = labelPoint(o, routes.filter((x) => x !== o));
      const delta = Math.round((o.trafficDurS - best) / 60);
      const el = h('button', { class: `itin-bubble${o === sel ? ' on' : ''}`, type: 'button', 'aria-label': `Itinéraire ${duration(Math.round(o.trafficDurS / 60))}` },
        h('strong', {}, duration(Math.round(o.trafficDurS / 60))),
        o === sel ? h('small', {}, o.label) : delta > 0 ? h('small', {}, `+${delta} min`) : null);
      el.addEventListener('click', (e) => { e.stopPropagation(); this.selectCar(i); });
      return new ML.Marker({ element: el, anchor: 'bottom' }).setLngLat(at).addTo(map);
    });
  }

  clearBubbles() {
    for (const m of this.carMarkers || []) m.remove();
    this.carMarkers = [];
  }

  carOptionsInner() {
    const chip = (key, label, title) => h('button', {
      class: `itin-chip itin-chip-sm${this.carOpts[key] ? ' on' : ''}`, type: 'button', title, 'aria-pressed': String(!!this.carOpts[key]),
      onclick: () => {
        this.carOpts = { ...this.carOpts, [key]: !this.carOpts[key] };
        setSetting(CAR_OPTS_KEY, this.carOpts).catch(() => {});
        this.carFitNext = true;
        if (this.from && this.to && !this.from.pending && !this.to.pending) this.searchCar(this.token);
        else this.renderCar();
      },
    }, this.carOpts[key] ? `✓ ${label}` : label);
    return [
      h('div', { class: 'itin-car-opts-row' }, h('span', { class: 'itin-muted' }, 'Éviter :'),
        AVOID_OPTIONS.map(([k, label, title]) => chip(k, label, title))),
      h('div', { class: 'itin-car-opts-row' },
        chip('young', '🔰 Jeune permis', 'Vitesses du permis probatoire : 110 sur autoroute, 100 sur voie express, 80 sur route')),
    ];
  }

  // Options : éviter péages / autoroutes / ferries / tunnels, vitesses jeune permis
  carOptionsRow() {
    const n = avoidCount(this.carOpts) + (this.carOpts.young ? 1 : 0);
    return h('details', { class: 'itin-car-opts', open: n > 0 || this.carOptsOpen || null, ontoggle: (e) => { this.carOptsOpen = e.currentTarget.open; } },
      h('summary', {}, `Options${n ? ` (${n})` : ''}`), this.carOptionsInner());
  }


  carCard(r, i) {
    const { dep, arr } = this.carTimes(r);
    const hm = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const tags = r.tags.map((t, k) => h('span', { class: `itin-tag${k ? ' itin-tag-soft' : ''}` }, t));
    if (r.young) tags.push(h('span', { class: 'itin-tag itin-tag-soft' }, '🔰 Vitesses jeune permis'));
    if (r.closed) tags.unshift(h('span', { class: 'itin-tag itin-tag-closed' }, '⛔ Route fermée signalée'));
    const evs = (r.events || []).filter((e) => e.kind !== 'fermeture');
    if (evs.length) tags.push(h('span', { class: 'itin-tag itin-tag-traffic' }, `⚠ ${evs.length} événement${evs.length > 1 ? 's' : ''} sur la route`));
    const via = viaLabel(r);
    const c = r.cost;
    const bits = [distLabel(r.distM)];
    if (via) bits.push(`via ${via}`);
    if (r.gainM != null) bits.push(`↗ ${r.gainM} m`);
    const card = h('button', { class: 'itin-card itin-card-car', type: 'button', onclick: () => this.renderCarDetail(r) },
      h('div', { class: 'itin-card-top' },
        h('span', { class: 'itin-times' }, `${hm(dep)} → ${hm(arr)}`),
        h('span', { class: 'itin-dur' }, duration(Math.round(r.trafficDurS / 60)))),
      h('div', { class: 'itin-tags' }, tags),
      h('div', { class: 'itin-card-bottom' }, bits.join(' · ')),
      h('div', { class: 'itin-cost' }, h('span', { 'aria-hidden': 'true' }, '💶'),
        ` ${euros(c.eur)}`, this.passengers > 1 ? h('span', { class: 'itin-muted' }, ` · ${euros(c.perPerson)} / pers.`) : null,
        c.tollEur >= 0.5 ? h('span', { class: 'itin-muted' }, ` · dont péages ${euros(c.tollEur)}`) : null),
      h('div', { class: 'itin-co2' }, h('span', { 'aria-hidden': 'true' }, '🌱'), ` ${co2Label(c.kgPerPerson)} CO₂e / pers.`));
    if (i === 0) card.classList.add('itin-first');
    return card;
  }

  renderCarDetail(r) {
    this.root.classList.remove('itin-compact');
    this.carMapActive = false;
    this.carMapShown = false;
    this.root.classList.add('itin-detail');
    this.carBox.hidden = true;
    const { dep, arr } = this.carTimes(r);
    const hm = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const c = r.cost;
    const fuelLines = c.fuel.map((u) => h('li', {}, `${FUELS[u.fuel]?.label || u.fuel} : ${u.qty.toFixed(1).replace('.', ',')} ${FUELS[u.fuel]?.unit || 'L'} · ${euros(u.eur)}`));
    if (c.tollEur >= 0.01) fuelLines.push(h('li', {}, `Péages (~${Math.round(r.tollKm)} km à péage) : ${euros(c.tollEur)}`));
    const steps = r.steps.filter((s, k) => k === 0 || s.distM > 0 || s.type === 'arrive').map((s) => h('li', { class: 'itin-car-step' },
      h('span', { class: 'itin-car-arrow', 'aria-hidden': 'true' }, s.type === 'depart' ? '🚗' : maneuverArrowLite(s)),
      h('span', {}, h('span', {}, s.text), s.distM >= 50 ? h('small', { class: 'itin-muted' }, ` · puis ${distLabel(s.distM)}`) : null)));
    const evs = (r.events || []).map((e) => h('li', {}, `${EVENT_ICON[e.kind] || '⚠'} ${e.label || EVENT_LABEL[e.kind] || 'Événement'}`));
    const risk = r.risk / Math.max(1, r.distM / 1000);
    const riskLabel = risk < 0.55 ? 'faible' : risk < 0.85 ? 'moyen' : 'plus élevé';
    const start = h('button', { class: 'itin-go itin-start', type: 'button', onclick: () => this.startCarGuide(r) }, '➤ Démarrer le guidage voiture');
    this.mapSlot = (this.ctx.map || this.ctx.showMap) ? h('div', { class: 'itin-map-slot' }) : null;
    this.status.textContent = '';
    this.list.replaceChildren(
      h('div', { class: 'itin-tripbar' },
        h('button', { class: 'itin-tb-btn', type: 'button', 'aria-label': 'Autres trajets', onclick: () => this.backToResults() }, '‹'),
        h('button', { class: 'itin-tb-route', type: 'button', title: 'Modifier la recherche', onclick: () => this.backToResults() },
          h('span', {}, this.from.label), h('span', { class: 'itin-tb-arrow' }, '→'), h('span', {}, this.to.label))),
      this.mapSlot,
      h('div', { class: 'itin-summary' },
        h('div', { class: 'itin-summary-top' },
          h('span', { class: 'itin-times' }, `${hm(dep)} → ${hm(arr)}`),
          h('span', { class: 'itin-dur' }, duration(Math.round(r.trafficDurS / 60)))),
        h('div', { class: 'itin-tags' }, r.tags.map((t) => h('span', { class: 'itin-tag' }, t))),
        h('small', {}, `🚗 ${distLabel(r.distM)}`, viaLabel(r) ? ` via ${viaLabel(r)}` : '',
          ` · sans trafic ${duration(Math.round(r.durS / 60))}`, r.motorwayKm >= 1 ? ` · ${Math.round(r.motorwayKm)} km de voie rapide` : ''),
        h('div', { class: 'itin-car-sum' },
          h('span', {}, '💶 ', h('strong', {}, euros(c.eur)), this.passengers > 1 ? ` (${euros(c.perPerson)} / pers.)` : ''),
          r.gainM != null ? h('span', {}, `⛰ ↗ ${r.gainM} m`) : null,
          h('span', {}, `🌱 ${co2Label(c.kgPerPerson)} / pers.`)),
        h('div', { class: 'itin-start-wrap' }, start)),
      h('details', { class: 'itin-co2-box' },
        h('summary', {}, h('span', { 'aria-hidden': 'true' }, '💶'),
          h('span', {}, h('strong', {}, euros(c.eur)), this.passengers > 1 ? ` · ${euros(c.perPerson)} par personne (${this.passengers})` : ''),
          h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' })),
        h('ul', { class: 'itin-car-list' }, fuelLines),
        h('p', { class: 'itin-muted' }, `Avec ${carLabel(this.car)}. Estimation : consommation moyenne, dénivelé, charge et trafic compris.`)),
      h('details', { class: 'itin-co2-box' },
        h('summary', {}, h('span', { 'aria-hidden': 'true' }, '⛰'),
          h('span', {}, r.gainM != null ? `Dénivelé : ↗ ${r.gainM} m · ↘ ${r.lossM} m` : 'Dénivelé indisponible', ` · risque d'accident ${riskLabel}`),
          h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' })),
        r.profile ? elevationSvg(r.profile) : null,
        h('p', { class: 'itin-muted' }, 'Risque relatif selon le type de route (les voies rapides sont les plus sûres au km, d\'après l\'ONISR) et les accidents signalés.')),
      evs.length ? h('details', { class: 'itin-ride-alert', open: true },
        h('summary', {}, h('span', { 'aria-hidden': 'true' }, '⚠'), h('span', {}, `Sur la route : ${evs.length} événement${evs.length > 1 ? 's' : ''}`), h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' })),
        h('ul', { class: 'itin-car-list' }, evs)) : null,
      this.stationsBox(r),
      h('h2', { class: 'itin-trip-title' }, 'Étapes du trajet'),
      h('ol', { class: 'itin-car-steps' }, steps),
    );
    this.body.scrollTop = 0;
    const draw = () => this.drawCarOnMap(r, { fit: true });
    if (this.mapSlot) this.showMapOnly({ into: this.mapSlot }).then(draw).catch(() => {});
    else draw();
  }

  // Stations-service à moins d'1 km du tracé, les moins chères pour le carburant de la voiture
  stationsBox(r) {
    const car = this.car;
    if (car?.powertrain === 'elec') return null;
    const fuel = car ? (car.powertrain === 'bicarbu' && car.useFuel2 ? car.fuel2 : car.fuel) : 'e10';
    if (!FUEL_LABEL[fuel]) return null;
    const list = h('ol', { class: 'itin-car-list itin-st-list' }, h('li', { class: 'itin-muted' }, 'Recherche des stations…'));
    const box = h('details', { class: 'itin-co2-box' },
      h('summary', {}, h('span', { 'aria-hidden': 'true' }, '⛽'), h('span', {}, `Stations sur le trajet (${FUEL_LABEL[fuel]})`), h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' })),
      list, h('p', { class: 'itin-muted' }, 'À moins d\'1 km de l\'itinéraire, les moins chères d\'abord. Prix officiels prix-carburants.gouv.fr.'));
    stationsAlong(r, fuel, 1).then((st) => {
      if (!box.isConnected && !list.isConnected) return;
      const top = st.slice(0, 6);
      list.replaceChildren(...(top.length ? top.map((s, k) => h('li', {},
        h('strong', {}, priceLabel(s.price)), ` · ${s.address || 'Station'}, ${s.city}`,
        h('small', { class: 'itin-muted' }, ` · au km ${Math.round(s.alongM / 1000)}${s.offM > 150 ? ` (détour ${distLabel(s.offM * 2)})` : ''} · ${freshness(s.updated[fuel])}`),
        k === 0 && this.car ? h('small', { class: 'itin-muted' }, ` · plein de 40 L : ${euros(s.price * 40)}`) : null))
        : [h('li', { class: 'itin-muted' }, 'Aucune station trouvée le long du trajet.')]));
      if (top.length) box.querySelector('summary span:nth-child(2)').textContent = `Stations sur le trajet (${FUEL_LABEL[fuel]}) · dès ${priceLabel(top[0].price)}`;
      this.drawStations(top);
    }).catch(() => list.replaceChildren(h('li', { class: 'itin-muted' }, 'Prix des carburants indisponibles pour le moment.')));
    return box;
  }

  drawStations(list) {
    const map = this.ctx.map;
    if (!map) return;
    const data = { type: 'FeatureCollection', features: list.map((s) => ({ type: 'Feature', properties: { price: s.price.toFixed(3).replace('.', ',') }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) };
    whenStyleReady(map, () => {
      if (map.getSource('itin-carp-st')) { map.getSource('itin-carp-st').setData(data); return; }
      map.addSource('itin-carp-st', { type: 'geojson', data });
      map.addLayer({ id: 'itin-carp-st', type: 'circle', source: 'itin-carp-st', paint: { 'circle-radius': 6, 'circle-color': '#f59e0b', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'itin-carp-st-label', type: 'symbol', source: 'itin-carp-st', minzoom: 10,
        layout: { 'text-field': ['concat', '⛽ ', ['get', 'price']], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-offset': [0, -1.2], 'text-optional': true },
        paint: { 'text-color': '#92400e', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
    });
  }

  // Carte sans trajet en transports (le détail voiture dessine ses propres couches)
  async showMapOnly({ into }) {
    this.removeMap();
    await this.ctx.showMap?.();
    const holder = this.c.querySelector(':scope > .itin-map');
    if (into && holder) {
      if (!into.isConnected) { holder.remove(); return; }
      into.append(holder);
    }
    this.ctx.map?.resize();
  }

  async drawCarOnMap(r, { fit, bubbles = false }) {
    const map = this.ctx.map;
    if (!map || !r) return;
    const all = this.carRoutes || [];
    const alts = all.filter((o) => o !== r);
    const lines = { type: 'FeatureCollection', features: [
      ...alts.map((o) => ({ type: 'Feature', properties: { kind: 'alt', idx: all.indexOf(o) }, geometry: { type: 'LineString', coordinates: o.coords } })),
      { type: 'Feature', properties: { kind: 'main', idx: all.indexOf(r) }, geometry: { type: 'LineString', coordinates: r.coords } },
    ] };
    if (bubbles) this.drawBubbles(r); else this.clearBubbles();
    const pts = { type: 'FeatureCollection', features: [
      ...this.viaPlaces().map((v) => ({ type: 'Feature', properties: { kind: 'via' }, geometry: { type: 'Point', coordinates: [v.lon, v.lat] } })),
      { type: 'Feature', properties: { kind: 'from' }, geometry: { type: 'Point', coordinates: [this.from.lon, this.from.lat] } },
      { type: 'Feature', properties: { kind: 'to' }, geometry: { type: 'Point', coordinates: [this.to.lon, this.to.lat] } },
    ] };
    await new Promise((resolve) => whenStyleReady(map, () => {
      // les couches transports s'effacent derrière la voiture
      for (const id of LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
      if (map.getSource('itin-carp')) {
        map.getSource('itin-carp').setData(lines);
        map.getSource('itin-carp-pts').setData(pts);
      } else {
        map.addSource('itin-carp', { type: 'geojson', data: lines });
        map.addSource('itin-carp-pts', { type: 'geojson', data: pts });
        map.addLayer({ id: 'itin-carp-alt', type: 'line', source: 'itin-carp', filter: ['==', ['get', 'kind'], 'alt'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#94a3b8', 'line-width': 5, 'line-opacity': 0.8 } });
        map.addLayer({ id: 'itin-carp-casing', type: 'line', source: 'itin-carp', filter: ['==', ['get', 'kind'], 'main'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0b3d91', 'line-width': 10 } });
        map.addLayer({ id: 'itin-carp-line', type: 'line', source: 'itin-carp', filter: ['==', ['get', 'kind'], 'main'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#3b82f6', 'line-width': 6 } });
        // zone de toucher large et invisible pour choisir un itinéraire sur la carte
        map.addLayer({ id: 'itin-carp-hit', type: 'line', source: 'itin-carp', filter: ['==', ['get', 'kind'], 'alt'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 24 } });
        map.addLayer({ id: 'itin-carp-ends', type: 'circle', source: 'itin-carp-pts',
          paint: { 'circle-radius': ['match', ['get', 'kind'], 'via', 6, 8], 'circle-color': ['match', ['get', 'kind'], 'from', '#22c55e', 'via', '#f59e0b', '#0b1526'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
      }
      for (const id of CAR_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
      if (fit) {
        const all = [...r.coords, ...alts.flatMap((o) => o.coords)];
        const b = all.reduce((acc, [x, y]) => [Math.min(acc[0], x), Math.min(acc[1], y), Math.max(acc[2], x), Math.max(acc[3], y)], [180, 90, -180, -90]);
        map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 50, maxZoom: 16, duration: 600 });
      }
      resolve();
    }));
  }

  hideCarOnMap() {
    this.root?.classList.remove('itin-compact');
    this.carMapActive = false;
    this.carMapShown = false;
    this.clearBubbles();
    const map = this.ctx.map;
    if (!map) return;
    for (const id of CAR_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
    for (const id of LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
  }

  async startCarGuide(r) {
    this.stopGuide();
    this.guiding = r;
    this.root.hidden = true;
    this.c.classList.add('guiding');
    this.c.closest('.view')?.classList.add('with-map');
    if (this.ctx.map || this.ctx.showMap) await this.showMapOnly({}).catch(() => {});
    if (this.guiding !== r) return;
    this.hideCarOnMap();
    for (const id of LAYERS) if (this.ctx.map?.getLayer(id)) this.ctx.map.setLayoutProperty(id, 'visibility', 'none');
    this.guide = startCarGuidance({
      host: this.c, route: r, from: this.from, to: this.to, map: this.ctx.map, h, options: this.carOpts, vias: this.viaPlaces(),
      onExit: () => { this.stopGuide(); this.renderCarDetail(r); },
    });
  }

  // ---------- coût des tickets (estimation, voir car.js)
  fare(j) {
    try { return transitFare(j, (l) => legKm(this.graph, l), this.passengers); } catch { return null; }
  }

  fareLine(j) {
    const f = this.fare(j);
    if (!f || (!f.eur && !f.unknown)) return null;
    return h('div', { class: 'itin-cost', title: 'Estimation : tickets à l\'unité plein tarif' }, h('span', { 'aria-hidden': 'true' }, '🎫'),
      f.eur ? ` ~${euros(f.eur)}` : ' Tarif inconnu',
      this.passengers > 1 && f.eur ? h('span', { class: 'itin-muted' }, ` pour ${this.passengers} pers.`) : null,
      f.unknown && f.eur ? h('span', { class: 'itin-muted' }, ' · hors traversée') : null);
  }

  // ---------- écran 2 : résultats
  // Minutes avant le départ si le trajet part aujourd'hui dans moins de 90 min, sinon null.
  startsIn(j) {
    if (!this.day) return null;
    const m = Math.round(j.depMin - (Date.now() - this.day.getTime()) / 60000);
    return m >= 0 && m < 90 ? m : null;
  }

  // Frise proportionnelle aux durées : marche (pointillés), attente (gris clair), véhicules (couleur de ligne).
  timeline(j) {
    const segs = [];
    let t = j.depMin;
    for (const l of j.legs) {
      if (l.dep > t) segs.push(['wait', l.dep - t]);
      segs.push(l.mode === 'walk' ? ['walk', Math.max(1, l.arr - l.dep)] : ['ride', Math.max(1, l.arr - l.dep), l.route]);
      t = Math.max(t, l.arr);
    }
    return h('div', { class: 'itin-bar', 'aria-hidden': 'true' }, segs.map(([kind, min, route]) => h('span', {
      class: `itin-seg itin-seg-${kind}`,
      style: { flexGrow: String(min), background: kind === 'ride' ? (route.color || '#5b6b80') : null },
    })));
  }

  // Pastilles du trajet : 🚶 › 🚊 A › 🚌 5
  legChips(j) {
    const parts = [];
    j.legs.forEach((l, k) => {
      if (k) parts.push(h('span', { class: 'itin-chev' }, '›'));
      if (l.mode === 'walk') parts.push(h('span', { class: 'itin-walk' }, walkIcon(), l.minutes >= 3 ? h('small', {}, l.minutes) : null));
      else parts.push(h('span', { class: 'itin-mode' }, h('span', { class: 'itin-micon', 'aria-label': MODE[l.route.type] || 'Bus' }, ICON[l.route.type] || '🚌'), badge(l.route)));
    });
    return parts;
  }

  sorted(journeys) {
    const by = {
      dep: (a, b) => a.depMin - b.depMin || a.arrMin - b.arrMin,
      dur: (a, b) => (a.arrMin - a.depMin) - (b.arrMin - b.depMin) || a.arrMin - b.arrMin,
      transfers: (a, b) => a.transfers - b.transfers || a.arrMin - b.arrMin,
      walk: (a, b) => walkDist(a) - walkDist(b) || a.arrMin - b.arrMin,
    }[this.sort] || (() => 0);
    return [...journeys].sort(by);
  }

  renderResults(journeys, walkOnly, { origins, targets }) {
    this.root.classList.remove('itin-detail');
    this.root.classList.add('itin-has-results');
    this.lastRender = [journeys, walkOnly, { origins, targets }];
    this.showLists();
    this.hideCarOnMap();
    const fastest = Math.min(...journeys.map((j) => j.arrMin - j.depMin));
    const cards = this.sorted(journeys).map((j, i) => {
      const parts = this.legChips(j);
      const firstRide = j.legs.find((l) => l.mode === 'transit');
      const soon = this.startsIn(j);
      const walked = walkDist(j);
      const tags = [];
      if (journeys.length > 1 && j.arrMin - j.depMin === fastest && journeys.some((o) => o.arrMin - o.depMin > fastest)) tags.push(h('span', { class: 'itin-tag' }, 'Le plus rapide'));
      // correspondance la plus fragile du trajet (protection des derniers départs)
      const weak = transferChecks(this.graph, j, this.day, (l) => l.lateBy || 0)
        .sort((a, b) => (a.level === 'risk' ? 0 : a.level === 'warn' ? 1 : 2) - (b.level === 'risk' ? 0 : b.level === 'warn' ? 1 : 2) || b.last - a.last)[0];
      if (weak && weak.level !== 'ok') {
        tags.push(h('span', { class: `itin-tag itin-tag-tr-${weak.last ? 'risk' : weak.level}` },
          weak.last ? '⚠ Dernier départ : correspondance risquée' : weak.level === 'risk' ? 'Correspondance risquée' : 'Correspondance serrée'));
      }
      if (j.lateBy != null) tags.push(h('span', { class: 'itin-tag itin-tag-late' }, j.lateBy >= 1 ? `Votre bus · retard ${Math.round(j.lateBy)} min${j.lateLive ? ' (temps réel)' : ''}` : 'Votre bus · temps réel'));
      if (soon != null) tags.push(h('span', { class: 'itin-tag itin-tag-soon' }, soon === 0 ? 'Maintenant' : `Dans ${soon} min`));
      if (j.legs.some((l) => this.alertsFor(l).length)) tags.push(h('span', { class: 'itin-tag itin-tag-traffic' }, '⚠ Info trafic'));
      const skipped = j.legs.reduce((n, l) => n + (l.stops || []).filter((st) => st.closed).length, 0);
      if (skipped) tags.push(h('span', { class: 'itin-tag itin-tag-closed' }, `${skipped} arrêt${skipped > 1 ? 's' : ''} non desservi${skipped > 1 ? 's' : ''} sur le trajet`));
      const card = h('button', { class: 'itin-card', type: 'button', onclick: () => this.renderDetail(j) },
        h('div', { class: 'itin-card-top' },
          h('span', { class: 'itin-times' }, `${timeLabel(j.depMin)} → ${timeLabel(j.arrMin)}`),
          h('span', { class: 'itin-dur' }, duration(j.arrMin - j.depMin))),
        tags.length ? h('div', { class: 'itin-tags' }, tags) : null,
        h('div', { class: 'itin-legs' }, parts),
        this.timeline(j),
        h('div', { class: 'itin-card-bottom' },
          firstRide ? `Départ ${fmtTime(firstRide.dep)} de ${this.graph.stops[firstRide.from].name}` : '',
          ' · ', j.transfers === 0 ? 'Direct' : `${j.transfers} correspondance${j.transfers > 1 ? 's' : ''}`,
          walked >= 50 ? ` · ${distLabel(walked)} à pied` : ''),
        this.fareLine(j),
        this.co2Line(j),
      );
      if (i === 0) card.classList.add('itin-first');
      return card;
    });
    const walkWins = walkOnly && (!journeys.length || (this.arriveBy
      ? walkOnly.walk <= fastest
      : walkOnly.depMin + walkOnly.walk <= Math.min(...journeys.map((j) => j.arrMin))));
    if (walkWins) {
      cards.unshift(h('div', { class: 'itin-card itin-card-walk' },
        h('div', { class: 'itin-card-top' }, h('span', { class: 'itin-times' }, '🚶 À pied'), h('span', { class: 'itin-dur' }, duration(walkOnly.walk))),
        h('div', { class: 'itin-card-bottom' }, `${distLabel(walkOnly.dist * 1.25)} environ`),
        h('div', { class: 'itin-co2' }, h('span', { 'aria-hidden': 'true' }, '🌱'), ' 0 g CO₂e · aucune émission')));
    }
    if (journeys.length > 1) {
      cards.unshift(h('div', { class: 'itin-sorts', role: 'radiogroup', 'aria-label': 'Trier les trajets' }, SORTS.map(([key, label]) => h('button', {
        class: `itin-chip${this.sort === key ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(this.sort === key),
        onclick: () => { this.sort = key; this.renderResults(...this.lastRender); },
      }, label))));
    }
    const b = this.blocked;
    if (b && (b.closedCount || b.cancelledCount)) {
      const bits = [];
      if (b.closedCount) bits.push(`${b.closedCount} arrêt${b.closedCount > 1 ? 's' : ''} non desservi${b.closedCount > 1 ? 's' : ''}`);
      if (b.suspended.length) bits.push(`ligne${b.suspended.length > 1 ? 's' : ''} ${b.suspended.join(', ')} interrompue${b.suspended.length > 1 ? 's' : ''}`);
      else if (b.cancelledCount) bits.push('courses supprimées');
      cards.push(h('p', { class: 'itin-traffic-note' }, `⚠ Info trafic prise en compte : ${bits.join(', ')}.`));
    }
    this.list.replaceChildren(...cards);
    if (journeys.length) {
      this.status.textContent = this.arriveBy ? `Arrivée avant ${fmtTime(Math.round((new Date(this.when.value) - this.day) / 60000))}` : '';
      this.drawOnMap(this.sorted(journeys)[0], { fit: false });
    } else if (!origins.length) {
      this.status.textContent = 'Aucun arrêt desservi près du départ.';
    } else if (!targets.length) {
      this.status.textContent = 'Aucun arrêt desservi près de l\'arrivée.';
    } else {
      this.status.textContent = this.arriveBy
        ? 'Aucun trajet n\'arrive à temps. Essayez une heure plus tardive.'
        : 'Aucun trajet trouvé dans les prochaines heures. Essayez une autre heure ou un arrêt voisin.';
    }
    if (journeys.length) {
      const earlier = this.arriveBy;
      this.list.append(h('button', { class: 'itin-more', type: 'button', onclick: () => {
        const d = new Date(this.day);
        if (earlier) d.setMinutes(Math.min(...journeys.map((j) => j.arrMin)) - 1);
        else d.setMinutes(journeys[journeys.length - 1].depMin + 1);
        this.when.value = toLocalInput(d);
        this.search();
      } }, earlier ? 'Trajets plus tôt' : 'Trajets suivants'));
    }
  }

  // ---------- écran 3 : détail d'un trajet
  renderDetail(j) {
    this.root.classList.add('itin-detail'); // l'en-tête de recherche laisse la place au trajet
    this.carBox.hidden = true;
    this.hideCarOnMap();
    const g = this.graph;
    const stopName = (i) => (i == null ? null : g.stops[i].name);
    const fromLabel = this.from.label;
    const toLabel = this.to.label;
    const row = (cls, time, dot, ...content) => h('li', { class: `itin-tl ${cls}` },
      h('span', { class: 'itin-tl-time' }, time), h('span', { class: 'itin-tl-dot', 'aria-hidden': 'true' }, dot), h('div', { class: 'itin-tl-main' }, ...content));
    const steps = [row('itin-tl-end', fmtTime(j.depMin), null, h('strong', {}, fromLabel))];
    const checks = transferChecks(g, j, this.day, (l) => l.lateBy || 0);
    j.legs.forEach((l, k) => {
      if (l.mode === 'walk') {
        const dest = l.to == null ? toLabel : l.to === l.from ? `l'autre quai de ${stopName(l.to)}` : stopName(l.to);
        steps.push(row('itin-tl-walk', '', walkIcon('itin-walk-chip'),
          h('span', {}, h('strong', {}, `${walkMinutes(l.dist)} min à pied`), h('span', { class: 'itin-muted' }, ` · ${distLabel(l.dist * 1.25)}`)),
          h('small', {}, `jusqu'à ${dest}`)));
        return;
      }
      // correspondance intelligente : battement (attente réelle, marche déduite) vert ≥ 5 min, orange 2-4,
      // rouge < 2, et repli si on la rate (prochain départ, ou alerte « dernier départ »)
      const tc = checks.find((c) => c.k === k);
      if (tc) {
        steps.push(row('itin-tl-wait', '', '⏱',
          h('span', { class: `itin-wait itin-wait-${tc.level}` }, transferLabel(tc)),
          tc.last
            ? h('small', { class: tc.level === 'ok' ? 'itin-muted' : 'itin-wait-note-risk' }, `Dernier départ de la ligne ${l.route.short_name || ''} aujourd'hui : pas de repli si vous le manquez.`)
            : tc.level !== 'ok' && tc.alt != null ? h('small', { class: 'itin-muted' }, `Si vous le manquez : prochain départ à ${fmtTime(tc.alt)}.`) : null));
      }
      const inner = l.stops.slice(1, -1);
      const shut = inner.filter((st) => st.closed).length;
      const color = l.route.color || '#5b6b80';
      const stopRow = (cls, time, ...name) => h('li', { class: `itin-rs ${cls}` },
        h('span', { class: 'itin-rs-time' }, time), h('span', { class: 'itin-rs-gut', 'aria-hidden': 'true' }), h('div', { class: 'itin-rs-name' }, ...name));
      const stopsList = h('ol', { class: 'itin-ride-stops' });
      const toggle = inner.length ? h('button', {
        class: 'itin-rs-more', type: 'button', 'aria-expanded': 'false',
        onclick: (e) => {
          const open = stopsList.classList.toggle('open');
          e.currentTarget.setAttribute('aria-expanded', String(open));
        },
      }, h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' }),
      h('span', {}, `${inner.length} arrêt${inner.length > 1 ? 's' : ''} · ${duration(l.arr - l.dep)}`,
        shut ? h('span', { class: 'itin-rs-shut' }, ` · dont ${shut} non desservi${shut > 1 ? 's' : ''}`) : null)) : null;
      stopsList.append(
        stopRow('itin-rs-board', fmtTime(l.dep), h('small', {}, 'Monter à'), h('strong', {}, stopName(l.from))),
        inner.length ? stopRow('itin-rs-toggle', '', toggle) : '',
        ...inner.map((st) => stopRow(`itin-rs-stop${st.closed ? ' itin-rs-closed' : ''}`, st.closed ? '' : fmtTime(st.time),
          h('span', { class: 'itin-rs-label' }, stopName(st.stop)),
          st.closed ? h('span', { class: 'itin-rs-badge' }, 'Non desservi') : null)),
        stopRow('itin-rs-alight', fmtTime(l.arr), h('small', {}, 'Descendre à'), h('strong', {}, stopName(l.to))),
      );
      const alerts = this.alertsFor(l);
      const ride = h('li', { class: 'itin-ride', style: { '--line': color } },
        h('div', { class: 'itin-ride-head' },
          h('span', { class: 'itin-micon' }, ICON[l.route.type] || '🚌'), badge(l.route),
          h('span', { class: 'itin-ride-dir' }, h('small', {}, 'Direction'), h('strong', {}, l.headsign),
            h('small', {}, `${MODE[l.route.type] || 'Bus'} · ${l.net.name}`))),
        alerts.length ? h('details', { class: 'itin-ride-alert' },
          h('summary', {}, h('span', { 'aria-hidden': 'true' }, '⚠'),
            h('span', {}, alerts.length > 1 ? `Info trafic : ${alerts.length} perturbations sur ce trajet` : cleanTitle(alerts[0].title || alerts[0].text)),
            h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' })),
          alerts.map((a) => h('div', { class: 'itin-ride-alert-item' },
            alerts.length > 1 ? h('strong', {}, cleanTitle(a.title)) : null,
            a.text ? h('p', {}, a.text.replace(/\s+\|\s+/g, '\n').trim()) : null))) : null,
        stopsList);
      steps.push(ride);
    });
    steps.push(row('itin-tl-end itin-tl-dest', fmtTime(j.arrMin), null, h('strong', {}, toLabel)));

    const soon = this.startsIn(j);
    const start = h('button', { class: 'itin-go itin-start', type: 'button', onclick: () => this.startGuide(j) },
      '➤ Démarrer le guidage', soon != null ? h('small', {}, soon === 0 ? 'Départ maintenant' : `Départ dans ${soon} min`) : null);
    this.mapSlot = (this.ctx.map || this.ctx.showMap) ? h('div', { class: 'itin-map-slot' }) : null;
    this.status.textContent = '';
    this.list.replaceChildren(
      h('div', { class: 'itin-tripbar' },
        h('button', { class: 'itin-tb-btn', type: 'button', 'aria-label': 'Autres trajets', onclick: () => this.backToResults() }, '‹'),
        h('button', { class: 'itin-tb-route', type: 'button', title: 'Modifier la recherche', onclick: () => this.backToResults() },
          h('span', {}, fromLabel), h('span', { class: 'itin-tb-arrow' }, '→'), h('span', {}, toLabel)),
        navigator.share ? h('button', { class: 'itin-tb-btn', type: 'button', 'aria-label': 'Partager', onclick: () => this.share(j) }, '⤴') : null),
      this.mapSlot,
      h('div', { class: 'itin-summary' },
        h('div', { class: 'itin-summary-top' },
          h('span', { class: 'itin-times' }, `${timeLabel(j.depMin)} → ${timeLabel(j.arrMin)}`),
          h('span', { class: 'itin-dur' }, duration(j.arrMin - j.depMin))),
        h('div', { class: 'itin-legs' }, this.legChips(j)),
        this.timeline(j),
        h('small', {}, j.transfers === 0 ? 'Direct' : `${j.transfers} correspondance${j.transfers > 1 ? 's' : ''}`,
          walkDist(j) >= 50 ? ` · ${distLabel(walkDist(j))} à pied` : '', ' · horaires théoriques'),
        this.fareLine(j),
        this.co2Detail(j),
        h('div', { class: 'itin-start-wrap' }, start)),
      h('h2', { class: 'itin-trip-title' }, 'Étapes du trajet'),
      h('ol', { class: 'itin-trip' }, steps),
    );
    this.body.scrollTop = 0;
    if (this.mapSlot) this.showMap(j, { fit: true, into: this.mapSlot }).catch(() => {});
    else this.drawOnMap(j, { fit: true });
  }

  // ---------- empreinte carbone (facteurs ADEME, voir co2.js)
  co2(j) {
    if (!this.co2Cache) this.co2Cache = new WeakMap();
    let c = this.co2Cache.get(j);
    if (!c) {
      try { c = journeyCo2(this.graph, j, this.from, this.to); } catch { c = null; }
      this.co2Cache.set(j, c);
    }
    return c;
  }

  co2Line(j) {
    const c = this.co2(j);
    if (!c) return null;
    const cmp = carComparison(c);
    return h('div', { class: 'itin-co2', title: 'Émissions par personne, d\'après l\'ADEME (Impact CO2)' },
      h('span', { 'aria-hidden': 'true' }, '🌱'), ` ${co2Label(c.kg)} CO₂e`, cmp ? h('span', { class: 'itin-muted' }, ` · ${cmp}`) : null);
  }

  co2Detail(j) {
    const c = this.co2(j);
    if (!c) return null;
    const cmp = carComparison(c);
    return h('details', { class: 'itin-co2-box' },
      h('summary', {}, h('span', { 'aria-hidden': 'true' }, '🌱'),
        h('span', {}, h('strong', {}, `${co2Label(c.kg)} CO₂e`), cmp ? ` · ${cmp}` : ''),
        h('span', { class: 'itin-rs-chev', 'aria-hidden': 'true' })),
      h('p', {}, `En voiture thermique seul : ${co2Label(c.carKg)} CO₂e`,
        c.saved >= 0.01 ? `, soit ${co2Label(c.saved)} évités en prenant les transports.` : '.'),
      h('p', { class: 'itin-muted' },
        `Estimation par personne pour environ ${Math.max(1, Math.round(c.km + c.unknownKm))} km en transport,`,
        ' fabrication des véhicules et infrastructures comprises',
        c.unknownKm >= 0.5 ? ' (traversée en bateau non comptée)' : '',
        '. Facteurs d\'émission : ', h('a', { href: CO2_SOURCE, target: '_blank', rel: 'noopener' }, 'ADEME, Impact CO2'), '.'));
  }

  // Alertes d'info trafic qui concernent ce tronçon (mémorisées par tronçon).
  alertsFor(l) {
    if (l.mode !== 'transit' || !this.traffic?.size) return [];
    let list = this.legAlertCache?.get(l);
    if (!list) {
      list = legAlerts(this.graph, l, this.traffic.get(l.net.id), this.day);
      this.legAlertCache?.set(l, list);
    }
    return list;
  }

  backToResults() {
    this.removeMap();
    this.root.classList.remove('itin-detail');
    if (this.lastRender) this.renderResults(...this.lastRender);
    else { this.list.replaceChildren(); this.showLists(); }
    if (this.travel === 'car' && this.carRoutes?.length) this.renderCar();
  }

  // Affiche la carte (une seule à la fois) : au-dessus de l'écran, ou dans `into` (détail du trajet).
  async showMap(j, { fit = true, into = null } = {}) {
    this.removeMap();
    await this.ctx.showMap?.();
    const holder = this.c.querySelector(':scope > .itin-map');
    if (into && holder) {
      if (!into.isConnected) { holder.remove(); return; }
      into.append(holder);
    }
    this.ctx.map?.resize();
    await this.drawOnMap(j, { fit });
  }

  removeMap() {
    this.c.querySelectorAll('.itin-map').forEach((el) => el.remove());
  }

  share(j) {
    const lines = [`Trajet ${this.from.label} → ${this.to.label}`, `${timeLabel(j.depMin)} → ${timeLabel(j.arrMin)} (${duration(j.arrMin - j.depMin)})`];
    for (const l of j.legs) {
      if (l.mode === 'walk') lines.push(`🚶 ${walkMinutes(l.dist)} min à pied jusqu'à ${l.to == null ? this.to.label : this.graph.stops[l.to].name}`);
      else lines.push(`${ICON[l.route.type] || '🚌'} ${fmtTime(l.dep)} ${l.route.short_name || MODE[l.route.type] || ''} direction ${l.headsign}, de ${this.graph.stops[l.from].name} à ${this.graph.stops[l.to].name} (${fmtTime(l.arr)})`);
    }
    lines.push('Horaires théoriques, via WestGo');
    navigator.share({ title: 'Mon trajet', text: lines.join('\n') }).catch(() => {});
  }

  // ---------- écran 4 : guidage GPS
  async startGuide(j) {
    this.stopGuide();
    this.guiding = j;
    this.root.hidden = true;
    this.c.classList.add('guiding');
    this.c.closest('.view')?.classList.add('with-map');
    if (this.ctx.map || this.ctx.showMap) await this.showMap(j, { fit: false }).catch(() => {});
    if (this.guiding !== j) return;
    this.guide = startGuidance({
      host: this.c, journey: j, graph: this.graph, day: this.day, from: this.from, to: this.to,
      map: this.ctx.map, ui: { h, badge, ICON, MODE },
      onExit: () => { this.stopGuide(); this.renderDetail(j); },
      onReplan: (p) => {
        this.stopGuide();
        this.late = p.late || null; // bus attendu encore rattrapable : reste proposé par le calcul
        this.setPlace('from', { kind: 'position', label: 'Ma position', lat: p.lat, lon: p.lon });
        this.mode.value = 'dep';
        this.when.value = toLocalInput(new Date());
        this.search();
      },
    });
  }

  stopGuide() {
    this.guide?.stop();
    this.guide = null;
    this.guiding = null;
    if (!this.root) return;
    this.root.hidden = false;
    this.c.classList.remove('guiding');
    this.c.closest('.view')?.classList.remove('with-map');
    this.removeMap();
  }

  // ---------- carte
  async journeyGeoJSON(j) {
    const g = this.graph;
    const pt = (i, plat = null) => [plat?.lon ?? g.stops[i].lon, plat?.lat ?? g.stops[i].lat];
    const features = [];
    const points = [];
    for (const [k, l] of j.legs.entries()) {
      if (l.mode === 'walk') {
        // la marche part du quai de descente et va au quai de montée (tram séparé des bus du même nom)
        const prev = j.legs[k - 1]?.mode === 'transit' ? j.legs[k - 1] : null;
        const next = j.legs[k + 1]?.mode === 'transit' ? j.legs[k + 1] : null;
        const a = l.from == null ? [this.from.lon, this.from.lat] : pt(l.from, prev?.stops[prev.stops.length - 1]?.plat);
        const b = l.to == null ? [this.to.lon, this.to.lat] : pt(l.to, next?.stops[0]?.plat);
        features.push({ type: 'Feature', properties: { kind: 'walk' }, geometry: { type: 'LineString', coordinates: [a, b] } });
        continue;
      }
      let coords = l.stops.map((s) => pt(s.stop, s.plat));
      const shapes = l.pattern.shape != null ? await loadShapes(l.net) : null;
      const enc = shapes?.[l.pattern.shape];
      if (enc) {
        const line = decodePolyline(enc);
        const nearest = (c, from) => {
          let best = -1;
          let bd = Infinity;
          for (let i = from; i < line.length; i++) {
            const d = (line[i][0] - c[0]) ** 2 + (line[i][1] - c[1]) ** 2;
            if (d < bd) { bd = d; best = i; }
          }
          return best;
        };
        const a = nearest(coords[0], 0);
        const b = nearest(coords[coords.length - 1], Math.max(a, 0));
        if (a >= 0 && b > a) coords = [coords[0], ...line.slice(a, b + 1), coords[coords.length - 1]];
      }
      features.push({ type: 'Feature', properties: { kind: 'ride', color: l.route.color || '#5b6b80' }, geometry: { type: 'LineString', coordinates: coords } });
      for (const st of l.stops.slice(1, -1)) {
        points.push({ type: 'Feature', properties: { kind: 'inner', color: l.route.color || '#5b6b80', name: g.stops[st.stop].name }, geometry: { type: 'Point', coordinates: pt(st.stop, st.plat) } });
      }
      for (const st of [l.stops[0], l.stops[l.stops.length - 1]]) {
        points.push({ type: 'Feature', properties: { kind: 'stop', color: l.route.color || '#5b6b80', name: g.stops[st.stop].name }, geometry: { type: 'Point', coordinates: pt(st.stop, st.plat) } });
      }
    }
    points.push({ type: 'Feature', properties: { kind: 'from' }, geometry: { type: 'Point', coordinates: [this.from.lon, this.from.lat] } });
    points.push({ type: 'Feature', properties: { kind: 'to' }, geometry: { type: 'Point', coordinates: [this.to.lon, this.to.lat] } });
    return { lines: { type: 'FeatureCollection', features }, points: { type: 'FeatureCollection', features: points } };
  }

  async drawOnMap(j, { fit }) {
    const map = this.ctx.map;
    if (!map || !j) return;
    const token = (this.drawToken = {});
    const { lines, points } = await this.journeyGeoJSON(j);
    if (token !== this.drawToken) return;
    const apply = () => {
      if (map.getSource('itin-lines')) {
        map.getSource('itin-lines').setData(lines);
        map.getSource('itin-points').setData(points);
      } else {
        map.addSource('itin-lines', { type: 'geojson', data: lines });
        map.addSource('itin-points', { type: 'geojson', data: points });
        map.addLayer({ id: 'itin-walk', type: 'line', source: 'itin-lines', filter: ['==', ['get', 'kind'], 'walk'],
          layout: { 'line-cap': 'round' }, paint: { 'line-color': '#5b6b80', 'line-width': 4, 'line-dasharray': [0.2, 1.8] } });
        map.addLayer({ id: 'itin-casing', type: 'line', source: 'itin-lines', filter: ['==', ['get', 'kind'], 'ride'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 10 } });
        map.addLayer({ id: 'itin-line', type: 'line', source: 'itin-lines', filter: ['==', ['get', 'kind'], 'ride'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 6 } });
        // arrêts intermédiaires : petits points, nom affiché en zoomant
        map.addLayer({ id: 'itin-inner', type: 'circle', source: 'itin-points', filter: ['==', ['get', 'kind'], 'inner'],
          paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 2, 15, 5], 'circle-color': '#ffffff', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 2 } });
        map.addLayer({ id: 'itin-labels', type: 'symbol', source: 'itin-points', minzoom: 13.5, filter: ['in', ['get', 'kind'], ['literal', ['inner', 'stop']]],
          layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0.9, 0], 'text-anchor': 'left', 'text-optional': true },
          paint: { 'text-color': '#0b1526', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 } });
        map.addLayer({ id: 'itin-points', type: 'circle', source: 'itin-points', filter: ['==', ['get', 'kind'], 'stop'],
          paint: { 'circle-radius': 6, 'circle-color': '#ffffff', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 3 } });
        map.addLayer({ id: 'itin-ends', type: 'circle', source: 'itin-points', filter: ['in', ['get', 'kind'], ['literal', ['from', 'to']]],
          paint: { 'circle-radius': 8, 'circle-color': ['match', ['get', 'kind'], 'from', '#22c55e', '#0b1526'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
      }
      if (fit) {
        const all = [...lines.features.flatMap((f) => f.geometry.coordinates), ...points.features.map((f) => f.geometry.coordinates)];
        const b = all.reduce((acc, [x, y]) => [Math.min(acc[0], x), Math.min(acc[1], y), Math.max(acc[2], x), Math.max(acc[3], y)], [180, 90, -180, -90]);
        map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 60, maxZoom: 16, duration: 600 });
      }
      this.mapDrawn = true;
    };
    await new Promise((resolve) => whenStyleReady(map, () => { apply(); resolve(); }));
  }

  clearMap() {
    this.clearBubbles();
    this.carMapActive = false;
    const map = this.ctx.map;
    if (!map) return;
    for (const id of [...LAYERS, ...CAR_LAYERS]) if (map.getLayer(id)) map.removeLayer(id);
    for (const id of [...SOURCES, ...CAR_SOURCES]) if (map.getSource(id)) map.removeSource(id);
    this.mapDrawn = false;
  }
}

/**
 * Affiche l'écran Itinéraire dans `container`. Retourne { close(), setFrom(place), setTo(place) }.
 * Une « place » de ctx.from / ctx.to est { net, stop } (arrêt d'un réseau).
 */
export async function openItinerary(container, ctx = {}) {
  ensureCss();
  const view = new ItineraryView(container, ctx);
  view.render();
  const asPlace = (x) => (x?.stop ? { kind: 'stop', label: x.stop.name, detail: `Arrêt · ${x.net?.name || ''}`, lat: x.stop.lat, lon: x.stop.lon, netId: x.net?.id, stopId: x.stop.id } : null);
  if (ctx.from) view.setPlace('from', asPlace(ctx.from));
  else if (ctx.position || 'geolocation' in navigator) view.setPlace('from', { kind: 'position', label: 'Ma position', pending: true });
  if (ctx.to) view.setPlace('to', asPlace(ctx.to));
  else if (ctx.toPlace) view.setPlace('to', ctx.toPlace);
  if (ctx.travel && TRAVEL_MODES.some(([k]) => k === ctx.travel)) { view.travel = ctx.travel; view.drawTravel(); }
  if (view.from && view.to) view.search();
  else (view.from ? view.toInput : view.fromInput).focus();
  return {
    close: () => { view.stopGuide(); view.clearMap(); },
    setFrom: (x) => { view.setPlace('from', asPlace(x)); if (view.to) view.search(); },
    setTo: (x) => { view.setPlace('to', asPlace(x)); if (view.from) view.search(); },
  };
}
