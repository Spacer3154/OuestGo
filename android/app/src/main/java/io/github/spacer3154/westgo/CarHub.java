package io.github.spacer3154.westgo;

import android.location.Location;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Point de rencontre entre le guidage du téléphone (plugin BackgroundGuidance, service GuidanceService)
 * et l'écran Android Auto (CarNavScreen, CarMap).
 *
 * Reçoit le plan du trajet (setPlan), le contenu de la notification de guidage (setNotif) et chaque
 * position GPS, puis prévient les écrans de la voiture. Pour un trajet en voiture (plan.mode = 'drive'),
 * CarDrive calcule la prochaine manœuvre et, quand le JavaScript se tait (téléphone verrouillé), fait
 * vivre la notification et les annonces vocales à sa place. Fil principal uniquement.
 */
final class CarHub {

    interface Listener {
        void onCarData(boolean planChanged);
    }

    /** Sortie vocale (le plugin) : vibration, bip si strong, voix si speak. */
    interface Voice {
        void say(String text, boolean strong);
    }

    /** Tracé à dessiner sur la carte (une étape du trajet). */
    static final class Line {
        double[] lat, lon;
        int color;
        boolean dashed;
    }

    private static final List<Listener> listeners = new ArrayList<>();
    static Voice voice;

    static JSONObject plan;
    static CarDrive drive;
    static final List<Line> lines = new ArrayList<>();
    static double destLat = Double.NaN, destLon = Double.NaN;
    static String destName = "";
    static double arrMin;
    static long dayMs;

    static String title, text;
    static GuidanceService.Look look;

    static Location fix;
    static long jsAt = 0;
    static boolean speak = true;
    static final Set<String> alerted = new HashSet<>();

    private CarHub() {}

    static void addListener(Listener l) {
        if (!listeners.contains(l)) listeners.add(l);
    }

    static void removeListener(Listener l) {
        listeners.remove(l);
    }

    private static void fire(boolean planChanged) {
        for (Listener l : new ArrayList<>(listeners)) {
            try {
                l.onCarData(planChanged);
            } catch (Exception ignored) {
            }
        }
    }

    /** Un guidage est en cours sur le téléphone. */
    static boolean active() {
        return plan != null;
    }

    static boolean isDrive() {
        return drive != null;
    }

    /** Le JavaScript du guidage voiture se tait : le suivi natif prend la notification et la voix. */
    static boolean nativeDriving() {
        return drive != null && System.currentTimeMillis() - jsAt > GuidanceTracker.JS_STALE_MS;
    }

    // ---------------------------------------------------------------- données du téléphone

    static void setPlan(JSONObject p) {
        boolean reroute = drive != null && "drive".equals(p.optString("mode"));
        plan = p;
        drive = CarDrive.from(p);
        if (reroute) {
            // reroutage : les manœuvres sont renumérotées, les zones déjà annoncées le restent
            for (Iterator<String> it = alerted.iterator(); it.hasNext(); ) {
                String k = it.next();
                if (k.startsWith("man-") || k.equals("arrive")) it.remove();
            }
        } else {
            alerted.clear();
        }
        dayMs = p.optLong("dayMs", 0);
        arrMin = p.optDouble("arrMin", 0);
        buildLines(p);
        jsAt = System.currentTimeMillis();
        if (drive != null && fix != null) drive.onFix(fix.getLatitude(), fix.getLongitude());
        fire(true);
    }

    static void clear() {
        boolean was = plan != null;
        plan = null;
        drive = null;
        lines.clear();
        title = text = null;
        look = null;
        alerted.clear();
        destLat = destLon = Double.NaN;
        destName = "";
        if (was) fire(true);
    }

    static void setNotif(String t, String x, GuidanceService.Look l) {
        if (t != null) title = t;
        if (x != null) text = x;
        if (l != null) look = l;
        fire(false);
    }

    /** Signe de vie du guidage JavaScript (mise à jour de la notification). */
    static void jsAlive(JSONObject sync) {
        jsAt = System.currentTimeMillis();
        if (sync != null && sync.has("voice")) speak = sync.optBoolean("voice", speak);
    }

    /** Alerte à clé : false si elle a déjà été donnée (par le JavaScript ou ici). */
    static boolean once(String key) {
        return key == null || alerted.add(key);
    }

    static void onLocation(Location l) {
        fix = l;
        if (drive != null) {
            drive.onFix(l.getLatitude(), l.getLongitude());
            if (nativeDriving()) nativeCues(l);
        }
        fire(false);
    }

    /** Position récente (moins de 45 s). */
    static Location freshFix() {
        Location f = fix;
        return f != null && System.currentTimeMillis() - f.getTime() < 45000 ? f : null;
    }

    // ---------------------------------------------------------------- voiture : relais du JavaScript

    /** Annonces vocales de la prochaine manœuvre et des zones de contrôle (JavaScript gelé seulement). */
    private static void nativeCues(Location l) {
        CarDrive d = drive;
        if (!d.located() || d.off > 150) return;
        double v = l.hasSpeed() ? l.getSpeed() : 0;
        if (d.arrived()) {
            say("arrive", "Vous êtes arrivé" + (destName.isEmpty() ? "." : " : " + destName + "."), true);
            return;
        }
        int k = d.nextMan();
        if (k >= 0) {
            double m = d.distTo(k);
            String ins = CarDrive.instruction(d.mans.get(k));
            double far = v > 22 ? 1000 : 500;
            if (m <= Math.max(60, v * 5)) say("man-" + k + "-near", ins + ".", false);
            else if (m <= far && m > Math.max(150, v * 12)) say("man-" + k + "-far", "Dans " + CarDrive.spokenDist(m) + ", " + lower(ins) + ".", false);
        }
        CarDrive.Zone z = d.zoneAhead(Math.max(400, v * 20));
        if (z != null) {
            String sp = z.speed > 0 ? ", vitesse limitée à " + z.speed : "";
            String t = z.startM > d.along ? z.label + " dans " + CarDrive.spokenDist(z.startM - d.along) + sp + "." : z.label + sp + ".";
            say("zone-" + z.id, t, true);
        }
    }

