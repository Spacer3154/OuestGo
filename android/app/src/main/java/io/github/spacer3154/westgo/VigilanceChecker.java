package io.github.spacer3154.westgo;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Vigilance météo : lit le relais Météo-France (vigilance.json sur la branche realtime), retrouve le
 * niveau du jour pour le département de l'utilisateur et notifie à chaque hausse (jaune, orange, rouge).
 * Partagé par le plugin (app ouverte) et VigilanceWorker (arrière-plan, app fermée).
 */
final class VigilanceChecker {

    static final String PREFS = "westgo-vigilance";
    static final String CHANNEL = "vigilance";
    private static final String TAG = "WestGoVigilance";
    private static final int NOTIFICATION_ID = 4200;
    private static final String REVERSE = "https://data.geopf.fr/geocodage/reverse";

    static final String[] COLORS = { "", "verte", "jaune", "orange", "rouge" };
    static final String[] MESSAGES = {
        "",
        "Pas de vigilance particulière.",
        "Faites attention.",
        "On vous invite à limiter vos déplacements et à faire preuve de la plus grande vigilance.",
        "Ne paniquez pas, limitez vos déplacements au strict minimum et ne sortez que quand c'est réellement nécessaire.",
    };
    private static final int[] TINTS = { 0, 0xFF2E9E44, 0xFFF2C400, 0xFFFF8C00, 0xFFD32F2F };

    private VigilanceChecker() {}

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Vérifie et notifie si besoin. useLocation : tenter la dernière position connue du téléphone. Renvoie le niveau, ou 0. */
    static synchronized int run(Context ctx, boolean useLocation) {
        SharedPreferences p = prefs(ctx);
        if (!p.getBoolean("enabled", true)) return 0;
        String url = p.getString("url", null);
        if (url == null) return 0;
        if (useLocation) updateDeptFromLocation(ctx, p);
        String dept = p.getString("dept", "");
        if (dept.isEmpty()) return 0;
        try {
            JSONObject data = new JSONObject(get(url + "?t=" + (System.currentTimeMillis() / 300000L)));
            if (System.currentTimeMillis() / 1000L - data.optLong("generated_at", 0) > 36 * 3600) return 0;
            JSONObject dom = data.getJSONObject("domains").optJSONObject(dept);
            JSONObject today = dom == null ? null : dom.optJSONObject("today");
            if (today == null) return 0;
            int level = Math.max(1, Math.min(4, today.optInt("level", 1)));
            int last = p.getInt("lastLevel", 1);
            p.edit().putInt("lastLevel", level).putString("lastDept", dept).apply();
            if (level >= 2 && level > last) notify(ctx, level, dom.optString("name", dept), today.optJSONArray("phenomena"));
            return level;
        } catch (Exception e) {
            Log.w(TAG, "Vigilance indisponible", e);
            return 0;
        }
    }

    /** Département de la dernière position connue du téléphone (si autorisée), retrouvé auprès de l'IGN. */
    private static void updateDeptFromLocation(Context ctx, SharedPreferences p) {
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return;
        try {
            LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return;
            Location best = null;
            for (String prov : lm.getProviders(true)) {
                Location l = lm.getLastKnownLocation(prov);
                if (l != null && (best == null || l.getTime() > best.getTime())) best = l;
            }
            if (best == null || best.getTime() <= p.getLong("locAt", 0)) return;
            float[] d = new float[1];
            Location.distanceBetween(p.getFloat("locLat", 0), p.getFloat("locLon", 0), best.getLatitude(), best.getLongitude(), d);
            if (p.contains("locLat") && d[0] < 1500) return;
            String q = String.format(Locale.ROOT, "%s?lat=%.5f&lon=%.5f&index=address&limit=1", REVERSE, best.getLatitude(), best.getLongitude());
            JSONArray feats = new JSONObject(get(q)).optJSONArray("features");
            String code = feats != null && feats.length() > 0 ? feats.getJSONObject(0).getJSONObject("properties").optString("citycode", "") : "";
            String dept = code.isEmpty() ? "" : code.startsWith("97") ? code.substring(0, 3) : code.substring(0, 2);
            p.edit().putString("dept", dept).putLong("locAt", best.getTime())
                .putFloat("locLat", (float) best.getLatitude()).putFloat("locLon", (float) best.getLongitude()).apply();
        } catch (SecurityException e) {
            // position en arrière-plan non autorisée : on garde le dernier département vu par l'app
        } catch (Exception e) {
            Log.w(TAG, "Département introuvable", e);
        }
    }

    private static void notify(Context ctx, int level, String name, JSONArray phenomena) {
        if (Build.VERSION.SDK_INT >= 33
            && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        ensureChannel(ctx);
        StringBuilder what = new StringBuilder();
        if (phenomena != null) {
            for (int i = 0; i < phenomena.length(); i++) {
                String n = phenomena.optJSONObject(i) == null ? "" : phenomena.optJSONObject(i).optString("name", "");
                if (n.isEmpty()) continue;
                if (what.length() > 0) what.append(", ");
                what.append(n);
            }
        }
        String title = "Vigilance " + COLORS[level] + " — " + name;
        String text = MESSAGES[level] + (what.length() > 0 ? " (" + what + ")" : "");
        Intent open = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, NOTIFICATION_ID, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vigilance)
            .setColor(TINTS[level])
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(level >= 3 ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(pi)
            .setAutoCancel(true);
        try {
            NotificationManagerCompat.from(ctx).notify(NOTIFICATION_ID, b.build());
        } catch (SecurityException e) {
            Log.w(TAG, "Notification refusée", e);
        }
    }

    private static void ensureChannel(Context ctx) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Vigilance météo", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Hausse de la vigilance Météo-France (jaune, orange, rouge) là où vous êtes");
        ch.enableLights(true);
        ch.setLightColor(Color.YELLOW);
        nm.createNotificationChannel(ch);
    }

    private static String get(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(20000);
        c.setRequestProperty("User-Agent", "WestGo-Android");
        try {
            if (c.getResponseCode() != 200) throw new Exception("HTTP " + c.getResponseCode());
            try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                return out.toString(StandardCharsets.UTF_8.name());
            }
        } finally {
            c.disconnect();
        }
    }
}
