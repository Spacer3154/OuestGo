package io.github.spacer3154.westgo;

import android.location.Location;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Suivi natif du guidage, pour quand la WebView ne tourne plus (app en arrière-plan : Android peut
 * geler son moteur JavaScript malgré le service de premier plan, et la notification restait figée).
 *
 * Le guidage JavaScript (guidance.js) envoie le plan du trajet (setPlan), puis son état à chaque mise à
 * jour (sync). Tant qu'il donne signe de vie, il reste maître de la notification. S'il se tait, ce suivi
 * prend le relais avec les mêmes règles simplifiées : avancement sur la ligne d'après le GPS (ou les
 * horaires), arrêts restants, passage d'une étape à l'autre, barre de progression, alertes de descente.
 * À son réveil, le JavaScript reprend l'état natif (événement « state ») s'il est en avance.
 *
 * Fil principal uniquement.
 */
final class GuidanceTracker {

    /** Le JavaScript est considéré gelé après ce délai sans mise à jour (il en envoie toutes les 5 s). */
    static final long JS_STALE_MS = 12000;
    private static final long GPS_FRESH_MS = 45000;
    private static final double ARRIVE_M = 35, AT_STOP_M = 30, AT_STOP_MAX_M = 45, PASS_M = 35;

    /** Sortie : notification et alertes (le plugin). */
    interface Out {
        void alert(String text, boolean strong, boolean speak);
        void state(JSONObject st);
    }

    static final class Pt {
        double lat, lon, time;
        String name;
    }

    static final class Step {
        String kind, name = "", title, icon, badge, line, headsign;
        int badgeColor = 0xFF5B6B80, badgeText = 0xFFFFFFFF;
        double lat = Double.NaN, lon = Double.NaN, dep, arr, dist, delay;
        Pt[] pts = new Pt[0];
        double[] seg;
    }

    private final Out out;
    private List<Step> steps;
    private long dayMs;
    private double arrMin, t0, t1;
    private int[] segLen = new int[0];
    private int[] segColor = new int[0];

    int i = 0;
    private double progress = 0;
    private long alightAt = 0;
    private double minDist = Double.MAX_VALUE;
    private boolean voice = false;
    private Double gpsDelay = null;
    private long gpsDelayAt = 0;
    private boolean offLine = false;
    long lastJsAt = 0;
    final Set<String> alerted = new HashSet<>();

    private double fixLat, fixLon, fixAcc;
    private long fixAt = 0;

    GuidanceTracker(Out out) {
        this.out = out;
    }

    void clear() {
        steps = null;
        alerted.clear();
        fixAt = 0;
    }

    boolean hasPlan() {
        return steps != null && !steps.isEmpty();
    }

    /** true quand le JavaScript se tait : le suivi natif pilote la notification. */
    boolean driving() {
        return hasPlan() && System.currentTimeMillis() - lastJsAt > JS_STALE_MS;
    }

    // ---------------------------------------------------------------- données du JavaScript

