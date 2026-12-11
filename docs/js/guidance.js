// Guidage GPS pas à pas pendant un trajet (écran « En route »), ouvert depuis le détail d'un itinéraire.
//
// Le trajet est découpé en étapes : marcher jusqu'à un point, attendre le véhicule, rouler jusqu'à
// l'arrêt de descente, puis arrivée. La position GPS (watchPosition) fait avancer les étapes :
//  - marche : terminée à moins de ~35 m du point visé (alerte si l'on s'éloigne) ;
//  - attente : terminée quand on quitte l'arrêt en suivant la ligne (alerte si le véhicule est manqué) ;
//  - trajet : la position est projetée sur la suite des arrêts pour compter les arrêts restants ;
//    alerte (vibration, bip, voix) quand le prochain arrêt est celui où descendre.
// Sans GPS récent, l'avancement suit les horaires théoriques. Les boutons ‹ › corrigent à la main.
//
// startGuidance(opts) -> { stop() }
// opts : host (élément où afficher le panneau), journey, graph, day (Date à minuit du jour du trajet),
//        from / to (lieux { lat, lon, label }), map (MapLibre, optionnel), ui ({ h, badge, ICON, MODE }),
//        onExit(), onReplan({ lat, lon }).

import { distanceM, walkMinutes, fmtTime } from './raptor.js';
import { getSetting, setSetting } from './db.js';
import { setPresence, clearPresence } from './presence.js';
import { backgroundSupported, startBackground, updateBackground, nativeAlert, nativeSilence, stopBackground, setPip } from './background.js';

const GPS_FRESH_MS = 45000;
const ARRIVE_M = 35;
const VOICE_KEY = 'guide-voice';

// ---------------------------------------------------------------- géométrie

// Projection d'un point sur le segment [a, b] (mètres, approximation locale) : { t (0..1), d (m) }.
function project(p, a, b) {
  const k = Math.cos((p.lat * Math.PI) / 180) * 111320;
  const ax = (a.lon - p.lon) * k;
  const ay = (a.lat - p.lat) * 110540;
  const dx = (b.lon - p.lon) * k - ax;
  const dy = (b.lat - p.lat) * 110540 - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return { t, d: Math.hypot(ax + t * dx, ay + t * dy) };
}

// Avancement le long d'une suite d'arrêts (0 = premier arrêt, n-1 = dernier), à partir de `from`.
// On cherche d'abord sur les prochains segments ; si la position n'y colle pas (guidage lancé en route,
// GPS coupé quelques minutes, écran éteint), on cherche sur tout le reste de la ligne pour rattraper.
function progressOnPath(p, pts, from = 0) {
  let near = null;
  let all = null;
  const start = Math.max(0, Math.floor(from));
  for (let k = start; k < pts.length - 1; k++) {
    const r = project(p, pts[k], pts[k + 1]);
    const cand = { progress: k + r.t, d: r.d };
    if (k <= start + 3 && (!near || r.d < near.d)) near = cand;
    if (!all || r.d < all.d) all = cand;
  }
  if (!near) return all;
  return near.d <= 120 || !all || all.d >= near.d ? near : all;
}

// Avancement théorique d'après les horaires (minutes depuis minuit du jour du trajet).
function progressByTime(nowMin, pts) {
  if (nowMin <= pts[0].time) return 0;
  for (let k = 0; k < pts.length - 1; k++) {
    const a = pts[k].time;
    const b = pts[k + 1].time;
    if (nowMin < b) return k + (b > a ? (nowMin - a) / (b - a) : 0);
  }
  return pts.length - 1;
}

function bearing(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}
const CARDINAL = ['le nord', 'le nord-est', 'l\'est', 'le sud-est', 'le sud', 'le sud-ouest', 'l\'ouest', 'le nord-ouest'];
const cardinal = (deg) => CARDINAL[Math.round(deg / 45) % 8];

const distLabel = (m) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`);
const minLabel = (m) => (m <= 0 ? 'maintenant' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`);

// Lance fn dès que le style de la carte est prêt. map.once('load') ne suffit pas : l'évènement a souvent
// déjà eu lieu alors que isStyleLoaded() est encore faux (tuiles en cours de chargement).
export function whenStyleReady(map, fn) {
  if (map.isStyleLoaded()) { fn(); return; }
  const go = () => {
    if (!map.isStyleLoaded()) return;
    map.off('styledata', go);
    map.off('idle', go);
    fn();
  };
  map.on('styledata', go);
  map.on('idle', go);
}

