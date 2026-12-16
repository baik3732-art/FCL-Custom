package com.tungsten.fcl.ui.account;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AlertDialog;
import com.tungsten.fcl.ai.ChatGPTProxyManager;
import com.tungsten.fcl.ai.ChatGPTProxyService;
import com.tungsten.fcl.activity.ChatGPTActivity;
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
    private LinearLayoutCompat chatGptEntry;
    private LinearLayoutCompat connectNode;
    private LinearLayoutCompat disconnectNode;
    private TextView nodeStatus;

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
        chatGptEntry = findViewById(R.id.chatgpt_entry);
        connectNode = findViewById(R.id.chatgpt_node_connect);
        disconnectNode = findViewById(R.id.chatgpt_node_disconnect);
        nodeStatus = findViewById(R.id.chatgpt_node_status);
        addOfflineAccount.setOnClickListener(this);
        addMicrosoftAccount.setOnClickListener(this);
        addLoginServer.setOnClickListener(this);
        chatGptEntry.setOnClickListener(this);
        connectNode.setOnClickListener(this);
        disconnectNode.setOnClickListener(this);
        refreshChatGPTNodeStatus();
        nodeStatus.setOnLongClickListener(v -> {
            String diagnostics = ChatGPTProxyService.readDiagnostics(getContext());
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboard != null) {
                clipboard.setPrimaryClip(ClipData.newPlainText("ChatGPT node diagnostics", diagnostics));
                Toast.makeText(getContext(), R.string.message_copy, Toast.LENGTH_SHORT).show();
            }
            return true;
        });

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
                refreshChatGPTNodeStatus();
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

    private void refreshChatGPTNodeStatus() {
        if (nodeStatus == null) return;
        boolean connected = ChatGPTProxyManager.isConnected(getContext());
        nodeStatus.setText(connected ? R.string.chatgpt_node_connected : R.string.chatgpt_node_disconnected);
        // Keep both controls available: connect also acts as reconnect, while
        // forced disconnect must remain usable even when persisted state is stale.
        connectNode.setVisibility(View.VISIBLE);
        disconnectNode.setVisibility(View.VISIBLE);
        connectNode.setEnabled(true);
        disconnectNode.setEnabled(true);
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
        if (view == chatGptEntry) {
            if (!ChatGPTProxyManager.isConnected(getContext())) {
                Toast.makeText(getContext(), R.string.chatgpt_node_required, Toast.LENGTH_LONG).show();
                return;
            }
            getContext().startActivity(new Intent(getContext(), ChatGPTActivity.class));
        }
        if (view == connectNode) {
            new AlertDialog.Builder(getContext())
                    .setTitle(R.string.chatgpt_node_warning_title)
                    .setMessage(R.string.chatgpt_node_warning_message)
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(android.R.string.ok, (dialog, which) -> {
                        nodeStatus.setText(R.string.chatgpt_node_connecting);
                        connectNode.setEnabled(false);
                        ChatGPTProxyManager.connect(getContext(), message -> {
                            connectNode.setEnabled(true);
                            refreshChatGPTNodeStatus();
                            Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show();
                        });
                    }).show();
        }
        if (view == disconnectNode) {
            ChatGPTProxyManager.stop(getContext());
            refreshChatGPTNodeStatus();
            Toast.makeText(getContext(), R.string.chatgpt_node_disconnected, Toast.LENGTH_SHORT).show();
        }
    }

}
