package com.tungsten.fcl.activity;

import android.os.Build;
import android.os.PowerManager;

import androidx.annotation.RequiresApi;

/**
 * Keeps the Android 10+ thermal listener type out of JVMActivity's field signatures.
 * This class is only instantiated after the API-level guard in JVMActivity.
 */
@RequiresApi(api = Build.VERSION_CODES.Q)
final class ThermalStatusListenerCompat implements PowerManager.OnThermalStatusChangedListener {

    interface Callback {
        void onThermalStatusChanged(int status);
    }

    private final Callback callback;

    ThermalStatusListenerCompat(Callback callback) {
        this.callback = callback;
    }

    @Override
    public void onThermalStatusChanged(int status) {
        callback.onThermalStatusChanged(status);
    }
}
