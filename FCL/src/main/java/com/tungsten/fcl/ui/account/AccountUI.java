package com.tungsten.fcl.ui.account;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.VpnService;
import android.view.View;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AlertDialog;
import com.tungsten.fcl.ai.ChatGPTProxyManager;
import com.tungsten.fcl.ai.ChatGPTProxyService;
import com.tungsten.fcl.activity.ChatGPTActivity;
import com.tungsten.fcl.terracotta.Terracotta;
import com.tungsten.fcl.terracotta.TerracottaVPNService;
import com.tungsten.fcllibrary.component.FCLActivity;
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
        nodeStatus.setOnClickListener(v -> showVpnDiagnostics());
        nodeStatus.setOnLongClickListener(v -> {
            copyVpnDiagnostics();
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

    private void beginChatGPTVpnConnection() {
        if (ChatGPTProxyManager.isStopping(getContext())) {
            Toast.makeText(getContext(), "VPN 隧道仍在释放，请稍后再连接。", Toast.LENGTH_LONG).show();
            return;
        }
        if (TerracottaVPNService.isRunning()) {
            new AlertDialog.Builder(getContext())
                    .setTitle("VPN 正在被 EasyTier 使用")
                    .setMessage("Android 同一时间只能运行一个 VPN。继续后会先安全暂停 EasyTier；断开全局 VPN 后，需要你手动重新启动 EasyTier。是否继续？")
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton("暂停 EasyTier 并继续", (dialog, which) -> {
                        nodeStatus.setText(R.string.chatgpt_node_connecting);
                        connectNode.setEnabled(false);
                        Terracotta.stopAndWaitForVpnHandoff(getContext(), stopped -> {
                            if (!stopped) {
                                connectNode.setEnabled(true);
                                refreshChatGPTNodeStatus();
                                Toast.makeText(getContext(), "EasyTier 未能安全停止，已取消 VPN 切换。", Toast.LENGTH_LONG).show();
                                return;
                            }
                            requestChatGPTVpnPermission();
                        });
                    }).show();
        } else {
            requestChatGPTVpnPermission();
        }
    }

    private void requestChatGPTVpnPermission() {
        // Never silently pre-empt a VPN owned by another app. EasyTier is handled
        // by the explicit handoff flow above; third-party VPNs must be disconnected by the user.
        if (hasForeignVpnActive()) {
            connectNode.setEnabled(true);
            refreshChatGPTNodeStatus();
            new AlertDialog.Builder(getContext())
                    .setTitle("检测到其他 VPN")
                    .setMessage("Android 同一时间只能运行一个 VPN。请先手动断开当前 VPN，再回来连接 FCL 全局 VPN。")
                    .setPositiveButton(android.R.string.ok, null)
                    .show();
            return;
        }
        if (!(getContext() instanceof FCLActivity)) {
            connectNode.setEnabled(true);
            Toast.makeText(getContext(), "无法启动 Android VPN 授权界面。", Toast.LENGTH_LONG).show();
            return;
        }
        Intent permissionIntent = VpnService.prepare(getContext());
        if (permissionIntent == null) {
            startChatGPTNodeConnection();
            return;
        }
        ((FCLActivity) getContext()).startActivityForResult(permissionIntent, result -> {
            if (result.getResultCode() == Activity.RESULT_OK) {
                startChatGPTNodeConnection();
            } else {
                connectNode.setEnabled(true);
                refreshChatGPTNodeStatus();
                Toast.makeText(getContext(), "VPN 授权被拒绝，未启动全局 VPN。", Toast.LENGTH_LONG).show();
            }
        });
    }

    private void copyVpnDiagnostics() {
        String diagnostics = ChatGPTProxyService.readDiagnostics(getContext());
        ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText("FCL VPN diagnostics", diagnostics));
            Toast.makeText(getContext(), R.string.message_copy, Toast.LENGTH_SHORT).show();
        }
    }

    private void showVpnDiagnostics() {
        String diagnostics = ChatGPTProxyService.readDiagnostics(getContext());
        ChatGPTProxyService.recordDiagnostic(getContext(), "diagnostics.center.open", "");
        new AlertDialog.Builder(getContext())
                .setTitle("VPN 诊断中心")
                .setMessage(diagnostics.length() > 9000
                        ? diagnostics.substring(diagnostics.length() - 9000) : diagnostics)
                .setPositiveButton("分享日志", (dialog, which) -> {
                    Intent share = new Intent(Intent.ACTION_SEND);
                    share.setType("text/plain");
                    share.putExtra(Intent.EXTRA_SUBJECT, "FCL VPN diagnostics");
                    share.putExtra(Intent.EXTRA_TEXT, ChatGPTProxyService.readDiagnostics(getContext()));
                    getContext().startActivity(Intent.createChooser(share, "分享 VPN 诊断日志"));
                })
                .setNegativeButton("复制日志", (dialog, which) -> copyVpnDiagnostics())
                .setNeutralButton("关闭", null)
                .show();
    }

    private boolean hasForeignVpnActive() {
        // The active VPN transport may be FCL's own tunnel even when the ChatGPT
        // HTTPS probe failed. Never classify our still-running service as foreign.
        if (ChatGPTProxyService.isServiceActive()
                || ChatGPTProxyService.isProxyCoreRunning()
                || TerracottaVPNService.isRunning()
                || ChatGPTProxyManager.isConnected(getContext())) return false;
        ConnectivityManager connectivity = (ConnectivityManager) getContext()
                .getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivity == null) return false;
        Network active = connectivity.getActiveNetwork();
        NetworkCapabilities capabilities = active == null ? null : connectivity.getNetworkCapabilities(active);
        return capabilities != null && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
    }

    private void startChatGPTNodeConnection() {
        nodeStatus.setText(R.string.chatgpt_node_connecting);
        connectNode.setEnabled(false);
        ChatGPTProxyManager.connect(getContext(), message -> {
            connectNode.setEnabled(true);
            refreshChatGPTNodeStatus();
            Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show();
        });
    }

    private void refreshChatGPTNodeStatus() {
        if (nodeStatus == null) return;
        if (ChatGPTProxyManager.isStopping(getContext())) {
            nodeStatus.setText("正在释放全局 VPN 隧道…");
            connectNode.setVisibility(View.VISIBLE);
            disconnectNode.setVisibility(View.VISIBLE);
            connectNode.setEnabled(false);
            disconnectNode.setEnabled(true);
            return;
        }
        if (ChatGPTProxyManager.isConnecting(getContext())) {
            nodeStatus.setText("全局 VPN 正在连接或检测节点…");
            connectNode.setVisibility(View.VISIBLE);
            disconnectNode.setVisibility(View.VISIBLE);
            connectNode.setEnabled(false);
            disconnectNode.setEnabled(true);
            return;
        }
        boolean connected = ChatGPTProxyManager.isConnected(getContext());
        if (connected) {
            String report = ChatGPTProxyManager.getConnectionReport(getContext());
            String connectedText = report.isEmpty()
                    ? getContext().getResources().getString(R.string.chatgpt_node_connected)
                    : getContext().getResources().getString(R.string.chatgpt_node_connected) + " · " + report;
            nodeStatus.setText(connectedText + " · 点击查看 VPN 诊断");
        } else {
            nodeStatus.setText(getContext().getResources().getString(R.string.chatgpt_node_disconnected)
                    + " · 点击查看 VPN 诊断");
        }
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
                        beginChatGPTVpnConnection();
                    }).show();
        }
        if (view == disconnectNode) {
            ChatGPTProxyManager.stop(getContext(), released -> {
                refreshChatGPTNodeStatus();
                String message = released
                        ? getContext().getString(R.string.chatgpt_node_disconnected)
                        : "VPN 服务尚未完全释放，请再次尝试断开后再重连。";
                Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show();
            });
            refreshChatGPTNodeStatus();
        }
    }

}
