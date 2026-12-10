"""Arrêts non desservis cités seulement dans le texte d'une alerte -> stop_id GTFS.

Beaucoup de réseaux (Twisto, Irigo, Néva…) ne citent pas les arrêts fermés dans les entités du flux,
seulement dans le texte :
  - « Arrêts non desservis : Carpiquet Mairie et La Plaine »         (liste après un intitulé)
  - « L'arrêt "YQUELON - Haute-Lande" ne sera pas desservi »          (nom avant le verbe)
  - « ⛔ Arrêts de Lorraine à Géricault non desservis »                (plage d'arrêts sur la ligne)
Le relais retrouve ces arrêts dans le stops.json publié du réseau (et, pour une plage, dans l'ordre
des arrêts de timetable.json), puis les ajoute aux entités de l'alerte : l'app n'a plus qu'à les barrer.
"""
from __future__ import annotations

import re
import unicodedata

# Une alerte ferme-t-elle des arrêts ? (même règle que docs/js/alerts.js)
CLOSED_TEXT = re.compile(
    r"non[ -]desservi|n(?:e |')(?:sera|seront|est|sont) (?:plus |pas )?desservi"
    r"|arr[êe]ts? (?:supprim|ferm|report|d[ée]plac)|fermeture de l'arr[êe]t|suppression d(?:e l'|es )arr[êe]t"
    r"|(?:est|sont|sera|seront) (?:supprim|ferm|d[ée]plac|report[ée]s?(?!\s+(?:de\s+)?\d+\s*m))", re.I)
CLOSING_EFFECTS = {"NO_SERVICE", "STOP_MOVED"}
TEXT_EFFECTS = {"DETOUR", "MODIFIED_SERVICE", "REDUCED_SERVICE", None}

_VERB = (r"(?:ne\s+(?:sont|sera|seront|est)\s+(?:plus\s+|pas\s+)?desservi|n['’](?:est|sera)\s+(?:plus\s+|pas\s+)?desservi"
         r"|non[ -]desservis?|(?:sont|est|seront|sera)\s+(?:supprim|ferm|d[ée]plac|report[ée]s?(?!\s+(?:de\s+)?\d+\s*m)))")
# « Arrêts non desservis : A, B et C » / « Arrêt non desservi : A »
LABEL_RE = re.compile(r"arr[êe]ts?\s+(?:non|pas)[ -]desservis?\s*(?:[:\-–]\s*|\s(?=\S))(.+)", re.I)
# « Arrêts non desservis de A à B » (plage après l'intitulé)
LABEL_RANGE_RE = re.compile(r"arr[êe]ts?\s+(?:non|pas)[ -]desservis?\s*:?\s*(?:de|du|depuis|entre)\s+(.+?)\s+(?:à|au|et|jusqu['’]à)\s+(.+)", re.I)
_SHIFT = re.compile(r"\d+\s*(?:m\b|m[èe]tres?)", re.I)
# fin d'une liste de noms : début de la phrase suivante (sans point dans certains flux)
_STOP_WORDS = re.compile(r"\s(?:Arr[êe]ts?|Arêt|Merci|Report|Se reporter|D[ée]viation|Motif|Direction|Sens)\b.*$")
# « Arrêts de A à B non desservis » / « Arrêts entre A et B ne sont pas desservis »
RANGE_RE = re.compile(r"arr[êe]ts?\s+(?:de|du|depuis|entre)\s+(?:l['’]arr[êe]t\s+)?(.+?)\s+(?:à|a|au|et|jusqu['’]à)\s+"
                      r"(?:l['’]arr[êe]t\s+)?(.+?)\s+" + _VERB, re.I)
# « L'arrêt X n'est pas desservi », « Arrêts A et B non desservis »
VERB_RE = re.compile(r"arr[êe]ts?\s*:?\s+(.+?)\s+" + _VERB, re.I)