// ---------------------------------------------------------------- étapes

function buildSteps(j, g, from, to) {
  const P = (i) => ({ lat: g.stops[i].lat, lon: g.stops[i].lon, name: g.stops[i].name });
  const dest = { lat: to.lat, lon: to.lon, name: to.label };
  const steps = [];
  j.legs.forEach((l, k) => {
    if (l.mode === 'walk') {
      steps.push({ kind: 'walk', leg: l, target: l.to == null ? dest : P(l.to), next: j.legs[k + 1]?.mode === 'transit' ? j.legs[k + 1] : null });
      return;
    }
    const pts = l.stops.map((s) => ({ ...P(s.stop), time: s.time }));
    steps.push({ kind: 'wait', leg: l, target: pts[0], pts });
    steps.push({ kind: 'ride', leg: l, target: pts[pts.length - 1], pts });
  });
  steps.push({ kind: 'arrived', target: dest });
  return steps;
}

// ---------------------------------------------------------------- alertes (vibration, bip, voix)

let audioCtx = null;
function beep(times = 2) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < times; i++) {
      const o = audioCtx.createOscillator();
      const gn = audioCtx.createGain();
      const t = audioCtx.currentTime + i * 0.28;
      o.frequency.value = 880;
      gn.gain.setValueAtTime(0.0001, t);
      gn.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
      gn.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      o.connect(gn).connect(audioCtx.destination);
      o.start(t);
      o.stop(t + 0.22);
    }
  } catch { /* pas d'audio */ }
}

// Dans l'APK, la voix passe par la synthèse vocale d'Android (la WebView n'a pas speechSynthesis).
const webSpeech = () => 'speechSynthesis' in window && typeof SpeechSynthesisUtterance === 'function';
const canSpeak = () => backgroundSupported() || webSpeech();
function speak(text) {
  if (backgroundSupported()) { nativeAlert({ text, speak: true, vibrate: false }); return; }
  if (!webSpeech()) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'fr-FR';
    speechSynthesis.speak(u);
  } catch { /* synthèse vocale absente */ }
}

// ---------------------------------------------------------------- guidage

class Guidance {
  constructor(o) {
    Object.assign(this, o);
    this.h = o.ui.h;
    this.steps = buildSteps(o.journey, o.graph, o.from, o.to);
    this.i = 0;
    this.fix = null; // { lat, lon, accuracy, at }
    this.follow = true;
    this.firstFix = true;
    this.alerted = new Set();
    this.minDist = Infinity;
    this.progress = 0;
    this.voice = canSpeak();
    this.lastKey = '';
    this.startAtCurrentTime();
  }

  // Au démarrage, saute les étapes déjà passées d'après l'heure (ex. guidage lancé une fois dans le bus).
  startAtCurrentTime() {
    const now = this.nowMin();
    while (this.i < this.steps.length - 1) {
      const s = this.steps[this.i];
      const end = s.kind === 'wait' ? s.leg.dep : s.leg.arr;
      if (now < end + 1) break;
      this.i++;
    }
  }

  nowMin() { return (Date.now() - this.day.getTime()) / 60000; }

  get step() { return this.steps[this.i]; }

  gpsFresh() { return this.fix && Date.now() - this.fix.at < GPS_FRESH_MS; }

  // ---------- démarrage / arrêt
  async start() {
    this.buildPanel();
    getSetting(VOICE_KEY).then((v) => { if (v != null) { this.voice = v && canSpeak(); this.updateVoiceBtn(); } }).catch(() => {});
    this.startGps();
    this.timer = setInterval(() => this.tick(), 5000);
    this.keepAwake();
    this.onVisible = () => { if (document.visibilityState === 'visible') { this.keepAwake(); this.tick(); } };
    document.addEventListener('visibilitychange', this.onVisible);
    this.setupMap();
    this.announce(true);
    this.update();
    this.updatePresence();
  }

