package io.github.spacer3154.westgo;

import android.content.Intent;
import android.content.res.Configuration;
import androidx.annotation.NonNull;
import androidx.car.app.Screen;
import androidx.car.app.Session;

/** Session Android Auto : un seul écran, la carte avec le guidage (CarNavScreen). */
final class CarNavSession extends Session {

    private CarNavScreen screen;

    @NonNull
    @Override
    public Screen onCreateScreen(@NonNull Intent intent) {
        screen = new CarNavScreen(getCarContext());
        return screen;
    }

    @Override
    public void onCarConfigurationChanged(@NonNull Configuration config) {
        if (screen != null) screen.onDarkMode(getCarContext().isDarkMode());
    }
}