_QUOTES = "\"'«»“”‘’"
_SPLIT = re.compile(r"\s*,\s*|\s+et\s+|\s+ou\s+|\s*/\s*|\s*;\s*", re.I)
# « YQUELON - Haute-Lande », « ANGERS Lorraine » : commune en capitales devant le nom
_COMMUNE = re.compile(r"^\s*[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ'’\-]{2,}(?:\s+[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ'’\-]+)*\s*(?:-\s+|\s+(?=\S*[a-zà-ÿ]))")
_ABBR = {"st": "saint", "ste": "sainte", "pl": "place", "av": "avenue", "bd": "boulevard", "r": "rue",
         "ch": "chemin", "rte": "route", "gal": "general", "gl": "general", "c": "centre", "cial": "commercial",
         "ccial": "centre commercial", "dr": "docteur", "mal": "marechal", "pte": "porte", "chu": "chu"}
_ARTICLES = {"l", "le", "la", "les", "d", "de", "du", "des"}


def norm(s: str) -> str:
    s = unicodedata.normalize("NFD", s.casefold().replace("œ", "oe").replace("æ", "ae"))
    s = "".join(c for c in s if not unicodedata.combining(c))
    words = re.sub(r"[^a-z0-9]+", " ", s).split()
    out = []
    for w in words:
        w = _ABBR.get(w, w)
        out += [x[:-1] if len(x) > 3 and x.endswith(("s", "x")) else x for x in w.split()]
    return " ".join(out)


def keys(name: str) -> set[str]:
    """Clés de comparaison d'un nom d'arrêt : complet, sans commune en tête, sans article en tête."""
    base = name.strip().strip(_QUOTES).strip()
    variants = {base, _COMMUNE.sub("", base)}
    if " - " in base:
        variants.add(base.split(" - ", 1)[1])
    out = set()
    for v in variants:
        k = norm(v)
        if not k:
            continue
        out.add(k)
        w = k.split()
        if len(w) > 1 and w[0] in _ARTICLES:
            out.add(" ".join(w[1:]))
    return out


def _clean(n: str) -> str:
    n = re.sub(r"\(.*?\)", "", n)
    n = re.sub(r"\b(?:uniquement|dans les deux sens|direction|vers|en direction|sens)\b.*$", "", n, flags=re.I)
    n = re.sub(r"^\W+|[\s.!:;]+$", "", n)
    n = n.strip().strip(_QUOTES).strip()
    n = re.sub(r"^(?:l['’]arr[êe]t|les?\s+arr[êe]ts?|arr[êe]ts?)\s+", "", n, flags=re.I)
    n = re.sub(r"^(?:l['’]|le |la |les )(?=\S)", "", n, flags=re.I) if not n[:1].isupper() else n
    return n.strip().strip(_QUOTES).strip()


def _names(chunk: str) -> list[str]:
    # coupe une liste « A, B et C », sans couper à l'intérieur de guillemets
    chunk = re.split(r"\.\s|\.$|\s[|▶➡→⚠]", chunk)[0]
    chunk = _STOP_WORDS.sub("", chunk)
    return [n for n in (_clean(x) for x in _SPLIT.split(chunk)) if len(n) > 1]


def parse(text: str) -> tuple[list[str], list[tuple[str, str]]]:
    """Texte d'alerte -> (noms d'arrêts fermés, plages (de, à))."""
    names, ranges = [], []
    for line in re.split(r"\n|(?<=[a-zé)])\.\s+|\s+\|\s+", text or ""):
        line = line.strip(" \t⛔❌🚫⚠️▶️•-*")
        if not line:
            continue
        m = LABEL_RANGE_RE.search(line)
        if m:
            a, b = _clean(_STOP_WORDS.sub("", m.group(1))), _clean(_STOP_WORDS.sub("", m.group(2)))
            if a and b:
                ranges.append((a, b))
                continue
        m = LABEL_RE.search(line)
        if m:
            names += _names(m.group(1))
            continue
        m = RANGE_RE.search(line)
        if m and "," not in m.group(1):
            a, b = _clean(m.group(1)), _clean(m.group(2))
            if a and b:
                ranges.append((a, b))
                continue
        for m in VERB_RE.finditer(line):
            # « reporté 100 mètres avant » : arrêt simplement décalé, toujours desservi
            if re.search(r"report|d[ée]plac", m.group(0), re.I) and _SHIFT.search(text or ""):
                continue
            names += _names(m.group(1))
    return list(dict.fromkeys(names)), list(dict.fromkeys(ranges))


