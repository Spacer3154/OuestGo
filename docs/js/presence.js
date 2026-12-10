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
  else if (last) await send(last);
}

async function send(a) {
  try { await getPlugin().set(a); } catch (e) { console.warn('[WestGo] statut Discord', e); }
}

/**
 * Met à jour le statut. a = { details, state, start?, end? } (start/end en ms depuis l'epoch).
 * Discord limite details/state à 128 caractères.
 */
export async function setPresence(a) {
  if (!getPlugin()) return;
  const clean = {
    details: String(a.details || '').slice(0, 128),
    state: String(a.state || '').slice(0, 128),
    ...(a.start ? { start: Math.round(a.start) } : {}),
    ...(a.end ? { end: Math.round(a.end) } : {}),
  };
  if (last && JSON.stringify(last) === JSON.stringify(clean)) return;
  last = clean;
  if (await isPresenceEnabled()) await send(clean);
}

export async function clearPresence() {
  last = null;
  if (getPlugin()) await plugin.clear().catch(() => {});
}
