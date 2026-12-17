package com.tungsten.fcl.fragment;

import android.os.Bundle;
import android.text.util.Linkify;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ScrollView;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.graphics.ColorUtils;
import androidx.core.text.method.LinkMovementMethodCompat;

import com.tungsten.fcl.R;
import com.tungsten.fcl.activity.SplashActivity;
import com.tungsten.fcl.util.LegalAgreement;
import com.tungsten.fcllibrary.component.FCLFragment;
import com.tungsten.fcllibrary.component.theme.ThemeData;
import com.tungsten.fcllibrary.component.theme.ThemeEngine;
import com.tungsten.fcllibrary.component.view.FCLButton;
import com.tungsten.fcllibrary.component.view.FCLTextView;

/**
 * Consent gate for first launch or an agreement-entry version change.
 * The only document link on this page points to the public project repository.
 */
public class EulaFragment extends FCLFragment implements View.OnClickListener {

    private static final String REPOSITORY_URL = "https://github.com/baik3732-art/FCL-Custom";

    private ScrollView scrollView;
    private FCLTextView content;
    private FCLButton agree;
    private FCLButton disagree;

    @Nullable
    @Override
    public View onCreateView(@NonNull LayoutInflater inflater, @Nullable ViewGroup container, @Nullable Bundle savedInstanceState) {
        View view = inflater.inflate(R.layout.fragment_eula, container, false);

        scrollView = findViewById(view, R.id.eula_parent);
        content = findViewById(view, R.id.eula);
        agree = findViewById(view, R.id.next);
        disagree = findViewById(view, R.id.disagree);

        agree.setOnClickListener(this);
        disagree.setOnClickListener(this);

        // Show one repository link only; the previous in-app document tabs and summary are removed.
        content.setText(REPOSITORY_URL);
        Linkify.addLinks(content, Linkify.WEB_URLS);
        content.setMovementMethod(LinkMovementMethodCompat.getInstance());

        ThemeData theme = ThemeEngine.getInstance().getTheme();
        boolean lightBackground = ColorUtils.calculateLuminance(theme.getColor()) >= 0.5;
        content.setLinkTextColor(lightBackground ? theme.getOpaqueDkColor() : theme.getOpaqueLtColor());
        scrollView.scrollTo(0, 0);
        return view;
    }

    @Override
    public void onClick(View view) {
        if (!(getActivity() instanceof SplashActivity))
            return;
        SplashActivity activity = (SplashActivity) getActivity();
        if (view == agree) {
            LegalAgreement.accept(activity);
            activity.onLegalAgreementAccepted();
        } else if (view == disagree) {
            activity.finish();
        }
    }
}
