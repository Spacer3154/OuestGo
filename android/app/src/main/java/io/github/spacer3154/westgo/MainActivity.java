package io.github.spacer3154.westgo;

import android.app.PictureInPictureParams;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import android.util.Log;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(UpdaterPlugin.class);
        registerPlugin(BackgroundGuidancePlugin.class);
        registerPlugin(VigilancePlugin.class);
        registerDiscordPresence();
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        keepRendererAlive();
    }

    /**
     * Le moteur JavaScript de la WebView tourne dans un processus à part, qu'Android peut ralentir ou geler
     * quand l'app n'est plus visible : on lui demande de garder la priorité de l'app (qui a un service de
     * premier plan pendant le guidage). Le suivi natif (GuidanceTracker) prend le relais s'il gèle quand même.
     */
    private void keepRendererAlive() {
        try {
            WebView wv = getBridge() != null ? getBridge().getWebView() : null;
            if (wv != null) wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        } catch (Exception e) {
            Log.w("WestGo", "Priorité de la WebView", e);
        }
    }

    // ---------------------------------------------------------------- fenêtre flottante du guidage

    private boolean pipEnabled = false;

    private boolean pipSupported() {
        return getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }

    private PictureInPictureParams pipParams() {
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(new Rational(3, 4));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Android 12+ : la fenêtre s'ouvre d'elle-même en quittant l'app (geste Accueil), comme Maps.
            b.setAutoEnterEnabled(pipEnabled).setSeamlessResizeEnabled(false);
        }
        return b.build();
    }

    /** Guidage en cours : l'app passe en fenêtre flottante quand on la quitte. Renvoie false si non disponible. */
    boolean setPipEnabled(boolean on) {
        if (!pipSupported()) return false;
        pipEnabled = on;
        try {
            setPictureInPictureParams(pipParams());
        } catch (Exception e) {
            Log.w("WestGo", "Fenêtre flottante", e);
            return false;
        }
        return true;
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        // Android 8 à 11 : pas d'ouverture automatique, on la déclenche à la sortie de l'app.
        if (pipEnabled && Build.VERSION.SDK_INT < Build.VERSION_CODES.S && pipSupported()) {
            try {
                enterPictureInPictureMode(pipParams());
            } catch (Exception e) {
                Log.w("WestGo", "Fenêtre flottante", e);
            }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        BackgroundGuidancePlugin.onPipChanged(isInPictureInPictureMode);
    }

    /** Statut Discord : le plugin n'existe que dans les builds qui embarquent le SDK Discord. */
    @SuppressWarnings("unchecked")
    private void registerDiscordPresence() {
        try {
            registerPlugin((Class<? extends Plugin>) Class.forName("io.github.spacer3154.westgo.DiscordPresencePlugin"));
        } catch (ClassNotFoundException e) {
            // build sans SDK Discord
        } catch (Throwable t) {
            Log.w("WestGo", "Statut Discord indisponible", t);
        }
    }
}
