// « Ma voiture » : profil du véhicule (modèle, motorisation, carburant, bi-carburation, hybride),
// prix des carburants et estimation du coût d'un trajet (voiture et tickets de transport).
//
// Tout reste sur l'appareil (IndexedDB, réglage « car »). Les prix à la pompe viennent du flux
// officiel « Prix des carburants en France » (data.economie.gouv.fr, sans clé) : moyenne des stations
// à moins de 25 km de la position ; sans réseau, des prix moyens indicatifs embarqués.
// Les montants sont des estimations : consommations moyennes, péages au km, tarifs de tickets usuels.

import { getSetting, setSetting } from './db.js';

const CAR_KEY = 'car';
const PRICES_KEY = 'fuel-prices';
const PRICES_TTL = 6 * 3600 * 1000;
const PRICES_API = 'https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/prix-des-carburants-en-france-flux-instantane-v2/records';
export const PRICES_SOURCE = 'https://www.prix-carburants.gouv.fr/';

// ---------------------------------------------------------------- référentiels

export const FUELS = {
  e10: { label: 'Essence SP95-E10', short: 'SP95-E10', unit: 'L', co2: 2.70 },
  sp98: { label: 'Essence SP98', short: 'SP98', unit: 'L', co2: 2.80 },
  gazole: { label: 'Gazole', short: 'Gazole', unit: 'L', co2: 3.16 },
  e85: { label: 'Superéthanol E85', short: 'E85', unit: 'L', co2: 1.10 },
  gpl: { label: 'GPL', short: 'GPL', unit: 'L', co2: 1.86 },
  elec: { label: 'Électricité', short: 'Électrique', unit: 'kWh', co2: 0.052 },
};
// kg CO2e par litre ou kWh, combustion + production du carburant (ordres de grandeur Base Carbone ADEME).

// Prix moyens indicatifs (€ / L, € / kWh au tarif réglementé) quand le flux officiel est injoignable.
export const DEFAULT_PRICES = { e10: 1.72, sp98: 1.84, gazole: 1.66, e85: 0.84, gpl: 1.02, elec: 0.25 };

export const POWERTRAINS = {
  thermique: 'Thermique',
  hybride: 'Hybride (non rechargeable)',
  phev: 'Hybride rechargeable',
  bicarbu: 'Bi-carburation (Essence + GPL ou E85)',
  elec: '100 % électrique',
};

export const CATEGORIES = {
  citadine: { label: 'Citadine', l: 5.6, kwh: 14.5, kg: 1150 },
  compacte: { label: 'Compacte', l: 6.3, kwh: 16, kg: 1350 },
  berline: { label: 'Berline / break', l: 6.8, kwh: 17, kg: 1550 },
  suv: { label: 'SUV / crossover', l: 7.2, kwh: 18.5, kg: 1550 },
  monospace: { label: 'Monospace / ludospace', l: 7.2, kwh: 19, kg: 1600 },
  utilitaire: { label: 'Utilitaire', l: 8.6, kwh: 23, kg: 1900 },
};