    void setPlan(JSONObject p) {
        List<Step> list = new ArrayList<>();
        JSONArray a = p.optJSONArray("steps");
        for (int k = 0; a != null && k < a.length(); k++) {
            JSONObject o = a.optJSONObject(k);
            if (o == null) continue;
            Step s = new Step();
            s.kind = o.optString("kind", "walk");
            s.name = o.optString("name", "");
            s.title = o.optString("title", null);
            s.icon = o.optString("icon", null);
            s.badge = o.optString("badge", null);
            s.line = o.optString("line", "le bus");
            s.headsign = o.optString("headsign", "");
            s.badgeColor = BackgroundGuidancePlugin.color(o.optString("badgeColor", null), s.badgeColor);
            s.badgeText = BackgroundGuidancePlugin.color(o.optString("badgeText", null), s.badgeText);
            s.lat = o.optDouble("lat", Double.NaN);
            s.lon = o.optDouble("lon", Double.NaN);
            s.dep = o.optDouble("dep", 0);
            s.arr = o.optDouble("arr", 0);
            s.dist = o.optDouble("dist", 0);
            JSONArray pts = o.optJSONArray("pts");
            if (pts != null) {
                s.pts = new Pt[pts.length()];
                for (int j = 0; j < pts.length(); j++) {
                    JSONObject q = pts.optJSONObject(j);
                    Pt t = new Pt();
                    if (q != null) {
                        t.lat = q.optDouble("lat", 0);
                        t.lon = q.optDouble("lon", 0);
                        t.time = q.optDouble("time", 0);
                        t.name = q.optString("name", "");
                    }
                    s.pts[j] = t;
                }
            }
            list.add(s);
        }
        steps = list;
        dayMs = p.optLong("dayMs", 0);
        arrMin = p.optDouble("arrMin", 0);
        t0 = p.optDouble("t0", 0);
        t1 = p.optDouble("t1", 1);
        JSONArray segs = p.optJSONArray("segments");
        if (segs != null) {
            segLen = new int[segs.length()];
            segColor = new int[segs.length()];
            for (int k = 0; k < segs.length(); k++) {
                JSONObject o = segs.optJSONObject(k);
                segLen[k] = o == null ? 0 : (int) Math.round(o.optDouble("len", 0) * 1000);
                segColor[k] = BackgroundGuidancePlugin.color(o == null ? null : o.optString("color", null), 0xFF1A5CFF);
            }
        }
        i = 0;
        progress = 0;
        alightAt = 0;
        alerted.clear();
        lastJsAt = System.currentTimeMillis();
    }

    /**
     * État envoyé par le JavaScript. Renvoie false s'il est en retard sur le suivi natif (gelé puis réveillé
     * sans avoir encore lu l'état natif) : sa notification est alors ignorée.
     */
    boolean sync(JSONObject d) {
        if (!hasPlan()) return true;
        int ji = d.optInt("i", i);
        boolean manual = d.optBoolean("manual", false);
        voice = d.optBoolean("voice", voice);
        JSONArray delays = d.optJSONArray("delays");
        for (int k = 0; delays != null && k < delays.length() && k < steps.size(); k++) steps.get(k).delay = delays.optDouble(k, 0);
        if (ji < i && !manual) return false;
        if (ji != i) {
            i = Math.max(0, Math.min(steps.size() - 1, ji));
            gpsDelay = null;
            minDist = Double.MAX_VALUE;
        }
        progress = d.optDouble("progress", progress);
        alightAt = d.optBoolean("alighted", false) ? (alightAt != 0 ? alightAt : System.currentTimeMillis()) : 0;
        if (d.has("gpsDelay") && !d.isNull("gpsDelay")) {
            gpsDelay = d.optDouble("gpsDelay");
            gpsDelayAt = System.currentTimeMillis();
        }
        lastJsAt = System.currentTimeMillis();
        return true;
    }

