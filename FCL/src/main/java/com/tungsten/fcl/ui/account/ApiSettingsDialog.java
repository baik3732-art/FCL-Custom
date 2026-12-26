package com.tungsten.fcl.ui.account;

import android.content.Context;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AlertDialog;

import com.tungsten.fcl.R;
import com.tungsten.fclcore.task.Schedulers;
import com.tungsten.fclcore.task.Task;

import java.util.List;

/** Minimal account-page entry for configuring the default Xishu API provider. */
public final class ApiSettingsDialog {

    private ApiSettingsDialog() {
    }

    public static void show(Context context) {
        boolean configured = ApiKeyStore.isConfigured(context);
        LinearLayout content = new LinearLayout(context);
        content.setOrientation(LinearLayout.VERTICAL);
        int horizontalPadding = dp(context, 22);
        int verticalPadding = dp(context, 8);
        content.setPadding(horizontalPadding, verticalPadding, horizontalPadding, 0);

        TextView provider = new TextView(context);
        provider.setText(context.getString(R.string.account_api_provider));
        content.addView(provider);

        EditText keyInput = new EditText(context);
        keyInput.setSingleLine(true);
        keyInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        keyInput.setHint(configured
                ? context.getString(R.string.account_api_key_keep_hint)
                : context.getString(R.string.account_api_key_hint));
        content.addView(keyInput);

        TextView status = new TextView(context);
        status.setText(configured
                ? context.getString(R.string.account_api_configured)
                : context.getString(R.string.account_api_not_configured));
        content.addView(status);

        AlertDialog dialog = new AlertDialog.Builder(context)
                .setTitle(R.string.account_api_title)
                .setView(content)
                .setPositiveButton(R.string.account_api_save_connect, null)
                .setNegativeButton(R.string.account_api_cancel, null)
                .setNeutralButton(configured ? R.string.account_api_delete : 0, null)
                .create();

        dialog.setOnShowListener(ignored -> {
            Button save = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
            save.setOnClickListener(view -> {
                String enteredKey = keyInput.getText() == null ? "" : keyInput.getText().toString().trim();
                if (enteredKey.isEmpty() && !ApiKeyStore.isConfigured(context)) {
                    Toast.makeText(context, R.string.account_api_empty, Toast.LENGTH_SHORT).show();
                    return;
                }
                save.setEnabled(false);
                Task.supplyAsync(() -> {
                    String key = enteredKey.isEmpty() ? ApiKeyStore.getApiKey(context) : enteredKey;
                    if (!enteredKey.isEmpty()) {
                        ApiKeyStore.saveApiKey(context, enteredKey);
                    }
                    try {
                        return ApiKeyStore.fetchModels(key);
                    } catch (Exception exception) {
                        return null;
                    }
                }).whenComplete(Schedulers.androidUIThread(), (probe, exception) -> {
                    save.setEnabled(true);
                    if (exception != null) {
                        Toast.makeText(context, R.string.account_api_storage_error, Toast.LENGTH_LONG).show();
                        return;
                    }
                    if (probe == null) {
                        Toast.makeText(context, R.string.account_api_saved_unverified, Toast.LENGTH_LONG).show();
                        status.setText(R.string.account_api_saved_unverified);
                        dialog.dismiss();
                        return;
                    }
                    if (!probe.isAuthorized()) {
                        Toast.makeText(context,
                                context.getString(R.string.account_api_http_error, probe.getStatusCode()),
                                Toast.LENGTH_LONG).show();
                        status.setText(R.string.account_api_saved_unverified);
                        dialog.dismiss();
                        return;
                    }
                    List<String> models = probe.getModelIds();
                    if (!models.isEmpty()) {
                        ApiKeyStore.saveDefaultModel(context, models.get(0));
                        Toast.makeText(context,
                                context.getString(R.string.account_api_connected, models.size()),
                                Toast.LENGTH_LONG).show();
                    } else {
                        Toast.makeText(context, R.string.account_api_no_models, Toast.LENGTH_LONG).show();
                    }
                    dialog.dismiss();
                }).start();
            });

            if (configured) {
                Button delete = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
                delete.setOnClickListener(view -> {
                    ApiKeyStore.clear(context);
                    Toast.makeText(context, R.string.account_api_deleted, Toast.LENGTH_SHORT).show();
                    dialog.dismiss();
                });
            } else {
                dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setVisibility(View.GONE);
            }
        });
        dialog.show();
    }

    private static int dp(Context context, int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
