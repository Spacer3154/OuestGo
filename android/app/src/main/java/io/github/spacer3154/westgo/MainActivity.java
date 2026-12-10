package io.github.spacer3154.westgo;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import android.util.Log;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(UpdaterPlugin.class);
        registerPlugin(BackgroundGuidancePlugin.class);
        registerDiscordPresence();
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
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