    private static void say(String key, String t, boolean strong) {
        if (!once(key)) return;
        Voice vc = voice;
        if (vc != null && speak) vc.say(t, strong);
    }

    private static String lower(String s) {
        return s.isEmpty() ? s : Character.toLowerCase(s.charAt(0)) + s.substring(1);
    }

    /** Notification du guidage voiture quand le JavaScript se tait, ou null. */
    static GuidanceTracker.Notif driveNotif() {
        CarDrive d = drive;
        if (d == null || !nativeDriving()) return null;
        GuidanceTracker.Notif n = new GuidanceTracker.Notif();
        GuidanceService.Look lk = new GuidanceService.Look();
        lk.icon = "🚗";
        long eta = System.currentTimeMillis() + d.remainingSec() * 1000;
        String arr = "Arrivée à " + GuidanceTracker.fmtTime((eta - dayMs) / 60000.0);
        if (!d.located()) {
            n.title = "En route vers " + (destName.isEmpty() ? "la destination" : destName);
            n.text = arr;
        } else if (d.arrived()) {
            n.title = "Vous êtes arrivé" + (destName.isEmpty() ? "" : " : " + destName);
            n.text = "Trajet terminé";
            lk.icon = "🏁";
            lk.chip = "Arrivé";
        } else {
            int k = d.nextMan();
            double m = d.distTo(k);
            n.title = k >= 0 ? CarDrive.instruction(d.mans.get(k)) : "Continuez vers " + destName;
            lk.chip = CarDrive.distLabel(m);
            n.text = lk.chip + " · " + arr;
        }
        double tot = Math.max(1, d.total());
        lk.progress = (int) Math.round(Math.max(0, Math.min(1, Math.max(0, d.along) / tot)) * 1000);
        lk.segLen = new int[] { 1000 };
        lk.segColor = new int[] { 0xFF1A5CFF };
        n.look = lk;
        return n;
    }

    // ---------------------------------------------------------------- tracé pour la carte

    private static void buildLines(JSONObject p) {
        lines.clear();
        destLat = destLon = Double.NaN;
        destName = "";
        JSONArray steps = p.optJSONArray("steps");
        double prevLat = Double.NaN, prevLon = Double.NaN;
        for (int k = 0; steps != null && k < steps.length(); k++) {
            JSONObject s = steps.optJSONObject(k);
            if (s == null) continue;
            String kind = s.optString("kind");
            double tl = s.optDouble("lat", Double.NaN), tn = s.optDouble("lon", Double.NaN);
            if ("drive".equals(kind)) {
                JSONArray g = s.optJSONArray("geom");
                if (g != null && g.length() >= 2) {
                    Line ln = new Line();
                    ln.lat = new double[g.length()];
                    ln.lon = new double[g.length()];
                    for (int j = 0; j < g.length(); j++) {
                        JSONArray q = g.optJSONArray(j);
                        if (q == null) continue;
                        ln.lat[j] = q.optDouble(0);
                        ln.lon[j] = q.optDouble(1);
                    }
                    ln.color = 0xFF1A5CFF;
                    lines.add(ln);
                    prevLat = ln.lat[g.length() - 1];
                    prevLon = ln.lon[g.length() - 1];
                }
            } else if ("ride".equals(kind)) {
                JSONArray pts = s.optJSONArray("pts");
                if (pts != null && pts.length() >= 2) {
                    Line ln = new Line();
                    ln.lat = new double[pts.length()];
                    ln.lon = new double[pts.length()];
                    for (int j = 0; j < pts.length(); j++) {
                        JSONObject q = pts.optJSONObject(j);
                        if (q == null) continue;
                        ln.lat[j] = q.optDouble("lat");
                        ln.lon[j] = q.optDouble("lon");
                    }
                    ln.color = BackgroundGuidancePlugin.color(s.optString("badgeColor", null), 0xFF5B6B80);
                    lines.add(ln);
                    prevLat = ln.lat[pts.length() - 1];
                    prevLon = ln.lon[pts.length() - 1];
                }
            } else if ("walk".equals(kind) && !Double.isNaN(tl) && !Double.isNaN(prevLat)) {
                Line ln = new Line();
                ln.lat = new double[] { prevLat, tl };
                ln.lon = new double[] { prevLon, tn };
                ln.color = 0xFF6B7280;
                ln.dashed = true;
                lines.add(ln);
            }
            if (!Double.isNaN(tl) && !Double.isNaN(tn) && !"ride".equals(kind) && !"drive".equals(kind)) {
                prevLat = tl;
                prevLon = tn;
            }
            if (!Double.isNaN(tl) && !Double.isNaN(tn)) {
                destLat = tl;
                destLon = tn;
                String nm = s.optString("name", "");
                if (!nm.isEmpty()) destName = nm;
            }
        }
    }
}
