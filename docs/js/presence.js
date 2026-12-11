// Statut Discord (Rich Presence) pendant le guidage.
// Seulement dans l'APK Android, via le plugin natif « DiscordPresence » (Discord Social SDK, qui passe par
// l'app Discord installée sur le téléphone : aucun token ni identifiant n'est demandé à l'utilisateur).
// Sur le web ou sans le plugin, toutes les fonctions sont sans effet.
import { getSetting, setSetting } from './db.js';

// Niveau de détail du statut, choisi dans « Paramètres ». Du plus discret au plus précis :
//   off     : rien n'est affiché sur Discord ;
//   app     : seulement « Utilise WestGo », sans page ni trajet ;
//   reseau  : le mode et le réseau (« En bus sur Bibus »), sans ligne, arrêt, direction ni horaire ;
//   complet : ligne, direction, arrêt de descente et minuteur jusqu'à l'arrivée.
export const PRESENCE_LEVELS = [
  ['off', 'Désactivé', 'Rien n\'apparaît dans votre statut Discord.'],
  ['app', 'Discret', 'Seulement « Utilise WestGo », sans page consultée ni trajet.'],
  ['reseau', 'Réseau', 'Le mode et le réseau (« En bus sur Bibus »), sans ligne, arrêt, direction ni horaire.'],
  ['complet', 'Complet', 'Ligne, direction, arrêt de descente et minuteur jusqu\'à l\'arrivée.'],
];
const DEFAULT_LEVEL = 'reseau';
const SETTING = 'discordPresenceLevel';
const OLD_SETTING = 'discordPresence'; // ancien réglage oui / non (0.2.20 et avant)
let plugin;
let level;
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

export async function getPresenceLevel() {
  if (level !== undefined) return level;
  const saved = await getSetting(SETTING).catch(() => null);
  if (PRESENCE_LEVELS.some(([k]) => k === saved)) level = saved;
  else level = (await getSetting(OLD_SETTING).catch(() => null)) === false ? 'off' : DEFAULT_LEVEL;
  return level;
}

export async function setPresenceLevel(l) {
  if (!PRESENCE_LEVELS.some(([k]) => k === l)) return;
  level = l;
  await setSetting(SETTING, level).catch(() => {});
  last = null;
  if (level === 'off') await getPlugin()?.clear().catch(() => {});
  else await push();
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

// a = version complète, éventuellement avec a.reseau = { details, state } pour le niveau « Réseau ».
// Hors niveau « Complet », le minuteur suit la session (heure d'ouverture de l'app) : une heure
// d'arrivée trahirait la durée du trajet.
function forLevel(a, lvl) {
  if (!a) return null;
  if (lvl === 'complet') return clean(a);
  if (lvl === 'reseau' && a.reseau) return clean({ ...a.reseau, start: sessionStart });
  return clean({ details: 'Utilise WestGo', state: 'Transports du Grand Ouest', start: sessionStart });
}

async function push() {
  if (!getPlugin()) return;
  // Le statut ne dépend pas du passage en arrière-plan : l'effacer à chaque sortie de l'app puis le
  // renvoyer au retour forçait le SDK Discord à se reconnecter à l'app Discord, sur le fil principal
  // Android, pile au moment où WestGo revenait au premier plan (appli grisée et figée au retour).
  const lvl = await getPresenceLevel();
  const cur = lvl === 'off' ? null : forLevel(guide || browse, lvl);
  if (!cur) {
    if (last) { last = null; await plugin.clear().catch(() => {}); }
    return;
  }
  if (last && JSON.stringify(last) === JSON.stringify(cur)) return;
  last = cur;
  await send(cur);
}

/**
 * Statut pendant le guidage. a = { details, state, start?, end?, reseau? } (start/end en ms depuis
 * l'epoch ; reseau = { details, state } sans ligne, arrêt ni horaire). Discord limite details/state
 * à 128 caractères.
 */
export function setPresence(a) {
  guide = a;
  return push();
}

/** Fin du guidage : on revient au statut de navigation. */
export function clearPresence() {
  guide = null;
  return push();
}

/**
 * Statut hors guidage (page consultée), avec la durée depuis l'ouverture de l'app.
 * reseau = { details, state } pour le niveau « Réseau » (sans nom d'arrêt ni de ligne) ; à défaut,
 * details et state ne doivent rien dévoiler de plus que le type de page.
 */
export function setBrowsing(details, state = 'WestGo, transports du Grand Ouest', reseau) {
  browse = { details, state, start: sessionStart, reseau: reseau || { details, state } };
  return push();
}
