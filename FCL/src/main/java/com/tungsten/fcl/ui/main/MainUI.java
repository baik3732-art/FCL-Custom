package com.tungsten.fcl.ui.main;

import android.content.Context;
import android.view.View;

import com.mio.skin.SkinViewer;
import com.tungsten.fcl.R;
import com.tungsten.fclcore.auth.Account;
import com.tungsten.fcllibrary.component.ui.FCLCommonUI;

// The 3D player preview now lives on the account page so it no longer obscures the home background.
public class MainUI extends FCLCommonUI {

    /** Kept for existing guide/position hooks; hidden on the home page. */
    public SkinViewer skinViewer;

    public MainUI(Context context, int id) {
        super(context, id);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        skinViewer = findViewById(R.id.skin_viewer);
        if (skinViewer != null) {
            skinViewer.onPause();
            skinViewer.setVisibility(View.GONE);
        }
    }

    /** Account skin updates are now observed directly by AccountUI. Kept for API compatibility. */
    public void refreshSkin(Account account) {
        // Intentionally empty: the account page owns the active skin preview.
    }

}
