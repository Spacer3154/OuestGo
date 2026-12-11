// Guidage en voiture (écran « En route » d'un itinéraire voiture, voir carroute.js).
//
// - Suit la position GPS (service Android en arrière-plan dans l'APK, sinon navigator.geolocation),
//   la projette sur le tracé et annonce les manœuvres (vers 500 m / 1 km sur voie rapide, puis à l'approche).
// - Recalcule l'heure d'arrivée en continu : temps prévu des étapes restantes (trafic estimé + événements
//   routiers) corrigé par l'allure réellement constatée depuis quelques minutes.
// - Hors du tracé pendant quelques secondes : nouvel itinéraire depuis la position.
//   Toutes les 5 min : nouveaux événements routiers, et nouvel itinéraire s'il fait gagner au moins 3 min.
// - Accroches pour les radars / zones de contrôle (roadhooks.js : start / position / stop).
//
// startCarGuidance({ host, route, from, to, map, h, onExit }) -> { stop() }

import { getSetting, setSetting } from './db.js';
import { setPresence, clearPresence } from './presence.js';
import { backgroundSupported, startBackground, updateBackground, setNativePlan, nativeAlert, nativeSilence, stopBackground } from './background.js';
import { whenStyleReady } from './guidance.js';
import { driveHooks, roadEvents } from './roadhooks.js';
import { fastestRoute, limitAt, locate, maneuverArrow, maneuverText, cumulative, dist, project, sample } from './carroute.js';

const VOICE_KEY = 'guide-voice';
const OFF_ROUTE_M = 50;
const ARRIVE_M = 40;
const CHECK_EVERY_MS = 5 * 60 * 1000;
const APP_ME_LAYERS = ['me-accuracy', 'me-pulse', 'me-cone', 'me'];
const LAYERS = ['itin-car-done', 'itin-car-casing', 'itin-car-line', 'itin-car-me'];

let radarsModule = null;
const loadRadars = () => (radarsModule ||= import('./radars.js').catch(() => null));

