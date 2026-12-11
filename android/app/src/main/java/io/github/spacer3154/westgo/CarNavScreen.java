package io.github.spacer3154.westgo;

import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.car.app.AppManager;
import androidx.car.app.CarContext;
import androidx.car.app.CarToast;
import androidx.car.app.Screen;
import androidx.car.app.model.Action;
import androidx.car.app.model.ActionStrip;
import androidx.car.app.model.Alert;
import androidx.car.app.model.CarColor;
import androidx.car.app.model.CarIcon;
import androidx.car.app.model.CarText;
import androidx.car.app.model.DateTimeWithZone;
import androidx.car.app.model.Distance;
import androidx.car.app.model.MessageTemplate;
import androidx.car.app.model.Template;
import androidx.car.app.navigation.NavigationManager;
import androidx.car.app.navigation.NavigationManagerCallback;
import androidx.car.app.navigation.model.Destination;
import androidx.car.app.navigation.model.MessageInfo;
import androidx.car.app.navigation.model.NavigationTemplate;
import androidx.car.app.navigation.model.RoutingInfo;
import androidx.car.app.navigation.model.Step;
import androidx.car.app.navigation.model.TravelEstimate;
import androidx.car.app.navigation.model.Trip;
import androidx.car.app.versioning.CarAppApiLevels;
import androidx.core.graphics.drawable.IconCompat;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.LifecycleOwner;
import java.util.HashSet;
import java.util.Set;
import java.util.TimeZone;

/**
 * Écran Android Auto de WestGo : carte (CarMap) et guidage du trajet lancé sur le téléphone.
 *
 * - En voiture (plan.mode = 'drive') : prochaine manœuvre avec sa flèche et sa distance, manœuvre
 *   suivante si elle est proche, heure d'arrivée, alertes à l'approche des zones de contrôle et des
 *   incidents de trafic, informations envoyées au tableau de bord (cluster) quand la voiture en a un.
 * - En transports : le contenu de la notification de guidage (prochain arrêt, descente…) avec la
 *   pastille de la ligne, et l'heure d'arrivée.
 * - Sans guidage : la carte suit la position.
 */
final class CarNavScreen extends Screen implements CarHub.Listener, DefaultLifecycleObserver {

    private static final String TAG = "WestGoCar";
    private static final long REFRESH_MS = 1000;

    private final CarMap map;
    private final NavigationManager nav;
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean navigating = false;
    private boolean refreshQueued = false;
    private long lastRefresh = 0;
    private final Set<String> shown = new HashSet<>();
    private LocationManager lm;

