// Recherche d'adresses et de lieux, gratuite et sans clé :
//  1. Géoplateforme IGN (ex-API Adresse / Base Adresse Nationale) pour la France ;
//  2. Photon (komoot, données OpenStreetMap) en complément, notamment pour Jersey et Guernesey.
// Seul le texte tapé et la zone de la carte (pour classer les résultats) sont envoyés.

const IGN = 'https://data.geopf.fr/geocodage/search';
const PHOTON = 'https://photon.komoot.io/api/';
// Grand Ouest + îles Anglo-Normandes
const BBOX = [-6.5, 46.0, 0.5, 50.2];

async function getJson(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

async function ign(q, near, signal) {
  const p = new URLSearchParams({ q, limit: '6', autocomplete: '1', index: 'address' });
  if (near) { p.set('lat', near.lat.toFixed(4)); p.set('lon', near.lon.toFixed(4)); }
  const data = await getJson(`${IGN}?${p}`, signal);
  return (data.features || []).map((f) => {
    const pr = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    const kind = pr.type === 'municipality' ? 'Commune' : pr.type === 'street' ? 'Rue' : pr.type === 'locality' ? 'Lieu-dit' : 'Adresse';
    return {
      kind: 'address',
      label: pr.name || pr.label,
      detail: [pr.postcode, pr.city].filter(Boolean).join(' ') || kind,
      lat, lon,
    };
  });
}

async function photon(q, near, signal) {
  const p = new URLSearchParams({ q, limit: '6', lang: 'fr', bbox: BBOX.join(',') });
  if (near) { p.set('lat', near.lat.toFixed(4)); p.set('lon', near.lon.toFixed(4)); }
  const data = await getJson(`${PHOTON}?${p}`, signal);
  return (data.features || []).map((f) => {
    const pr = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    const street = [pr.housenumber, pr.street].filter(Boolean).join(' ');
    return {
      kind: 'address',
      label: pr.name || street || pr.city || q,
      detail: [pr.name && street, pr.postcode, pr.city || pr.county, pr.country !== 'France' && pr.country]
        .filter(Boolean).join(' · '),
      lat, lon,
    };
  });
}

/** Adresses et lieux correspondant à q (au plus 8), classés près de `near` ({lat, lon}) si fourni. */
export async function geocode(q, near = null, signal = undefined) {
  q = q.trim();
  if (q.length < 3 || !navigator.onLine) return [];
  const [a, b] = await Promise.allSettled([ign(q, near, signal), photon(q, near, signal)]);
  const out = [];
  const seen = new Set();
  // IGN d'abord (adresses précises), puis Photon (lieux, commerces, îles)
  for (const r of [...(a.value || []), ...(b.value || [])]) {
    if (r.lon < BBOX[0] || r.lon > BBOX[2] || r.lat < BBOX[1] || r.lat > BBOX[3]) continue;
    const key = `${r.label.toLowerCase()}|${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.slice(0, 8);
}