  // Position : service Android en arrière-plan dans l'APK, sinon navigator.geolocation (app visible seulement).
  async startGps() {
    if (backgroundSupported()) {
      const r = await startBackground({
        title: 'Guidage WestGo',
        text: `Trajet vers ${this.to.label}`,
        onFix: (f) => { if (!this.stopped) this.onFix({ ...f, accuracy: f.accuracy || 50, at: Date.now() }); },
        onStop: () => { if (!this.stopped) this.onExit(); },
        onPip: (on) => this.setPipMode(on),
      });
      if (r.ok) {
        this.bgHandles = r.handles;
        if (this.stopped) { stopBackground(this.bgHandles); return; }
        setPip(true);
        this.lastKey = ''; // envoie le texte de l'étape en cours à la notification
        this.update();
        return;
      }
      if (this.stopped) return;
      if (r.reason === 'denied') { this.gpsError = 'denied'; this.update(); return; }
    }
    if ('geolocation' in navigator) {
      this.watchId = navigator.geolocation.watchPosition(
        (pos) => this.onFix({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy || 50, heading: pos.coords.heading, at: Date.now() }),
        (err) => { this.gpsError = err.code === 1 ? 'denied' : 'unavailable'; this.update(); },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
      );
    } else { this.gpsError = 'unavailable'; this.update(); }
  }

  // Notification façon navigation : consigne, heure d'arrivée, pastille de ligne et barre du trajet.
  notifText(m = this.model()) {
    const flat = (l) => (Array.isArray(l) ? l.map((x) => (typeof x === 'string' ? x : x.textContent)).join('') : String(l ?? ''));
    const s = this.step;
    const leg = s.kind === 'wait' || s.kind === 'ride' ? s.leg : null;
    const look = {
      icon: s.kind === 'walk' ? '🚶' : s.kind === 'arrived' ? '🏁' : m.icon,
      chip: s.kind === 'arrived' ? 'Arrivé' : m.big && m.big.length <= 12 ? m.big : '',
      ...this.progressBar(),
    };
    if (leg) {
      look.badge = leg.route.short_name && leg.route.short_name.length <= 5 ? leg.route.short_name : (this.ui.MODE[leg.route.type] || 'Bus');
      look.badgeColor = leg.route.color || '#5b6b80';
      look.badgeText = leg.route.text_color || '#ffffff';
    }
    const arr = s.kind === 'arrived' ? 'Trajet terminé' : `Arrivée à ${fmtTime(this.journey.arrMin)}`;
    return { title: flat(m.title), text: [m.big, arr].filter(Boolean).join(' · '), look, sub: flat(m.lines[0] || '') };
  }

  // Barre de progression : un segment par trajet à pied (gris) ou en véhicule (couleur de la ligne).
  progressBar() {
    const legs = this.journey.legs;
    const t0 = legs[0]?.dep ?? this.journey.depMin;
    const t1 = legs[legs.length - 1]?.arr ?? this.journey.arrMin;
    const span = Math.max(1, t1 - t0);
    const segments = [];
    let prev = t0;
    for (const l of legs) {
      const end = Math.max(prev, l.arr);
      segments.push({ len: (end - prev) / span, color: l.mode === 'walk' ? '#9aa5b4' : (l.route.color || '#1a5cff') });
      prev = end;
    }
    // position : l'heure, bornée par l'étape en cours (ou l'avancement entre les arrêts pendant le trajet)
    const s = this.step;
    let t = this.nowMin();
    if (s.kind === 'arrived') t = t1;
    else if (s.kind === 'ride') {
      const k = Math.min(s.pts.length - 1, Math.floor(this.progress));
      const a = s.pts[k]?.time ?? s.leg.dep;
      const b = s.pts[Math.min(s.pts.length - 1, k + 1)]?.time ?? s.leg.arr;
      t = Math.max(a, Math.min(b, a + (this.progress - k) * (b - a), t));
    } else {
      const start = s.kind === 'wait' ? (s.leg.dep - 0.01) : s.leg.dep;
      const end = s.kind === 'wait' ? s.leg.dep : s.leg.arr;
      t = Math.max(Math.min(start, end), Math.min(end, t));
    }
    return { progress: Math.max(0, Math.min(1, (t - t0) / span)), segments };
  }

  // Fenêtre flottante (Android) : la carte et un bandeau avec l'étape en cours.
  setPipMode(on) {
    if (this.stopped) return;
    document.documentElement.classList.toggle('pip', on);
    if (on) { this.follow = true; this.recenterBtn.hidden = true; }
    this.updatePipBar();
    // la carte change de taille avec la fenêtre
    setTimeout(() => { this.map?.resize?.(); if (on) this.recenter(); }, 150);
  }

