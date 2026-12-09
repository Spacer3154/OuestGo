// Calcul des prochains départs théoriques à partir de calendar.json + departures/<stop>.json.
// Les heures GTFS peuvent dépasser 24:00 (minutes > 1440) : un départ à 1470 du jour J
// a lieu à 00:30 le jour J+1. On regarde donc la veille et le jour même.

const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function nextDepartures(calendar, deps, now = new Date(), limit = 12) {
  if (!calendar || !deps?.d?.length) return [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const out = [];

  // dayOffset -1 = service de la veille (départs après minuit), 0 = aujourd'hui, 1 = demain matin
  for (const dayOffset of [-1, 0, 1]) {
    const day = new Date(today);
    day.setDate(day.getDate() + dayOffset);
    const active = new Set(calendar.dates?.[isoDate(day)] || []);
    if (!active.size) continue;
    const shift = dayOffset * 1440; // minutes relatives à minuit aujourd'hui
    for (const [min, routeId, headsignIdx, serviceIdx] of deps.d) {
      const rel = min + shift;
      if (rel < nowMin || !active.has(serviceIdx)) continue;
      out.push({ rel, routeId, headsign: deps.headsigns[headsignIdx] ?? '' });
    }
  }
  out.sort((a, b) => a.rel - b.rel);
  return out.slice(0, limit).map((d) => ({
    ...d,
    time: `${pad(Math.floor(d.rel / 60) % 24)}:${pad(d.rel % 60)}`,
    waitMin: d.rel - nowMin,
  }));
}