// Modèles courants : [nom, catégorie, motorisation proposée, carburant proposé]
export const MODELS = [
  ['Peugeot 208', 'citadine', 'thermique', 'e10'], ['Peugeot e-208', 'citadine', 'elec', 'elec'],
  ['Peugeot 2008', 'suv', 'thermique', 'e10'], ['Peugeot 308', 'compacte', 'thermique', 'e10'],
  ['Peugeot 3008', 'suv', 'hybride', 'e10'], ['Peugeot 5008', 'suv', 'hybride', 'e10'],
  ['Peugeot Partner', 'utilitaire', 'thermique', 'gazole'], ['Peugeot Rifter', 'monospace', 'thermique', 'gazole'],
  ['Renault Clio', 'citadine', 'thermique', 'e10'], ['Renault Clio E-Tech', 'citadine', 'hybride', 'e10'],
  ['Renault Captur', 'suv', 'thermique', 'e10'], ['Renault Captur E-Tech', 'suv', 'hybride', 'e10'],
  ['Renault Mégane', 'compacte', 'thermique', 'e10'], ['Renault Mégane E-Tech électrique', 'compacte', 'elec', 'elec'],
  ['Renault Austral', 'suv', 'hybride', 'e10'], ['Renault Scénic E-Tech', 'suv', 'elec', 'elec'],
  ['Renault Twingo', 'citadine', 'thermique', 'e10'], ['Renault Zoé', 'citadine', 'elec', 'elec'],
  ['Renault 5 E-Tech', 'citadine', 'elec', 'elec'], ['Renault Kangoo', 'utilitaire', 'thermique', 'gazole'],
  ['Renault Trafic', 'utilitaire', 'thermique', 'gazole'], ['Renault Master', 'utilitaire', 'thermique', 'gazole'],
  ['Dacia Sandero', 'citadine', 'thermique', 'e10'], ['Dacia Sandero ECO-G (GPL)', 'citadine', 'bicarbu', 'e10'],
  ['Dacia Duster', 'suv', 'thermique', 'e10'], ['Dacia Duster ECO-G (GPL)', 'suv', 'bicarbu', 'e10'],
  ['Dacia Jogger', 'monospace', 'thermique', 'e10'], ['Dacia Jogger ECO-G (GPL)', 'monospace', 'bicarbu', 'e10'],
  ['Dacia Jogger Hybrid', 'monospace', 'hybride', 'e10'], ['Dacia Spring', 'citadine', 'elec', 'elec'],
  ['Citroën C3', 'citadine', 'thermique', 'e10'], ['Citroën ë-C3', 'citadine', 'elec', 'elec'],
  ['Citroën C4', 'compacte', 'thermique', 'e10'], ['Citroën C5 Aircross', 'suv', 'thermique', 'gazole'],
  ['Citroën Berlingo', 'monospace', 'thermique', 'gazole'], ['Citroën Jumpy', 'utilitaire', 'thermique', 'gazole'],
  ['Toyota Yaris', 'citadine', 'hybride', 'e10'], ['Toyota Yaris Cross', 'suv', 'hybride', 'e10'],
  ['Toyota Corolla', 'compacte', 'hybride', 'e10'], ['Toyota C-HR', 'suv', 'hybride', 'e10'],
  ['Toyota RAV4', 'suv', 'hybride', 'e10'], ['Toyota Aygo X', 'citadine', 'thermique', 'e10'],
  ['Volkswagen Polo', 'citadine', 'thermique', 'e10'], ['Volkswagen Golf', 'compacte', 'thermique', 'e10'],
  ['Volkswagen T-Roc', 'suv', 'thermique', 'e10'], ['Volkswagen Tiguan', 'suv', 'thermique', 'gazole'],
  ['Volkswagen ID.3', 'compacte', 'elec', 'elec'], ['Tesla Model 3', 'berline', 'elec', 'elec'],
  ['Tesla Model Y', 'suv', 'elec', 'elec'], ['Fiat 500', 'citadine', 'hybride', 'e10'],
  ['Fiat 500e', 'citadine', 'elec', 'elec'], ['Fiat Panda', 'citadine', 'hybride', 'e10'],
  ['Ford Puma', 'suv', 'hybride', 'e10'], ['Ford Kuga hybride rechargeable', 'suv', 'phev', 'e10'],
  ['Kia Niro', 'suv', 'hybride', 'e10'], ['Kia Sportage', 'suv', 'hybride', 'e10'],
  ['Hyundai Kona', 'suv', 'hybride', 'e10'], ['Hyundai Tucson', 'suv', 'hybride', 'e10'],
  ['MG4', 'compacte', 'elec', 'elec'], ['MG ZS', 'suv', 'thermique', 'e10'],
  ['Skoda Octavia', 'berline', 'thermique', 'gazole'], ['Opel Corsa', 'citadine', 'thermique', 'e10'],
  ['Opel Mokka', 'suv', 'thermique', 'e10'], ['Nissan Qashqai', 'suv', 'hybride', 'e10'],
  ['Nissan Juke', 'suv', 'thermique', 'e10'], ['Seat Ibiza', 'citadine', 'thermique', 'e10'],
  ['Cupra Born', 'compacte', 'elec', 'elec'], ['BMW Série 1', 'compacte', 'thermique', 'e10'],
  ['Mercedes Classe A', 'compacte', 'thermique', 'e10'], ['Audi A3', 'compacte', 'thermique', 'e10'],
];

// ---------------------------------------------------------------- profil

/** Consommations conseillées pour une catégorie et une motorisation. */
export function suggestedConso(category, powertrain, fuel = 'e10', fuel2 = 'gpl') {
  const c = CATEGORIES[category] || CATEGORIES.compacte;
  const base = fuel === 'gazole' ? c.l * 0.82 : fuel === 'e85' ? c.l * 1.25 : fuel === 'gpl' ? c.l * 1.22 : c.l;
  const r1 = (x) => Math.round(x * 10) / 10;
  switch (powertrain) {
    case 'hybride': return { conso: r1(base * 0.72) };
    case 'phev': return { conso: r1(base * 0.95), consoElec: r1(c.kwh * 1.05) };
    case 'elec': return { consoElec: r1(c.kwh) };
    case 'bicarbu': return { conso: r1(base), conso2: r1(c.l * (fuel2 === 'e85' ? 1.25 : 1.22)) };
    default: return { conso: r1(base) };
  }
}

export function defaultCar() {
  return {
    name: '', model: '', category: 'compacte', powertrain: 'thermique', fuel: 'e10', fuel2: 'gpl',
    useFuel2: true, elecShare: 40, ...suggestedConso('compacte', 'thermique'), customPrices: {},
  };
}

