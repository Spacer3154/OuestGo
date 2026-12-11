// Recherche d'adresses et de lieux, gratuite et sans clé :
//  1. Géoplateforme IGN (ex-API Adresse / Base Adresse Nationale) pour les adresses postales en France,
//     et son index « poi » (BD TOPO : mairies, hôpitaux, écoles, gares, monuments…) ;
//  2. Photon (komoot, données OpenStreetMap) pour les lieux : entreprises, supermarchés et commerces,
//     institutions, monuments, et pour Jersey et Guernesey.
// Seul le texte tapé et la zone de la carte (pour classer les résultats) sont envoyés.

const IGN = 'https://data.geopf.fr/geocodage/search';
const PHOTON = 'https://photon.komoot.io/api/';
// Grand Ouest + îles Anglo-Normandes
const BBOX = [-6.5, 46.0, 0.5, 50.2];
const MAX = 10;

async function getJson(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

// Position autour de laquelle classer les résultats. « Ma position » pas encore résolue n'a pas de
// coordonnées : on l'ignore plutôt que de faire échouer toute la recherche.
function setNear(p, near) {
  if (!near || !Number.isFinite(near.lat) || !Number.isFinite(near.lon)) return;
  p.set('lat', near.lat.toFixed(4));
  p.set('lon', near.lon.toFixed(4));
}

const first = (v) => (Array.isArray(v) ? v[0] : v);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

// ---------------------------------------------------------------- catégories de lieux
// [icône, libellé] selon les balises OpenStreetMap (clé=valeur, puis clé seule).
const OSM = {
  'shop=supermarket': ['🛒', 'Supermarché'],
  'shop=hypermarket': ['🛒', 'Hypermarché'],
  'shop=convenience': ['🛒', 'Supérette'],
  'shop=mall': ['🛍️', 'Centre commercial'],
  'shop=department_store': ['🛍️', 'Grand magasin'],
  'shop=bakery': ['🥖', 'Boulangerie'],
  'shop=doityourself': ['🛠️', 'Bricolage'],
  shop: ['🛍️', 'Commerce'],
  'amenity=townhall': ['🏛️', 'Mairie'],
  'amenity=hospital': ['🏥', 'Hôpital'],
  'amenity=clinic': ['🏥', 'Clinique'],
  'amenity=doctors': ['🩺', 'Cabinet médical'],
  'amenity=pharmacy': ['💊', 'Pharmacie'],
  'amenity=school': ['🏫', 'École'],
  'amenity=college': ['🏫', 'Lycée / collège'],
  'amenity=university': ['🎓', 'Université'],
  'amenity=library': ['📚', 'Bibliothèque'],
  'amenity=post_office': ['✉️', 'Bureau de poste'],
  'amenity=police': ['👮', 'Police / gendarmerie'],
  'amenity=fire_station': ['🚒', 'Pompiers'],
  'amenity=courthouse': ['⚖️', 'Tribunal'],
  'amenity=prefecture': ['🏛️', 'Préfecture'],
  'amenity=public_building': ['🏛️', 'Bâtiment public'],
  'amenity=social_facility': ['🏛️', 'Service social'],
  'amenity=cinema': ['🎬', 'Cinéma'],
  'amenity=theatre': ['🎭', 'Théâtre'],
  'amenity=place_of_worship': ['⛪', 'Lieu de culte'],
  'amenity=restaurant': ['🍽️', 'Restaurant'],
  'amenity=fast_food': ['🍔', 'Restauration rapide'],
  'amenity=cafe': ['☕', 'Café'],
  'amenity=bar': ['🍺', 'Bar'],
  'amenity=bank': ['🏦', 'Banque'],
  'amenity=parking': ['🅿️', 'Parking'],
  'amenity=marketplace': ['🧺', 'Marché'],
  amenity: ['📍', 'Lieu'],
  'office=government': ['🏛️', 'Administration'],
  office: ['🏢', 'Entreprise / bureau'],
  craft: ['🏢', 'Entreprise / artisan'],
  'landuse=industrial': ['🏭', 'Zone industrielle'],
  'landuse=commercial': ['🏢', 'Zone d\'activités'],
  'landuse=retail': ['🛍️', 'Zone commerciale'],
  'building=industrial': ['🏭', 'Entreprise'],
  'building=commercial': ['🏢', 'Entreprise'],
  'building=office': ['🏢', 'Bureaux'],
  'building=retail': ['🛍️', 'Commerce'],
  'historic=monument': ['🗿', 'Monument'],
  'historic=memorial': ['🗿', 'Mémorial'],
  'historic=castle': ['🏰', 'Château'],
  'historic=church': ['⛪', 'Église'],
  'historic=fort': ['🏰', 'Fort'],
  'historic=ruins': ['🏚️', 'Vestiges'],
  'historic=archaeological_site': ['🏺', 'Site archéologique'],
  historic: ['🗿', 'Monument historique'],
  'tourism=museum': ['🖼️', 'Musée'],
  'tourism=attraction': ['📸', 'Site touristique'],
  'tourism=viewpoint': ['🔭', 'Point de vue'],
  'tourism=hotel': ['🏨', 'Hôtel'],
  'tourism=camp_site': ['⛺', 'Camping'],
  tourism: ['📸', 'Tourisme'],
  'man_made=lighthouse': ['🗼', 'Phare'],
  'leisure=stadium': ['🏟️', 'Stade'],
  'leisure=sports_centre': ['🏟️', 'Complexe sportif'],
  'leisure=swimming_pool': ['🏊', 'Piscine'],
  'leisure=park': ['🌳', 'Parc'],
  'leisure=garden': ['🌳', 'Jardin'],
  leisure: ['🎯', 'Loisirs'],
  'railway=station': ['🚉', 'Gare'],
  'railway=halt': ['🚉', 'Halte ferroviaire'],
  'aeroway=aerodrome': ['✈️', 'Aéroport'],
  'aeroway=terminal': ['✈️', 'Aéroport'],
  'amenity=ferry_terminal': ['⛴️', 'Gare maritime'],
  'natural=beach': ['🏖️', 'Plage'],
  'place=city': ['🏙️', 'Ville'],
  'place=town': ['🏙️', 'Ville'],
  'place=village': ['🏘️', 'Village'],
  'place=hamlet': ['🏘️', 'Hameau'],
  'place=suburb': ['🏘️', 'Quartier'],
  'place=neighbourhood': ['🏘️', 'Quartier'],
  'place=locality': ['📍', 'Lieu-dit'],
  'place=island': ['🏝️', 'Île'],
};

// Catégories BD TOPO (index « poi » de l'IGN), cherchées dans l'ordre (mot contenu dans la catégorie).
const IGN_CAT = [
  ['mairie', '🏛️', 'Mairie'], ['town hall', '🏛️', 'Mairie'],
  ['préfecture', '🏛️', 'Préfecture'], ['hôpital', '🏥', 'Hôpital'], ['hospital', '🏥', 'Hôpital'],
  ['clinique', '🏥', 'Clinique'], ['enseignement supérieur', '🎓', 'Enseignement supérieur'],
  ['université', '🎓', 'Université'], ['lycée', '🏫', 'Lycée'], ['collège', '🏫', 'Collège'],
  ['école', '🏫', 'École'], ['gendarmerie', '👮', 'Gendarmerie'], ['police', '👮', 'Police'],
  ['caserne', '🚒', 'Pompiers'], ['poste', '✉️', 'Bureau de poste'], ['tribunal', '⚖️', 'Tribunal'],
  ['musée', '🖼️', 'Musée'], ['monument', '🗿', 'Monument'], ['château', '🏰', 'Château'],
  ['fort', '🏰', 'Fort'], ['phare', '🗼', 'Phare'], ['église', '⛪', 'Église'], ['chapelle', '⛪', 'Chapelle'],
  ['culte', '⛪', 'Lieu de culte'], ['vestige', '🏚️', 'Vestiges'], ['menhir', '🗿', 'Mégalithe'],
  ['dolmen', '🗿', 'Mégalithe'], ['gare', '🚉', 'Gare'], ['aéroport', '✈️', 'Aéroport'], ['aérodrome', '✈️', 'Aérodrome'],
  ['port', '⛴️', 'Port'], ['stade', '🏟️', 'Stade'], ['piscine', '🏊', 'Piscine'], ['sport', '🏟️', 'Équipement sportif'],
  ['parc', '🌳', 'Parc'], ['camping', '⛺', 'Camping'], ['zone d\'activité', '🏢', 'Zone d\'activités'],
  ['commerc', '🛍️', 'Commerce'], ['industri', '🏭', 'Site industriel'], ['administratif', '🏛️', 'Administration'],
];

function osmCategory(pr) {
  return OSM[`${pr.osm_key}=${pr.osm_value}`] || OSM[pr.osm_key] || null;
}

function ignCategory(cats) {
  const all = (cats || []).join(' | ').toLowerCase();
  for (const [needle, icon, label] of IGN_CAT) if (all.includes(needle)) return [icon, label];
  return cats?.length ? ['📍', cap(cats[0])] : ['📍', 'Lieu'];
}

// ---------------------------------------------------------------- services

async function ignAddress(q, near, signal) {
  const p = new URLSearchParams({ q, limit: '6', autocomplete: '1', index: 'address' });
  setNear(p, near);
  const data = await getJson(`${IGN}?${p}`, signal);
  return (data.features || []).map((f) => {
    const pr = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    const kind = pr.type === 'municipality' ? 'Commune' : pr.type === 'street' ? 'Rue' : pr.type === 'locality' ? 'Lieu-dit' : 'Adresse';
    return {
      kind: 'address',
      icon: pr.type === 'municipality' ? '🏙️' : '📍',
      category: kind,
      label: pr.name || pr.label,
      detail: [pr.postcode, pr.city].filter(Boolean).join(' ') || kind,
      score: pr.score || 0,
      source: 'ign',
      lat, lon,
    };
  });
}

// Lieux nommés de la BD TOPO (institutions, monuments, gares…) : utile quand OpenStreetMap est incomplet.
async function ignPoi(q, near, signal) {
  const p = new URLSearchParams({ q, limit: '5', index: 'poi' });
  setNear(p, near);
  const data = await getJson(`${IGN}?${p}`, signal);
  return (data.features || []).filter((f) => (f.properties?.score || 0) >= 0.5).map((f) => {
    const pr = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    const [icon, category] = ignCategory(pr.category);
    // les lieux-dits et éléments du relief ressemblent trop à des adresses : on les laisse à l'index adresse
    if (/lieu-dit|topographique|hydrographique/i.test((pr.category || []).join(' '))) return null;
    return {
      kind: 'place',
      icon, category,
      label: pr.toponym || first(pr.name),
      detail: [category, [first(pr.postcode), first(pr.city)].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
      score: pr.score || 0,
      source: 'ign-poi',
      lat, lon,
    };
  }).filter(Boolean);
}

async function photon(q, near, signal) {
  const p = new URLSearchParams({ q, limit: '10', lang: 'fr', bbox: BBOX.join(',') });
  setNear(p, near);
  const data = await getJson(`${PHOTON}?${p}`, signal);
  return (data.features || []).map((f) => {
    const pr = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    const street = [pr.housenumber, pr.street].filter(Boolean).join(' ');
    const cat = osmCategory(pr);
    const isPlace = !!(pr.name && cat && pr.osm_key !== 'place' && pr.osm_key !== 'highway');
    return {
      kind: isPlace ? 'place' : 'address',
      icon: cat ? cat[0] : '📍',
      category: cat ? cat[1] : 'Adresse',
      label: pr.name || street || pr.city || q,
      detail: [isPlace ? cat[1] : null, pr.name && street, pr.postcode, pr.city || pr.county, pr.country !== 'France' && pr.country]
        .filter(Boolean).join(' · '),
      source: 'photon',
      lat, lon,
    };
  });
}

// Le texte ressemble-t-il à une adresse postale ? (numéro, type de voie ou code postal)
const ADDRESS_RE = /^\s*\d+\s*(bis|ter|b|t)?\b|\b(rue|avenue|av|bd|boulevard|chemin|ch|all[ée]e|impasse|imp|place|pl|route|rte|quai|cours|square|sq|r[ée]sidence|lotissement|hameau|venelle|sentier|esplanade|rond-point|faubourg|fbg)\b|\b\d{5}\b/i;
export const looksLikeAddress = (q) => ADDRESS_RE.test(q);

/**
 * Adresses et lieux correspondant à q (au plus 10), classés près de `near` ({lat, lon}) si fourni.
 * Chaque résultat : { kind: 'address' | 'place', icon, category, label, detail, lat, lon }.
 * Une adresse postale tapée fait passer les adresses IGN en premier ; sinon les lieux
 * (entreprises, magasins, institutions, monuments) sont intercalés avec les adresses.
 */
const memo = new Map(); // dernières recherches (retour arrière, même texte retapé) : pas de nouvel appel réseau
export async function geocode(q, near = null, signal = undefined) {
  q = q.trim();
  if (q.length < 3 || !navigator.onLine) return [];
  const key = `${q.toLowerCase()}|${near && Number.isFinite(near.lat) ? `${near.lat.toFixed(2)},${near.lon.toFixed(2)}` : ''}`;
  if (memo.has(key)) return memo.get(key);
  const out = await geocodeNow(q, near, signal);
  memo.set(key, out);
  if (memo.size > 40) memo.delete(memo.keys().next().value);
  return out;
}

async function geocodeNow(q, near, signal) {
  const addressy = looksLikeAddress(q);
  const [a, b, c] = await Promise.allSettled([
    ignAddress(q, near, signal),
    addressy ? Promise.resolve([]) : ignPoi(q, near, signal),
    photon(q, near, signal),
  ]);
  if (a.status === 'rejected' && b.status !== 'fulfilled' && c.status === 'rejected') {
    if (signal?.aborted) return [];
    const err = new Error('geocode-unavailable');
    err.causes = [a.reason, b.reason, c.reason];
    throw err;
  }
  const addrs = a.value || [];
  const ignPlaces = b.value || [];
  const photonAll = c.value || [];
  const places = [...photonAll.filter((r) => r.kind === 'place'), ...ignPlaces];
  const others = photonAll.filter((r) => r.kind !== 'place');

  let ordered;
  if (addressy) {
    ordered = [...addrs, ...places, ...others];
  } else {
    // alternance lieu / adresse, en commençant par la meilleure : une commune ou une rue qui correspond
    // exactement (score IGN élevé) passe devant, sinon les lieux d'abord.
    ordered = [];
    const A = [...addrs];
    const P = [...places];
    const strong = (r) => r && r.score >= 0.85;
    while (A.length || P.length) {
      if (strong(A[0]) || !P.length) ordered.push(A.shift());
      if (P.length) ordered.push(P.shift());
      if (A.length && !strong(A[0])) ordered.push(A.shift());
    }
    ordered.push(...others);
  }

  const out = [];
  const seen = [];
  const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  for (const r of ordered) {
    if (!r || !r.label) continue;
    if (r.lon < BBOX[0] || r.lon > BBOX[2] || r.lat < BBOX[1] || r.lat > BBOX[3]) continue;
    const n = norm(r.label);
    // doublon : même nom à moins de 300 m (IGN et OpenStreetMap décrivent souvent le même lieu)
    if (seen.some((s) => s.n === n && Math.abs(s.lat - r.lat) < 0.003 && Math.abs(s.lon - r.lon) < 0.004)) continue;
    seen.push({ n, lat: r.lat, lon: r.lon });
    const { score, source, ...clean } = r;
    out.push(clean);
    if (out.length >= MAX) break;
  }
  return out;
}