_BACK_TO_NORMAL = re.compile(r"reprise (?:du parcours|de la desserte) normal|fin de (?:la )?d[ée]viation|retour (?:à la normale|au parcours)", re.I)


def closes(a: dict) -> bool:
    if _BACK_TO_NORMAL.search(a.get("title") or ""):
        return False
    eff = a.get("effect")
    if eff in CLOSING_EFFECTS:
        return True
    return eff in TEXT_EFFECTS and bool(CLOSED_TEXT.search(f"{a.get('title', '')} {a.get('text', '')}"))


class Network:
    """stops.json (+ timetable.json à la demande) d'un réseau, pour retrouver les arrêts par leur nom."""

    def __init__(self, stops: list[dict], timetable_loader=None):
        self.stops = stops
        self.by_key: dict[str, list[int]] = {}
        for i, st in enumerate(stops):
            for k in keys(st.get("name") or ""):
                self.by_key.setdefault(k, []).append(i)
        self._tt_loader = timetable_loader
        self._patterns = None

    def find(self, name: str, routes: list[str]) -> list[int]:
        hits: list[int] = []
        for k in keys(name):
            hits += [i for i in self.by_key.get(k, []) if i not in hits]
        if routes:
            hits = [i for i in hits if set(self.stops[i].get("routes") or []) & set(routes)]
        return hits

    def patterns(self) -> list[dict]:
        if self._patterns is None:
            self._patterns = []
            if self._tt_loader:
                try:
                    self._patterns = (self._tt_loader() or {}).get("patterns") or []
                except Exception:
                    self._patterns = []
        return self._patterns

    def span(self, a: list[int], b: list[int], routes: list[str]) -> list[int]:
        """Arrêts entre a et b (inclus) sur les parcours des lignes de l'alerte."""
        out: list[int] = []
        sa, sb = set(a), set(b)
        for p in self.patterns():
            if routes and p.get("route") not in routes:
                continue
            seq = p.get("stops") or []
            ia = next((k for k, x in enumerate(seq) if x in sa), None)
            ib = next((k for k, x in enumerate(seq) if x in sb), None)
            if ia is None or ib is None:
                continue
            lo, hi = sorted((ia, ib))
            out += [x for x in seq[lo:hi + 1] if x not in out]
        return out or [*a, *[x for x in b if x not in a]]


def resolve(alerts: list[dict], net: Network) -> int:
    """Ajoute aux alertes les arrêts fermés cités dans leur texte. Retourne le nombre d'alertes enrichies."""
    done = 0
    for a in alerts:
        if not closes(a):
            continue
        ents = a.get("entities") or []
        if any(e.get("stop") for e in ents) or (a.get("stops") and not ents):
            continue  # le flux cite déjà ses arrêts
        routes = [e["route"] for e in ents if e.get("route")] or list(a.get("routes") or [])
        names, ranges = parse(f"{a.get('title', '')}\n{a.get('text', '')}")
        idx: list[int] = []
        for n in names:
            idx += [i for i in net.find(n, routes) if i not in idx]
        for x, y in ranges:
            ia, ib = net.find(x, routes), net.find(y, routes)
            if ia and ib:
                idx += [i for i in net.span(ia, ib, routes) if i not in idx]
            else:
                idx += [i for i in ia + ib if i not in idx]
        if not idx:
            continue
        new = []
        for i in idx:
            st = net.stops[i]
            served = [r for r in routes if r in (st.get("routes") or [])] or [None]
            for sid in st.get("stop_ids") or [st.get("id")]:
                for r in served:
                    new.append({"route": r, "stop": sid})
        a["entities"] = ents + [e for e in new if e not in ents]
        a["stops"] = list(dict.fromkeys([*(a.get("stops") or []), *(e["stop"] for e in new)]))
        a["closed_from_text"] = [net.stops[i].get("name") for i in idx]
        done += 1
    return done
