// Petits utilitaires d'interface : création d'éléments, icônes SVG, pastilles de ligne.

const SVG_NS = 'http://www.w3.org/2000/svg';
const PATHS = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  back: 'M15 5l-7 7 7 7',
  chevron: 'M9 5l7 7-7 7',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z',
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  map: 'M9 4L3 6v14l6-2 6 2 6-2V4l-6 2zM9 4v14M15 6v14',
  route: 'M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 15V9a3 3 0 0 1 3-3h3M18 9v6a3 3 0 0 1-3 3h-3',
  locate: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3',
  swap: 'M7 4L4 7l3 3M4 7h13a3 3 0 0 1 3 3M17 20l3-3-3-3M20 17H7a3 3 0 0 1-3-3',
  bus: 'M6 4h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM4 11h16M8 18v2M16 18v2M8 15h.01M16 15h.01',
  settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 13a7.5 7.5 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-1.7-1L15 3.5h-4L10.7 6a7.5 7.5 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.5 7.5 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 1.7 1l.3 2.5h4l.3-2.5a7.5 7.5 0 0 0 1.7-1l2.4 1 2-3.4z',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01',
  network: 'M5 6a2 2 0 1 0 0-.01M19 6a2 2 0 1 0 0-.01M12 18a2 2 0 1 0 0-.01M6.5 7.5l4.5 9M17.5 7.5l-4.5 9M7 6h10',
  close: 'M6 6l12 12M18 6L6 18',
  refresh: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5',
  pin: 'M12 21s-7-6.2-7-11a7 7 0 1 1 14 0c0 4.8-7 11-7 11zM12 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  upload: 'M12 20V9M7 14l5-5 5 5M5 4h14',
  walk: 'M13 4a1.5 1.5 0 1 0 0-.01M10 21l2-6 3 3v3M8 12l2-4 4 1 2 3M12 15l-1-4',
  car: 'M5 16v-4l2-5h10l2 5v4zM5 16v2.5M19 16v2.5M4 12h16M8 13.5h.01M16 13.5h.01',
  fuel: 'M5 20V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v15M4 20h11M5 10h9M14 8l3 3v6a1.5 1.5 0 0 0 3 0v-7l-3-3',
};

export function icon(name, { size = 22, filled = false, cls = '' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `ico ${cls}`.trim());
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', PATHS[name] || '');
  path.setAttribute('fill', filled ? 'currentColor' : 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

// h('div.card', {onclick}, enfants…) — mini constructeur d'éléments.
export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk.startsWith('--') ? sk : sk.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), sv);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const isRailType = (t) => t === 2 || (t >= 100 && t < 200);
// Trains : le nom court est souvent vide ou un numéro de train (« 856012 ») : on affiche « Train ».
export const badgeLabel = (route) => {
  const s = route?.short_name || '';
  if (isRailType(route?.type) && (!s || /^\d{3,}$/.test(s))) return 'Train';
  return s || route?.long_name?.slice(0, 4) || '?';
};

// Lignes perturbées (Info trafic en cours) : pastille orange en bas à droite de leur badge.
// Clé par objet ligne (les routes d'un réseau chargé sont partagées par toute l'app).
const routeKeys = new WeakMap();
let nextKey = 0;
const disrupted = new Set();
const routeKey = (route) => {
  if (!routeKeys.has(route)) routeKeys.set(route, String(++nextKey));
  return routeKeys.get(route);
};
export function setDisruptedRoutes(routes, hit) {
  for (const r of routes || []) {
    const k = routeKey(r);
    const on = hit.has(r.id);
    if (on === disrupted.has(k)) continue;
    if (on) disrupted.add(k); else disrupted.delete(k);
    document.querySelectorAll(`.badge[data-rk="${k}"]`).forEach((el) => el.classList.toggle('badge-alert', on));
  }
}

export function badge(route, { big = false } = {}) {
  const el = document.createElement('span');
  el.className = big ? 'badge badge-big' : 'badge';
  if (route && typeof route === 'object') {
    el.dataset.rk = routeKey(route);
    if (disrupted.has(el.dataset.rk)) el.classList.add('badge-alert');
  }
  el.textContent = badgeLabel(route);
  el.style.background = route?.color || '#5b6b80';
  el.style.color = route?.text_color || '#fff';
  if (route?.long_name) el.title = route.long_name;
  if (isRailType(route?.type)) el.classList.add('badge-rail');
  if (el.textContent === 'Train' && (!route?.color || route.color.toUpperCase() === '#808080')) { el.style.background = '#1d3c78'; el.style.color = '#fff'; }
  return el;
}

// Pastilles limitées à max, puis « +n ».
// Les trains d'un même arrêt sont regroupés en une seule pastille « Train ».
export function badges(routes, max = 5) {
  const seen = new Set();
  const list = routes.filter((r) => {
    const key = badgeLabel(r) === 'Train' ? 'Train' : `${badgeLabel(r)}|${r?.color}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const shown = list.slice(0, max).map((r) => badge(r));
  if (list.length > max) shown.push(h('span.badge.badge-more', `+${list.length - max}`));
  return h('span.badges', shown);
}

export function waitLabel(waitMin, time) {
  if (waitMin <= 0) return 'à l\'approche';
  if (waitMin < 60) return `${waitMin} min`;
  return time;
}

export const isMajorType = (t) => t === 2 || t === 4 || (t >= 100 && t < 200) || (t >= 1000 && t < 1300);
export const isTramType = (t) => t === 0 || t === 1 || t === 5 || t === 6 || t === 7 || (t >= 400 && t < 1000);
