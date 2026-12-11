package io.github.spacer3154.westgo;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Guidage voiture côté natif, pour Android Auto et pour la notification quand le JavaScript est gelé.
 *
 * Lit l'étape { kind: 'drive' } du plan envoyé par le guidage voiture (carguide.js) : tracé geom [[lat, lon]],
 * manœuvres au format OSRM { i (index dans geom), type, modifier, exit, name, text }, zones de contrôle
 * (radars.js, jamais de position de radar, seulement des portions du tracé) et trafic (roadtraffic.js).
 * À chaque position GPS, se cale sur le tracé et calcule la prochaine manœuvre, la distance qui reste et
 * la zone de contrôle à venir. Fil principal uniquement.
 */
final class CarDrive {

    static final class Man {
        int i;
        String type = "", modifier = "", name = "", text = "";
        int exit;
    }

    static final class Zone {
        String id, kind, label;
        int speed; // 0 : inconnue
        double startM, endM;
        double[] lat = new double[0], lon = new double[0];
    }

    static final class Traffic {
        double lat, lon, atM;
        String kind, label;
        int severity;
    }

    final double[] lat, lon, cum;
    final List<Man> mans = new ArrayList<>();
    final List<Zone> zones = new ArrayList<>();
    final List<Traffic> traffic = new ArrayList<>();
    final String destName;
    final double dep, arr; // minutes du jour (prévu)
    final long dayMs;

    // calage sur le tracé
    private int seg = 0;
    double along = -1;      // mètres parcourus le long du tracé (-1 : pas encore calé)
    double off = 0;         // écart au tracé (m)
    long fixAt = 0;

    private CarDrive(JSONObject step, JSONObject plan) {
        JSONArray g = step.optJSONArray("geom");
        int n = g == null ? 0 : g.length();
        lat = new double[n];
        lon = new double[n];
        cum = new double[n];
        for (int k = 0; k < n; k++) {
            JSONArray p = g.optJSONArray(k);
            if (p == null) continue;
            lat[k] = p.optDouble(0);
            lon[k] = p.optDouble(1);
            if (k > 0) cum[k] = cum[k - 1] + GuidanceTracker.dist(lat[k - 1], lon[k - 1], lat[k], lon[k]);
        }
        JSONArray m = step.optJSONArray("maneuvers");
        for (int k = 0; m != null && k < m.length(); k++) {
            JSONObject o = m.optJSONObject(k);
            if (o == null) continue;
            Man x = new Man();
            x.i = Math.max(0, Math.min(n - 1, o.optInt("i", 0)));
            x.type = o.optString("type", "");
            x.modifier = o.optString("modifier", "");
            x.exit = o.optInt("exit", 0);
            x.name = o.optString("name", "");
            x.text = o.optString("text", "");
            mans.add(x);
        }
        JSONArray z = plan.optJSONArray("zones");
        for (int k = 0; z != null && k < z.length(); k++) {
            JSONObject o = z.optJSONObject(k);
            if (o == null) continue;
            Zone x = new Zone();
            x.id = o.optString("id", String.valueOf(k));
            x.kind = o.optString("kind", "zone");
            x.label = o.optString("label", "Zone de contrôle");
            x.speed = o.isNull("speed") ? 0 : o.optInt("speed", 0);
            x.startM = o.optDouble("startM", 0);
            x.endM = o.optDouble("endM", x.startM);
            JSONArray c = o.optJSONArray("coords"); // [[lon, lat]]
            if (c != null) {
                x.lat = new double[c.length()];
                x.lon = new double[c.length()];
                for (int j = 0; j < c.length(); j++) {
                    JSONArray p = c.optJSONArray(j);
                    if (p == null) continue;
                    x.lon[j] = p.optDouble(0);
                    x.lat[j] = p.optDouble(1);
                }
            }
            zones.add(x);
        }
        JSONArray t = plan.optJSONArray("traffic");
        for (int k = 0; t != null && k < t.length(); k++) {
            JSONObject o = t.optJSONObject(k);
            if (o == null) continue;
            Traffic x = new Traffic();
            x.lat = o.optDouble("lat");
            x.lon = o.optDouble("lon");
            x.atM = o.optDouble("atM", -1);
            x.kind = o.optString("kind", "autre");
            x.label = o.optString("label", "Incident");
            x.severity = o.optInt("severity", 1);
            if (!Double.isNaN(x.lat) && !Double.isNaN(x.lon)) traffic.add(x);
        }
        destName = step.optString("name", "");
        dep = step.optDouble("dep", 0);
        arr = step.optDouble("arr", 0);
        dayMs = plan.optLong("dayMs", 0);
    }

    /** Étape voiture du plan, ou null s'il n'y en a pas (trajet en transports). */
    static CarDrive from(JSONObject plan) {
        JSONArray steps = plan == null ? null : plan.optJSONArray("steps");
        for (int k = 0; steps != null && k < steps.length(); k++) {
            JSONObject s = steps.optJSONObject(k);
            if (s != null && "drive".equals(s.optString("kind"))) {
                CarDrive d = new CarDrive(s, plan);
                return d.lat.length >= 2 ? d : null;
            }
        }
        return null;
    }

    double total() {
        return cum.length == 0 ? 0 : cum[cum.length - 1];
    }

    // ---------------------------------------------------------------- calage GPS

