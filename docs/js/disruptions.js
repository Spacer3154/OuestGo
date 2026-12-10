// Info trafic appliquée au calcul d'itinéraire (module pur, sans DOM : testable sous Node).
//
// À partir des alertes de chaque réseau (alerts.js), on prépare pour raptor.js :
//  - les arrêts non desservis, ligne par ligne : le véhicule y passe sans s'arrêter (ni montée ni descente) ;
//  - les courses supprimées citées dans le texte : « Départ de Porte de Gouesnou à 16h59 non effectué » ;
//  - les fins de service anticipées : « Fermeture anticipée… Dernier départ : 22h30 » (alerte NO_SERVICE) ;
//  - les lignes entièrement interrompues (« ne circule pas », « trafic interrompu ») pendant l'alerte.
// Et pour l'affichage, les alertes qui concernent vraiment un tronçon emprunté (legAlerts).

import { closedStops, isStopClosed } from './alerts.js';
import { normalize } from './data.js';

const NOISE = new Set(['ADDITIONAL_SERVICE', 'NO_EFFECT']);
const key = (x) => normalize(String(x || '')).replace(/œ/g, 'oe').replace(/[^a-z0-9]+/g, ' ').replace(/\bste\b/g, 'sainte').replace(/\bst\b/g, 'saint').trim();
const bare = (k) => k.replace(/^(?:le|la|les|l) /, '');
const sameName = (a, b) => { const x = key(a); const y = key(b); return x === y || bare(x) === bare(y); };
const SERVICE_DAY = 4 * 60; // la journée de service commence vers 4 h
const tod = (min) => ((Math.round(min) % 1440) + 1440) % 1440;

// « Départ de Porte de Gouesnou à 16h59 non effectué », « Départ du Lantel à 17h29 supprimé »,
// « Départ de Amiral Ronarc'h à 17h07 retardé »
const DEP_RE = /d[ée]part\s+(?:de\s+l['’]|de\s+la\s+|des\s+|du\s+|de\s+|d['’])\s*(.+?)\s+(?:à|a|de)\s+(\d{1,2})\s*[h:]\s*(\d{2})?\s*(non\s+(?:effectu|assur|réalis|realis)|supprim|annul|retard|en\s+retard|décal|decal)?/i;
const CANCEL_WORD = /non\s+(?:effectu|assur|r[ée]alis)|supprim|annul/i;
const LAST_RE = /dernier\s+d[ée]part[^0-9\n|]{0,40}?(\d{1,2})\s*[h:]\s*(\d{2})?/i;
const FROM_RE = /(?:fermeture|interruption|arr[êe]t\s+du\s+service|fin\s+de\s+service)[^.|\n]{0,60}?(?:à\s+partir\s+de|dès|des|à)\s+(\d{1,2})\s*h\s*(\d{2})?/i;
const STOPPED_RE = /ne\s+circule(?:ra|nt|ront)?\s+pas|trafic\s+(?:totalement\s+)?interrompu|service\s+(?:totalement\s+)?(?:interrompu|suspendu)|ligne\s+(?:interrompue|suspendue)|aucun(?:e)?\s+(?:bus|car|tram|train|navette|service|circulation)/i;

const textOf = (a) => `${a.title || ''}\n${a.text || ''}`;
const lines = (a) => textOf(a).split(/\n|\s\|\s|\.\s/);

