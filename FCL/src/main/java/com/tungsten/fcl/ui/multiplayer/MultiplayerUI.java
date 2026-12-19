package com.tungsten.fcl.ui.multiplayer;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.net.Uri;
import android.view.View;
import android.widget.Toast;

import com.tungsten.fcl.R;
import com.tungsten.fcl.terracotta.Terracotta;
import com.tungsten.fcl.terracotta.TerracottaNodeList;
import com.tungsten.fcl.terracotta.TerracottaState;
import com.tungsten.fcl.terracotta.profile.TerracottaProfile;
import com.tungsten.fclcore.task.Schedulers;
import com.tungsten.fclcore.util.Lang;
import com.tungsten.fclcore.util.Logging;
import com.tungsten.fcllibrary.component.FCLActivity;
import com.tungsten.fcllibrary.component.ui.FCLCommonUI;
import com.tungsten.fcllibrary.component.view.FCLButton;
import com.tungsten.fcllibrary.component.view.FCLEditText;
import com.tungsten.fcllibrary.component.view.FCLProgressBar;
import com.tungsten.fcllibrary.component.view.FCLTextView;
import net.burningtnt.terracotta.TerracottaAndroidAPI;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.logging.Level;

public class MultiplayerUI extends FCLCommonUI implements View.OnClickListener {
    private FCLButton createRoom;
    private FCLButton joinRoom;
    private FCLButton copyResult;
    private FCLButton stopRoom;
    private FCLEditText roomCode;
    private FCLTextView status;
    private FCLTextView result;
    private FCLTextView players;
    private FCLProgressBar progress;
    private String copiedValue = "";
    private boolean initialized;

    public MultiplayerUI(Context context, int id) {
        super(context, id);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createRoom = findViewById(R.id.multiplayer_create_room);
        joinRoom = findViewById(R.id.multiplayer_join_room);
        copyResult = findViewById(R.id.multiplayer_copy_result);
        stopRoom = findViewById(R.id.multiplayer_stop_room);
        roomCode = findViewById(R.id.multiplayer_room_code);
        status = findViewById(R.id.multiplayer_status);
        result = findViewById(R.id.multiplayer_result);
        players = findViewById(R.id.multiplayer_players);
        progress = findViewById(R.id.multiplayer_progress);

        createRoom.setOnClickListener(this);
        joinRoom.setOnClickListener(this);
        copyResult.setOnClickListener(this);
        stopRoom.setOnClickListener(this);

        copyResult.setVisibility(View.GONE);
        stopRoom.setVisibility(View.GONE);
        result.setVisibility(View.GONE);
        players.setVisibility(View.GONE);
        progress.setVisibility(View.GONE);

        try {
            Terracotta.initialize((FCLActivity) getActivity());
            Terracotta.setWaiting(getContext(), true);
            initialized = true;
            Terracotta.stateProperty().addListener((observable, oldValue, newValue) -> renderState(newValue));
            renderState(Terracotta.stateProperty().get());
        } catch (Throwable e) {
            Logging.LOG.log(Level.SEVERE, "MultiplayerUI: initialize failed", e);
            status.setText(getContext().getString(R.string.multiplayer_connection_failed));
        }
    }

    @Override
    public void onClick(View view) {
        if (view == createRoom) {
            if (!initialized) {
                showMessage(R.string.multiplayer_connection_failed);
                return;
            }
            runRoomOperation(true, null);
        } else if (view == joinRoom) {
            if (!initialized) {
                showMessage(R.string.multiplayer_connection_failed);
                return;
            }
            String code = roomCode.getText().toString().trim();
            if (Terracotta.parseRoomCode(code) == null) {
                showMessage(R.string.multiplayer_invalid_code);
                return;
            }
            runRoomOperation(false, code);
        } else if (view == copyResult) {
            if (!copiedValue.isEmpty()) {
                ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
                clipboard.setPrimaryClip(ClipData.newPlainText("Minecraft multiplayer", copiedValue));
                Toast.makeText(getContext(), R.string.multiplayer_copy_done, Toast.LENGTH_SHORT).show();
            }
        } else if (view == stopRoom) {
            if (initialized) {
                Terracotta.setWaiting(getContext(), true);
                roomCode.setEnabled(true);
                createRoom.setEnabled(true);
                joinRoom.setEnabled(true);
                result.setVisibility(View.GONE);
                players.setVisibility(View.GONE);
                copyResult.setVisibility(View.GONE);
                stopRoom.setVisibility(View.GONE);
                copiedValue = "";
                status.setText(R.string.multiplayer_waiting);
                progress.setVisibility(View.GONE);
            }
        }
    }