const distLabel = (m) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',')} km`);
const minLabel = (s) => { const m = Math.max(0, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
const clock = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

const webSpeech = () => 'speechSynthesis' in window && typeof SpeechSynthesisUtterance === 'function';
const canSpeak = () => backgroundSupported() || webSpeech();

class CarGuidance {
  constructor(o) {
    Object.assign(this, o);
    this.voice = canSpeak();
    this.fix = null;
    this.heading = null;
    this.segI = 0;
    this.along = 0;
    this.offCount = 0;
    this.pace = 1; // temps réel / temps prévu, lissé
    this.paceMark = null; // { at, along }
    this.alerted = new Set();
    this.follow = true;
    this.startedAt = Date.now();
    this.viasLeft = [...(o.vias || [])]; // étapes pas encore atteintes (gardées lors des recalculs)
    this.setRoute(o.route, { initial: true });
  }

  // ---------- itinéraire courant
  setRoute(route, { initial = false } = {}) {
    if (!route.cum) route.cum = cumulative(route.coords);
    this.route = route;
    this.total = route.cum[route.cum.length - 1];
    this.segI = 0;
    this.along = 0;
    this.paceMark = null;
    // manœuvres annonçables : on saute le départ
    this.maneuvers = route.steps.filter((s, k) => k > 0 || s.type !== 'depart');
    // temps prévu restant après chaque point de manœuvre (pour l'ETA)
    this.stepTimes = route.steps.map((s) => ({ from: s.alongM ?? 0, len: s.distM, dur: s.trafficDurS ?? s.durS }));
    if (!initial) {
      this.drawRoute();
      this.sendNativePlan();
      driveHooks('start', this.hookCtx());
    }
  }

  hookCtx() {
    return {
      route: { coords: this.route.coords, distM: this.total, durS: this.route.trafficDurS },
      map: this.map,
      young: !!this.options?.young, // vitesses jeune permis
      speak: (text, key) => this.say(text, { key }),
      banner: (el) => { this.hookBanner.replaceChildren(...(el ? [el] : [])); this.hookBanner.hidden = !el; },
    };
  }

  // Temps prévu (s) pour aller de `along` à la fin, d'après les étapes (trafic estimé + événements).
  plannedRemaining(along) {
    let s = 0;
    for (const st of this.stepTimes) {
      const end = st.from + st.len;
      if (end <= along) continue;
      const part = st.len > 0 ? Math.min(1, (end - Math.max(along, st.from)) / st.len) : 1;
      s += st.dur * part;
    }
    const stepsSum = this.stepTimes.reduce((n, st) => n + st.dur, 0);
    const extra = Math.max(0, (this.route.trafficDurS || 0) - stepsSum); // événements routiers
    return s + extra * (1 - along / Math.max(1, this.total));
  }

  etaS() { return this.plannedRemaining(this.along) * this.pace; }

  // ---------- démarrage / arrêt
  async start() {
    this.buildPanel();
    getSetting(VOICE_KEY).then((v) => { if (v != null) { this.voice = v && canSpeak(); this.updateVoiceBtn(); } }).catch(() => {});
    this.setupMap();
    await loadRadars();
    if (this.stopped) return;
    driveHooks('start', this.hookCtx());
    this.startGps();
    this.timer = setInterval(() => this.tick(), 5000);
    this.checkTimer = setInterval(() => this.periodicCheck(), CHECK_EVERY_MS);
    this.keepAwake();
    this.onVisible = () => { if (document.visibilityState === 'visible') { this.keepAwake(); this.update(); } };
    document.addEventListener('visibilitychange', this.onVisible);
    const first = this.maneuvers[0];
    this.say(`C'est parti pour ${minLabel(this.etaS())}. ${first ? maneuverText(first) : ''}`.trim());
    this.update();
  }

  async startGps() {
    if (backgroundSupported()) {
      const r = await startBackground({
        title: 'Guidage voiture WestGo',
        text: `Vers ${this.to.label}`,
        onFix: (f) => { if (!this.stopped) this.onFix({ ...f, accuracy: f.accuracy || 30, at: Date.now() }); },
        onStop: () => { if (!this.stopped) this.onExit(); },
      });
      if (r.ok) { this.bgHandles = r.handles; this.sendNativePlan(); return; }
      if (this.stopped) return;
    }
    if ('geolocation' in navigator) {
      this.watchId = navigator.geolocation.watchPosition(
        (pos) => this.onFix({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy || 30, heading: pos.coords.heading, speed: pos.coords.speed, at: Date.now() }),
        (err) => { this.gpsError = err.code === 1 ? 'Localisation refusée' : 'GPS indisponible'; this.update(); },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 },
      );
    } else { this.gpsError = 'GPS indisponible'; this.update(); }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.checkTimer);
    this.abort?.abort();
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    stopBackground(this.bgHandles);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.wakeLock?.release?.().catch(() => {});
    if (webSpeech()) speechSynthesis.cancel();
    nativeSilence();
    driveHooks('stop');
    clearPresence();
    const map = this.map;
    if (map) {
      for (const id of LAYERS) if (map.getLayer(id)) map.removeLayer(id);
      for (const id of ['itin-car', 'itin-car-me']) if (map.getSource(id)) map.removeSource(id);
      for (const id of APP_ME_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
      if (this.onDrag) { map.off('dragstart', this.onDrag); map.off('rotatestart', this.onDrag); }
      map.easeTo({ bearing: 0, pitch: 0, duration: 300 });
    }
    this.panel?.remove();
  }

  async keepAwake() {
    try {
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener?.('release', () => { this.wakeLock = null; });
      }
    } catch { /* refusé */ }
  }

  // ---------- position
  onFix(f) {
    const old = this.fix;
    const p = [f.lon, f.lat];
    if (Number.isFinite(f.heading) && f.heading >= 0 && (f.speed == null || f.speed > 1.5)) this.heading = f.heading;
    else if (old && dist([old.lon, old.lat], p) > 8) {
      const r = Math.PI / 180;
      const y = Math.sin((f.lon - old.lon) * r) * Math.cos(f.lat * r);
      const x = Math.cos(old.lat * r) * Math.sin(f.lat * r) - Math.sin(old.lat * r) * Math.cos(f.lat * r) * Math.cos((f.lon - old.lon) * r);
      this.heading = ((Math.atan2(y, x) / r) + 360) % 360;
    }
    if (!Number.isFinite(f.speed) && old && f.at > old.at) f.speed = dist([old.lon, old.lat], p) / ((f.at - old.at) / 1000);
    if (f.speed > 70) f.speed = null; // > 250 km/h : saut du GPS, pas une vitesse
    this.fix = f;
    this.gpsError = null;
    const loc = locate(p, this.route.coords, this.route.cum, this.segI);
    if (loc) {
      const tol = Math.max(OFF_ROUTE_M, Math.min(120, (f.accuracy || 30) * 1.5));
      if (loc.d > tol) this.offCount++;
      else {
        this.offCount = 0;
        // on n'avance pas à reculons (bruit GPS) sauf grand écart
        if (loc.along >= this.along - 30 || Math.abs(loc.along - this.along) > 300) { this.segI = loc.i; this.along = loc.along; }
      }
    }
    this.updatePace();
    if (this.offCount >= 3 && !this.rerouting) this.reroute('off');
    if (this.total - this.along < ARRIVE_M || dist(p, [this.to.lon, this.to.lat]) < ARRIVE_M) this.arrive();
    const via = this.viasLeft[0];
    if (via && dist(p, [via.lon, via.lat]) < 80) {
      this.viasLeft.shift();
      this.say(`Étape atteinte${via.label && via.label !== 'Point sur la carte' ? ` : ${via.label}` : ''}.`, { key: `via-${via.lat},${via.lon}` });
    }
    this.checkSpeed();
    driveHooks('position', { lat: f.lat, lon: f.lon, speed: Number.isFinite(f.speed) ? f.speed : null, heading: this.heading, accuracy: f.accuracy, progressM: this.along });
    this.announce();
    this.update();
    this.drawMe();
  }

  // Vitesse et limitation (OSM, adaptée au jeune permis) : pastille rouge et rappel vocal au-delà de +5 km/h.
  checkSpeed() {
    const f = this.fix;
    const young = !!this.options?.young;
    const limit = this.offCount ? null : limitAt(this.route, this.segI, young);
    const kmh = Number.isFinite(f?.speed) ? Math.round(f.speed * 3.6) : null;
    this.limit = limit;
    this.kmh = kmh;
    const over = limit && kmh != null && kmh > limit + 5;
    if (over && !this.overSince) this.overSince = Date.now();
    if (!over) this.overSince = 0;
    if (over && Date.now() - this.overSince > 4000 && this.lastOverLimit !== limit) {
      this.lastOverLimit = limit;
      this.say(`Attention, vitesse limitée à ${limit}${young ? ' pour les jeunes conducteurs' : ''}.`, { key: `speed-${limit}-${this.segI}` });
    }
    if (!over && kmh != null && limit && kmh <= limit) this.lastOverLimit = null;
  }

  // Allure constatée : temps réel écoulé / temps prévu pour la distance parcourue (fenêtre ~2 min).
  updatePace() {
    const now = Date.now();
    if (!this.paceMark) { this.paceMark = { at: now, along: this.along, planned: this.plannedRemaining(this.along) }; return; }
    const dt = (now - this.paceMark.at) / 1000;
    if (dt < 60) return;
    const plannedDone = this.paceMark.planned - this.plannedRemaining(this.along);
    if (plannedDone > 20) {
      const ratio = Math.min(2.5, Math.max(0.6, dt / plannedDone));
      this.pace = this.pace * 0.6 + ratio * 0.4;
    } else if (dt > 90 && this.fix?.speed != null && this.fix.speed < 1.5) {
      this.pace = Math.min(2.5, this.pace * 1.08); // à l'arrêt (bouchon) : l'heure d'arrivée glisse
    }
    this.paceMark = { at: now, along: this.along, planned: this.plannedRemaining(this.along) };
  }

  tick() {
    if (this.stopped) return;
    if (this.fix && Date.now() - this.fix.at > 15000) this.updatePace();
    this.update();
  }

  // ---------- recalculs
  async reroute(why) {
    if (!this.fix || this.rerouting) return;
    if (this.lastReroute && Date.now() - this.lastReroute < 15000) return;
    this.rerouting = true;
    this.lastReroute = Date.now();
    this.offCount = 0;
    if (why === 'off') this.say('Nouvel itinéraire en cours de calcul.', { key: `reroute-${this.lastReroute}` });
    this.update();
    this.abort = new AbortController();
    try {
      const r = await fastestRoute({ lat: this.fix.lat, lon: this.fix.lon }, this.to, new Date(), this.abort.signal, this.options || {}, this.viasLeft);
      if (this.stopped) return;
      await this.addEvents(r);
      this.alerted.clear();
      this.setRoute(r);
      this.say(`Itinéraire recalculé. Arrivée prévue à ${clock(Date.now() + this.etaS() * 1000)}.`.replace(':', ' h '), { key: `rerouted-${this.lastReroute}` });
    } catch (e) {
      if (!this.stopped) console.warn('[WestGo] recalcul voiture', e);
    } finally {
      this.rerouting = false;
      this.update();
    }
  }

  async addEvents(r) {
    try {
      const pts = sample(r.coords, r.cum, 30);
      const lons = pts.map((p) => p[0]); const lats = pts.map((p) => p[1]);
      const ev = await roadEvents([Math.min(...lons) - 0.03, Math.min(...lats) - 0.03, Math.max(...lons) + 0.03, Math.max(...lats) + 0.03]);
      const fine = sample(r.coords, r.cum, Math.min(400, Math.max(40, Math.round(r.distM / 150))));
      const delay = { bouchon: [3, 8, 15], accident: [5, 12, 25], travaux: [2, 5, 10], fermeture: [5, 20, 60] };
      r.events = ev.filter((e) => fine.some((p, k) => k && project([e.lon, e.lat], fine[k - 1], p).d < 80));
      for (const e of r.events) r.trafficDurS += ((delay[e.kind] || [1, 3, 6])[Math.min(3, Math.max(1, e.severity | 0 || 1)) - 1]) * 60;
    } catch { /* sans événements */ }
  }

  // Toutes les 5 min : événements sur la suite du trajet et itinéraire plus rapide éventuel.
  async periodicCheck() {
    if (this.stopped || !this.fix || this.rerouting || this.total - this.along < 3000) return;
    try {
      const alt = await fastestRoute({ lat: this.fix.lat, lon: this.fix.lon }, this.to, new Date(), undefined, this.options || {}, this.viasLeft);
      await this.addEvents(alt);
      if (this.stopped || this.rerouting) return;
      // événements sur notre tracé restant
      const ours = { coords: this.route.coords.slice(this.segI), distM: this.total - this.along, trafficDurS: 0 };
      ours.cum = cumulative(ours.coords);
      await this.addEvents(ours);
      const closedAhead = (ours.events || []).some((e) => e.kind === 'fermeture' && (e.severity | 0) >= 3);
      const mine = this.etaS() + ours.trafficDurS;
      const theirs = alt.trafficDurS * this.pace;
      if (closedAhead || theirs < mine - 180) {
        const gain = Math.round((mine - theirs) / 60);
        this.alerted.clear();
        this.setRoute(alt);
        this.say(closedAhead ? 'Route fermée signalée devant vous. Nouvel itinéraire.' : `Itinéraire plus rapide trouvé, vous gagnez environ ${gain} minutes.`, { key: `better-${Date.now()}` });
      } else if (ours.events?.length) {
        const known = new Set((this.route.events || []).map((e) => `${e.lat},${e.lon}`));
        const fresh = ours.events.filter((e) => !known.has(`${e.lat},${e.lon}`));
        if (fresh.length) {
          this.route.events = [...(this.route.events || []), ...fresh];
          this.route.trafficDurS += ours.trafficDurS;
          const e = fresh[0];
          this.say(`${e.kind === 'accident' ? 'Accident' : e.kind === 'bouchon' ? 'Ralentissement' : e.kind === 'travaux' ? 'Travaux' : 'Événement'} signalé sur votre trajet.`, { key: `ev-${e.lat},${e.lon}` });
        }
      }
      this.update();
    } catch { /* hors-ligne : on garde l'itinéraire */ }
  }

  arrive() {
    if (this.arrived) return;
    this.arrived = true;
    this.say('Vous êtes arrivé à destination.', { key: 'arrived' });
    setPresence({ details: `Arrivé à ${this.to.label}`, state: 'Trajet en voiture avec WestGo', reseau: { details: 'Arrivé à destination', state: 'Trajet en voiture avec WestGo' } });
    this.update();
  }

  // ---------- manœuvres
  nextManeuver() {
    const k = this.maneuvers.findIndex((s) => (s.alongM ?? 0) > this.along + 5);
    return k < 0 ? null : { s: this.maneuvers[k], k, d: this.maneuvers[k].alongM - this.along, then: this.maneuvers[k + 1] || null };
  }

  announce() {
    if (this.arrived) return;
    const n = this.nextManeuver();
    if (!n) return;
    const v = this.fix?.speed || 0;
    const fast = v > 22; // > 80 km/h
    const far = fast ? 1000 : 500;
    const near = Math.max(60, Math.min(200, v * 6)); // ~6 s avant
    const key = `man-${this.route.steps.indexOf(n.s)}`;
    if (n.d <= far && n.d > near * 2 && !this.alerted.has(`${key}-far`)) {
      this.alerted.add(`${key}-far`);
      this.say(`Dans ${distLabel(Math.round(n.d / 50) * 50)}, ${lower(n.s.text)}`, { key: `${key}-far` });
    } else if (n.d <= near && !this.alerted.has(`${key}-near`)) {
      this.alerted.add(`${key}-near`);
      this.alerted.add(`${key}-far`);
      const then = n.then && n.then.alongM - n.s.alongM < 150 ? `, puis ${lower(n.then.text)}` : '';
      this.say(`${n.s.text}${then}`, { key: `${key}-near` });
    }
  }

  say(text, { key } = {}) {
    if (!this.voice || !text) return;
    if (backgroundSupported()) { nativeAlert({ text, speak: true, vibrate: false, ...(key ? { key } : {}) }); return; }
    if (!webSpeech()) return;
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'fr-FR';
      speechSynthesis.speak(u);
    } catch { /* pas de synthèse vocale */ }
  }

  // ---------- plan pour Android (notification, Android Auto quand le JavaScript est gelé)
  async sendNativePlan() {
    if (!backgroundSupported()) return;
    const coords = this.route.coords;
    const now = new Date();
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const nowMin = (now - day) / 60000;
    const arr = nowMin + this.etaS() / 60;
    const plan = {
      mode: 'drive', dayMs: day.getTime(), arrMin: arr, t0: nowMin, t1: arr,
      steps: [{
        kind: 'drive', name: this.to.label, title: `Vers ${this.to.label}`, lat: this.to.lat, lon: this.to.lon,
        dep: nowMin, arr, dist: this.total,
        geom: coords.map(([lon, lat]) => [lat, lon]),
        maneuvers: this.route.steps.map((s) => ({ i: s.i, type: s.type, modifier: s.modifier || '', exit: s.exit || 0, name: s.name || '', text: s.text })),
      }, { kind: 'arrived', name: this.to.label, lat: this.to.lat, lon: this.to.lon }],
    };
    // zones de contrôle et trafic le long du tracé (fil radars), si les modules sont là
    const [radars, traffic] = await Promise.all([loadRadars(), import('./roadtraffic.js').catch(() => null)]);
    try { if (radars?.zonesAlong) plan.zones = await radars.zonesAlong(coords); } catch { /* sans zones */ }
    try { if (traffic?.trafficAlong) plan.traffic = await traffic.trafficAlong(coords); } catch { /* sans trafic */ }
    if (!this.stopped) setNativePlan(plan);
  }

  // ---------- affichage
  buildPanel() {
    const { h } = this;
    this.arrowEl = h('div', { class: 'cg-arrow', 'aria-hidden': 'true' });
    this.distEl = h('div', { class: 'cg-dist' });
    this.textEl = h('div', { class: 'cg-text' });
    this.thenEl = h('div', { class: 'cg-then' });
    this.hookBanner = h('div', { class: 'cg-hook', hidden: true, role: 'status' });
    this.etaEl = h('strong', { class: 'cg-eta' });
    this.leftEl = h('span', { class: 'cg-left' });
    this.speedEl = h('div', { class: 'cg-speed', hidden: true }, h('span', { class: 'cg-kmh' }), h('span', { class: 'cg-limit' }));
    this.noteEl = h('small', { class: 'cg-note' });
    this.voiceBtn = h('button', { class: 'guide-tool', type: 'button', onclick: () => this.toggleVoice() });
    this.followBtn = h('button', { class: 'guide-tool', type: 'button', 'aria-label': 'Recentrer', title: 'Recentrer', onclick: () => { this.follow = true; this.drawMe(true); } }, '◎');
    this.panel = h('div', { class: 'guide cg' },
      h('div', { class: 'cg-man' }, this.arrowEl, h('div', { class: 'cg-man-main' }, this.distEl, this.textEl, this.thenEl)),
      this.hookBanner,
      h('div', { class: 'cg-bottom' },
        this.speedEl,
        h('div', { class: 'cg-times' }, this.etaEl, this.leftEl, this.noteEl),
        this.voiceBtn, this.followBtn,
        h('button', { class: 'guide-stop', type: 'button', onclick: () => this.onExit() }, 'Arrêter')));
    this.host.append(this.panel);
    this.updateVoiceBtn();
  }

  updateVoiceBtn() {
    if (!this.voiceBtn) return;
    this.voiceBtn.textContent = this.voice ? '🔊' : '🔇';
    this.voiceBtn.setAttribute('aria-label', this.voice ? 'Couper les annonces vocales' : 'Activer les annonces vocales');
    this.voiceBtn.disabled = !canSpeak();
  }

  toggleVoice() {
    this.voice = !this.voice && canSpeak();
    setSetting(VOICE_KEY, this.voice).catch(() => {});
    if (!this.voice) { if (webSpeech()) speechSynthesis.cancel(); nativeSilence(); }
    else this.say('Annonces vocales activées.');
    this.updateVoiceBtn();
  }

  update() {
    if (this.stopped || !this.panel) return;
    const eta = this.etaS();
    const arrival = Date.now() + eta * 1000;
    const left = Math.max(0, this.total - this.along);
    let title;
    let text;
    if (this.arrived) {
      this.arrowEl.textContent = '🏁';
      this.distEl.textContent = 'Arrivé';
      this.textEl.textContent = this.to.label;
      this.thenEl.textContent = '';
      title = 'Arrivé à destination';
      text = this.to.label;
    } else {
      const n = this.nextManeuver();
      const s = n?.s || { type: 'arrive', text: `Arrivée : ${this.to.label}` };
      this.arrowEl.textContent = maneuverArrow(s);
      this.distEl.textContent = n ? distLabel(n.d) : distLabel(left);
      this.textEl.textContent = s.text;
      this.thenEl.textContent = n?.then ? `Puis : ${n.then.text}` : '';
      title = `${n ? distLabel(n.d) : distLabel(left)} · ${s.text}`;
      text = `Arrivée ${clock(arrival)} · ${distLabel(left)} restants`;
    }
    this.etaEl.textContent = this.arrived ? 'Trajet terminé' : `Arrivée ${clock(arrival)}`;
    const [kmhEl, limEl] = this.speedEl.children;
    this.speedEl.hidden = this.arrived || (this.kmh == null && !this.limit);
    kmhEl.textContent = this.kmh != null ? `${this.kmh}` : '–';
    limEl.textContent = this.limit ? String(this.limit) : '';
    limEl.hidden = !this.limit;
    this.speedEl.classList.toggle('cg-over', !!(this.limit && this.kmh > this.limit + 5));
    this.speedEl.classList.toggle('cg-young', !!this.options?.young);
    this.leftEl.textContent = this.arrived ? '' : `${minLabel(eta)} · ${distLabel(left)}`;
    const notes = [];
    if (this.rerouting) notes.push('Recalcul de l\'itinéraire…');
    else if (this.gpsError) notes.push(this.gpsError);
    else if (!this.fix) notes.push('Recherche du GPS…');
    if (!this.arrived && this.pace > 1.15) notes.push(`Trafic plus lent que prévu (+${Math.round(eta / 60 - eta / this.pace / 60)} min)`);
    if (this.route.events?.length) notes.push(`${this.route.events.length} événement${this.route.events.length > 1 ? 's' : ''} sur le trajet`);
    this.noteEl.textContent = notes.join(' · ');
    const key = `${title}|${text}`;
    if (key !== this.lastNotif) { this.lastNotif = key; updateBackground(title, text, { icon: '🚗', progress: this.total ? this.along / this.total : 0 }); }
    const presKey = `${this.arrived}|${Math.round(arrival / 60000)}`;
    if (!this.arrived && presKey !== this.lastPres) {
      this.lastPres = presKey;
      setPresence({ details: `En voiture vers ${this.to.label}`, state: `${distLabel(left)} restants`, start: this.startedAt, end: arrival,
        reseau: { details: 'En voiture', state: 'Trajet avec WestGo' } });
    }
  }

  // ---------- carte
  setupMap() {
    const map = this.map;
    if (!map) return;
    this.onDrag = (e) => { if (e.originalEvent) this.follow = false; };
    map.on('dragstart', this.onDrag);
    map.on('rotatestart', this.onDrag);
    whenStyleReady(map, () => {
      if (this.stopped) return;
      const empty = { type: 'FeatureCollection', features: [] };
      // le tracé des transports (itin-*) laisse la place à celui de la voiture
      for (const l of map.getStyle().layers) if (/^itin-(walk|casing|line|inner|labels|points|ends|target)$/.test(l.id)) map.setLayoutProperty(l.id, 'visibility', 'none');
      if (!map.getSource('itin-car')) map.addSource('itin-car', { type: 'geojson', data: empty });
      if (!map.getSource('itin-car-me')) map.addSource('itin-car-me', { type: 'geojson', data: empty });
      if (!map.getLayer('itin-car-casing')) {
        map.addLayer({ id: 'itin-car-casing', type: 'line', source: 'itin-car', filter: ['==', ['get', 'part'], 'todo'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0b3d91', 'line-width': 11 } });
        map.addLayer({ id: 'itin-car-line', type: 'line', source: 'itin-car', filter: ['==', ['get', 'part'], 'todo'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#3b82f6', 'line-width': 7 } });
        map.addLayer({ id: 'itin-car-me', type: 'circle', source: 'itin-car-me', paint: { 'circle-radius': 9, 'circle-color': '#2563eb', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
      }
      for (const id of APP_ME_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
      this.drawRoute(true);
    });
  }

  drawRoute(fit = false) {
    const map = this.map;
    const src = map?.getSource('itin-car');
    if (!src) return;
    src.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { part: 'todo' }, geometry: { type: 'LineString', coordinates: this.route.coords } }] });
    if (fit && !this.fix) {
      const lons = this.route.coords.map((c) => c[0]); const lats = this.route.coords.map((c) => c[1]);
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 40, duration: 0 });
    }
  }

  drawMe(force = false) {
    const map = this.map;
    const f = this.fix;
    if (!map || !f) return;
    map.getSource('itin-car-me')?.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [f.lon, f.lat] } }] });
    if (!this.follow && !force) return;
    const v = f.speed || 0;
    const zoom = v > 25 ? 14.5 : v > 14 ? 15.5 : 16.5;
    map.easeTo({ center: [f.lon, f.lat], zoom, bearing: this.heading ?? map.getBearing(), pitch: 45, duration: force ? 400 : 900, offset: [0, Math.round(map.getContainer().clientHeight * 0.2)] });
  }
}

const lower = (s) => (s ? s[0].toLowerCase() + s.slice(1) : '');

export function startCarGuidance(opts) {
  const g = new CarGuidance(opts);
  g.start();
  return { stop: () => g.stop(), guidance: g };
}