/** Départs cités dans l'alerte : [{ name, min, cancelled }] (min = heure du jour en minutes). */
export function departuresInText(a) {
  const out = [];
  for (const line of lines(a)) {
    const m = line.match(DEP_RE);
    if (!m) continue;
    out.push({ name: m[1].replace(/["'«»“”\s]+$/, '').trim(), min: Number(m[2]) * 60 + Number(m[3] || 0), cancelled: CANCEL_WORD.test(line) });
  }
  // une même course citée dans le titre et dans le texte
  return out.filter((d, i) => out.findIndex((o) => o.min === d.min && sameName(o.name, d.name)) === i);
}

/** Heure (minutes du jour) à partir de laquelle la ligne ne circule plus, pour une alerte de fin de service anticipée. */
export function serviceEndsAt(a) {
  if (a.effect && a.effect !== 'NO_SERVICE') return null;
  const t = textOf(a);
  const m = t.match(LAST_RE) || t.match(FROM_RE);
  return m ? Number(m[1]) * 60 + Number(m[2] || 0) : null;
}

/** Alertes actives sur [fromSec, toSec] (secondes Unix), marquées « en cours » pour closedStops. */
export function activeBetween(alerts, fromSec, toSec) {
  return (alerts || []).filter((a) => (!a.start || a.start <= toSec) && (!a.end || a.end > fromSec)).map((a) => ({ ...a, current: true }));
}

const routesOf = (a) => new Set([...(a.routes || []), ...(a.entities || []).map((e) => e.route).filter(Boolean)]);

/**
 * Prépare les blocages pour raptor.route (q.blocked).
 * alertsByNet : Map(id réseau -> alertes déjà filtrées par activeBetween) ; day : Date (minuit du jour J).
 * Retourne { stops, trips, closedCount, cancelledCount, suspended: [nom de ligne] }.
 */
export function buildBlocked(graph, alertsByNet, day) {
  const stops = new Map();
  const trips = new Map();
  const closedByNet = new Map();
  const shutStops = new Set();
  let cancelledCount = 0;
  const suspended = new Set();
  const dayMs = day.getTime();
  const at = (t) => dayMs + t * 60000; // minutes du jour J -> ms
  for (const net of graph.networks) {
    const list = alertsByNet?.get(net.id);
    if (list?.length) closedByNet.set(net.id, closedStops(list, net));
  }

  graph.patterns.forEach((p, pi) => {
    const closed = closedByNet.get(p.net.id);
    if (closed?.size) {
      p.stops.forEach((s, pos) => {
        if (isStopClosed(closed, graph.stops[s].stop, p.route.id)) {
          if (!stops.has(pi)) stops.set(pi, new Set());
          stops.get(pi).add(pos);
          shutStops.add(`${p.net.id}:${graph.stops[s].stop.id}`);
        }
      });
    }
    const rules = [];
    for (const a of alertsByNet?.get(p.net.id) || []) {
      if (!routesOf(a).has(p.route.id)) continue;
      const startMs = a.start ? a.start * 1000 : -Infinity;
      const endMs = a.end ? a.end * 1000 : Infinity;
      const inWindow = (ms, slack = 0) => ms >= startMs - slack && ms < endMs + slack;
      // course supprimée : même arrêt, même heure de passage (le jour de l'alerte)
      const deps = departuresInText(a).filter((d) => d.cancelled);
      for (const d of deps) {
        const positions = p.stops.map((s, pos) => (sameName(graph.stops[s].name, d.name) ? pos : -1)).filter((pos) => pos >= 0 && !p.noBoard.has(pos));
        if (!positions.length) continue;
        rules.push((t, pr) => positions.some((pos) => {
          const dep = t + p.offsets[pr][pos];
          return tod(dep) === d.min && inWindow(at(dep), 12 * 3600000);
        }));
      }
      if (deps.length) continue;
      // fin de service anticipée : plus de départ après l'heure indiquée, pendant l'alerte
      const end = serviceEndsAt(a);
      const route = p.route.short_name || p.route.id;
      if (end != null && !(a.stops || []).length) {
        // journée de service de 4 h à 4 h : « dernier départ 22h30 » supprime aussi les courses d'après minuit
        const cut = tod(end - SERVICE_DAY);
        rules.push((t) => {
          const u = t - SERVICE_DAY;
          return tod(u) > cut && inWindow(at(u - tod(u) + cut + SERVICE_DAY));
        });
        continue;
      }
      // ligne interrompue (sans arrêt précis) : aucune course pendant l'alerte
      if (a.effect === 'NO_SERVICE' && !(a.stops || []).length && STOPPED_RE.test(textOf(a))) {
        suspended.add(route);
        rules.push((t) => inWindow(at(t)));
      }
    }
    if (rules.length) {
      cancelledCount++;
      trips.set(pi, (t, pr) => rules.some((r) => r(t, pr)));
    }
  });
  return { stops, trips, closedCount: shutStops.size, cancelledCount, suspended: [...suspended] };
}

/**
 * Alertes à montrer pour un tronçon en véhicule (leg de raptor.js) : celles de sa ligne qui touchent un arrêt
 * du tronçon ou toute la ligne, actives pendant le trajet. Les alertes « Départ de X à HHhMM » ne sont gardées
 * que si elles visent cette course. day : Date (minuit du jour J).
 */
export function legAlerts(graph, leg, alerts, day) {
  if (!alerts?.length) return [];
  const ids = new Set(leg.stops.flatMap((st) => { const s = graph.stops[st.stop].stop; return s.stop_ids || [s.id]; }));
  const t0 = day.getTime();
  const fromSec = (t0 + leg.dep * 60000) / 1000;
  const toSec = (t0 + leg.arr * 60000) / 1000;
  return alerts.filter((a) => {
    if (NOISE.has(a.effect)) return false;
    if (!routesOf(a).has(leg.route.id)) return false;
    if ((a.start && a.start > toSec) || (a.end && a.end <= fromSec)) return false;
    const deps = departuresInText(a);
    if (deps.length) {
      const p = leg.pattern;
      return deps.some((d) => p.stops.some((s, pos) => sameName(graph.stops[s].name, d.name) && tod(leg.t0 + leg.offs[pos]) === d.min));
    }
    const end = serviceEndsAt(a);
    if (end != null && !(a.stops || []).length) return tod(leg.arr) > end - 60 || tod(leg.dep) > end - 60;
    const stopIds = [...(a.stops || []), ...(a.entities || []).map((e) => e.stop).filter(Boolean)];
    return !stopIds.length || stopIds.some((s) => ids.has(s));
  });
}

/** Titre d'alerte sans les émojis décoratifs du début. */
export const cleanTitle = (s) => String(s || '').replace(/^[\s\p{Extended_Pictographic}️​-‍]+/u, '').replace(/\s+/g, ' ').trim();