    void onFix(double plat, double plon) {
        int n = lat.length;
        int from = Math.max(0, seg - 3), to = Math.min(n - 2, seg + 300);
        double[] best = scan(plat, plon, from, to);
        if (best[1] > 120) {
            // loin du tracé près du dernier point connu : on cherche partout (début de trajet, demi-tour…)
            double[] all = scan(plat, plon, 0, n - 2);
            if (all[1] < best[1]) best = all;
        }
        seg = (int) best[2];
        off = best[1];
        along = cum[seg] + best[0] * (cum[seg + 1] - cum[seg]);
        fixAt = System.currentTimeMillis();
    }

    /** Meilleure projection sur les segments [from, to] : { t, d, k }. */
    private double[] scan(double plat, double plon, int from, int to) {
        double[] best = { 0, Double.MAX_VALUE, from };
        double k = Math.cos(Math.toRadians(plat)) * 111320;
        for (int s = from; s <= to; s++) {
            double ax = (lon[s] - plon) * k, ay = (lat[s] - plat) * 110540;
            double dx = (lon[s + 1] - plon) * k - ax, dy = (lat[s + 1] - plat) * 110540 - ay;
            double len = dx * dx + dy * dy;
            double t = len > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
            double d = Math.hypot(ax + t * dx, ay + t * dy);
            if (d < best[1]) {
                best[0] = t;
                best[1] = d;
                best[2] = s;
            }
        }
        return best;
    }

    boolean located() {
        return along >= 0;
    }

    double remaining() {
        return Math.max(0, total() - Math.max(0, along));
    }

    boolean arrived() {
        return located() && remaining() < 30 && off < 80;
    }

    /** Index (dans mans) de la prochaine manœuvre, -1 s'il n'y en a plus. */
    int nextMan() {
        double a = Math.max(0, along);
        for (int k = 0; k < mans.size(); k++) {
            Man m = mans.get(k);
            if ("depart".equals(m.type) && a > 30) continue;
            if (cum[m.i] > a + 3) return k;
        }
        return -1;
    }

    double distTo(int k) {
        return k < 0 ? remaining() : Math.max(0, cum[mans.get(k).i] - Math.max(0, along));
    }

    /** Secondes restantes, au prorata de la durée prévue de l'étape. */
    long remainingSec() {
        double span = Math.max(1, (arr - dep) * 60);
        double tot = Math.max(1, total());
        return Math.round(span * remaining() / tot);
    }

    /** Zone de contrôle en cours ou à venir dans les prochains `ahead` mètres, null sinon. */
    Zone zoneAhead(double ahead) {
        if (!located()) return null;
        Zone best = null;
        for (Zone z : zones) {
            if (z.endM < along || z.startM - along > ahead) continue;
            if (best == null || z.startM < best.startM) best = z;
        }
        return best;
    }

    // ---------------------------------------------------------------- textes

    static String instruction(Man m) {
        if (m.text != null && !m.text.isEmpty()) return m.text;
        String side = side(m.modifier);
        String base;
        switch (m.type) {
            case "depart":
                base = "Partez";
                break;
            case "arrive":
                return side.isEmpty() ? "Vous êtes arrivé" : "Destination " + (m.modifier.contains("left") ? "sur votre gauche" : "sur votre droite");
            case "roundabout":
            case "rotary":
                base = m.exit > 0 ? "Au rond-point, prenez la " + ordinal(m.exit) + " sortie" : "Au rond-point, continuez";
                break;
            case "merge":
                base = "Insérez-vous" + (side.isEmpty() ? "" : " " + side);
                break;
            case "on ramp":
                base = "Prenez la bretelle" + (side.isEmpty() ? "" : " " + side);
                break;
            case "off ramp":
                base = "Prenez la sortie" + (side.isEmpty() ? "" : " " + side);
                break;
            case "fork":
                base = m.modifier.contains("left") ? "Restez à gauche" : m.modifier.contains("right") ? "Restez à droite" : "Continuez tout droit";
                break;
            default:
                if ("uturn".equals(m.modifier)) base = "Faites demi-tour";
                else if (m.modifier.startsWith("slight")) base = "Légèrement " + side;
                else if (m.modifier.startsWith("sharp")) base = "Tournez fortement " + side;
                else if ("left".equals(m.modifier) || "right".equals(m.modifier)) base = "Tournez " + side;
                else base = "Continuez tout droit";
        }
        return m.name.isEmpty() ? base : base + " sur " + m.name;
    }

    private static String side(String modifier) {
        if (modifier == null) return "";
        if (modifier.contains("left")) return "à gauche";
        if (modifier.contains("right")) return "à droite";
        return "";
    }

    private static String ordinal(int n) {
        return n == 1 ? "1re" : n + "e";
    }

    static String distLabel(double m) {
        if (m < 1000) {
            long r = m >= 300 ? Math.round(m / 50) * 50 : Math.max(10, Math.round(m / 10) * 10);
            return r + " m";
        }
        return String.format(Locale.FRANCE, "%.1f km", m / 1000).replace(",0 ", " ");
    }

    static String spokenDist(double m) {
        if (m < 1000) return (m >= 300 ? Math.round(m / 100) * 100 : Math.round(m / 10) * 10) + " mètres";
        double km = Math.round(m / 100) / 10.0;
        return (km == Math.floor(km) ? String.valueOf((long) km) : String.format(Locale.FRANCE, "%.1f", km)) + " kilomètre" + (km >= 2 ? "s" : "");
    }
}