/** Profil enregistré, ou null si l'utilisateur n'a pas encore renseigné sa voiture. */
export async function getCar() {
  const c = await getSetting(CAR_KEY).catch(() => null);
  return c ? { ...defaultCar(), ...c } : null;
}

export const saveCar = (car) => setSetting(CAR_KEY, car);
export const removeCar = () => setSetting(CAR_KEY, null);

/** Libellé court : « Clio E-Tech · Hybride · SP95-E10 » */
export function carLabel(car) {
  if (!car) return 'Voiture (profil par défaut)';
  const fuel = car.powertrain === 'elec' ? 'Électrique'
    : car.powertrain === 'bicarbu' ? `${FUELS[car.fuel]?.short} + ${FUELS[car.fuel2]?.short}`
      : FUELS[car.fuel]?.short;
  const pt = car.powertrain === 'hybride' ? 'Hybride' : car.powertrain === 'phev' ? 'Hybride rechargeable' : null;
  return [car.name || car.model || CATEGORIES[car.category]?.label, pt, fuel].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------- prix des carburants

let pricesMem = null;

/**
 * Prix au litre (ou kWh) : { e10, sp98, gazole, e85, gpl, elec, source: 'live' | 'default', n, at }.
 * Moyenne des stations à moins de 25 km de `near` ({ lat, lon }), gardée 6 h sur l'appareil.
 */
export async function fuelPrices(near = null) {
  const cellKey = near ? `${near.lat.toFixed(1)},${near.lon.toFixed(1)}` : 'fr';
  if (pricesMem?.key === cellKey && Date.now() - pricesMem.at < PRICES_TTL) return pricesMem;
  const saved = await getSetting(PRICES_KEY).catch(() => null);
  if (saved?.key === cellKey && Date.now() - saved.at < PRICES_TTL) return (pricesMem = saved);
  try {
    const sel = 'avg(gazole_prix) as gazole, avg(e10_prix) as e10, avg(sp98_prix) as sp98, avg(e85_prix) as e85, avg(gplc_prix) as gpl, count(*) as n';
    const p = new URLSearchParams({ select: sel });
    if (near) p.set('where', `within_distance(geom, geom'POINT(${near.lon} ${near.lat})', 25km)`);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const res = await fetch(`${PRICES_API}?${p}`, { signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = (await res.json())?.results?.[0] || {};
    const out = { ...DEFAULT_PRICES, source: 'live', n: r.n || 0, at: Date.now(), key: cellKey };
    for (const k of ['gazole', 'e10', 'sp98', 'e85', 'gpl']) {
      let v = Number(r[k]);
      if (v > 20) v /= 1000; // certains exports donnent des millièmes d'euro
      if (v > 0.3 && v < 5) out[k] = Math.round(v * 1000) / 1000;
    }
    if (!out.n) throw new Error('aucune station');
    pricesMem = out;
    setSetting(PRICES_KEY, out).catch(() => {});
    return out;
  } catch (e) {
    console.warn('[WestGo] prix des carburants', e);
    if (saved) return (pricesMem = { ...saved, stale: true });
    return { ...DEFAULT_PRICES, source: 'default', n: 0, at: Date.now(), key: cellKey };
  }
}

/** Prix effectif : celui saisi par l'utilisateur s'il y en a un, sinon celui du flux. */
export const priceOf = (car, prices, fuel) => Number(car?.customPrices?.[fuel]) || prices?.[fuel] || DEFAULT_PRICES[fuel];

// ---------------------------------------------------------------- coût d'un trajet en voiture

const TOLL_EUR_KM = 0.105; // classe 1, moyenne des autoroutes concédées de l'Ouest (A13, A28, A11, A81…)
const BUILD_KG_KM = { thermique: 0.026, elec: 0.05 }; // fabrication du véhicule, par km (ADEME)

/**
 * Énergie, coût et CO2 d'un trajet. r = { distM, gainM, lossM, tollKm, stopGo (0..1, part de bouchons) }.
 * Renvoie { fuel: [{ fuel, qty, eur }], fuelEur, tollEur, eur, perPerson, kg, kgPerPerson, liters, kwh }.
 */
export function tripCost(car, prices, r, passengers = 1) {
  car = car || defaultCar();
  const km = (r.distM || 0) / 1000;
  const cat = CATEGORIES[car.category] || CATEGORIES.compacte;
  const massK = cat.kg / 1300;
  const gain = Math.max(0, r.gainM || 0);
  const loss = Math.max(0, r.lossM || 0);
  const pax = Math.max(1, passengers | 0);
  // le poids des passagers (~75 kg chacun au-delà du conducteur) et les bouchons pèsent un peu
  const load = 1 + (pax - 1) * 0.025 + (r.stopGo || 0) * 0.25;
  const uses = [];
  const thermal = (fuel, conso, kmPart) => {
    if (!kmPart) return;
    const scale = conso / 6.5;
    // dénivelé : ~0,16 L par 100 m de montée pour une compacte, un peu récupéré en descente
    const climb = (gain * 0.0016 - loss * 0.0004) * massK * scale * (kmPart / Math.max(km, 0.001));
    const qty = Math.max(0, (kmPart * conso) / 100 * load + climb);
    uses.push({ fuel, qty });
  };
  const electric = (kwh, kmPart) => {
    if (!kmPart) return;
    const climb = (gain * 0.0042 - loss * 0.0025) * massK * (kmPart / Math.max(km, 0.001)); // récupération au freinage
    uses.push({ fuel: 'elec', qty: Math.max(0, (kmPart * kwh) / 100 * load + climb) });
  };
  switch (car.powertrain) {
    case 'elec': electric(car.consoElec || cat.kwh, km); break;
    case 'phev': {
      const share = Math.min(100, Math.max(0, car.elecShare ?? 40)) / 100;
      electric(car.consoElec || cat.kwh, km * share);
      thermal(car.fuel, car.conso || cat.l, km * (1 - share));
      break;
    }
    case 'bicarbu':
      if (car.useFuel2) thermal(car.fuel2, car.conso2 || cat.l * 1.22, km);
      else thermal(car.fuel, car.conso || cat.l, km);
      break;
    default: thermal(car.fuel, car.conso || cat.l, km);
  }
  let fuelEur = 0;
  let kg = 0;
  const fuel = uses.map((u) => {
    const eur = u.qty * priceOf(car, prices, u.fuel);
    fuelEur += eur;
    kg += u.qty * (FUELS[u.fuel]?.co2 || 2.7);
    return { ...u, eur };
  });
  kg += km * (car.powertrain === 'elec' ? BUILD_KG_KM.elec : BUILD_KG_KM.thermique);
  const tollEur = (r.tollKm || 0) * TOLL_EUR_KM;
  const eur = fuelEur + tollEur;
  return {
    fuel, fuelEur, tollEur, eur, perPerson: eur / pax, kg, kgPerPerson: kg / pax,
    liters: uses.filter((u) => u.fuel !== 'elec').reduce((n, u) => n + u.qty, 0),
    kwh: uses.filter((u) => u.fuel === 'elec').reduce((n, u) => n + u.qty, 0),
  };
}

// ---------------------------------------------------------------- tickets de transport (estimation)

// Ticket à l'unité, plein tarif, relevé sur les sites des réseaux (ordre de grandeur, peut avoir changé).
const FARES = {
  bibus: 1.7, star: 1.7, twisto: 1.7, naolib: 1.9, astuce: 1.9, lia: 1.9, irigo: 1.7, setram: 1.7,
  qub: 1.5, tub: 1.5, kiceo: 1.5, izilo: 1.6, mat: 1.4, 'cap-cotentin': 1.5, transurbain: 1.4, yceo: 1.6,
  breizhgo: 2.5, aleop: 2.5, nomad: 2.5, lila: 1.5, 'finist-air': null, 'brittany-ferries': null, 'transmanche-ferries': null,
};
const URBAN_DEFAULT = 1.5;
const TRAIN_EUR_KM = 0.125; // TER plein tarif, ~0,12-0,13 €/km
const COACH_NET = /breizhgo|aleop|nomad/;

/**
 * Prix estimé des tickets d'un trajet calculé par raptor.js, pour `passengers` voyageurs.
 * Un ticket par réseau (correspondances gratuites dans l'heure), train au km.
 * legKm(leg) donne la distance d'un tronçon. Renvoie { eur, perPerson, unknown (bateau, avion…) }.
 */
export function transitFare(journey, legKm, passengers = 1) {
  const pax = Math.max(1, passengers | 0);
  let per = 0;
  let unknown = false;
  const paid = new Set();
  for (const l of journey.legs) {
    if (l.mode !== 'transit') continue;
    const id = l.net?.id || '';
    const type = Number(l.route?.type);
    if (type === 2) { per += Math.max(2, legKm(l) * TRAIN_EUR_KM); continue; }
    if (type === 4 || type === 1100 || FARES[id] === null) { unknown = true; continue; }
    const key = COACH_NET.test(id) ? `${id}:${l.route?.id}` : id; // cars régionaux : ticket par car
    if (paid.has(key)) continue;
    paid.add(key);
    per += FARES[id] ?? (COACH_NET.test(id) ? 2.5 : URBAN_DEFAULT);
  }
  return { eur: per * pax, perPerson: per, unknown };
}

/** « 12,40 € » */
export const euros = (v) => `${(Math.round(v * 100) / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