    private final LocationListener listener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location l) {
            // pendant un guidage, le service de guidage fournit déjà les positions
            if (GuidanceService.running) return;
            CarHub.onLocation(l);
        }

        @Override public void onProviderEnabled(@NonNull String provider) {}
        @Override public void onProviderDisabled(@NonNull String provider) {}
        @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
    };

    CarNavScreen(@NonNull CarContext cc) {
        super(cc);
        map = new CarMap(cc, cc.isDarkMode());
        cc.getCarService(AppManager.class).setSurfaceCallback(map);
        nav = cc.getCarService(NavigationManager.class);
        nav.setNavigationManagerCallback(new NavigationManagerCallback() {
            @Override
            public void onStopNavigation() {
                // la voiture demande l'arrêt (autre appli de navigation lancée, bouton du véhicule…)
                navigating = false;
                stopGuidance();
            }

            @Override
            public void onAutoDriveEnabled() {}
        });
        getLifecycle().addObserver(this);
    }

    void onDarkMode(boolean dark) {
        map.setDark(dark);
    }

    // ---------------------------------------------------------------- cycle de vie

    @Override
    public void onStart(@NonNull LifecycleOwner owner) {
        CarHub.addListener(this);
        startLocation();
        syncNavigation();
        map.requestDraw();
    }

    @Override
    public void onStop(@NonNull LifecycleOwner owner) {
        CarHub.removeListener(this);
        stopLocation();
    }

    @Override
    public void onDestroy(@NonNull LifecycleOwner owner) {
        CarHub.removeListener(this);
        stopLocation();
        if (navigating) {
            try {
                nav.navigationEnded();
            } catch (Exception ignored) {
            }
            navigating = false;
        }
        try {
            nav.clearNavigationManagerCallback();
        } catch (Exception ignored) {
        }
        map.close();
        main.removeCallbacksAndMessages(null);
    }

    @SuppressWarnings("MissingPermission")
    private void startLocation() {
        if (!GuidanceService.hasLocationPermission(getCarContext())) return;
        lm = (LocationManager) getCarContext().getSystemService(CarContext.LOCATION_SERVICE);
        if (lm == null) return;
        for (String p : new String[] { LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER }) {
            try {
                if (lm.getAllProviders().contains(p)) lm.requestLocationUpdates(p, LocationManager.GPS_PROVIDER.equals(p) ? 1000 : 5000, 0, listener, Looper.getMainLooper());
            } catch (SecurityException | IllegalArgumentException e) {
                Log.w(TAG, "Position " + p + " indisponible", e);
            }
        }
        try {
            Location last = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            if (last == null) last = lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
            if (last != null && CarHub.fix == null) CarHub.onLocation(last);
        } catch (SecurityException ignored) {
        }
    }

    private void stopLocation() {
        if (lm == null) return;
        try {
            lm.removeUpdates(listener);
        } catch (Exception ignored) {
        }
        lm = null;
    }

    // ---------------------------------------------------------------- données du téléphone

    @Override
    public void onCarData(boolean planChanged) {
        map.requestDraw();
        syncNavigation();
        alerts();
        if (planChanged) shown.removeIf((k) -> k.startsWith("man"));
        refresh(planChanged);
    }

    /** Rafraîchit le gabarit (au plus une fois par seconde, sauf changement de trajet). */
    private void refresh(boolean now) {
        long wait = now ? 0 : Math.max(0, REFRESH_MS - (System.currentTimeMillis() - lastRefresh));
        if (refreshQueued && !now) return;
        refreshQueued = true;
        main.postDelayed(() -> {
            refreshQueued = false;
            lastRefresh = System.currentTimeMillis();
            invalidate();
        }, wait);
    }

    private void syncNavigation() {
        boolean want = CarHub.active();
        try {
            if (want && !navigating) {
                nav.navigationStarted();
                navigating = true;
            } else if (!want && navigating) {
                nav.navigationEnded();
                navigating = false;
            }
        } catch (Exception e) {
            Log.w(TAG, "Navigation Android Auto", e);
        }
    }

    private void stopGuidance() {
        GuidanceService s = GuidanceService.instance;
        if (s != null) s.stopFromCar();
        CarHub.clear();
        syncNavigation();
        refresh(true);
    }

    /** Alertes à l'écran : zones de contrôle et incidents de trafic sur le trajet en voiture. */
    private void alerts() {
        CarDrive d = CarHub.drive;
        if (d == null || !d.located() || d.off > 150) return;
        Location f = CarHub.fix;
        double v = f != null && f.hasSpeed() ? f.getSpeed() : 0;
        CarDrive.Zone z = d.zoneAhead(Math.max(500, v * 25));
        if (z != null && shown.add("zone-" + z.id)) {
            String title = z.label + (z.speed > 0 ? " · " + z.speed + " km/h" : "");
            String sub = z.startM > d.along ? "Dans " + CarDrive.distLabel(z.startM - d.along) : "Vous entrez dans la zone";
            show(("zone-" + z.id).hashCode(), title, sub);
        }
        for (int k = 0; k < d.traffic.size(); k++) {
            CarDrive.Traffic t = d.traffic.get(k);
            if (t.severity < 2 || t.atM < 0) continue;
            double ahead = t.atM - d.along;
            if (ahead <= 0 || ahead > 2000) continue;
            String key = "traffic-" + k + "-" + Math.round(t.atM);
            if (shown.add(key)) show(key.hashCode(), t.label, "Dans " + CarDrive.distLabel(ahead));
        }
    }

    private void show(int id, String title, String sub) {
        CarContext cc = getCarContext();
        try {
            if (cc.getCarAppApiLevel() >= CarAppApiLevels.LEVEL_5) {
                Alert a = new Alert.Builder(id, CarText.create(title), 10000)
                    .setSubtitle(CarText.create(sub))
                    .setIcon(CarIcons.warning())
                    .build();
                cc.getCarService(AppManager.class).showAlert(a);
            } else {
                CarToast.makeText(cc, title + " · " + sub, CarToast.LENGTH_LONG).show();
            }
        } catch (Exception e) {
            Log.w(TAG, "Alerte Android Auto", e);
        }
    }

    // ---------------------------------------------------------------- gabarit

    @NonNull
    @Override
    public Template onGetTemplate() {
        NavigationTemplate.Builder b = new NavigationTemplate.Builder();
        b.setBackgroundColor(CarColor.createCustom(0xFF1A5CFF, 0xFF16324F));

        ActionStrip.Builder strip = new ActionStrip.Builder();
        if (CarHub.active()) {
            strip.addAction(new Action.Builder().setTitle("Arrêter").setOnClickListener(this::stopGuidance).build());
        } else {
            strip.addAction(new Action.Builder().setTitle("Aide").setOnClickListener(
                () -> getScreenManager().push(new HelpScreen(getCarContext()))).build());
        }
        b.setActionStrip(strip.build());

        if (getCarContext().getCarAppApiLevel() >= CarAppApiLevels.LEVEL_2) {
            ActionStrip.Builder ms = new ActionStrip.Builder();
            ms.addAction(Action.PAN);
            ms.addAction(icon(R.drawable.ic_car_zoom_in, () -> map.zoomBy(1)));
            ms.addAction(icon(R.drawable.ic_car_zoom_out, () -> map.zoomBy(-1)));
            if (!map.follow) ms.addAction(icon(R.drawable.ic_car_recenter, () -> {
                map.recenter();
                invalidate();
            }));
            b.setMapActionStrip(ms.build());
            b.setPanModeListener((pan) -> {
                if (!pan) invalidate();
            });
        }

        try {
            if (CarHub.active()) {
                if (CarHub.isDrive()) driveInfo(b);
                else transitInfo(b);
            } else {
                b.setNavigationInfo(new MessageInfo.Builder("WestGo")
                    .setText("Lancez un trajet dans WestGo sur le téléphone : le guidage s'affichera ici.")
                    .build());
            }
        } catch (Exception e) {
            Log.w(TAG, "Gabarit de navigation", e);
        }
        return b.build();
    }

    private Action icon(int res, Runnable r) {
        CarIcon ic = new CarIcon.Builder(IconCompat.createWithResource(getCarContext(), res)).build();
        return new Action.Builder().setIcon(ic).setOnClickListener(r::run).build();
    }

    private void driveInfo(NavigationTemplate.Builder b) {
        CarDrive d = CarHub.drive;
        String dest = CarHub.destName.isEmpty() ? "la destination" : CarHub.destName;
        if (!d.located()) {
            b.setNavigationInfo(new RoutingInfo.Builder().setLoading(true).build());
            return;
        }
        if (d.arrived()) {
            b.setNavigationInfo(new MessageInfo.Builder("Vous êtes arrivé").setText(dest).build());
            return;
        }
        long eta = System.currentTimeMillis() + d.remainingSec() * 1000;
        TravelEstimate est = estimate(d.remaining(), eta, d.remainingSec());
        int k = d.nextMan();
        if (k < 0) {
            b.setNavigationInfo(new MessageInfo.Builder("Continuez vers " + dest).build());
        } else {
            Step cur = step(d.mans.get(k));
            RoutingInfo.Builder r = new RoutingInfo.Builder().setCurrentStep(cur, distance(d.distTo(k)));
            if (k + 1 < d.mans.size() && d.distTo(k + 1) - d.distTo(k) < 400) r.setNextStep(step(d.mans.get(k + 1)));
            b.setNavigationInfo(r.build());
            if (navigating) {
                try {
                    TravelEstimate stepEst = estimate(d.distTo(k), System.currentTimeMillis() + Math.round(d.remainingSec() * d.distTo(k) / Math.max(1, d.remaining())) * 1000, 0);
                    nav.updateTrip(new Trip.Builder()
                        .addStep(cur, stepEst)
                        .addDestination(new Destination.Builder().setName(dest).build(), est)
                        .build());
                } catch (Exception e) {
                    Log.d(TAG, "Tableau de bord : " + e);
                }
            }
        }
        b.setDestinationTravelEstimate(est);
    }

    private void transitInfo(NavigationTemplate.Builder b) {
        String title = CarHub.title != null && !CarHub.title.isEmpty() ? CarHub.title : "Guidage WestGo";
        MessageInfo.Builder m = new MessageInfo.Builder(title);
        if (CarHub.text != null && !CarHub.text.isEmpty()) m.setText(CarHub.text);
        m.setImage(CarIcons.badge(CarHub.look));
        b.setNavigationInfo(m.build());
        if (CarHub.dayMs > 0 && CarHub.arrMin > 0) {
            long arr = CarHub.dayMs + Math.round(CarHub.arrMin * 60000);
            long left = Math.max(0, (arr - System.currentTimeMillis()) / 1000);
            Location f = CarHub.freshFix();
            double dist = f != null && !Double.isNaN(CarHub.destLat)
                ? GuidanceTracker.dist(f.getLatitude(), f.getLongitude(), CarHub.destLat, CarHub.destLon) : 0;
            b.setDestinationTravelEstimate(estimate(dist, arr, left));
        }
    }

    private static Step step(CarDrive.Man m) {
        Step.Builder s = new Step.Builder(CarDrive.instruction(m)).setManeuver(CarIcons.maneuver(m));
        if (m.name != null && !m.name.isEmpty()) s.setRoad(m.name);
        return s.build();
    }

    private static TravelEstimate estimate(double meters, long arrivalMs, long leftSec) {
        TravelEstimate.Builder t = new TravelEstimate.Builder(distance(meters), DateTimeWithZone.create(arrivalMs, TimeZone.getDefault()));
        t.setRemainingTimeSeconds(Math.max(0, leftSec));
        return t.build();
    }

    static Distance distance(double m) {
        if (m >= 10000) return Distance.create(Math.round(m / 1000.0), Distance.UNIT_KILOMETERS);
        if (m >= 1000) return Distance.create(Math.round(m / 100.0) / 10.0, Distance.UNIT_KILOMETERS_P1);
        long r = m >= 300 ? Math.round(m / 50) * 50 : Math.max(0, Math.round(m / 10) * 10);
        return Distance.create(r, Distance.UNIT_METERS);
    }

    /** Écran d'aide (sans guidage en cours). */
    static final class HelpScreen extends Screen {
        HelpScreen(@NonNull CarContext cc) {
            super(cc);
        }

        @NonNull
        @Override
        public Template onGetTemplate() {
            return new MessageTemplate.Builder(
                "Choisissez un itinéraire dans WestGo sur le téléphone (voiture ou transports) et lancez le guidage : "
                    + "les consignes, l'heure d'arrivée et les zones de contrôle s'affichent ici.")
                .setTitle("WestGo")
                .setHeaderAction(Action.BACK)
                .build();
        }
    }
}
