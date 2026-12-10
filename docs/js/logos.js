// Logos des réseaux (docs/img/networks/). Fichiers libres ou du domaine public issus de
// Wikimedia Commons : source et licence de chacun dans docs/img/networks/SOURCES.md.
// Un réseau absent de cette liste (ou dont l'image ne charge pas) garde sa pastille aux initiales.
const LOGOS = {
};

export const networkLogo = (id) => (LOGOS[id] ? `img/networks/${LOGOS[id]}` : null);
