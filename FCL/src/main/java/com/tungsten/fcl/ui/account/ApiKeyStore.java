package com.tungsten.fcl.ui.account;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Stores the Xishu API credential encrypted with an Android Keystore AES key.
 * The credential is never written to BuildConfig, resources, or application logs.
 */
public final class ApiKeyStore {

    public static final String PROVIDER_NAME = "熙数 API";
    public static final String BASE_URL = "https://www.xishuapi.com/v1";

    private static final String PREFERENCES = "syn_api_secure";
    private static final String KEY_ALIAS = "syn_xishu_api_key_v1";
    private static final String CIPHERTEXT = "api_key_ciphertext";
    private static final String IV = "api_key_iv";
    private static final String MODEL_ID = "api_model_id";
    private static final int GCM_TAG_LENGTH = 128;

    private ApiKeyStore() {
    }

    public static boolean isConfigured(Context context) {
        return preferences(context).contains(CIPHERTEXT)
                && preferences(context).contains(IV);
    }

    public static synchronized void saveApiKey(Context context, String apiKey) throws Exception {
        if (apiKey == null || apiKey.trim().isEmpty()) {
            throw new IllegalArgumentException("API key is empty");
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSecretKey());
        byte[] encrypted = cipher.doFinal(apiKey.trim().getBytes(StandardCharsets.UTF_8));
        preferences(context).edit()
                .putString(CIPHERTEXT, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .putString(IV, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .remove(MODEL_ID)
                .apply();
    }

    public static synchronized String getApiKey(Context context) throws Exception {
        SharedPreferences preferences = preferences(context);
        String ciphertext = preferences.getString(CIPHERTEXT, null);
        String iv = preferences.getString(IV, null);
        if (ciphertext == null || iv == null) {
            return null;
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateSecretKey(),
                new GCMParameterSpec(GCM_TAG_LENGTH, Base64.decode(iv, Base64.NO_WRAP)));
        byte[] plaintext = cipher.doFinal(Base64.decode(ciphertext, Base64.NO_WRAP));
        return new String(plaintext, StandardCharsets.UTF_8);
    }

    public static void saveDefaultModel(Context context, String modelId) {
        if (modelId != null && !modelId.trim().isEmpty()) {
            preferences(context).edit().putString(MODEL_ID, modelId.trim()).apply();
        }
    }

    public static String getDefaultModel(Context context) {
        return preferences(context).getString(MODEL_ID, null);
    }

    public static void clear(Context context) {
        preferences(context).edit().clear().apply();
    }

    /**
     * Performs a low-cost credential probe against the OpenAI-compatible model-list endpoint.
     * This does not submit a prompt or consume model-generation tokens.
     */
    public static ModelProbe fetchModels(String apiKey) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(BASE_URL + "/models").openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(12000);
        connection.setReadTimeout(15000);
        connection.setRequestProperty("Authorization", "Bearer " + apiKey);
        connection.setRequestProperty("Accept", "application/json");
        try {
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                return new ModelProbe(status, new ArrayList<>());
            }
            StringBuilder response = new StringBuilder();
            try (InputStream input = connection.getInputStream();
                 BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    response.append(line);
                    if (response.length() > 2 * 1024 * 1024) {
                        throw new IllegalStateException("Model list response is too large");
                    }
                }
            }
            JSONObject json = new JSONObject(response.toString());
            JSONArray data = json.optJSONArray("data");
            List<String> modelIds = new ArrayList<>();
            if (data != null) {
                for (int i = 0; i < data.length(); i++) {
                    JSONObject model = data.optJSONObject(i);
                    if (model != null) {
                        String id = model.optString("id", "");
                        if (!id.isEmpty()) {
                            modelIds.add(id);
                        }
                    }
                }
            }
            return new ModelProbe(status, modelIds);
        } finally {
            connection.disconnect();
        }
    }

    private static SharedPreferences preferences(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    private static synchronized SecretKey getOrCreateSecretKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) {
            return (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    public static final class ModelProbe {
        private final int statusCode;
        private final List<String> modelIds;

        ModelProbe(int statusCode, List<String> modelIds) {
            this.statusCode = statusCode;
            this.modelIds = modelIds;
        }

        public int getStatusCode() {
            return statusCode;
        }

        public List<String> getModelIds() {
            return modelIds;
        }

        public boolean isAuthorized() {
            return statusCode >= 200 && statusCode < 300;
        }
    }
}
