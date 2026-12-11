// Guidage en arrière-plan (APK Android seulement), via le plugin natif « BackgroundGuidance ».
// Pendant le guidage, un service Android de premier plan (notification « Guidage en cours ») garde la
// position GPS active quand l'app est en arrière-plan ou l'écran éteint, et transmet chaque position au
// guidage. Il porte aussi les alertes (vibration, bip, voix) qui doivent sonner même app fermée.
// Sur le web ou sans le plugin, tout est sans effet et le guidage garde navigator.geolocation.

let plugin;

function getPlugin() {
  if (plugin !== undefined) return plugin;
  const cap = globalThis.Capacitor;
  plugin = (cap?.isNativePlatform?.() && cap.isPluginAvailable?.('BackgroundGuidance'))
    ? (cap.Plugins?.BackgroundGuidance || cap.registerPlugin('BackgroundGuidance'))
    : null;
  return plugin;
}

/** true si le guidage peut continuer en arrière-plan (APK avec le plugin). */
export const backgroundSupported = () => !!getPlugin();

/**
 * Démarre le service de guidage. onFix({ lat, lon, accuracy, heading, at }) reçoit chaque position,
 * onStop() est appelé quand l'utilisateur touche « Arrêter » dans la notification.
 * Renvoie { ok: true } ou { ok: false, reason: 'denied' | 'unavailable' | 'unsupported' }.
 */
export async function startBackground({ title, text, onFix, onStop, onPip, onState }) {
  const p = getPlugin();
  if (!p) return { ok: false, reason: 'unsupported' };
  const handles = [];
  try {
    handles.push(await p.addListener('location', (f) => onFix?.(f)));
    handles.push(await p.addListener('stopRequested', () => onStop?.()));
    handles.push(await p.addListener('pip', (e) => onPip?.(!!e?.active)));
    // état du suivi natif, quand il a fait avancer le guidage pendant que la WebView était gelée
    handles.push(await p.addListener('state', (st) => onState?.(st)));
    const r = await p.start({ title, text });
    if (!r?.started) throw Object.assign(new Error('non démarré'), { reason: r?.reason || 'unavailable' });
    return { ok: true, handles };
  } catch (e) {
    for (const h of handles) h.remove?.();
    console.warn('[WestGo] guidage en arrière-plan', e);
    return { ok: false, reason: e.reason || 'unavailable' };
  }
}

/**
 * Notification de guidage façon navigation. look (facultatif) : { icon (émoji), badge, badgeColor, badgeText,
 * chip (texte court de la barre d'état), progress (0..1 sur le trajet), segments [{ len (0..1), color }] }.
 * sync : état du guidage pour le suivi natif { i, progress, alighted, manual, voice, delays[], gpsDelay }.
 */
export function updateBackground(title, text, look = {}, sync = null) {
  getPlugin()?.update({ title, text, ...look, ...(sync ? { sync } : {}) }).catch(() => {});
}

/**
 * Plan du trajet pour le suivi natif, qui fait vivre la notification (étapes, arrêts restants, alertes)
 * quand Android gèle le JavaScript de l'app en arrière-plan.
 */
export function setNativePlan(plan) {
  getPlugin()?.setPlan(plan).catch(() => {});
}

/** Fenêtre flottante (Picture-in-Picture) en quittant l'app pendant le guidage. */
export function setPip(enabled) {
  getPlugin()?.setPip({ enabled }).catch(() => {});
}

/** Alerte native (vibration, bip si strong, voix si speak). */
export function nativeAlert({ text, strong = false, speak = false, vibrate = true, key }) {
  getPlugin()?.alert({ text, strong, speak, vibrate, ...(key ? { key } : {}) }).catch(() => {});
}

/** Coupe la voix en cours. */
export function nativeSilence() {
  getPlugin()?.silence().catch(() => {});
}

export async function stopBackground(handles = []) {
  for (const h of handles) h.remove?.();
  await getPlugin()?.stop().catch(() => {});
}