    private void runRoomOperation(boolean host, String code) {
        setBusy(true);
        status.setText(R.string.multiplayer_fetching_nodes);
        fetchNodesAsync().thenAcceptAsync(nodes -> {
            List<String> nodeList = new ArrayList<>();
            for (URI node : nodes) {
                nodeList.add(node.toString());
            }
            String player = getActivity().getIntent().getStringExtra("TERRACOTTA_PLAYER");
            if (player == null || player.trim().isEmpty()) {
                player = getContext().getString(R.string.terracotta_player_anonymous);
            }
            try {
                if (host) {
                    Terracotta.setScanning(null, player, nodeList);
                } else if (!Terracotta.setGuesting(code, player, nodeList)) {
                    setBusy(false);
                    showMessage(R.string.multiplayer_invalid_code);
                }
            } catch (LinkageError e) {
                Logging.LOG.log(Level.SEVERE, "MultiplayerUI: Terracotta native linkage failed", e);
                setBusy(false);
                status.setText(R.string.multiplayer_connection_failed);
                showMessage(R.string.multiplayer_connection_failed);
            } catch (Exception e) {
                Logging.LOG.log(Level.SEVERE, "MultiplayerUI: room operation failed", e);
                setBusy(false);
                status.setText(R.string.multiplayer_connection_failed);
            }
        }, Schedulers.androidUIThread()).exceptionally(e -> {
            Logging.LOG.log(Level.SEVERE, "MultiplayerUI: node list request failed", e);
            Schedulers.androidUIThread().execute(() -> {
                setBusy(false);
                status.setText(R.string.multiplayer_connection_failed);
            });
            return null;
        });
    }

    private static CompletableFuture<List<URI>> fetchNodesAsync() {
        CompletableFuture<List<URI>> future = new CompletableFuture<>();
        Lang.thread(() -> {
            try {
                future.complete(TerracottaNodeList.fetch());
            } catch (Exception e) {
                future.completeExceptionally(e);
            }
        }, "FCLCustomMultiplayerNodeFetch", true);
        return future;
    }

    private void renderState(TerracottaState.Ready state) {
        if (state == null) return;
        result.setVisibility(View.GONE);
        players.setVisibility(View.GONE);
        copyResult.setVisibility(View.GONE);
        copiedValue = "";

        if (state instanceof TerracottaState.Waiting) {
            status.setText(R.string.multiplayer_waiting);
            setBusy(false);
            stopRoom.setVisibility(View.GONE);
        } else if (state instanceof TerracottaState.HostScanning) {
            status.setText(R.string.terracotta_status_host_scanning);
            setBusy(true);
            stopRoom.setVisibility(View.VISIBLE);
        } else if (state instanceof TerracottaState.HostStarting) {
            status.setText(R.string.terracotta_status_host_starting);
            setBusy(true);
            stopRoom.setVisibility(View.VISIBLE);
        } else if (state instanceof TerracottaState.HostOK) {
            TerracottaState.HostOK host = (TerracottaState.HostOK) state;
            status.setText(R.string.multiplayer_host_created);
            showResult(host.getCode());
            players.setText(getContext().getString(R.string.multiplayer_room_players, host.getProfiles().size()));
            players.setVisibility(View.VISIBLE);
            setBusy(false);
            stopRoom.setVisibility(View.VISIBLE);
        } else if (state instanceof TerracottaState.GuestConnecting || state instanceof TerracottaState.GuestStarting) {
            status.setText(R.string.multiplayer_guest_connecting);
            setBusy(true);
            stopRoom.setVisibility(View.VISIBLE);
        } else if (state instanceof TerracottaState.GuestOK) {
            TerracottaState.GuestOK guest = (TerracottaState.GuestOK) state;
            status.setText(R.string.multiplayer_guest_connected);
            String address = guest.getUrl();
            if (address != null && !address.isEmpty()) showResult(address);
            players.setText(getContext().getString(R.string.multiplayer_room_players, guest.getProfiles().size()));
            players.setVisibility(View.VISIBLE);
            setBusy(false);
            stopRoom.setVisibility(View.VISIBLE);
        } else if (state instanceof TerracottaState.Exception) {
            status.setText(Terracotta.parseException(getContext(), (TerracottaState.Exception) state));
            setBusy(false);
            stopRoom.setVisibility(View.VISIBLE);
        }
    }

    private void showResult(String value) {
        copiedValue = value == null ? "" : value;
        result.setText(copiedValue);
        result.setVisibility(copiedValue.isEmpty() ? View.GONE : View.VISIBLE);
        copyResult.setVisibility(copiedValue.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private void setBusy(boolean busy) {
        progress.setVisibility(busy ? View.VISIBLE : View.GONE);
        createRoom.setEnabled(!busy);
        joinRoom.setEnabled(!busy);
        roomCode.setEnabled(!busy);
    }

    private void showMessage(int resource) {
        Toast.makeText(getContext(), resource, Toast.LENGTH_SHORT).show();
    }
}
