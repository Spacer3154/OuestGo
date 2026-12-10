// Statut Discord (Rich Presence) pendant le guidage.
// Seulement dans l'APK Android, via le plugin natif « DiscordPresence » (Discord Social SDK, qui passe par
// l'app Discord installée sur le téléphone : aucun token ni identifiant n'est demandé à l'utilisateur).
// Sur le web ou sans le plugin, toutes les fonctions sont sans effet.
import { getSetting, setSetting } from './db.js';

const SETTING = 'discordPresence';
let plugin;
let enabled;
let last = null;

function getPlugin() {
  if (plugin !== undefined) return plugin;
  const cap = globalThis.Capacitor;
  plugin = (cap?.isNativePlatform?.() && cap.isPluginAvailable?.('DiscordPresence'))
    ? (cap.Plugins?.DiscordPresence || cap.registerPlugin('DiscordPresence'))
    : null;
  return plugin;
}

/** true si l'app peut afficher un statut Discord (APK avec le plugin). */
export const presenceSupported = () => !!getPlugin();

export async function isPresenceEnabled() {
  if (enabled === undefined) enabled = (await getSetting(SETTING).catch(() => null)) !== false; // activé par défaut
  return enabled;
}

export async function setPresenceEnabled(on) {
  enabled = !!on;
  await setSetting(SETTING, enabled).catch(() => {});
  if (!enabled) await getPlugin()?.clear().catch(() => {});
  else { last = null; await push(); }
}

async function send(a) {
  try { await getPlugin().set(a); } catch (e) { console.warn('[WestGo] statut Discord', e); }
}

// Deux niveaux : le guidage (prioritaire) et la navigation dans l'app (page consultée).
const sessionStart = Date.now();
let guide = null;
let browse = null;

function clean(a) {
  return {
    details: String(a.details || '').slice(0, 128),
    state: String(a.state || '').slice(0, 128),
    ...(a.start ? { start: Math.round(a.start) } : {}),
    ...(a.end ? { end: Math.round(a.end) } : {}),
  };
}

async function push() {
  if (!getPlugin()) return;
  // Le statut ne dépend pas du passage en arrière-plan : l'effacer à chaque sortie de l'app puis le
  // renvoyer au retour forçait le SDK Discord à se reconnecter à l'app Discord, sur le fil principal
  // Android, pile au moment où WestGo revenait au premier plan (appli grisée et figée au retour).
  const cur = guide || browse;
  if (!cur) {
    if (last) { last = null; await plugin.clear().catch(() => {}); }
    return;
  }
  if (last && JSON.stringify(last) === JSON.stringify(cur)) return;
  last = cur;
  if (await isPresenceEnabled()) await send(cur);
}

/**
 * Statut pendant le guidage. a = { details, state, start?, end? } (start/end en ms depuis l'epoch).
 * Discord limite details/state à 128 caractères.
 */
export function setPresence(a) {
  guide = clean(a);
  return push();
}

/** Fin du guidage : on revient au statut de navigation. */
export function clearPresence() {
  guide = null;
  return push();
}

/** Statut hors guidage (page consultée), avec la durée depuis l'ouverture de l'app. */
export function setBrowsing(details, state = 'WestGo, transports du Grand Ouest') {
  browse = clean({ details, state, start: sessionStart });
  return push();
}
