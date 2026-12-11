package io.github.spacer3154.westgo;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.location.Location;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.speech.tts.TextToSpeech;
import android.util.Log;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Guidage en arrière-plan : démarre / arrête le service GuidanceService, relaie ses positions au
 * JavaScript (événement « location ») et joue les alertes natives (vibration, bip, voix Android), qui
 * fonctionnent aussi app en arrière-plan ou écran éteint.
 */
@CapacitorPlugin(
    name = "BackgroundGuidance",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
    }
)
public class BackgroundGuidancePlugin extends Plugin implements GuidanceService.Sink {

    private static final String TAG = "WestGoGuidance";

    private final Handler main = new Handler(Looper.getMainLooper());
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private String pendingSpeech;
    private ToneGenerator tone;

    /** Suivi natif : prend le relais de la notification quand le JavaScript de la WebView est gelé. */
    private final GuidanceTracker tracker = new GuidanceTracker(new GuidanceTracker.Out() {
        @Override
        public void alert(String text, boolean strong, boolean speak) {
            vibrate(strong);
            if (strong) beep(3);
            if (speak && text != null && !text.isEmpty()) BackgroundGuidancePlugin.this.speak(text, strong ? 1400 : 0);
        }

        @Override
        public void state(JSONObject st) {
            notifyListeners("state", jso(st), true);
        }
    });
    private static final long TICK_MS = 5000;
    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            main.removeCallbacks(this);
            if (!GuidanceService.running && GuidanceService.instance == null) return;
            driveNative();
            main.postDelayed(this, TICK_MS);
        }
    };

    // ---------------------------------------------------------------- service

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "locationResult");
            return;
        }
        askNotificationsThenStart(call);
    }

    @PermissionCallback
    private void locationResult(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("reason", "denied");
            call.resolve(ret);
            return;
        }
        askNotificationsThenStart(call);
    }

    /** Android 13+ : la notification du guidage demande l'autorisation (le guidage marche sans). */
    private void askNotificationsThenStart(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED
            && !call.getData().optBoolean("notificationsAsked", false)) {
            call.getData().put("notificationsAsked", true);
            requestPermissionForAlias("notifications", call, "notificationsResult");
            return;
        }
        startService(call);
    }

    @PermissionCallback
    private void notificationsResult(PluginCall call) {
        startService(call);
    }

    private void startService(PluginCall call) {
        JSObject ret = new JSObject();
        Context ctx = getContext();
        GuidanceService.sink = this;
        try {
            Intent i = new Intent(ctx, GuidanceService.class)
                .setAction(GuidanceService.ACTION_START)
                .putExtra(GuidanceService.EXTRA_TITLE, call.getString("title", "Guidage WestGo"))
                .putExtra(GuidanceService.EXTRA_TEXT, call.getString("text", ""));
            ContextCompat.startForegroundService(ctx, i);
            ret.put("started", true);
        } catch (Exception e) {
            Log.e(TAG, "Démarrage du service de guidage impossible", e);
            ret.put("started", false);
            ret.put("reason", "unavailable");
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void update(PluginCall call) {
        final String title = call.getString("title");
        final String text = call.getString("text");
        final GuidanceService.Look look = new GuidanceService.Look();
        final JSONObject sync = call.getData().optJSONObject("sync");
        try {
            JSObject d = call.getData();
            if (d.has("icon")) look.icon = d.getString("icon");
            if (d.has("badge")) look.badge = d.getString("badge");
            look.badgeColor = color(d.optString("badgeColor", null), look.badgeColor);
            look.badgeText = color(d.optString("badgeText", null), look.badgeText);
            if (d.has("chip")) look.chip = d.getString("chip");
            if (d.has("progress")) look.progress = (int) Math.round(Math.max(0, Math.min(1, d.getDouble("progress"))) * 1000);
            JSONArray segs = d.optJSONArray("segments");
            if (segs != null) {
                look.segLen = new int[segs.length()];
                look.segColor = new int[segs.length()];
                for (int i = 0; i < segs.length(); i++) {
                    JSONObject o = segs.getJSONObject(i);
                    look.segLen[i] = (int) Math.round(o.optDouble("len", 0) * 1000);
                    look.segColor[i] = color(o.optString("color", null), 0xFF1A5CFF);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Notification de guidage", e);
        }
        main.post(() -> {
            // JavaScript réveillé mais en retard sur le suivi natif : il reçoit l'état natif, sa notification est ignorée
            if (sync != null && !tracker.sync(sync)) {
                notifyListeners("state", jso(tracker.stateJson()), true);
                return;
            }
            CarHub.jsAlive(sync);
            GuidanceService s = GuidanceService.instance;
            if (s != null) s.setText(title, text, look);
        });
        call.resolve();
    }

    /** Plan du trajet pour le suivi natif (étapes, arrêts, horaires, barre de progression). */
    @PluginMethod
    public void setPlan(PluginCall call) {
        final JSONObject plan = call.getData();
        main.post(() -> {
            // Trajet en voiture (carguide.js) : suivi natif par CarHub (Android Auto, notification, voix),
            // le suivi des transports (GuidanceTracker) ne connaît pas l'étape « drive ».
            if ("drive".equals(plan.optString("mode"))) tracker.clear();
            else tracker.setPlan(plan);
            CarHub.setPlan(plan);
            main.removeCallbacks(ticker);
            main.postDelayed(ticker, TICK_MS);
        });
        call.resolve();
    }

    /** Suivi natif quand le JavaScript se tait : étapes, alertes et notification (fil principal). */
    private void driveNative() {
        GuidanceTracker.Notif car = CarHub.driveNotif();
        if (car != null) {
            GuidanceService s = GuidanceService.instance;
            if (s != null) s.setText(car.title, car.text, car.look);
            return;
        }
        if (!tracker.driving()) return;
        tracker.advance();
        GuidanceTracker.Notif n = tracker.render();
        GuidanceService s = GuidanceService.instance;
        if (s != null) s.setText(n.title, n.text, n.look);
    }

    private static JSObject jso(JSONObject o) {
        try {
            return JSObject.fromJSONObject(o);
        } catch (Exception e) {
            return new JSObject();
        }
    }

    static int color(String hex, int def) {
        if (hex == null || hex.isEmpty()) return def;
        try {
            return Color.parseColor(hex.startsWith("#") ? hex : "#" + hex);
        } catch (IllegalArgumentException e) {
            return def;
        }
    }

    // ---------------------------------------------------------------- fenêtre flottante (Picture-in-Picture)

    private static BackgroundGuidancePlugin current;

    @Override
    public void load() {
        current = this;
        // annonces du guidage voiture quand le JavaScript est gelé (CarHub)
        CarHub.voice = (text, strong) -> {
            vibrate(strong);
            if (strong) beep(2);
            speak(text, strong ? 900 : 0);
        };
    }

    /** Active / coupe le passage en fenêtre flottante quand on quitte l'app pendant le guidage. */
    @PluginMethod
    public void setPip(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        getActivity().runOnUiThread(() -> {
            JSObject ret = new JSObject();
            ret.put("supported", getActivity() instanceof MainActivity && ((MainActivity) getActivity()).setPipEnabled(on));
            call.resolve(ret);
        });
    }

    /** Appelé par MainActivity à l'entrée / la sortie de la fenêtre flottante. */
    static void onPipChanged(boolean active) {
        BackgroundGuidancePlugin p = current;
        if (p == null) return;
        JSObject o = new JSObject();
        o.put("active", active);
        p.notifyListeners("pip", o, true);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopService();
        call.resolve();
    }

    private void stopService() {
        main.removeCallbacks(ticker);
        main.post(() -> {
            tracker.clear();
            CarHub.clear();
        });
        if (GuidanceService.sink == this) GuidanceService.sink = null;
        Context ctx = getContext();
        ctx.stopService(new Intent(ctx, GuidanceService.class));
    }

    @Override
    public void onLocation(Location l) {
        JSObject f = new JSObject();
        f.put("lat", l.getLatitude());
        f.put("lon", l.getLongitude());
        f.put("accuracy", l.hasAccuracy() ? l.getAccuracy() : 50);
        if (l.hasBearing() && l.hasSpeed() && l.getSpeed() > 0.5f) f.put("heading", l.getBearing());
        f.put("at", l.getTime());
        notifyListeners("location", f);
        // appelé sur le fil principal (écouteur du service)
        tracker.onLocation(l);
        driveNative();
    }

    @Override
    public void onStopRequested() {
        notifyListeners("stopRequested", new JSObject(), true);
    }

    // ---------------------------------------------------------------- alertes

    @PluginMethod
    public void alert(PluginCall call) {
        final String text = call.getString("text", "");
        final boolean strong = Boolean.TRUE.equals(call.getBoolean("strong", false));
        final boolean speak = Boolean.TRUE.equals(call.getBoolean("speak", false));
        final boolean vibrate = Boolean.TRUE.equals(call.getBoolean("vibrate", true));
        final String key = call.getString("key");
        main.post(() -> {
            // alerte déjà donnée par le suivi natif (ou par le JavaScript avant son gel)
            if (key != null && !(CarHub.isDrive() ? CarHub.once(key) : tracker.alerted.add(key))) return;
            if (vibrate) vibrate(strong);
            if (strong) beep(3);
            if (speak && text != null && !text.isEmpty()) speak(text, strong ? 1400 : 0);
        });
        call.resolve();
    }

    @PluginMethod
    public void silence(PluginCall call) {
        main.post(() -> {
            pendingSpeech = null;
            if (tts != null) tts.stop();
        });
        call.resolve();
    }

    private void vibrate(boolean strong) {
        try {
            Vibrator v;
            if (Build.VERSION.SDK_INT >= 31) {
                VibratorManager vm = (VibratorManager) getContext().getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                v = vm != null ? vm.getDefaultVibrator() : null;
            } else {
                v = (Vibrator) getContext().getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (v == null || !v.hasVibrator()) return;
            long[] pattern = strong ? new long[] { 0, 400, 150, 400, 150, 400 } : new long[] { 0, 200 };
            AudioAttributes aa = new AudioAttributes.Builder()
                .setUsage(strong ? AudioAttributes.USAGE_ALARM : AudioAttributes.USAGE_NOTIFICATION_EVENT)
                .build();
            v.vibrate(VibrationEffect.createWaveform(pattern, -1), aa);
        } catch (Exception e) {
            Log.w(TAG, "Vibration", e);
        }
    }

    private void beep(int times) {
        try {
            if (tone == null) tone = new ToneGenerator(AudioManager.STREAM_NOTIFICATION, 90);
            for (int i = 0; i < times; i++) {
                main.postDelayed(() -> {
                    if (tone != null) tone.startTone(ToneGenerator.TONE_PROP_BEEP, 200);
                }, i * 280L);
            }
        } catch (Exception e) {
            Log.w(TAG, "Bip", e);
        }
    }

    private void speak(String text, long delayMs) {
        if (tts == null) {
            pendingSpeech = text;
            tts = new TextToSpeech(getContext().getApplicationContext(), (status) -> main.post(() -> {
                if (status != TextToSpeech.SUCCESS || tts == null) {
                    Log.w(TAG, "Synthèse vocale indisponible");
                    return;
                }
                tts.setLanguage(Locale.FRANCE);
                tts.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
                ttsReady = true;
                if (pendingSpeech != null) {
                    tts.speak(pendingSpeech, TextToSpeech.QUEUE_FLUSH, null, "westgo");
                    pendingSpeech = null;
                }
            }));
            return;
        }
        if (!ttsReady) {
            pendingSpeech = text;
            return;
        }
        // Après les bips d'une alerte forte, pour que la voix ne les couvre pas.
        main.postDelayed(() -> {
            if (tts != null) tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "westgo");
        }, delayMs);
    }

    @Override
    protected void handleOnDestroy() {
        if (current == this) current = null;
        CarHub.voice = null;
        stopService();
        main.removeCallbacksAndMessages(null);
        if (tts != null) {
            tts.shutdown();
            tts = null;
        }
        if (tone != null) {
            tone.release();
            tone = null;
        }
    }
}
