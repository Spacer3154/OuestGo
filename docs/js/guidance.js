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

import { distanceM, walkMinutes, fmtTime, nextDepartureAfter } from './raptor.js';
import { getSetting, setSetting } from './db.js';
import { setPresence, clearPresence } from './presence.js';
import { backgroundSupported, startBackground, updateBackground, setNativePlan, nativeAlert, nativeSilence, stopBackground, setPip } from './background.js';
import { liveDepartures, hasLiveDepartures } from './realtime.js';

const GPS_FRESH_MS = 45000;
const ARRIVE_M = 35;
const VOICE_KEY = 'guide-voice';
const FOLLOW_KEY = 'guide-follow';
// Arrêts pendant le trajet : « Arrêt en cours » dans un petit périmètre autour de l'arrêt, et l'arrêt
// n'est compté comme passé qu'une fois dépassé d'une trentaine de mètres (pas dès l'arrivée).
const AT_STOP_M = 30;
const AT_STOP_MAX_M = 45;
const PASS_M = 35;
const LIVE_EVERY_MS = 30000;
// Couches de position de l'app (app.js) : masquées pendant le guidage, qui dessine sa propre position
// (sinon deux points : celui de l'app, rafraîchi moins souvent, et celui du guidage).
const APP_ME_LAYERS = ['me-accuracy', 'me-pulse', 'me-cone', 'me'];
const ME_LAYERS = ['itin-me-acc', 'itin-me-cone', 'itin-me'];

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

// Mention d'arrêt : petit libellé (« Prochain arrêt », « Arrêt en cours ») au-dessus du nom.
const stopTag = (h, label, name) => [h('small', { class: 'guide-tag' }, `${label} `), h('span', { class: 'guide-tagname' }, name)];

// Texte brut d'un libellé fait de chaînes et d'éléments (pastille de ligne…).
const flatText = (l) => (Array.isArray(l) ? l.map((x) => (typeof x === 'string' ? x : x.textContent)).join('') : String(l ?? ''));

const distLabel = (m) => (m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`);
const minLabel = (m) => (m <= 0 ? 'maintenant' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`);

// Lance fn dès que le style de la carte est prêt. map.once('load') ne suffit pas : l'évènement a souvent
// déjà eu lieu alors que isStyleLoaded() est encore faux (tuiles en cours de chargement).
// On peut ajouter sources et couches dès que le style (JSON) est chargé, sans attendre les tuiles :
// isStyleLoaded() reste faux tant que des tuiles chargent, ce qui arrive sans fin sur réseau lent ou
// quand la position GPS bouge la carte — le trajet ne s'affichait alors jamais.
const styleReady = (map) => { try { return !!(map.style?._loaded || map.isStyleLoaded()); } catch { return false; } };
export function whenStyleReady(map, fn) {
  if (styleReady(map)) { fn(); return; }
  const go = () => {
    if (!styleReady(map)) return;
    map.off('styledata', go);
    map.off('load', go);
    map.off('idle', go);
    fn();
  };
  map.on('styledata', go);
  map.on('load', go);
  map.on('idle', go);
}

// ---------------------------------------------------------------- étapes

