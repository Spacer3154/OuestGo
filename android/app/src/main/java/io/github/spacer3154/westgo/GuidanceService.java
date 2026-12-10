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
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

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
    private static final long MIN_TIME_MS = 2000;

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
    private long lastGpsAt = 0;

    private final LocationListener listener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location l) {
            // Le réseau (Wi-Fi, antennes) ne sert que quand le GPS se tait (tunnel, intérieur).
            boolean gps = LocationManager.GPS_PROVIDER.equals(l.getProvider());
            long now = System.currentTimeMillis();
            if (gps) lastGpsAt = now;
            else if (now - lastGpsAt < 15000) return;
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
    void setText(String t, String x) {
        if (t != null) title = t;
        if (x != null) text = x;
        if (!running) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification());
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
                if (lm.getAllProviders().contains(p)) lm.requestLocationUpdates(p, MIN_TIME_MS, 0, listener, Looper.getMainLooper());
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
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_guidance)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openPi)
            .addAction(0, "Arrêter", stopPi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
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