  updatePipBar(n = this.notifText()) {
    if (!this.pipBar) return;
    const { h } = this;
    const l = n.look;
    const icon = l.badge
      ? h('span', { class: 'guide-pip-badge', style: { background: l.badgeColor, color: l.badgeText } }, l.badge)
      : h('span', { class: 'guide-pip-icon' }, l.icon);
    this.pipBar.className = `guide-pip guide-pip-${this.step.kind}`;
    this.pipBar.replaceChildren(icon,
      h('div', { class: 'guide-pip-txt' }, h('strong', {}, n.title), h('span', {}, n.text)));
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    if (this.bgHandles) { setPip(false); stopBackground(this.bgHandles); }
    document.documentElement.classList.remove('pip');
    this.pipBar?.remove();
    nativeSilence();
    clearInterval(this.timer);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.wakeLock?.release?.().catch(() => {});
    this.wakeLock = null;
    if (webSpeech()) speechSynthesis.cancel();
    clearPresence();
    const map = this.map;
    if (map) {
      map.off('dragstart', this.onDrag);
      for (const id of ['itin-me-acc', 'itin-me', 'itin-target']) if (map.getLayer(id)) map.removeLayer(id);
      for (const id of ['itin-me', 'itin-target']) if (map.getSource(id)) map.removeSource(id);
    }
    this.panel?.remove();
  }