function buildSteps(j, g, from, to) {
  // position d'un arrêt ; plat = quai réel desservi (tram séparé des bus du même nom…)
  const P = (i, plat = null) => ({ lat: plat?.lat ?? g.stops[i].lat, lon: plat?.lon ?? g.stops[i].lon, name: g.stops[i].name });
  const dest = { lat: to.lat, lon: to.lon, name: to.label };
  const steps = [];
  j.legs.forEach((l, k) => {
    if (l.mode === 'walk') {
      const next = j.legs[k + 1]?.mode === 'transit' ? j.legs[k + 1] : null;
      steps.push({ kind: 'walk', leg: l, target: l.to == null ? dest : P(l.to, next?.stops[0]?.plat), next });
      return;
    }
    const pts = l.stops.map((s) => ({ ...P(s.stop, s.plat), time: s.time }));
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
    this.follow = 'center'; // 'center' (nord en haut), 'nav' (suit le cap, comme un GPS) ou 'free'
    this.followPref = 'center';
    this.firstFix = true;
    this.heading = null;
    this.delays = new Map(); // tronçon -> retard en minutes (temps réel)
    this.liveAt = new Map(); // tronçon -> dernière lecture du temps réel
    this.alightAt = 0;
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
      const end = s.kind === 'wait' ? this.dep(s.leg) : this.arr(s.leg);
      if (now < end + 1) break;
      this.i++;
    }
  }

  nowMin() { return (Date.now() - this.day.getTime()) / 60000; }

  // Retard connu d'un tronçon (temps réel, ou bus attendu en retard lors d'un recalcul), en minutes.
  delay(leg) { return leg?.mode === 'transit' ? (this.delays.get(leg) ?? leg.lateBy ?? 0) : 0; }
  dep(leg) { return leg.dep + this.delay(leg); }
  arr(leg) { return leg.arr + this.delay(leg); }

  get step() { return this.steps[this.i]; }

  gpsFresh() { return this.fix && Date.now() - this.fix.at < GPS_FRESH_MS; }

  // ---------- démarrage / arrêt
  async start() {
    this.buildPanel();
    getSetting(VOICE_KEY).then((v) => { if (v != null) { this.voice = v && canSpeak(); this.updateVoiceBtn(); } }).catch(() => {});
    getSetting(FOLLOW_KEY).then((v) => {
      if (v !== 'nav' || this.stopped) return;
      this.followPref = 'nav';
      if (this.follow === 'center') this.setFollow('nav');
    }).catch(() => {});
    this.startGps();
    this.timer = setInterval(() => this.tick(), 5000);
    this.keepAwake();
    this.onVisible = () => { if (document.visibilityState === 'visible') { this.keepAwake(); this.tick(); } };
    document.addEventListener('visibilitychange', this.onVisible);
    this.setupMap();
    this.announce(true);
    this.update();
    this.updatePresence();
    this.pollLive();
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
        onState: (st) => this.syncFromNative(st),
      });
      if (r.ok) {
        this.bgHandles = r.handles;
        if (this.stopped) { stopBackground(this.bgHandles); return; }
        setPip(true);
        setNativePlan(this.nativePlan());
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
        { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 }, // positions fraîches, au rythme du GPS
      );
    } else { this.gpsError = 'unavailable'; this.update(); }
  }

  // Notification façon navigation : consigne, heure d'arrivée, pastille de ligne et barre du trajet.
  notifText(m = this.model()) {
    const flat = flatText;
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
    // arrivée finale : décalée du retard mesuré si le véhicule en cours est le dernier du trajet
    const lastRide = s.kind === 'ride' && !this.steps.slice(this.i + 1).some((x) => x.kind === 'ride');
    const arr = s.kind === 'arrived' ? 'Trajet terminé' : `Arrivée à ${fmtTime(this.journey.arrMin + (lastRide ? Math.max(0, Math.round(this.rideDelay())) : 0))}`;
    return { title: flat(m.title), text: [m.big, arr].filter(Boolean).join(' · '), look, sub: flat(m.lines[0] || '') };
  }

  // Plan du trajet pour le suivi natif (Android) : il fait vivre la notification, les étapes et les alertes
  // de descente quand le JavaScript est gelé en arrière-plan (voir GuidanceTracker.java).
  nativePlan() {
    const legs = this.journey.legs;
    const t0 = legs[0]?.dep ?? this.journey.depMin;
    const t1 = legs[legs.length - 1]?.arr ?? this.journey.arrMin;
    const steps = this.steps.map((s) => {
      const o = { kind: s.kind, name: s.target?.name || '', lat: s.target?.lat, lon: s.target?.lon };
      const l = s.leg;
      if (l) { o.dep = l.dep; o.arr = l.arr; }
      if (s.kind === 'walk') {
        o.dist = l.dist || 0;
        o.title = `Marchez jusqu'à ${s.target.name}`;
      } else if (s.kind === 'wait' || s.kind === 'ride') {
        o.pts = s.pts.map((p) => ({ lat: p.lat, lon: p.lon, time: p.time, name: p.name }));
        o.icon = this.ui.ICON[l.route.type] || '🚌';
        o.badge = l.route.short_name && l.route.short_name.length <= 5 ? l.route.short_name : (this.ui.MODE[l.route.type] || 'Bus');
        o.badgeColor = l.route.color || '#5b6b80';
        o.badgeText = l.route.text_color || '#ffffff';
        o.line = this.lineName(l);
        o.headsign = l.headsign || '';
        if (s.kind === 'wait') o.title = flatText(['Prenez ', this.ui.badge(l.route), ` direction ${l.headsign}`]);
      }
      return o;
    });
    return { dayMs: this.day.getTime(), arrMin: this.journey.arrMin, t0, t1, segments: this.progressBar().segments, steps };
  }

  // État envoyé au suivi natif avec chaque notification (il reprend la main si ces envois cessent).
  nativeSync() {
    const manual = !!this.manualStep;
    this.manualStep = false;
    return {
      i: this.i,
      progress: this.progress,
      alighted: !!this.alightAt,
      manual,
      voice: !!this.voice,
      delays: this.steps.map((s) => (s.leg && s.kind !== 'walk' ? this.delay(s.leg) : 0)),
      gpsDelay: this.gpsDelay != null && Date.now() - this.gpsDelayAt < 90000 ? this.gpsDelay : null,
    };
  }

  // Le suivi natif a fait avancer le guidage pendant que la WebView était gelée : on reprend son état.
  syncFromNative(st) {
    if (this.stopped || !st) return;
    for (const k of st.alerted || []) this.alerted.add(k);
    const i = Math.min(Number(st.i) || 0, this.steps.length - 1);
    if (i > this.i) {
      this.i = i;
      this.minDist = Infinity;
      this.gpsDelay = null;
      this.offLine = false;
      this.progress = Number(st.progress) || 0;
      this.alightAt = st.alighted ? Date.now() : 0;
      this.updatePresence();
      this.drawTarget();
      this.buildSiv();
    } else if (i === this.i) {
      this.progress = Math.max(this.progress, Number(st.progress) || 0);
      if (st.alighted && !this.alightAt) this.alightAt = Date.now();
    } else return;
    this.lastKey = '';
    this.update();
    this.pollLive();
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
    if (on && this.follow === 'free') this.follow = this.followPref;
    this.updateFollowBtns();
    this.updatePipBar();
    // la carte change de taille avec la fenêtre
    setTimeout(() => { this.map?.resize?.(); if (on) this.moveCamera(true); }, 150);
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
    cancelAnimationFrame(this.meAnim);
    const map = this.map;
    if (map) {
      map.off('dragstart', this.onDrag);
      map.off('rotatestart', this.onDrag);
      map.off('pitchstart', this.onDrag);
      for (const id of [...ME_LAYERS, 'itin-target']) if (map.getLayer(id)) map.removeLayer(id);
      for (const id of ['itin-me', 'itin-target']) if (map.getSource(id)) map.removeSource(id);
      for (const id of APP_ME_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
      if (map.getLayer('itin-ends')) map.setFilter('itin-ends', ['in', ['get', 'kind'], ['literal', ['from', 'to']]]);
      // carte remise à plat, nord en haut
      try { map.easeTo({ bearing: 0, pitch: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 300 }); } catch { /* carte retirée */ }
    }
    this.panel?.remove();
    this.mapBtns?.remove();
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
    const old = this.fix;
    // cap : celui du GPS en mouvement, sinon le sens du déplacement depuis la position précédente
    if (Number.isFinite(f.heading) && f.heading >= 0) this.heading = f.heading;
    else if (old) {
      // le point suit chaque relevé (au moins 2 m) ; le cap seulement sur un vrai déplacement
      const d = distanceM(old.lat, old.lon, f.lat, f.lon);
      if (d >= Math.max(4, Math.min((f.accuracy || 0) * 0.3, 8))) this.heading = bearing(old, f);
      if (d < 2) f = { ...f, lat: old.lat, lon: old.lon }; // simple tremblement du GPS
    }
    this.fix = f;
    this.gpsError = null;
    this.advance();
    this.drawMe();
    this.update();
  }

  tick() {
    this.advance();
    this.update();
    this.pollLive();
  }

  // ---------- temps réel : retard du véhicule à prendre (ou à bord), d'après le flux TripUpdates du réseau
  async pollLive() {
    const s = this.step;
    const leg = s.kind === 'wait' || s.kind === 'ride' ? s.leg : s.kind === 'walk' ? s.next : null;
    if (!leg || !hasLiveDepartures(leg.net)) return;
    const last = this.liveAt.get(leg) || 0;
    if (Date.now() - last < LIVE_EVERY_MS) return;
    this.liveAt.set(leg, Date.now());
    // en attente : l'arrêt de montée ; à bord : l'arrêt de descente (heure d'arrivée)
    const atEnd = s.kind === 'ride';
    const gs = this.graph.stops[atEnd ? leg.to : leg.from];
    const sched = atEnd ? leg.arr : leg.dep;
    try {
      const live = await Promise.race([liveDepartures(leg.net, gs.stop.stop_ids || [gs.stop.id]), new Promise((r) => setTimeout(() => r(null), 6000))]);
      if (!live || this.stopped) return;
      const now = new Date();
      const shift = (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - this.day.getTime()) / 60000;
      const cands = live.filter((x) => x.routeId === leg.route.id && x.sched != null && Math.abs(x.sched + shift - sched) <= 1);
      // Ligne en patte d'oie ou arrêt regroupé (les deux sens) : plusieurs véhicules de la même ligne peuvent
      // passer à la même minute. On garde ceux qui vont bien vers l'arrêt de descente (ou en viennent).
      const other = new Set(this.graph.stops[atEnd ? leg.from : leg.to].stop.stop_ids || [this.graph.stops[atEnd ? leg.from : leg.to].stop.id]);
      const fits = (x) => {
        const u = x.trip?.updates?.find((v) => other.has(v.stopId));
        if (!u || u.seq == null || x.seq == null) return null; // flux partiel : on ne peut pas trancher
        return atEnd ? u.seq < x.seq : u.seq > x.seq;
      };
      const sure = cands.filter((x) => fits(x) === true);
      const hit = (sure.length ? sure : cands.filter((x) => fits(x) !== false))
        .sort((a, b) => Math.abs(a.sched + shift - sched) - Math.abs(b.sched + shift - sched))[0];
      if (!hit) return;
      const d = Math.round((hit.rel - hit.sched) * 2) / 2;
      if (this.delays.get(leg) === d) return;
      this.delays.set(leg, d);
      this.update();
    } catch { /* flux injoignable : on garde les horaires */ }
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
      if (!gps) return now >= this.dep(s.leg) + 0.5;
      // parti : on a quitté l'arrêt en suivant la ligne
      const r = progressOnPath(gps, s.pts, 0);
      const away = distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon);
      return now >= Math.min(s.leg.dep, this.dep(s.leg)) - 2 && r && r.d < 150 && away > 120 && r.progress > 0.3;
    }
    if (s.kind === 'ride') {
      const n = s.pts.length;
      let p = this.progress;
      if (gps) {
        const r = progressOnPath(gps, s.pts, p);
        if (r && r.d < Math.max(300, gps.accuracy * 2)) p = Math.max(p, r.progress);
        this.offLine = !r || r.d > 600;
        if (r && r.d < 150 && !this.offLine) this.measureDelay(s, p, now, gps);
      } else {
        p = Math.max(p, progressByTime(now - this.delay(s.leg), s.pts));
        this.offLine = false;
      }
      this.progress = p;
      if (!gps) return now >= this.arr(s.leg) + 1;
      // arrêt de descente : « Descendez ici » tant qu'on y est, étape suivante une fois qu'on s'en éloigne
      const dEnd = distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon);
      const radius = this.stopRadius(gps);
      if (dEnd <= radius || p >= n - 1) this.alightAt ||= Date.now();
      return !!this.alightAt && (dEnd > radius + 20 || Date.now() - this.alightAt > 120000);
    }
    return false;
  }

  // Avance / retard réel du véhicule d'après la position : heure actuelle moins l'heure théorique
  // au point atteint sur la ligne (lissé). Sert à recalculer l'heure d'arrivée à chaque arrêt, même à l'heure.
  measureDelay(s, p, now, gps) {
    const k = Math.min(s.pts.length - 2, Math.floor(p));
    const a = s.pts[k].time;
    const b = s.pts[k + 1].time;
    let d = now - (a + (p - k) * (b - a));
    // à un arrêt le véhicule attend son heure : pas d'avance comptée ; en ligne, au plus 2 min d'avance
    const nearStop = [s.pts[k], s.pts[k + 1]].some((t) => distanceM(gps.lat, gps.lon, t.lat, t.lon) <= this.stopRadius(gps));
    d = Math.max(d, nearStop ? 0 : -2);
    this.gpsDelay = this.gpsDelay == null ? d : this.gpsDelay * 0.6 + d * 0.4;
    this.gpsDelayAt = Date.now();
  }

  // Retard à appliquer aux heures restantes du trajet : mesuré au GPS si récent, sinon temps réel / estimé.
  rideDelay() {
    const s = this.step;
    if (s.kind !== 'ride') return 0;
    if (this.gpsDelay != null && Date.now() - this.gpsDelayAt < 90000) return this.gpsDelay;
    return this.delay(s.leg);
  }

  // Heure estimée de passage à l'arrêt k du trajet en cours (jamais dans le passé).
  etaAt(k) {
    const s = this.step;
    return Math.round(Math.max(this.nowMin(), s.pts[k].time + this.rideDelay()));
  }

  // Correspondance suivante, recalculée en direct : arrivée estimée du véhicule en cours (GPS / temps réel),
  // marche jusqu'au quai suivant et départ (avec son retard connu) du véhicule suivant.
  transferAhead() {
    const s = this.step;
    if (s.kind !== 'ride') return null;
    const legs = this.journey.legs;
    const k = legs.indexOf(s.leg);
    const n = legs.findIndex((l, i) => i > k && l.mode === 'transit');
    if (k < 0 || n < 0) return null;
    const next = legs[n];
    const walk = legs.slice(k + 1, n).reduce((m, w) => m + walkMinutes(w.dist), 0);
    const margin = Math.floor(this.dep(next) - this.etaAt(s.pts.length - 1) - walk);
    const level = margin >= 5 ? 'ok' : margin >= 2 ? 'warn' : 'risk';
    if (next.altDep === undefined) next.altDep = nextDepartureAfter(this.graph, next, this.day);
    return { next, walk, margin, level, alt: next.altDep };
  }

  stopRadius(gps) { return Math.min(AT_STOP_MAX_M, Math.max(AT_STOP_M, (gps?.accuracy || 0) * 0.6)); }

  // Pendant le trajet : prochain arrêt (indice dans s.pts), à l'arrêt ou non, et arrêts restants.
  // L'arrêt atteint reste « en cours » jusqu'à ce qu'on l'ait dépassé de PASS_M (ou quitté son périmètre).
  stopState() {
    const s = this.step;
    const n = s.pts.length;
    const gps = this.gpsFresh() ? this.fix : null;
    s.seg ||= s.pts.slice(0, -1).map((a, k) => distanceM(a.lat, a.lon, s.pts[k + 1].lat, s.pts[k + 1].lon));
    const p = Math.max(0, Math.min(n - 1, this.progress));
    const k = Math.floor(p);
    let next = k;
    let atStop;
    if (k < n - 1) {
      const seg = s.seg[k] || 0;
      const past = (p - k) * seg;
      const passM = Math.min(PASS_M, seg * 0.4);
      const dK = gps ? distanceM(gps.lat, gps.lon, s.pts[k].lat, s.pts[k].lon) : Infinity;
      if (past >= passM || (gps && past > 5 && dK > this.stopRadius(gps))) next = k + 1;
    }
    if (gps) {
      const t = s.pts[next];
      atStop = distanceM(gps.lat, gps.lon, t.lat, t.lon) <= this.stopRadius(gps);
    } else atStop = Math.abs(p - next) < 0.06;
    if (this.alightAt) { next = n - 1; atStop = true; }
    const left = Math.max(0, Math.min(n - 1, atStop ? n - 1 - next : n - next));
    return { next, atStop, left, n };
  }

  next(auto = false) {
    if (this.i >= this.steps.length - 1) return;
    this.i++;
    this.onStepChange(auto);
  }

  prev() {
    if (this.i === 0) return;
    this.i--;
    this.manualStep = true; // le suivi natif accepte ce retour en arrière
    this.onStepChange(false);
  }

  onStepChange(auto) {
    this.minDist = Infinity;
    this.gpsDelay = null;
    this.progress = 0;
    this.alightAt = 0;
    this.offLine = false;
    this.announce(auto);
    this.updatePresence();
    this.drawTarget();
    this.buildSiv();
    this.update();
    this.pollLive();
  }

  // Message vocal / vibration au changement d'étape et à l'approche de la descente.
  alert(key, text, { strong = false } = {}) {
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    if (backgroundSupported()) { nativeAlert({ text, strong, speak: this.voice, key }); return; }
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
      if (!map.getLayer('itin-me')) {
        // une seule position : point bleu cerclé de blanc, halo de précision et cône du cap
        map.addLayer({ id: 'itin-me-acc', type: 'circle', source: 'itin-me',
          paint: { 'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, ['/', ['get', 'acc'], 150], 20, ['*', ['get', 'acc'], 6.6]],
            'circle-color': 'rgba(37, 99, 235, .15)', 'circle-stroke-width': 0, 'circle-pitch-alignment': 'map' } });
        const sym = { 'icon-allow-overlap': true, 'icon-ignore-placement': true };
        if (map.hasImage('me-cone')) {
          map.addLayer({ id: 'itin-me-cone', type: 'symbol', source: 'itin-me', filter: ['>=', ['get', 'hdg'], 0],
            layout: { ...sym, 'icon-image': 'me-cone', 'icon-rotate': ['get', 'hdg'], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map', 'icon-anchor': 'bottom', 'icon-offset': [0, 6] } });
        }
        if (map.hasImage('me-dot')) {
          map.addLayer({ id: 'itin-me', type: 'symbol', source: 'itin-me', layout: { ...sym, 'icon-image': 'me-dot' } });
        } else {
          map.addLayer({ id: 'itin-me', type: 'circle', source: 'itin-me',
            paint: { 'circle-radius': 8, 'circle-color': '#2563eb', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 } });
        }
      }
      // pas de second point : celui de l'app et le point de départ « Ma position » sont masqués
      for (const id of APP_ME_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
      if (this.from?.kind === 'position' && map.getLayer('itin-ends')) map.setFilter('itin-ends', ['==', ['get', 'kind'], 'to']);
      this.drawTarget();
      this.drawMe(true);
    };
    // la carte bougée à la main quitte le suivi (les boutons Recentrer / Suivre le rétablissent)
    this.onDrag = (e) => { if (e.originalEvent && this.follow !== 'free') { this.follow = 'free'; this.updateFollowBtns(); } };
    map.on('dragstart', this.onDrag);
    map.on('rotatestart', this.onDrag);
    map.on('pitchstart', this.onDrag);
    whenStyleReady(map, ready);
  }

  drawTarget() {
    const src = this.map?.getSource('itin-target');
    if (!src) return;
    const t = this.step.target;
    src.setData({ type: 'FeatureCollection', features: t ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [t.lon, t.lat] } }] : [] });
    if (!this.fix && t && this.follow !== 'free') this.map.easeTo({ center: [t.lon, t.lat], zoom: Math.max(this.map.getZoom(), 15), duration: 500 });
  }

  // Cap à afficher / suivre : celui du GPS, sinon la direction de la prochaine cible (arrêt, point de marche).
  navHeading() {
    if (this.heading != null) return this.heading;
    const s = this.step;
    const f = this.fix;
    if (!f) return null;
    let t = s.target;
    if (s.kind === 'ride') t = s.pts[Math.min(s.pts.length - 1, this.stopState().next)];
    return t && distanceM(f.lat, f.lon, t.lat, t.lon) > 15 ? bearing(f, t) : null;
  }

  // Position affichée : glisse en douceur d'un relevé GPS au suivant (pas de saut ni de double point).
  drawMe(instant = false) {
    const map = this.map;
    const f = this.fix;
    const src = map?.getSource('itin-me');
    if (!src || !f) return;
    const to = { lat: f.lat, lon: f.lon };
    const from = this.shown && !instant ? { ...this.shown } : to;
    const acc = Math.min(f.accuracy, 500);
    const hdg = this.heading ?? -1;
    cancelAnimationFrame(this.meAnim);
    const t0 = performance.now();
    const dur = from === to || distanceM(from.lat, from.lon, to.lat, to.lon) > 500 ? 0 : 700;
    const frame = (now) => {
      if (this.stopped) return;
      const k = dur ? Math.min(1, (now - t0) / dur) : 1;
      const e = k * (2 - k);
      this.shown = { lat: from.lat + (to.lat - from.lat) * e, lon: from.lon + (to.lon - from.lon) * e };
      src.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { acc, hdg }, geometry: { type: 'Point', coordinates: [this.shown.lon, this.shown.lat] } }] });
      if (k < 1) this.meAnim = requestAnimationFrame(frame);
    };
    frame(t0);
    this.moveCamera(this.firstFix);
    this.firstFix = false;
  }

  // Caméra selon le mode : 'center' = centrée nord en haut (zoom de l'utilisateur gardé),
  // 'nav' = comme un GPS : carte tournée dans le sens de la marche, inclinée, position en bas de l'écran.
  moveCamera(jump = false) {
    const map = this.map;
    const f = this.fix;
    if (!map || !f || this.follow === 'free') return;
    const center = [f.lon, f.lat];
    const opts = { center, duration: jump ? 0 : 700, easing: (t) => t };
    if (this.follow === 'nav') {
      const hdg = this.navHeading();
      const hgt = map.getContainer().clientHeight || 400;
      Object.assign(opts, { pitch: 50, zoom: jump || this.navZoomPending ? 17 : map.getZoom(), padding: { top: Math.round(hgt * 0.38), bottom: 0, left: 0, right: 0 } });
      if (hdg != null) opts.bearing = hdg;
      this.navZoomPending = false;
    } else {
      Object.assign(opts, { bearing: 0, pitch: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
      if (jump) opts.zoom = Math.max(map.getZoom(), 16);
    }
    map.easeTo(opts);
  }

  setFollow(mode) {
    const was = this.follow;
    this.follow = mode;
    if (mode !== 'free') {
      this.followPref = mode;
      setSetting(FOLLOW_KEY, mode).catch(() => {});
    }
    if (mode === 'nav' && was !== 'nav') this.navZoomPending = true;
    this.updateFollowBtns();
    if (!this.map) return;
    if (this.fix) this.moveCamera(false);
    else if (this.step.target) {
      const t = this.step.target;
      this.map.easeTo({ center: [t.lon, t.lat], zoom: Math.max(this.map.getZoom(), 15), bearing: 0, pitch: 0, duration: 500 });
    }
  }

  // Recentrer : revient sur la position (dans le mode de suivi choisi en dernier).
  recenter() { this.setFollow(this.follow === 'free' ? this.followPref : this.follow); }

  // Suivre : bascule entre le suivi GPS (cap en haut) et la vue centrée nord en haut.
  toggleNav() { this.setFollow(this.follow === 'nav' ? 'center' : 'nav'); }

  updateFollowBtns() {
    if (!this.recenterBtn) return;
    this.recenterBtn.hidden = this.follow !== 'free';
    const on = this.follow === 'nav';
    this.followBtn.classList.toggle('on', on);
    this.followBtn.setAttribute('aria-pressed', String(on));
    this.followBtn.textContent = on ? '➤ Suivi GPS' : '➤ Suivre';
  }

  // ---------- panneau
  buildPanel() {
    const { h } = this;
    this.card = h('div', { class: 'guide-card', role: 'status', 'aria-live': 'polite' });
    this.list = h('ol', { class: 'guide-list' });
    this.voiceBtn = h('button', { class: 'guide-tool', type: 'button', onclick: () => this.toggleVoice() });
    this.siv = h('div', { class: 'guide-siv', hidden: true, 'aria-hidden': 'true' });
    this.recenterBtn = h('button', { class: 'guide-mapbtn', type: 'button', hidden: true, onclick: () => this.recenter() }, '◎ Recentrer');
    this.followBtn = h('button', { class: 'guide-mapbtn guide-follow', type: 'button', 'aria-pressed': 'false', onclick: () => this.toggleNav() }, '➤ Suivre');
    // boutons posés sur la carte (dans le panneau, qui défile, ils étaient rognés)
    this.mapBtns = h('div', { class: 'guide-mapbtns' }, this.recenterBtn, this.followBtn);
    this.panel = h('div', { class: 'guide' },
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
    this.updateFollowBtns();
    this.pipBar = h('div', { class: 'guide-pip', 'aria-hidden': 'true' });
    this.host.append(this.panel, this.pipBar);
    const holder = this.host.querySelector(':scope > .itin-map');
    if (holder && this.map) holder.append(this.mapBtns);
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
      h('span', { class: 'siv-tag' }),
      h('span', { class: 'siv-name' }, p.name),
      h('span', { class: 'siv-time' }, k === last ? `Descente · ${fmtTime(p.time)}` : fmtTime(p.time))));
    this.sivList = h('ol', { class: 'siv-list' }, this.sivItems);
    this.siv.style.setProperty('--line', s.leg.route.color || '#5b6b80');
    this.siv.replaceChildren(this.sivList);
    this.siv.hidden = false;
    this.sivCur = -1;
    this.sivKey = '';
    this.sivList.style.transition = 'none';
    requestAnimationFrame(() => { this.updateSiv(); requestAnimationFrame(() => { if (this.sivList) this.sivList.style.transition = ''; }); });
  }

  updateSiv() {
    const s = this.step;
    if (!this.sivItems || (s.kind !== 'wait' && s.kind !== 'ride')) return;
    const n = this.sivItems.length;
    const st = s.kind === 'ride' ? this.stopState() : { next: 0, atStop: true };
    const cur = Math.min(n - 1, st.next);
    const tag = st.atStop ? 'Arrêt en cours' : 'Prochain arrêt';
    // heures recalculées pour les arrêts à venir (progression réelle), heure théorique pour les arrêts passés
    if (s.kind === 'ride') {
      const d = this.rideDelay();
      const last = n - 1;
      this.sivItems.forEach((li, k) => {
        const el = li.querySelector('.siv-time');
        const t = k >= cur ? this.etaAt(k) : s.pts[k].time;
        const txt = k === last ? `Descente · ${fmtTime(t)}` : fmtTime(t);
        if (el.textContent !== txt) el.textContent = txt;
        el.classList.toggle('siv-late', k >= cur && d >= 1);
        el.classList.toggle('siv-live', k >= cur && this.gpsDelay != null);
      });
    }
    const key = `${cur}|${tag}`;
    if (key === this.sivKey) return;
    const moved = cur !== this.sivCur;
    this.sivKey = key;
    this.sivCur = cur;
    this.sivItems.forEach((li, k) => {
      li.classList.toggle('siv-passed', k < cur);
      li.classList.toggle('siv-next', k === cur);
      li.querySelector('.siv-tag').textContent = k === cur ? tag : '';
    });
    if (!moved) return;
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
          const margin = Math.floor(this.dep(s.next) - now - left);
          m.lines.push([...route(s.next), ` à ${fmtTime(this.dep(s.next))}`, this.delay(s.next) >= 1 ? ` (retard ${Math.round(this.delay(s.next))} min)` : '']);
          if (margin < 0) { m.tone = 'risk'; m.lines.push('Pressez le pas : le départ est très proche.'); } else m.lines.push(`Marge : ${minLabel(margin)}`);
        }
        if (d > 250 && d > this.minDist + 200) {
          m.tone = 'risk';
          m.lines.push('Vous semblez vous éloigner du trajet.');
          m.action = 'replan';
        }
      } else {
        m.big = distLabel(s.leg.dist * 1.25);
        if (s.next) m.lines.push([...route(s.next), ` à ${fmtTime(this.dep(s.next))}`, this.delay(s.next) >= 1 ? ` (retard ${Math.round(this.delay(s.next))} min)` : '']);
      }
    } else if (s.kind === 'wait') {
      const dep = this.dep(s.leg);
      const late = this.delay(s.leg);
      const left = Math.ceil(dep - now);
      m.icon = this.ui.ICON[s.leg.route.type] || '🚌';
      m.title = ['Prenez ', ...route(s.leg)];
      m.big = left <= 0 ? 'Départ' : `${minLabel(left)}`;
      m.lines.push(`À ${s.target.name}, départ prévu ${fmtTime(s.leg.dep)}`);
      const live = this.delays.has(s.leg);
      if (late >= 1) m.lines.push(`${live ? 'Temps réel' : 'Bus attendu'} : retard de ${Math.round(late)} min, passage vers ${fmtTime(dep)}`);
      else if (live && late <= -1) m.lines.push(`Temps réel : en avance, passage vers ${fmtTime(dep)}`);
      else if (live) m.lines.push('Temps réel : à l\'heure');
      m.lines.push(`Descente à ${s.pts[s.pts.length - 1].name} (${s.pts.length - 1} arrêt${s.pts.length > 2 ? 's' : ''})`);
      if (gps && now > dep + 3 && distanceM(gps.lat, gps.lon, s.target.lat, s.target.lon) < 200) {
        m.tone = 'risk';
        m.lines.push('Véhicule manqué ou en retard ?');
        m.action = 'late';
      } else if (left <= 2) m.tone = 'warn';
      m.action ||= 'board';
    } else if (s.kind === 'ride') {
      const { next, atStop, left, n } = this.stopState();
      const here = atStop && next === n - 1;
      m.icon = this.ui.ICON[s.leg.route.type] || '🚌';
      if (here) {
        m.title = `Descendez ici : ${s.target.name}`;
        m.big = 'Descendez';
      } else {
        m.title = left <= 1 ? `Descendez au prochain arrêt : ${s.target.name}` : `Descente à ${s.target.name}`;
        m.big = left <= 1 ? 'Prochain arrêt' : `${left} arrêt${left > 1 ? 's' : ''}`;
      }
      // petite mention au-dessus du nom : « Arrêt en cours » à l'arrêt, « Prochain arrêt » entre deux arrêts
      if (!here) m.lines.push(stopTag(this.h, atStop ? 'Arrêt en cours' : 'Prochain arrêt', s.pts[next].name));
      const d = this.rideDelay();
      const eta = fmtTime(this.etaAt(n - 1));
      const measured = this.gpsDelay != null && d === this.gpsDelay;
      if (Math.round(d) >= 1) m.lines.push(`Arrivée estimée ${eta} (retard de ${Math.round(d)} min)`);
      else if (Math.round(d) <= -1) m.lines.push(`Arrivée estimée ${eta} (en avance de ${-Math.round(d)} min)`);
      else if (measured || this.delays.has(s.leg)) m.lines.push(`Arrivée estimée ${eta} · à l'heure`);
      else m.lines.push(`Arrivée prévue ${fmtTime(s.leg.arr)}`);
      if (!gps) m.lines.push('Position estimée d\'après les horaires.');
      else if (this.offLine) m.lines.push('Position éloignée de la ligne : avancement estimé.');
      const tr = this.transferAhead();
      if (tr) {
        const lab = `${this.ui.badge(tr.next.route).textContent} à ${fmtTime(this.dep(tr.next))}`;
        const txt = tr.margin < 0 ? `Correspondance compromise : ${lab}`
          : tr.level === 'ok' ? `Correspondance assurée : ${lab}, ${tr.margin} min d'attente`
            : `Correspondance ${tr.level === 'warn' ? 'serrée' : 'risquée'} : ${lab}, ${tr.margin} min`;
        m.lines.push([this.h('span', { class: `itin-wait itin-wait-${tr.level}` }, txt)]);
        if (tr.margin < 0) {
          m.lines.push(tr.alt != null ? `Prochain départ à ${fmtTime(tr.alt)}, ou recalculez.` : 'C\'était le dernier départ : recalculez un trajet.');
          m.action = 'replan';
          this.alert(`transfer-${this.i}`, `Attention, la correspondance avec ${this.lineName(tr.next)} est compromise.`, { strong: tr.alt == null });
        }
      }
      if (here) {
        m.tone = 'alert';
        this.alert(`alight-${this.i}`, `Descendez ici : ${s.target.name}.`, { strong: true });
      } else if (left <= 1) {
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

  // Recalcul depuis la position. Si le véhicule attendu peut encore passer (en retard d'après le temps réel,
  // ou pas encore venu alors qu'on est à l'arrêt), il reste proposé : le calcul ne saute pas d'office au suivant.
  replan() {
    if (!this.fix) return;
    const s = this.step;
    const now = this.nowMin();
    const leg = s.kind === 'wait' ? s.leg : s.kind === 'walk' ? s.next : null;
    let late = null;
    if (leg) {
      const gs = this.graph.stops[leg.from];
      const live = this.delays.has(leg);
      const atStop = distanceM(this.fix.lat, this.fix.lon, gs.lat, gs.lon) < 250;
      // temps réel : le bus n'est pas encore passé ; sans temps réel : on est à l'arrêt et il n'est pas venu
      let delay = null;
      if (live && this.dep(leg) >= now - 0.5) delay = Math.max(0, this.dep(leg) - leg.dep);
      else if (!live && s.kind === 'wait' && atStop && now - leg.dep < 30) delay = Math.max(0, Math.ceil(now - leg.dep) + 2);
      if (delay != null) late = { netId: leg.net.id, stopId: gs.stop.id, routeId: leg.route.id, dep: leg.dep, delay, live };
    }
    this.onReplan({ lat: this.fix.lat, lon: this.fix.lon, late });
  }

  // « J'attends ce bus » : le bus est supposé en retard de quelques minutes de plus, le guidage reste sur ce trajet.
  keepWaiting() {
    const leg = this.step.leg;
    if (!leg) return;
    const late = Math.max(this.delay(leg), Math.ceil(this.nowMin() - leg.dep)) + 3;
    if (this.delays.has(leg) && this.delays.get(leg) >= late) return;
    leg.lateBy = late;
    if (this.delays.has(leg)) this.delays.set(leg, Math.max(this.delays.get(leg), late));
    this.update();
  }

  update() {
    if (this.stopped) return;
    const { h } = this;
    const m = this.model();
    this.updateSiv();
    const key = JSON.stringify([this.i, m.tone, m.big, m.action, m.lines.map((l) => (Array.isArray(l) ? l.map((x) => (typeof x === 'string' ? x : x.textContent)).join('') : l)),
      typeof m.title === 'string' ? m.title : m.title.map((x) => (typeof x === 'string' ? x : x.textContent)).join('')]);
    const changed = key !== this.lastKey;
    // notification renvoyée aussi toutes les ~5 s (tick) : la barre avance, et le suivi natif sait que
    // le JavaScript tourne encore (sans ces envois, il prend le relais)
    if (this.bgHandles && (changed || Date.now() - (this.notifAt || 0) >= 4000)) {
      this.notifAt = Date.now();
      const n = this.notifText(m);
      updateBackground(n.title, n.text, n.look, this.nativeSync());
      this.updatePipBar(n);
    }
    if (!changed) return;
    this.lastKey = key;
    this.panel.querySelector('.guide-count').textContent = `Étape ${Math.min(this.i + 1, this.steps.length)} / ${this.steps.length}`;
    let action = null;
    if (m.action === 'replan') {
      action = h('button', { class: 'guide-act', type: 'button', disabled: !this.fix, onclick: () => this.replan() }, 'Recalculer depuis ma position');
    } else if (m.action === 'late') {
      action = h('div', { class: 'guide-acts' },
        h('button', { class: 'guide-act', type: 'button', disabled: !this.fix, onclick: () => this.replan() }, 'Recalculer depuis ma position'),
        h('button', { class: 'guide-act guide-act-ghost', type: 'button', onclick: () => this.keepWaiting() }, 'J\'attends ce bus'));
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
