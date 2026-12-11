package io.github.spacer3154.westgo;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.Icon;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.util.ArrayList;
import java.util.List;

/**
 * Service de premier plan du guidage : garde le GPS actif quand l'app est en arrière-plan ou l'écran
 * éteint (notification « Guidage en cours » obligatoire sous Android), et transmet chaque position au
 * plugin BackgroundGuidance, qui la relaie au guidage JavaScript.
 */
public class GuidanceService extends Service {

    private static final String TAG = "WestGoGuidance";
    static final String CHANNEL = "guidance";
    static final int NOTIF_ID = 4242;
    static final String ACTION_START = "io.github.spacer3154.westgo.guidance.START";
    static final String ACTION_STOP = "io.github.spacer3154.westgo.guidance.STOP";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    // une position par seconde (GPS) pendant le guidage ; le réseau, moins précis, toutes les 3 s
    private static final long MIN_TIME_MS = 1000;
    private static final long NETWORK_MIN_TIME_MS = 3000;

    /** Reçoit les positions et la demande d'arrêt (le plugin). */
    interface Sink {
        void onLocation(Location l);
        void onStopRequested();
    }

    static volatile Sink sink;
    static volatile boolean running = false;
    /** Service en cours (fil principal seulement), pour mettre à jour la notification. */
    static GuidanceService instance;

    private LocationManager lm;
    private String title = "Guidage WestGo";
    private String text = "";

    /** Contenu riche de la notification, façon navigation (voir BackgroundGuidancePlugin.update). */
    static final class Look {
        String icon = "🧭";          // émoji de l'étape (marche, arrivée…) quand il n'y a pas de ligne
        String badge;                 // numéro de ligne (prioritaire sur l'émoji)
        int badgeColor = 0xFF5B6B80;
        int badgeText = Color.WHITE;
        String chip;                  // texte court (puce de la barre d'état, Android 16)
        int progress = -1;            // 0..1000 sur tout le trajet, -1 sans barre
        int[] segLen = new int[0];    // segments de la barre (une étape chacun)
        int[] segColor = new int[0];
    }
    private Look look = new Look();
    private long lastGpsAt = 0;