  async keepAwake() {
    try {
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener?.('release', () => { this.wakeLock = null; });
      }
    } catch { /* refusé (économie d'énergie) : l'écran peut s'éteindre */ }
  }

  // ---------- position
  onFix(f) {
    this.fix = f;
    this.gpsError = null;
    this.advance();
    this.drawMe();
    this.update();
  }

  tick() {
    this.advance();
    this.update();
  }

  // Fait avancer les étapes d'après la position (ou l'heure sans GPS récent).
  advance() {
    for (let guard = 0; guard < 4; guard++) {
      if (!this.check()) break;
      this.next(true);
    }
  }

  // true si l'étape courante est terminée
  check() {
    const s = this.step;
    const now = this.nowMin();
    const gps = this.gpsFresh() ? this.fix : null;
    if (s.kind === 'arrived') return false;
    if (s.kind === 'walk') {
      if (!gps) return now >= s.leg.arr + 1;
      const d = distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon);
      this.minDist = Math.min(this.minDist, d);
      return d <= Math.max(ARRIVE_M, Math.min(gps.accuracy, 60));
    }
    if (s.kind === 'wait') {
      if (!gps) return now >= s.leg.dep + 0.5;
      // parti : on a quitté l'arrêt en suivant la ligne
      const r = progressOnPath(gps, s.pts, 0);
      const away = distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon);
      return now >= s.leg.dep - 2 && r && r.d < 150 && away > 120 && r.progress > 0.3;
    }
    if (s.kind === 'ride') {
      const n = s.pts.length;
      let p = this.progress;
      if (gps) {
        const r = progressOnPath(gps, s.pts, p);
        if (r && r.d < Math.max(300, gps.accuracy * 2)) p = Math.max(p, r.progress);
        this.offLine = !r || r.d > 600;
      } else {
        p = Math.max(p, progressByTime(now, s.pts));
        this.offLine = false;
      }
      this.progress = p;
      const dEnd = gps ? distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon) : Infinity;
      return p >= n - 1.1 || dEnd < 40 || (!gps && now >= s.leg.arr + 1);
    }
    return false;
  }

  next(auto = false) {
    if (this.i >= this.steps.length - 1) return;
    this.i++;
    this.onStepChange(auto);
  }

  prev() {
    if (this.i === 0) return;
    this.i--;
    this.onStepChange(false);
  }

  onStepChange(auto) {
    this.minDist = Infinity;
    this.progress = 0;
    this.offLine = false;
    this.announce(auto);
    this.updatePresence();
    this.drawTarget();
    this.buildSiv();
    this.update();
  }

  // Message vocal / vibration au changement d'étape et à l'approche de la descente.
  alert(key, text, { strong = false } = {}) {
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    if (backgroundSupported()) { nativeAlert({ text, strong, speak: this.voice }); return; }
    if (navigator.vibrate) navigator.vibrate(strong ? [400, 150, 400, 150, 400] : [200]);
    if (strong) beep(3);
    if (this.voice) speak(text);
  }

  announce(auto) {
    const s = this.step;
    const key = `step-${this.i}`;
    if (!auto && this.alerted.has(key)) return;
    if (s.kind === 'walk') this.alert(key, `Marchez jusqu'à ${s.target.name}.`);
    else if (s.kind === 'wait') this.alert(key, `Prenez ${this.lineName(s.leg)} direction ${s.leg.headsign}, à ${fmtTime(s.leg.dep)}.`);
    else if (s.kind === 'ride') this.alert(key, `Vous êtes à bord. Descente à ${s.target.name}, dans ${s.pts.length - 1} arrêt${s.pts.length > 2 ? 's' : ''}.`);
    else this.alert(key, 'Vous êtes arrivé.', { strong: true });
  }

  // Statut Discord (APK Android seulement, sans effet ailleurs).
  updatePresence() {
    const s = this.step;
    const at = (min) => this.day.getTime() + min * 60000;
    const mode = (l) => this.ui.MODE[l.route.type] || 'Bus';
    const net = (l) => this.graph.stops[l.from]?.net?.name;
    const line = (l) => {
      const name = l.route.short_name && !/^\d{3,}$/.test(l.route.short_name) ? ` ${l.route.short_name}` : '';
      return `${mode(l)}${name}${net(l) ? ` ${net(l)}` : ''}`;
    };
    // Niveau « Réseau » : le mode et le réseau seulement (« En bus sur Bibus »).
    const coarse = (l) => `${mode(l).toLowerCase()}${net(l) ? ` sur ${net(l)}` : ''}`;
    const coarseState = 'Trajet avec WestGo';
    if (s.kind === 'walk') {
      setPresence({
        details: `À pied vers ${s.target.name}`,
        state: s.next ? `Puis ${line(s.next)} vers ${s.next.headsign}` : `Trajet vers ${this.to.label}`,
        end: at(s.leg.arr),
        reseau: { details: 'À pied', state: s.next ? `Puis en ${coarse(s.next)}` : coarseState },
      });
    } else if (s.kind === 'wait') {
      setPresence({
        details: `Attend le ${line(s.leg)}`, state: `Direction ${s.leg.headsign}, à ${s.target.name}`, end: at(s.leg.dep),
        reseau: { details: `Attend un ${coarse(s.leg)}`, state: coarseState },
      });
    } else if (s.kind === 'ride') {
      setPresence({
        details: `En trajet : ${line(s.leg)}`, state: `Vers ${s.leg.headsign}, descente à ${s.target.name}`, end: at(s.leg.arr),
        reseau: { details: `En ${coarse(s.leg)}`, state: coarseState },
      });
    } else {
      setPresence({
        details: `Arrivé à ${this.to.label}`, state: 'Trajet terminé avec WestGo',
        reseau: { details: 'Arrivé à destination', state: 'Trajet terminé avec WestGo' },
      });
    }
  }

  lineName(l) {
    const mode = (this.ui.MODE[l.route.type] || 'Bus').toLowerCase();
    const name = l.route.short_name || '';
    return name && !/^\d{3,}$/.test(name) ? `le ${mode} ${name}` : `le ${mode}`;
  }

  // ---------- carte
  setupMap() {
    const map = this.map;
    if (!map) return;
    const ready = () => {
      if (this.stopped) return;
      const empty = { type: 'FeatureCollection', features: [] };
      if (!map.getSource('itin-target')) map.addSource('itin-target', { type: 'geojson', data: empty });
      if (!map.getSource('itin-me')) map.addSource('itin-me', { type: 'geojson', data: empty });
      if (!map.getLayer('itin-target')) {
        map.addLayer({ id: 'itin-target', type: 'circle', source: 'itin-target',
          paint: { 'circle-radius': 14, 'circle-color': 'rgba(91, 227, 143, .25)', 'circle-stroke-color': '#16a34a', 'circle-stroke-width': 3 } });
      }
      if (!map.getLayer('itin-me-acc')) {
        map.addLayer({ id: 'itin-me-acc', type: 'circle', source: 'itin-me',
          paint: { 'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, ['/', ['get', 'acc'], 150], 20, ['*', ['get', 'acc'], 6.6]],
            'circle-color': 'rgba(37, 99, 235, .15)', 'circle-stroke-width': 0 } });
        map.addLayer({ id: 'itin-me', type: 'circle', source: 'itin-me',
          paint: { 'circle-radius': 8, 'circle-color': '#2563eb', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
      }
      this.drawTarget();
      this.drawMe();
    };
    this.onDrag = (e) => { if (e.originalEvent) { this.follow = false; this.recenterBtn.hidden = false; } };
    map.on('dragstart', this.onDrag);
    whenStyleReady(map, ready);
  }

  drawTarget() {
    const src = this.map?.getSource('itin-target');
    if (!src) return;
    const t = this.step.target;
    src.setData({ type: 'FeatureCollection', features: t ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [t.lon, t.lat] } }] : [] });
    if (!this.fix && t && this.follow) this.map.easeTo({ center: [t.lon, t.lat], zoom: Math.max(this.map.getZoom(), 15), duration: 500 });
  }

  drawMe() {
    const map = this.map;
    const f = this.fix;
    const src = map?.getSource('itin-me');
    if (!src || !f) return;
    src.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { acc: Math.min(f.accuracy, 500) }, geometry: { type: 'Point', coordinates: [f.lon, f.lat] } }] });
    if (!this.follow) return;
    // on garde le zoom choisi par l'utilisateur : seul le centre suit la position
    if (this.firstFix) {
      this.firstFix = false;
      map.jumpTo({ center: [f.lon, f.lat], zoom: Math.max(map.getZoom(), 16) });
    } else map.easeTo({ center: [f.lon, f.lat], duration: 600 });
  }

  recenter() {
    this.follow = true;
    this.recenterBtn.hidden = true;
    const f = this.fix || this.step.target;
    if (f && this.map) this.map.easeTo({ center: [f.lon, f.lat], zoom: Math.max(this.map.getZoom(), 15), duration: 500 });
  }

  // ---------- panneau
  buildPanel() {
    const { h } = this;
    this.card = h('div', { class: 'guide-card', role: 'status', 'aria-live': 'polite' });
    this.list = h('ol', { class: 'guide-list' });
    this.voiceBtn = h('button', { class: 'guide-tool', type: 'button', onclick: () => this.toggleVoice() });
    this.siv = h('div', { class: 'guide-siv', hidden: true, 'aria-hidden': 'true' });
    this.recenterBtn = h('button', { class: 'guide-recenter', type: 'button', hidden: true, onclick: () => this.recenter() }, '◎ Recentrer');
    this.panel = h('div', { class: 'guide' },
      this.recenterBtn,
      h('div', { class: 'guide-bar' },
        h('button', { class: 'guide-tool', type: 'button', 'aria-label': 'Étape précédente', onclick: () => this.prev() }, '‹'),
        h('span', { class: 'guide-count' }),
        h('button', { class: 'guide-tool', type: 'button', 'aria-label': 'Étape suivante', onclick: () => this.next() }, '›'),
        this.voiceBtn,
        h('button', { class: 'guide-stop', type: 'button', onclick: () => this.onExit() }, 'Arrêter')),
      this.card,
      this.siv,
      h('details', { class: 'guide-more' }, h('summary', {}, 'Tout le trajet'), this.list));
    this.updateVoiceBtn();
    this.pipBar = h('div', { class: 'guide-pip', 'aria-hidden': 'true' });
    this.host.append(this.panel, this.pipBar);
    this.buildSiv();
  }

  // ---------- défilement des arrêts façon écran d'information voyageur
  // Les arrêts passés se grisent, rétrécissent et remontent ; le prochain arrêt grossit au centre.
  buildSiv() {
    const s = this.step;
    const { h } = this;
    if (s.kind !== 'wait' && s.kind !== 'ride') {
      this.siv.hidden = true;
      this.sivItems = null;
      return;
    }
    const last = s.pts.length - 1;
    this.sivItems = s.pts.map((p, k) => h('li', { class: `siv-stop${k === last ? ' siv-alight' : ''}${k === 0 ? ' siv-board' : ''}` },
      h('span', { class: 'siv-dot' }),
      h('span', { class: 'siv-name' }, p.name),
      h('span', { class: 'siv-time' }, k === last ? `Descente · ${fmtTime(p.time)}` : fmtTime(p.time))));
    this.sivList = h('ol', { class: 'siv-list' }, this.sivItems);
    this.siv.style.setProperty('--line', s.leg.route.color || '#5b6b80');
    this.siv.replaceChildren(this.sivList);
    this.siv.hidden = false;
    this.sivCur = -1;
    this.sivList.style.transition = 'none';
    requestAnimationFrame(() => { this.updateSiv(); requestAnimationFrame(() => { if (this.sivList) this.sivList.style.transition = ''; }); });
  }

  updateSiv() {
    const s = this.step;
    if (!this.sivItems || (s.kind !== 'wait' && s.kind !== 'ride')) return;
    const n = this.sivItems.length;
    const cur = s.kind === 'wait' ? 0 : Math.min(n - 1, Math.floor(this.progress + 0.1) + 1);
    if (cur === this.sivCur) return;
    this.sivCur = cur;
    this.sivItems.forEach((li, k) => {
      li.classList.toggle('siv-passed', k < cur);
      li.classList.toggle('siv-next', k === cur);
    });
    // centre le prochain arrêt (les tailles changent par transform : la mise en page reste stable)
    const li = this.sivItems[cur];
    const y = li.offsetTop + li.offsetHeight / 2 - this.siv.clientHeight / 2;
    this.sivList.style.transform = `translateY(${-Math.max(0, y)}px)`;
  }

  toggleVoice() {
    if (!canSpeak()) return;
    this.voice = !this.voice;
    setSetting(VOICE_KEY, this.voice).catch(() => {});
    this.updateVoiceBtn();
    if (this.voice) speak('Annonces vocales activées.');
  }

  updateVoiceBtn() {
    const on = this.voice && canSpeak();
    this.voiceBtn.textContent = on ? '🔊' : '🔇';
    this.voiceBtn.setAttribute('aria-label', on ? 'Couper les annonces vocales' : 'Activer les annonces vocales');
    this.voiceBtn.disabled = !canSpeak();
  }

  // Contenu de la carte principale : { tone, icon, title, lines[], big, action }
  model() {
    const s = this.step;
    const now = this.nowMin();
    const gps = this.gpsFresh() ? this.fix : null;
    const route = (l) => [this.ui.badge(l.route), ` direction ${l.headsign}`];
    const m = { tone: 'info', lines: [] };
    if (s.kind === 'walk') {
      m.icon = '🚶';
      m.title = `Marchez jusqu'à ${s.target.name}`;
      if (gps) {
        const d = distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon);
        const left = walkMinutes(d);
        m.big = distLabel(d * 1.15);
        m.lines.push(`Environ ${minLabel(left)} à pied, vers ${cardinal(bearing(gps, s.target))}`);
        if (s.next) {
          const margin = Math.floor(s.next.dep - now - left);
          m.lines.push([...route(s.next), ` à ${fmtTime(s.next.dep)}`]);
          if (margin < 0) { m.tone = 'risk'; m.lines.push('Pressez le pas : le départ est très proche.'); } else m.lines.push(`Marge : ${minLabel(margin)}`);
        }
        if (d > 250 && d > this.minDist + 200) {
          m.tone = 'risk';
          m.lines.push('Vous semblez vous éloigner du trajet.');
          m.action = 'replan';
        }
      } else {
        m.big = distLabel(s.leg.dist * 1.25);
        if (s.next) m.lines.push([...route(s.next), ` à ${fmtTime(s.next.dep)}`]);
      }
    } else if (s.kind === 'wait') {
      const left = Math.ceil(s.leg.dep - now);
      m.icon = this.ui.ICON[s.leg.route.type] || '🚌';
      m.title = ['Prenez ', ...route(s.leg)];
      m.big = left <= 0 ? 'Départ' : `${minLabel(left)}`;
      m.lines.push(`À ${s.target.name}, départ prévu ${fmtTime(s.leg.dep)}`);
      m.lines.push(`Descente à ${s.pts[s.pts.length - 1].name} (${s.pts.length - 1} arrêt${s.pts.length > 2 ? 's' : ''})`);
      if (gps && now > s.leg.dep + 3 && distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon) < 200) {
        m.tone = 'risk';
        m.lines.push('Véhicule manqué ou en retard ?');
        m.action = 'replan';
      } else if (left <= 2) m.tone = 'warn';
      m.action ||= 'board';
    } else if (s.kind === 'ride') {
      const n = s.pts.length;
      const at = Math.floor(this.progress + 0.1);
      const left = Math.max(0, n - 1 - at);
      const nextStop = s.pts[Math.min(n - 1, at + 1)];
      m.icon = this.ui.ICON[s.leg.route.type] || '🚌';
      m.title = left <= 1 ? `Descendez au prochain arrêt : ${s.target.name}` : `Descente à ${s.target.name}`;
      m.big = left <= 1 ? 'Prochain arrêt' : `${left} arrêts`;
      if (left > 1) m.lines.push(`Prochain arrêt : ${nextStop.name}`);
      m.lines.push(`Arrivée prévue ${fmtTime(s.leg.arr)}`);
      if (!gps) m.lines.push('Position estimée d\'après les horaires.');
      else if (this.offLine) m.lines.push('Position éloignée de la ligne : avancement estimé.');
      if (left <= 1) {
        m.tone = 'alert';
        this.alert(`alight-${this.i}`, `Descendez au prochain arrêt : ${s.target.name}.`, { strong: true });
      } else if (left === 2) {
        m.tone = 'warn';
        this.alert(`soon-${this.i}`, `Préparez-vous : descente dans deux arrêts, à ${s.target.name}.`);
      }
    } else {
      m.icon = '🏁';
      m.tone = 'ok';
      m.title = `Vous êtes arrivé : ${s.target.name}`;
      m.lines.push(`Heure prévue ${fmtTime(this.journey.arrMin)}`);
      m.action = 'done';
    }
    if (this.gpsError && s.kind !== 'arrived') {
      m.lines.push(this.gpsError === 'denied'
        ? 'Localisation refusée : le guidage suit les horaires. Autorisez-la pour un suivi réel.'
        : 'GPS indisponible : le guidage suit les horaires.');
    }
    return m;
  }

  update() {
    if (this.stopped) return;
    const { h } = this;
    const m = this.model();
    this.updateSiv();
    const key = JSON.stringify([this.i, m.tone, m.big, m.action, m.lines.map((l) => (Array.isArray(l) ? l.map((x) => (typeof x === 'string' ? x : x.textContent)).join('') : l)),
      typeof m.title === 'string' ? m.title : m.title.map((x) => (typeof x === 'string' ? x : x.textContent)).join('')]);
    if (key === this.lastKey) return;
    this.lastKey = key;
    if (this.bgHandles) {
      const n = this.notifText(m);
      updateBackground(n.title, n.text, n.look);
      this.updatePipBar(n);
    }
    this.panel.querySelector('.guide-count').textContent = `Étape ${Math.min(this.i + 1, this.steps.length)} / ${this.steps.length}`;
    let action = null;
    if (m.action === 'replan') {
      action = h('button', { class: 'guide-act', type: 'button', disabled: !this.fix, onclick: () => this.onReplan({ lat: this.fix.lat, lon: this.fix.lon }) }, 'Recalculer depuis ma position');
    } else if (m.action === 'board') action = h('button', { class: 'guide-act guide-act-ghost', type: 'button', onclick: () => this.next() }, 'Je suis à bord');
    else if (m.action === 'done') action = h('button', { class: 'guide-act', type: 'button', onclick: () => this.onExit() }, 'Terminer');
    this.card.className = `guide-card guide-${m.tone}`;
    this.card.replaceChildren(
      h('div', { class: 'guide-head' }, h('span', { class: 'guide-icon', 'aria-hidden': 'true' }, m.icon), h('strong', { class: 'guide-title' }, m.title)),
      m.big ? h('div', { class: 'guide-big' }, m.big) : null,
      ...m.lines.map((l) => h('p', {}, l)),
      action,
    );
    // liste des étapes
    this.list.replaceChildren(...this.steps.map((s, k) => {
      let label;
      if (s.kind === 'walk') label = ['🚶 Marcher jusqu\'à ', s.target.name];
      else if (s.kind === 'wait') label = [`${fmtTime(s.leg.dep)} `, this.ui.badge(s.leg.route), ` à ${s.target.name}`];
      else if (s.kind === 'ride') label = [`${fmtTime(s.leg.arr)} Descendre à `, s.target.name];
      else label = ['🏁 ', s.target.name];
      return h('li', { class: k < this.i ? 'done' : k === this.i ? 'current' : '' }, ...label);
    }));
  }
}

export function startGuidance(opts) {
  const g = new Guidance(opts);
  g.start();
  return { stop: () => g.stop() };
}
