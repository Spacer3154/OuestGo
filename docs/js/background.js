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
export async function startBackground({ title, text, onFix, onStop }) {
  const p = getPlugin();
  if (!p) return { ok: false, reason: 'unsupported' };
  const handles = [];
  try {
    handles.push(await p.addListener('location', (f) => onFix?.(f)));
    handles.push(await p.addListener('stopRequested', () => onStop?.()));
    const r = await p.start({ title, text });
    if (!r?.started) throw Object.assign(new Error('non démarré'), { reason: r?.reason || 'unavailable' });
    return { ok: true, handles };
  } catch (e) {
    for (const h of handles) h.remove?.();
    console.warn('[WestGo] guidage en arrière-plan', e);
    return { ok: false, reason: e.reason || 'unavailable' };
  }
}

/** Texte de la notification de guidage. */
export function updateBackground(title, text) {
  getPlugin()?.update({ title, text }).catch(() => {});
}

/** Alerte native (vibration, bip si strong, voix si speak). */
export function nativeAlert({ text, strong = false, speak = false }) {
  getPlugin()?.alert({ text, strong, speak }).catch(() => {});
}

/** Coupe la voix en cours. */
export function nativeSilence() {
  getPlugin()?.silence().catch(() => {});
}

export async function stopBackground(handles = []) {
  for (const h of handles) h.remove?.();
  await getPlugin()?.stop().catch(() => {});
}