    private final LocationListener listener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location l) {
            // Le réseau (Wi-Fi, antennes) ne sert que quand le GPS se tait (tunnel, intérieur).
            boolean gps = LocationManager.GPS_PROVIDER.equals(l.getProvider());
            long now = System.currentTimeMillis();
            if (gps) lastGpsAt = now;
            else if (now - lastGpsAt < 15000) return;
            CarHub.onLocation(l); // écran Android Auto
            Sink s = sink;
            if (s != null) s.onLocation(l);
        }

        @Override public void onProviderEnabled(@NonNull String provider) {}
        @Override public void onProviderDisabled(@NonNull String provider) {}
        @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
    };

    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Guidage", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Guidage pas à pas en cours (position GPS en arrière-plan)");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            // Bouton « Arrêter » de la notification : le guidage JavaScript s'arrête et nous arrête.
            Sink s = sink;
            if (s != null) s.onStopRequested();
            shutdown();
            return START_NOT_STICKY;
        }
        if (intent != null) {
            if (intent.getStringExtra(EXTRA_TITLE) != null) title = intent.getStringExtra(EXTRA_TITLE);
            if (intent.getStringExtra(EXTRA_TEXT) != null) text = intent.getStringExtra(EXTRA_TEXT);
        }
        if (!hasLocationPermission(this)) {
            Log.w(TAG, "Pas de permission de localisation : guidage en arrière-plan impossible");
            shutdown();
            return START_NOT_STICKY;
        }
        try {
            ensureChannel(this);
            int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0;
            ServiceCompat.startForeground(this, NOTIF_ID, buildNotification(), type);
        } catch (Exception e) {
            Log.e(TAG, "Service de guidage refusé par Android", e);
            shutdown();
            return START_NOT_STICKY;
        }
        if (!running) startLocation();
        running = true;
        // Tué par le système : pas de redémarrage, le guidage JavaScript n'existe plus.
        return START_NOT_STICKY;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    /** Nouveau texte de la notification (fil principal). */
    void setText(String t, String x, Look l) {
        if (t != null) title = t;
        if (x != null) text = x;
        if (l != null) look = l;
        CarHub.setNotif(title, text, look); // écran Android Auto
        if (!running) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification());
    }

    /** Bouton « Arrêter » d'Android Auto : comme celui de la notification. */
    void stopFromCar() {
        Sink s = sink;
        if (s != null) s.onStopRequested();
        shutdown();
    }

    static boolean hasLocationPermission(Context ctx) {
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            || ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressWarnings("MissingPermission")
    private void startLocation() {
        lm = (LocationManager) getSystemService(LOCATION_SERVICE);
        if (lm == null) return;
        for (String p : new String[] { LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER }) {
            try {
                if (lm.getAllProviders().contains(p)) lm.requestLocationUpdates(p, LocationManager.GPS_PROVIDER.equals(p) ? MIN_TIME_MS : NETWORK_MIN_TIME_MS, 0, listener, Looper.getMainLooper());
            } catch (SecurityException | IllegalArgumentException e) {
                Log.w(TAG, "Fournisseur " + p + " indisponible", e);
            }
        }
        // Position connue récente : le guidage démarre sans attendre le premier point GPS.
        try {
            Location last = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            if (last != null && System.currentTimeMillis() - last.getTime() < 30000 && sink != null) sink.onLocation(last);
        } catch (SecurityException ignored) {
        }
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, GuidanceService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Look l = look;
        Notification.Builder b = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this))
            .setSmallIcon(R.drawable.ic_stat_guidance)
            .setLargeIcon(Icon.createWithBitmap(largeIcon(l)))
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openPi)
            .addAction(new Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat_guidance), "Quitter le guidage", stopPi).build())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_NAVIGATION)
            .setVisibility(Notification.VISIBILITY_PUBLIC);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        if (Build.VERSION.SDK_INT >= 36 && l.progress >= 0 && l.segLen.length > 0) {
            // Android 16 : barre segmentée façon Maps (une couleur par étape, curseur sur la position).
            List<Notification.ProgressStyle.Segment> segs = new ArrayList<>();
            for (int i = 0; i < l.segLen.length; i++) {
                segs.add(new Notification.ProgressStyle.Segment(Math.max(1, l.segLen[i])).setColor(l.segColor[i]));
            }
            Notification.ProgressStyle ps = new Notification.ProgressStyle()
                .setStyledByProgress(true)
                .setProgressSegments(segs)
                .setProgress(l.progress)
                .setProgressTrackerIcon(Icon.createWithResource(this, R.drawable.ic_guidance_tracker));
            b.setStyle(ps);
        } else {
            b.setStyle(new Notification.BigTextStyle().bigText(text));
            if (l.progress >= 0) b.setProgress(1000, l.progress, false);
        }
        promote(b, l.chip);
        return b.build();
    }

    /** Android 16 (QPR1+) : notification « en direct » épinglée en haut, avec une puce dans la barre d'état. */
    private static void promote(Notification.Builder b, String chip) {
        if (Build.VERSION.SDK_INT < 36) return;
        try {
            b.setRequestPromotedOngoing(true);
            if (chip != null && !chip.isEmpty()) b.setShortCriticalText(chip);
        } catch (Throwable ignored) {
            // version d'Android 16 sans les notifications « en direct »
        }
    }

    /** Grande icône : pastille de la ligne (couleur du réseau) ou émoji de l'étape. */
    private Bitmap largeIcon(Look l) {
        int size = Math.round(64 * getResources().getDisplayMetrics().density);
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        if (l.badge != null && !l.badge.isEmpty()) {
            p.setColor(l.badgeColor);
            float r = size * 0.22f;
            c.drawRoundRect(new RectF(0, size * 0.1f, size, size * 0.9f), r, r, p);
            p.setColor(l.badgeText);
            p.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
            p.setTextAlign(Paint.Align.CENTER);
            float ts = size * (l.badge.length() <= 2 ? 0.5f : l.badge.length() <= 3 ? 0.4f : 0.3f);
            p.setTextSize(ts);
            Paint.FontMetrics fm = p.getFontMetrics();
            c.drawText(l.badge, size / 2f, size / 2f - (fm.ascent + fm.descent) / 2f, p);
        } else {
            p.setTextAlign(Paint.Align.CENTER);
            p.setTextSize(size * 0.72f);
            Paint.FontMetrics fm = p.getFontMetrics();
            c.drawText(l.icon == null || l.icon.isEmpty() ? "🧭" : l.icon, size / 2f, size / 2f - (fm.ascent + fm.descent) / 2f, p);
        }
        return bmp;
    }

    private void shutdown() {
        running = false;
        if (lm != null) {
            try {
                lm.removeUpdates(listener);
            } catch (Exception ignored) {
            }
            lm = null;
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // App retirée des applications récentes : le guidage s'arrête avec elle.
        shutdown();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        CarHub.clear();
        if (instance == this) instance = null;
        if (lm != null) {
            try {
                lm.removeUpdates(listener);
            } catch (Exception ignored) {
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
