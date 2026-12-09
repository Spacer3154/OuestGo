// Stockage 100 % local (IndexedDB). Aucune donnée ne quitte l'appareil.
const DB_NAME = 'westgo';
const DB_VERSION = 1;

let dbPromise;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        // Favoris : clé = "<network>:<stop_id>"
        if (!db.objectStoreNames.contains('favorites')) {
          const store = db.createObjectStore('favorites', { keyPath: 'key' });
          store.createIndex('addedAt', 'addedAt');
        }
        // Réglages divers (réseau actif, préférences…)
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(storeName, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const result = fn(t.objectStore(storeName));
    t.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const favoriteKey = (networkId, stopId) => `${networkId}:${stopId}`;

export function listFavorites() {
  return tx('favorites', 'readonly', (s) => s.index('addedAt').getAll());
}

export function getFavorite(key) {
  return tx('favorites', 'readonly', (s) => s.get(key));
}

export function addFavorite({ networkId, stop }) {
  const fav = {
    key: favoriteKey(networkId, stop.id),
    networkId,
    stopId: stop.id,
    name: stop.name,
    lat: stop.lat,
    lon: stop.lon,
    addedAt: Date.now(),
  };
  return tx('favorites', 'readwrite', (s) => s.put(fav)).then(() => fav);
}

export const lineFavoriteKey = (networkId, routeId) => `line:${networkId}:${routeId}`;

export function addLineFavorite({ networkId, route }) {
  const fav = {
    key: lineFavoriteKey(networkId, route.id),
    type: 'line',
    networkId,
    routeId: route.id,
    name: route.short_name || route.long_name,
    addedAt: Date.now(),
  };
  return tx('favorites', 'readwrite', (s) => s.put(fav)).then(() => fav);
}

export function removeFavorite(key) {
  return tx('favorites', 'readwrite', (s) => s.delete(key));
}

export function getSetting(name) {
  return tx('settings', 'readonly', (s) => s.get(name));
}

export function setSetting(name, value) {
  return tx('settings', 'readwrite', (s) => s.put(value, name));
}

// Export / import JSON des favoris (sauvegarde manuelle par l'utilisateur).
export async function exportFavorites() {
  return JSON.stringify({ app: 'westgo', version: 1, favorites: await listFavorites() }, null, 2);
}

export async function importFavorites(json) {
  const data = JSON.parse(json);
  if (data?.app !== 'westgo' || !Array.isArray(data.favorites)) throw new Error('Fichier non reconnu');
  await tx('favorites', 'readwrite', (s) => data.favorites.forEach((f) => f.key && s.put(f)));
  return data.favorites.length;
}