    JSONObject stateJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("i", i);
            o.put("progress", progress);
            o.put("alighted", alightAt != 0);
            o.put("alerted", new JSONArray(alerted));
        } catch (Exception ignored) {
        }
        return o;
    }

    // ---------------------------------------------------------------- suivi

    void onLocation(Location l) {
        // positions déjà triées par le service (le réseau ne sert que quand le GPS se tait)
        fixLat = l.getLatitude();
        fixLon = l.getLongitude();
        fixAcc = l.hasAccuracy() ? l.getAccuracy() : 50;
        fixAt = System.currentTimeMillis();
    }

    private boolean gpsFresh() {
        return fixAt != 0 && System.currentTimeMillis() - fixAt < GPS_FRESH_MS;
    }

    private double nowMin() {
        return (System.currentTimeMillis() - dayMs) / 60000.0;
    }

    private Step step() {
        return steps.get(Math.min(i, steps.size() - 1));
    }

    /** Fait avancer les étapes (suivi natif seulement). */
    void advance() {
        if (!hasPlan()) return;
        boolean moved = false;
        for (int guard = 0; guard < 4 && i < steps.size() - 1 && check(); guard++) {
            i++;
            progress = 0;
            alightAt = 0;
            gpsDelay = null;
            offLine = false;
            minDist = Double.MAX_VALUE;
            moved = true;
            announce();
        }
        if (moved) out.state(stateJson());
    }

    private boolean check() {
        Step s = step();
        double now = nowMin();
        boolean gps = gpsFresh();
        switch (s.kind) {
            case "walk": {
                if (!gps) return now >= s.arr + 1;
                double d = dist(fixLat, fixLon, s.lat, s.lon);
                minDist = Math.min(minDist, d);
                return d <= Math.max(ARRIVE_M, Math.min(fixAcc, 60));
            }
            case "wait": {
                double dep = s.dep + s.delay;
                if (!gps) return now >= dep + 0.5;
                if (s.pts.length < 2) return false;
                double[] r = onPath(s.pts, 0);
                double away = dist(fixLat, fixLon, s.pts[0].lat, s.pts[0].lon);
                return now >= Math.min(s.dep, dep) - 2 && r != null && r[1] < 150 && away > 120 && r[0] > 0.3;
            }
            case "ride": {
                int n = s.pts.length;
                if (n < 2) return now >= s.arr + s.delay + 1;
                double p = progress;
                if (gps) {
                    double[] r = onPath(s.pts, p);
                    if (r != null && r[1] < Math.max(300, fixAcc * 2)) p = Math.max(p, r[0]);
                    offLine = r == null || r[1] > 600;
                    if (r != null && r[1] < 150 && !offLine) measureDelay(s, p, now);
                } else {
                    p = Math.max(p, byTime(now - s.delay, s.pts));
                    offLine = false;
                }
                progress = p;
                if (!gps) return now >= s.arr + s.delay + 1;
                double dEnd = dist(fixLat, fixLon, s.pts[n - 1].lat, s.pts[n - 1].lon);
                double radius = stopRadius();
                if (dEnd <= radius || p >= n - 1) {
                    if (alightAt == 0) alightAt = System.currentTimeMillis();
                }
                return alightAt != 0 && (dEnd > radius + 20 || System.currentTimeMillis() - alightAt > 120000);
            }
            default:
                return false;
        }
    }

    private void measureDelay(Step s, double p, double now) {
        int k = (int) Math.min(s.pts.length - 2, Math.floor(p));
        double a = s.pts[k].time, b = s.pts[k + 1].time;
        double d = now - (a + (p - k) * (b - a));
        boolean nearStop = dist(fixLat, fixLon, s.pts[k].lat, s.pts[k].lon) <= stopRadius()
            || dist(fixLat, fixLon, s.pts[k + 1].lat, s.pts[k + 1].lon) <= stopRadius();
        d = Math.max(d, nearStop ? 0 : -2);
        gpsDelay = gpsDelay == null ? d : gpsDelay * 0.6 + d * 0.4;
        gpsDelayAt = System.currentTimeMillis();
    }

    private double rideDelay() {
        Step s = step();
        if (!"ride".equals(s.kind)) return 0;
        if (gpsDelay != null && System.currentTimeMillis() - gpsDelayAt < 90000) return gpsDelay;
        return s.delay;
    }

    private double stopRadius() {
        return Math.min(AT_STOP_MAX_M, Math.max(AT_STOP_M, (gpsFresh() ? fixAcc : 0) * 0.6));
    }

    /** { next, atStop (0/1), left } pendant le trajet (même logique que stopState() du JavaScript). */
    private int[] stopState(Step s) {
        int n = s.pts.length;
        boolean gps = gpsFresh();
        if (s.seg == null) {
            s.seg = new double[Math.max(0, n - 1)];
            for (int k = 0; k < n - 1; k++) s.seg[k] = dist(s.pts[k].lat, s.pts[k].lon, s.pts[k + 1].lat, s.pts[k + 1].lon);
        }
        double p = Math.max(0, Math.min(n - 1, progress));
        int k = (int) Math.floor(p);
        int next = k;
        if (k < n - 1) {
            double seg = s.seg[k];
            double past = (p - k) * seg;
            double passM = Math.min(PASS_M, seg * 0.4);
            double dK = gps ? dist(fixLat, fixLon, s.pts[k].lat, s.pts[k].lon) : Double.MAX_VALUE;
            if (past >= passM || (gps && past > 5 && dK > stopRadius())) next = k + 1;
        }
        boolean atStop = gps
            ? dist(fixLat, fixLon, s.pts[next].lat, s.pts[next].lon) <= stopRadius()
            : Math.abs(p - next) < 0.06;
        if (alightAt != 0) {
            next = n - 1;
            atStop = true;
        }
        int left = Math.max(0, Math.min(n - 1, atStop ? n - 1 - next : n - next));
        return new int[] { next, atStop ? 1 : 0, left };
    }

    // ---------------------------------------------------------------- alertes

    void alert(String key, String text, boolean strong) {
        if (!alerted.add(key)) return;
        out.alert(text, strong, voice);
    }

    private void announce() {
        Step s = step();
        String key = "step-" + i;
        switch (s.kind) {
            case "walk":
                alert(key, "Marchez jusqu'à " + s.name + ".", false);
                break;
            case "wait":
                alert(key, "Prenez " + s.line + " direction " + s.headsign + ", à " + fmtTime(s.dep) + ".", false);
                break;
            case "ride": {
                int n = s.pts.length;
                alert(key, "Vous êtes à bord. Descente à " + s.name + ", dans " + (n - 1) + " arrêt" + (n > 2 ? "s" : "") + ".", false);
                break;
            }
            default:
                alert(key, "Vous êtes arrivé.", true);
        }
    }

    // ---------------------------------------------------------------- notification

    static final class Notif {
        String title, text;
        GuidanceService.Look look;
    }

    Notif render() {
        Step s = step();
        double now = nowMin();
        boolean gps = gpsFresh();
        GuidanceService.Look look = new GuidanceService.Look();
        String title;
        String big = null;
        switch (s.kind) {
            case "walk": {
                title = s.title != null ? s.title : "Marchez jusqu'à " + s.name;
                double d = gps ? dist(fixLat, fixLon, s.lat, s.lon) * 1.15 : s.dist * 1.25;
                big = distLabel(d);
                look.icon = "🚶";
                break;
            }
            case "wait": {
                title = s.title != null ? s.title : "Prenez " + s.line;
                long left = (long) Math.ceil(s.dep + s.delay - now);
                big = left <= 0 ? "Départ" : minLabel(left);
                break;
            }
            case "ride": {
                int[] st = s.pts.length >= 2 ? stopState(s) : new int[] { 0, 1, 0 };
                int n = s.pts.length;
                boolean here = st[1] == 1 && st[0] == n - 1;
                if (here) {
                    title = "Descendez ici : " + s.name;
                    big = "Descendez";
                } else {
                    title = st[2] <= 1 ? "Descendez au prochain arrêt : " + s.name : "Descente à " + s.name;
                    big = st[2] <= 1 ? "Prochain arrêt" : st[2] + " arrêt" + (st[2] > 1 ? "s" : "");
                }
                if (here || st[2] <= 1) {
                    alert("alight-" + i, (here ? "Descendez ici : " : "Descendez au prochain arrêt : ") + s.name + ".", true);
                } else if (st[2] == 2) {
                    alert("soon-" + i, "Préparez-vous : descente dans deux arrêts, à " + s.name + ".", false);
                }
                break;
            }
            default:
                title = "Vous êtes arrivé : " + s.name;
                look.icon = "🏁";
        }
        if ("wait".equals(s.kind) || "ride".equals(s.kind)) {
            if (s.icon != null) look.icon = s.icon;
            look.badge = s.badge;
            look.badgeColor = s.badgeColor;
            look.badgeText = s.badgeText;
        }
        boolean arrived = "arrived".equals(s.kind);
        look.chip = arrived ? "Arrivé" : big != null && big.length() <= 12 ? big : "";
        boolean lastRide = "ride".equals(s.kind);
        for (int k = i + 1; lastRide && k < steps.size(); k++) if ("ride".equals(steps.get(k).kind)) lastRide = false;
        String arr = arrived ? "Trajet terminé" : "Arrivée à " + fmtTime(arrMin + (lastRide ? Math.max(0, Math.round(rideDelay())) : 0));
        look.progress = (int) Math.round(progressBar(s, now) * 1000);
        look.segLen = segLen;
        look.segColor = segColor;
        Notif r = new Notif();
        r.title = title;
        r.text = big != null && !big.isEmpty() ? big + " · " + arr : arr;
        r.look = look;
        return r;
    }

    private double progressBar(Step s, double now) {
        double span = Math.max(1, t1 - t0);
        double t = now;
        if ("arrived".equals(s.kind)) t = t1;
        else if ("ride".equals(s.kind) && s.pts.length >= 2) {
            int n = s.pts.length;
            int k = (int) Math.min(n - 1, Math.floor(progress));
            double a = s.pts[k].time;
            double b = s.pts[Math.min(n - 1, k + 1)].time;
            t = Math.max(a, Math.min(b, Math.min(a + (progress - k) * (b - a), t)));
        } else {
            double start = "wait".equals(s.kind) ? s.dep - 0.01 : s.dep;
            double end = "wait".equals(s.kind) ? s.dep : s.arr;
            t = Math.max(Math.min(start, end), Math.min(end, t));
        }
        return Math.max(0, Math.min(1, (t - t0) / span));
    }

    // ---------------------------------------------------------------- géométrie et formats

    static double dist(double lat1, double lon1, double lat2, double lon2) {
        float[] r = new float[1];
        Location.distanceBetween(lat1, lon1, lat2, lon2, r);
        return r[0];
    }

    /** Projection sur le segment [a, b] : { t (0..1), d (m) }. */
    private static double[] project(double plat, double plon, Pt a, Pt b) {
        double k = Math.cos(Math.toRadians(plat)) * 111320;
        double ax = (a.lon - plon) * k, ay = (a.lat - plat) * 110540;
        double dx = (b.lon - plon) * k - ax, dy = (b.lat - plat) * 110540 - ay;
        double len = dx * dx + dy * dy;
        double t = len > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
        return new double[] { t, Math.hypot(ax + t * dx, ay + t * dy) };
    }

    /** Avancement le long des arrêts { progress, d } (même logique que progressOnPath du JavaScript). */
    private double[] onPath(Pt[] pts, double from) {
        double[] near = null, all = null;
        int start = (int) Math.max(0, Math.floor(from));
        for (int k = start; k < pts.length - 1; k++) {
            double[] r = project(fixLat, fixLon, pts[k], pts[k + 1]);
            double[] cand = { k + r[0], r[1] };
            if (k <= start + 3 && (near == null || r[1] < near[1])) near = cand;
            if (all == null || r[1] < all[1]) all = cand;
        }
        if (near == null) return all;
        return near[1] <= 120 || all == null || all[1] >= near[1] ? near : all;
    }

    private static double byTime(double now, Pt[] pts) {
        if (now <= pts[0].time) return 0;
        for (int k = 0; k < pts.length - 1; k++) {
            double a = pts[k].time, b = pts[k + 1].time;
            if (now < b) return k + (b > a ? (now - a) / (b - a) : 0);
        }
        return pts.length - 1;
    }

    static String fmtTime(double min) {
        long m = Math.round(min);
        long h = (((m % 1440) + 1440) % 1440) / 60;
        long mm = ((m % 60) + 60) % 60;
        return String.format(Locale.FRANCE, "%02d:%02d", h, mm);
    }

    private static String distLabel(double m) {
        if (m < 1000) return Math.max(10, Math.round(m / 10) * 10) + " m";
        return String.format(Locale.FRANCE, "%.1f km", m / 1000);
    }

    private static String minLabel(long m) {
        if (m <= 0) return "maintenant";
        if (m < 60) return m + " min";
        return (m / 60) + " h " + String.format(Locale.FRANCE, "%02d", m % 60);
    }
}
