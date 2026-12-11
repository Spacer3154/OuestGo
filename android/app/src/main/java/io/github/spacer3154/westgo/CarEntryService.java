package io.github.spacer3154.westgo;

import android.content.pm.ApplicationInfo;
import androidx.annotation.NonNull;
import androidx.car.app.CarAppService;
import androidx.car.app.Session;
import androidx.car.app.validation.HostValidator;

/**
 * Point d'entrée Android Auto (déclaré dans le manifeste, catégorie navigation).
 *
 * WestGo n'est pas distribuée par le Play Store : Android Auto ne l'affiche qu'avec l'option
 * développeur « Sources inconnues » activée dans les réglages d'Android Auto.
 */
public final class CarEntryService extends CarAppService {

    @NonNull
    @Override
    public HostValidator createHostValidator() {
        // APK de test : tout hôte (émulateur DHU compris) ; APK publiée : seuls les hôtes connus (Android Auto, Google)
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) return HostValidator.ALLOW_ALL_HOSTS_VALIDATOR;
        return new HostValidator.Builder(getApplicationContext())
            .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
            .build();
    }

    @NonNull
    @Override
    public Session onCreateSession() {
        return new CarNavSession();
    }
}
