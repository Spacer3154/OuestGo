package io.github.spacer3154.westgo;

import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Log;
import com.discord.socialsdk.DiscordSocialSdkInit;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.nio.charset.StandardCharsets;

/**
 * Statut Discord (Rich Presence) via le Discord Social SDK officiel.
 * Le SDK parle à l'application Discord installée sur le téléphone : aucun token ni connexion
 * au compte Discord n'est demandé. Sans l'application Discord, les appels sont sans effet.
 * Compilé seulement quand le SDK est présent (voir android/app/discord/LISEZMOI.md).
 */
@CapacitorPlugin(name = "DiscordPresence")
public class DiscordPresencePlugin extends Plugin {

    private static final String TAG = "WestGoDiscord";
    /** Application « WestGo » du portail développeur Discord (identifiant public). */
    private static final long APPLICATION_ID = 1580473918228275323L;
    private static final String IMAGE = "https://spacer3154.github.io/WestGo/icons/icon-512.png";
    private static final long CALLBACK_MS = 1000;

    static {
        // D'abord le SDK (son JNI_OnLoad doit s'exécuter), puis notre pont qui en dépend.
        System.loadLibrary("discord_partner_sdk");
        System.loadLibrary("westgo_discord");
    }

    private static native void nativeInit(long applicationId);
    private static native void nativeSet(byte[] name, byte[] details, byte[] state, byte[] image, byte[] imageText, long start, long end);
    private static native void nativeClear();
    private static native void nativeRunCallbacks();

    private HandlerThread thread;
    private Handler worker;
    private volatile boolean started = false;

    private final Runnable callbacks = new Runnable() {
        @Override
        public void run() {
            try {
                nativeRunCallbacks();
            } catch (Throwable t) {
                Log.w(TAG, "RunCallbacks", t);
            }
            worker.postDelayed(this, CALLBACK_MS);
        }
    };

    @Override
    public void load() {
        thread = new HandlerThread("WestGoDiscord");
        thread.start();
        worker = new Handler(thread.getLooper());
    }

    private boolean discordInstalled() {
        try {
            getContext().getPackageManager().getPackageInfo("com.discord", 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private static byte[] utf8(String s) {
        return s == null || s.isEmpty() ? null : s.getBytes(StandardCharsets.UTF_8);
    }

    @PluginMethod
    public void available(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("installed", discordInstalled());
        call.resolve(ret);
    }

    @PluginMethod
    public void set(PluginCall call) {
        final String details = call.getString("details", "");
        final String state = call.getString("state", "");
        final long start = call.getData().optLong("start", 0);
        final long end = call.getData().optLong("end", 0);
        final Runnable send = () -> worker.post(() -> {
            try {
                nativeSet(utf8("WestGo"), utf8(details), utf8(state), utf8(IMAGE), utf8("WestGo, transports du Grand Ouest"), start, end);
            } catch (Throwable t) {
                Log.w(TAG, "Statut Discord", t);
            }
        });
        if (started) {
            // Déjà démarré : rien à faire sur le fil principal (il doit rester libre pour l'interface).
            send.run();
            call.resolve();
            return;
        }
        getActivity().runOnUiThread(() -> {
            // setEngineActivity doit recevoir l'activité depuis le fil principal.
            if (ensureStartedOnMain()) send.run();
            call.resolve();
        });
    }

    /** Démarre le SDK au premier statut seulement (aucune connexion à Discord avant). Fil principal. */
    private boolean ensureStartedOnMain() {
        if (started) return true;
        if (!discordInstalled()) return false;
        try {
            DiscordSocialSdkInit.setEngineActivity(getActivity());
        } catch (Throwable t) {
            Log.e(TAG, "SDK Discord indisponible", t);
            return false;
        }
        started = true;
        worker.post(() -> {
            try {
                nativeInit(APPLICATION_ID);
            } catch (Throwable t) {
                Log.e(TAG, "Initialisation du SDK Discord impossible", t);
            }
        });
        worker.postDelayed(callbacks, CALLBACK_MS);
        return true;
    }

    @PluginMethod
    public void clear(PluginCall call) {
        if (started) {
            worker.post(() -> {
                try {
                    nativeClear();
                } catch (Throwable t) {
                    Log.w(TAG, "Effacement du statut", t);
                }
            });
        }
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (worker != null) {
            worker.removeCallbacksAndMessages(null);
            if (started) worker.post(DiscordPresencePlugin::nativeClear);
        }
        if (thread != null) thread.quitSafely();
    }
}
