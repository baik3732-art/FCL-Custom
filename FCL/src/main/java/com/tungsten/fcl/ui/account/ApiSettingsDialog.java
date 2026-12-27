package com.tungsten.fcl.ui.account;

import android.content.ClipboardManager;
import android.content.Context;
import android.text.InputType;
import android.text.method.PasswordTransformationMethod;
import android.view.inputmethod.EditorInfo;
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
        keyInput.setSaveEnabled(false);
        // Keep the IME input type as ordinary text so OEM "secure password keyboards"
        // are not selected. Mask only the on-screen characters.
        keyInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_NORMAL);
        keyInput.setTransformationMethod(PasswordTransformationMethod.getInstance());
        keyInput.setImeOptions(EditorInfo.IME_ACTION_DONE);
        keyInput.setHint(configured
                ? context.getString(R.string.account_api_key_keep_hint)
                : context.getString(R.string.account_api_key_hint));
        LinearLayout keyRow = new LinearLayout(context);
        keyRow.setOrientation(LinearLayout.HORIZONTAL);
        keyRow.setGravity(android.view.Gravity.CENTER_VERTICAL);
        keyRow.addView(keyInput, new LinearLayout.LayoutParams(0,
                LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        Button paste = new Button(context);
        paste.setText(R.string.account_api_key_paste);
        paste.setOnClickListener(view -> {
            ClipboardManager clipboard = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboard == null || !clipboard.hasPrimaryClip()
                    || clipboard.getPrimaryClip() == null
                    || clipboard.getPrimaryClip().getItemCount() == 0) {
                Toast.makeText(context, R.string.account_api_clipboard_empty, Toast.LENGTH_SHORT).show();
                return;
            }
            CharSequence copied = clipboard.getPrimaryClip().getItemAt(0).coerceToText(context);
            if (copied == null || copied.length() == 0) {
                Toast.makeText(context, R.string.account_api_clipboard_empty, Toast.LENGTH_SHORT).show();
                return;
            }
            keyInput.setText(copied.toString().trim());
            keyInput.setSelection(keyInput.length());
        });
        keyRow.addView(paste);

        Button visibility = new Button(context);
        visibility.setText(R.string.account_api_show_key);
        visibility.setOnClickListener(view -> {
            boolean currentlyMasked = keyInput.getTransformationMethod() != null;
            int selection = keyInput.getSelectionStart();
            keyInput.setTransformationMethod(currentlyMasked ? null : PasswordTransformationMethod.getInstance());
            visibility.setText(currentlyMasked
                    ? R.string.account_api_hide_key : R.string.account_api_show_key);
            if (selection >= 0 && selection <= keyInput.length()) {
                keyInput.setSelection(selection);
            }
        });
        keyRow.addView(visibility);
        content.addView(keyRow);

        TextView status = new TextView(context);
        status.setText(configured
                ? context.getString(R.string.account_api_configured)
                : context.getString(R.string.account_api_not_configured));
        content.addView(status);

        AlertDialog.Builder builder = new AlertDialog.Builder(context)
                .setTitle(R.string.account_api_title)
                .setView(content)
                .setPositiveButton(R.string.account_api_save_connect, null)
                .setNegativeButton(R.string.account_api_cancel, null);
        if (configured) {
            builder.setNeutralButton(R.string.account_api_delete, null);
        }
        AlertDialog dialog = builder.create();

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
                    if (models.isEmpty()) {
                        Toast.makeText(context, R.string.account_api_no_models, Toast.LENGTH_LONG).show();
                        status.setText(R.string.account_api_no_models);
                        return;
                    }
                    String currentModel = ApiKeyStore.getDefaultModel(context);
                    int selectedIndex = Math.max(0, models.indexOf(currentModel));
                    String[] modelNames = models.toArray(new String[0]);
                    new AlertDialog.Builder(context)
                            .setTitle(R.string.account_api_select_model)
                            .setSingleChoiceItems(modelNames, selectedIndex, (modelDialog, which) -> {
                                String selectedModel = models.get(which);
                                ApiKeyStore.saveDefaultModel(context, selectedModel);
                                Toast.makeText(context,
                                        context.getString(R.string.account_api_connected, models.size()),
                                        Toast.LENGTH_LONG).show();
                                status.setText(context.getString(R.string.account_api_connected, models.size())
                                        + " " + selectedModel);
                                modelDialog.dismiss();
                                dialog.dismiss();
                            })
                            .setNegativeButton(R.string.account_api_cancel, (modelDialog, which) -> modelDialog.dismiss())
                            .show();
                }).start();
            });

            if (configured) {
                Button delete = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
                delete.setOnClickListener(view -> {
                    ApiKeyStore.clear(context);
                    Toast.makeText(context, R.string.account_api_deleted, Toast.LENGTH_SHORT).show();
                    dialog.dismiss();
                });
            }
        });
        dialog.show();
    }

    private static int dp(Context context, int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
