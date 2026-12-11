// Points d'accroche « route » partagés entre le calcul voiture (carroute.js, carguide.js)
// et les modules trafic routier / radars (roadtraffic.js, radars.js).
//
// 1) Événements routiers, utilisés pour noter les itinéraires voiture :
//    registerRoadEventsProvider(async (bbox) => [{ lat, lon, kind, severity, label?, until? }])
//    bbox = [ouest, sud, est, nord] ; kind = 'accident' | 'travaux' | 'fermeture' | 'bouchon' | 'autre' ;
//    severity = 1 (gêne) à 3 (bloquant).
//
// 2) Guidage voiture : registerDriveHook({ start(ctx), position(p), stop() })
//    ctx = { route: { coords: [[lon, lat], …], distM, durS }, map, speak(text), banner(el | null) }
//    p   = { lat, lon, speed (m/s ou null), heading (° ou null), accuracy (m), progressM (distance parcourue le long du tracé) }
//    start() est rappelé avec le nouveau tracé à chaque recalcul d'itinéraire.

const providers = new Set();
const hooks = new Set();

export function registerRoadEventsProvider(fn) {
  providers.add(fn);
  return () => providers.delete(fn);
}

export function registerDriveHook(hook) {
  hooks.add(hook);
  return () => hooks.delete(hook);
}

/** Événements de tous les fournisseurs dans la zone (3 s max par fournisseur, erreurs ignorées). */
export async function roadEvents(bbox) {
  const lists = await Promise.all([...providers].map((fn) => Promise.race([
    Promise.resolve().then(() => fn(bbox)),
    new Promise((r) => setTimeout(r, 3000, [])),
  ]).catch(() => [])));
  return lists.flat().filter((e) => e && Number.isFinite(e.lat) && Number.isFinite(e.lon));
}

/** Appelle `name` sur chaque accroche de guidage, sans laisser une erreur interrompre le guidage. */
export function driveHooks(name, arg) {
  for (const hk of hooks) {
    try { hk[name]?.(arg); } catch (e) { console.warn('[WestGo] accroche guidage', e); }
  }
}
