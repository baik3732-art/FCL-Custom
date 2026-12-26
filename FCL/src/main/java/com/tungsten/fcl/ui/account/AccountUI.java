package com.tungsten.fcl.ui.account;

import android.app.Activity;
import android.content.Context;
import android.view.View;
import android.widget.ListView;

import androidx.annotation.NonNull;
import androidx.appcompat.widget.LinearLayoutCompat;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.mio.skin.AnimationDialog;
import com.mio.skin.SkinRenderer;
import com.mio.skin.SkinTextureLoader;
import com.mio.skin.SkinViewer;
import com.tungsten.fcl.R;
import com.tungsten.fcl.setting.Accounts;
import com.tungsten.fclcore.auth.Account;
import com.tungsten.fclcore.fakefx.beans.InvalidationListener;
import com.tungsten.fclcore.task.Task;
import com.tungsten.fcllibrary.component.theme.ThemeEngine;
import com.tungsten.fcllibrary.component.ui.FCLCommonUI;

import java.util.ArrayList;
import java.util.stream.Collectors;

import static com.mio.skin.SkinAnimationsKt.restoreSkinSettings;
import static com.mio.skin.SkinAnimationsKt.saveSkinSettings;

public class AccountUI extends FCLCommonUI implements View.OnClickListener {

    private LinearLayoutCompat addOfflineAccount;
    private LinearLayoutCompat addMicrosoftAccount;
    private LinearLayoutCompat addLoginServer;
    private LinearLayoutCompat apiSettings;

    private RecyclerView recyclerView;
    private AccountListAdapter accountListAdapter;
    private SkinViewer skinViewer;
    private SkinRenderer skinRenderer;
    private SkinTextureLoader skinLoader;

    private final InvalidationListener accountListener = observable -> {
        if (skinLoader != null) skinLoader.load(Accounts.getSelectedAccount(), false);
    };

    public AccountUI(Context context, int id) {
        super(context, id);
    }

    @Override
    public void onCreate() {
        super.onCreate();

        addOfflineAccount = findViewById(R.id.offline);
        addMicrosoftAccount = findViewById(R.id.microsoft);
        addLoginServer = findViewById(R.id.add_login_server);
        apiSettings = findViewById(R.id.api_settings);
        addOfflineAccount.setOnClickListener(this);
        addMicrosoftAccount.setOnClickListener(this);
        addLoginServer.setOnClickListener(this);
        apiSettings.setOnClickListener(this);

        recyclerView = findViewById(R.id.recycler_view);
        recyclerView.setLayoutManager(new LinearLayoutManager(getContext()));

        ListView serverListView = findViewById(R.id.server_list);
        serverListView.setAdapter(new ServerListAdapter(getContext()));

        skinViewer = findViewById(R.id.account_skin_viewer);
        skinRenderer = new SkinRenderer(getContext());
        skinViewer.setRenderer(skinRenderer, 5f);
        skinLoader = new SkinTextureLoader(skinRenderer);
        skinLoader.load(Accounts.getSelectedAccount(), false);
        restoreSkinSettings(getContext(), skinRenderer);
        skinViewer.setOnTwoFingerTap(() -> {
            Context context = getContext();
            if (context instanceof Activity && !((Activity) context).isDestroyed() && !((Activity) context).isFinishing()) {
                new AnimationDialog(context, skinRenderer.getAnimation(), skinRenderer.getOverlayEnabled(), animation -> {
                    skinRenderer.playAnimation(animation);
                    saveSkinSettings(context, skinRenderer);
                }, enabled -> {
                    skinRenderer.setOverlayEnabled(enabled);
                    saveSkinSettings(context, skinRenderer);
                }).show();
            }
        });

        getContentView().addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override
            public void onViewAttachedToWindow(@NonNull View view) {
                Accounts.selectedAccountProperty().addListener(accountListener);
                // 强制重新读取当前账号皮肤：页面离开期间账号皮肤可能已更新。
                skinLoader.load(Accounts.getSelectedAccount(), true);
                // 账号页是专门的皮肤查看位置，不受首页皮肤模型隐藏设置影响。
                skinViewer.setVisibility(View.VISIBLE);
                skinViewer.onResume();
            }

            @Override
            public void onViewDetachedFromWindow(@NonNull View view) {
                Accounts.selectedAccountProperty().removeListener(accountListener);
                if (skinLoader != null) skinLoader.release();
                if (skinViewer != null) {
                    skinViewer.onPause();
                    skinViewer.setVisibility(View.GONE);
                }
            }
        });

        loadAccounts();
    }

    public void loadAccounts() {
        ArrayList<AccountListItem> accountList = Accounts.getAccounts().stream()
                .map(account -> new AccountListItem(getContext(), account))
                .collect(Collectors.toCollection(ArrayList::new));
        if (accountListAdapter == null) {
            accountListAdapter = new AccountListAdapter(getContext(), accountList);
            recyclerView.setAdapter(accountListAdapter);
        } else {
            accountListAdapter.refresh(accountList);
        }
    }

    @Override
    public void onClick(View view) {
        if (view == addOfflineAccount) {
            CreateAccountDialog dialog = new CreateAccountDialog(getContext(), Accounts.FACTORY_OFFLINE);
            dialog.show();
        }
        if (view == addMicrosoftAccount) {
            CreateAccountDialog dialog = new CreateAccountDialog(getContext(), Accounts.FACTORY_MICROSOFT);
            dialog.show();
        }
        if (view == addLoginServer) {
            AddAuthlibInjectorServerDialog dialog = new AddAuthlibInjectorServerDialog(getContext());
            dialog.show();
        }
        if (view == apiSettings) {
            ApiSettingsDialog.show(getContext());
        }
    }

}
