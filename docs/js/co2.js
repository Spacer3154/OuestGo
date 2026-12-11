// Empreinte carbone d'un trajet, d'après les facteurs d'émission de l'ADEME
// (Impact CO2 : https://impactco2.fr/outils/transport — données Base Empreinte®).
//
// Valeurs en kg CO2e par personne et par km, périmètre complet (usage + fabrication des véhicules
// et des infrastructures), relevées sur l'API Impact CO2 le 11/12/2026
// (`/api/v1/transport?km=1&displayAll=1&includeConstruction=1`).
// Elles sont embarquées dans l'app pour fonctionner hors-ligne et sans clé d'API.
// Pour les mettre à jour : relancer la requête ci-dessus et recopier les valeurs.

export const FACTORS = {
  tram: 0.00428,         // Tramway
  metro: 0.00444,        // Métro
  bus: 0.12242,          // Bus thermique (occupation moyenne ADEME)
  busElectric: 0.0217,   // Bus électrique / trolleybus
  coach: 0.03756,        // Autocar thermique
  ter: 0.02769,          // TER
  intercites: 0.00898,   // Intercités
  tgv: 0.00293,          // TGV
  car: 0.14225,          // Voiture thermique, un seul occupant
  walk: 0,               // Marche
};
export const SOURCE_URL = 'https://impactco2.fr/outils/transport';

// La distance parcourue est estimée à partir des arrêts (à vol d'oiseau entre deux arrêts successifs),
// majorée pour les détours ; celle de la voiture à partir du trajet à vol d'oiseau.
const DETOUR = { road: 1.2, rail: 1.1, car: 1.3 };
const COACH_NET = /breizh\s*go|al[ée]op|nomad|r[ée]gion|interurbain|d[ée]partement|express|\bcars?\b|autocar|lila|penn-ar-bed/i;

function haversine(a, b) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Facteur ADEME (kg CO2e / km / personne) d'un tronçon en transport, ou null s'il n'est pas connu (bateau). */
export function legFactor(leg, km) {
  const r = leg.route || {};
  const name = `${r.short_name || ''} ${r.long_name || ''}`;
  switch (Number(r.type)) {
    case 0: case 5: case 6: case 7: case 12: return FACTORS.tram;
    case 1: return FACTORS.metro;
    case 2:
      if (/tgv|inoui|ouigo|lyria/i.test(name)) return FACTORS.tgv;
      if (/intercit/i.test(name)) return FACTORS.intercites;
      return FACTORS.ter;
    case 11: return FACTORS.busElectric;
    case 4: return null;
    default: {
      const net = `${leg.net?.name || ''} ${leg.net?.city || ''}`;
      return km >= 25 || COACH_NET.test(net) ? FACTORS.coach : FACTORS.bus;
    }
  }
}

/** Distance (km) d'un tronçon en transport, d'après la suite de ses arrêts dans le graphe. */
export function legKm(graph, leg) {
  const pts = (leg.stops || []).map((st) => graph.stops[st.stop]).filter(Boolean);
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += haversine(pts[i - 1], pts[i]);
  return (m / 1000) * (Number(leg.route?.type) === 2 ? DETOUR.rail : DETOUR.road);
}

/**
 * Bilan carbone d'un trajet calculé par raptor.js.
 * Renvoie { kg, carKg, km, unknownKm, saved } :
 *  kg        : émissions du trajet (kg CO2e par personne) ;
 *  carKg     : le même trajet seul en voiture thermique ;
 *  unknownKm : distance sans facteur connu (bateau), non comptée.
 */
export function journeyCo2(graph, journey, from, to) {
  let kg = 0;
  let km = 0;
  let unknownKm = 0;
  for (const l of journey.legs) {
    if (l.mode !== 'transit') continue;
    const d = legKm(graph, l);
    const f = legFactor(l, d);
    if (f == null) { unknownKm += d; continue; }
    kg += d * f;
    km += d;
  }
  const carKm = from && to ? (haversine(from, to) / 1000) * DETOUR.car : km;
  const carKg = carKm * FACTORS.car;
  return { kg, carKg, km, unknownKm, saved: Math.max(0, carKg - kg) };
}

/** « 320 g » ou « 1,4 kg » */
export function co2Label(kg) {
  if (kg < 0.0095) return '< 10 g';
  if (kg < 1) return `${Math.round(kg * 100) * 10} g`;
  return `${(Math.round(kg * 10) / 10).toLocaleString('fr-FR')} kg`;
}

/** Comparaison courte avec la voiture : « 12× moins qu'en voiture », « −60 % vs voiture »… */
export function carComparison({ kg, carKg }) {
  if (carKg < 0.01) return null;
  if (kg <= 0.0005) return 'quasi nul, contre ' + co2Label(carKg) + ' en voiture';
  const ratio = carKg / kg;
  if (ratio >= 2) return `${ratio >= 10 ? Math.round(ratio) : (Math.round(ratio * 10) / 10).toLocaleString('fr-FR')}× moins qu'en voiture`;
  if (ratio > 1.05) return `${Math.round((1 - kg / carKg) * 100)} % de moins qu'en voiture`;
  if (ratio >= 0.95) return 'autant qu\'en voiture seul';
  return 'plus qu\'en voiture seul';
}
