// Logos des réseaux : docs/img/networks/<id>.png (recadrés, 96 px de haut).
// Sources : docs/img/networks/SOURCES.md (sites officiels des réseaux ou Wikimedia Commons).
// Un réseau absent d'ici, ou dont l'image ne charge pas, garde sa pastille aux initiales.
const LOGOS = new Set([
  'aleop', 'altobus', 'astrobus', 'astuce', 'breizhgo', 'brittany-ferries', 'cap-cotentin',
  'choletbus', 'cosibus', 'deep-mob', 'dinamo', 'distribus', 'finist-air', 'glazgo', 'hobus',
  'illygo', 'impulsyon', 'irigo', 'izilo', 'kiceo', 'lia', 'lila', 'lineotim', 'naolib', 'nemus',
  'nomad', 'oleane', 'qub', 'reseau-coralie', 'rezo-bus', 'semo', 'setram', 'sncf', 'sngo',
  'sovetours', 'star', 'tbk', 'transmanche-ferries', 'transurbain', 'twisto', 'vikibus', 'yceo',
]);

// Cas particuliers : autre fichier, ou fond sombre pour un logo blanc.
const SPECIAL = {
  'auray-bus': { file: 'glazgo.png' }, // Auray Bus est devenu Glazgo
  ficibus: { file: 'ficibus.png', bg: '#1f3a68' }, // logo blanc
};

// { src, bg } ou null ; bg : fond de la vignette (blanc si null).
export function networkLogo(id) {
  const s = SPECIAL[id];
  if (s) return { src: `img/networks/${s.file}`, bg: s.bg || null };
  return LOGOS.has(id) ? { src: `img/networks/${id}.png`, bg: null } : null;
}
