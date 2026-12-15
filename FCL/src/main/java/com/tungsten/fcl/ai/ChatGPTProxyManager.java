package com.tungsten.fcl.ai;

import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;

import androidx.core.content.ContextCompat;
import androidx.webkit.ProxyController;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** User-controlled public US node manager; uses only a loopback SOCKS proxy. */
public final class ChatGPTProxyManager {
    public static final int LOCAL_PROXY_PORT = 20808;
    // Multiple delivery endpoints for the same public feed. A single GitHub
    // front-end timeout must not prevent trying the remaining mirrors.
    private static final List<String> NODE_FEEDS = Arrays.asList(
            "https://raw.githubusercontent.com/Au1rxx/free-vpn-subscriptions/refs/heads/main/output/by-country/singbox-US.json",
            "https://cdn.jsdelivr.net/gh/Au1rxx/free-vpn-subscriptions@main/output/by-country/singbox-US.json",
            "https://github.com/Au1rxx/free-vpn-subscriptions/raw/main/output/by-country/singbox-US.json"
    );
    private static final int MAX_CANDIDATES = 24;
    private static final List<String> ALLOWED_TYPES = Arrays.asList(
            "vless", "vmess", "shadowsocks", "trojan", "hysteria2", "tuic", "socks", "http");
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private ChatGPTProxyManager() { }

    public static boolean isConnected(Context context) {
        Context app = context.getApplicationContext();
        String state = app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                .getString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED);
        // A persisted preference is not proof that the native proxy is still alive.
        return ChatGPTProxyService.isProxyCoreRunning()
                && ChatGPTProxyService.STATE_CONNECTED.equals(state);
    }

    public static void connect(Context context, Consumer<String> callback) {
        Context app = context.getApplicationContext();
        WORKER.execute(() -> {
            try {
                JSONObject root = new JSONObject(downloadFeed());
                JSONArray outbounds = root.optJSONArray("outbounds");
                if (outbounds == null) throw new IllegalStateException("US node feed has no outbounds array");

                List<JSONObject> candidates = new ArrayList<>();
                for (int i = 0; i < outbounds.length() && candidates.size() < MAX_CANDIDATES; i++) {
                    JSONObject node = outbounds.optJSONObject(i);
                    if (isCandidate(node)) candidates.add(node);
                }
                if (candidates.isEmpty()) throw new IllegalStateException("No TLS-verified US node candidates found");

                String lastFailure = "No candidate node connected";
                for (JSONObject node : candidates) {
                    startOrReconfigure(app, buildLocalProxyConfig(node));
                    String state = awaitState(app, 15000);
                    if (!ChatGPTProxyService.STATE_CONNECTED.equals(state)) {
                        lastFailure = readError(app, "Node startup failed");
                        continue;
                    }
                    if (probeChatGPT()) {
                        complete(callback, "Connected through a tested public US node. The node remains untrusted.");
                        return;
                    }
                    lastFailure = "Node started but could not reach chatgpt.com";
                }
                stop(app);
                throw new IllegalStateException(lastFailure);
            } catch (Throwable e) {
                stop(app);
                complete(callback, "Connection failed: " + safeMessage(e));
            }
        });
    }

    public static void stop(Context context) {
        Context app = context.getApplicationContext();
        clearWebViewProxy();

        // Always request service teardown, even if preferences claim "disconnected".
        // This also repairs stale UI state left behind by a previous crash.
        app.stopService(new Intent(app, ChatGPTProxyService.class));
        app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE).edit()
                .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED)
                .putString(ChatGPTProxyService.KEY_ERROR, "")
                .commit();
    }

    public static void clearWebViewProxy() {
        try {
            ProxyController.getInstance().clearProxyOverride(Runnable::run, () -> { });
        } catch (Throwable ignored) {
            // The WebView provider may not expose proxy override on older builds.
        }
    }

    private static void startOrReconfigure(Context app, String config) {
        Intent intent = new Intent(app, ChatGPTProxyService.class)
                .setAction(ChatGPTProxyService.ACTION_CONFIGURE)
                .putExtra(ChatGPTProxyService.EXTRA_CONFIG, config);
        ContextCompat.startForegroundService(app, intent);
    }

    private static String awaitState(Context app, long timeoutMs) throws InterruptedException {
        long end = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < end) {
            String state = app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED);
            if (ChatGPTProxyService.STATE_CONNECTED.equals(state)
                    || ChatGPTProxyService.STATE_ERROR.equals(state)) return state;
            Thread.sleep(200);
        }
        return ChatGPTProxyService.STATE_ERROR;
    }

    private static String readError(Context app, String fallback) {
        return app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                .getString(ChatGPTProxyService.KEY_ERROR, fallback);
    }

    private static boolean isCandidate(JSONObject node) {
        if (node == null || !ALLOWED_TYPES.contains(node.optString("type", ""))) return false;
        JSONObject tls = node.optJSONObject("tls");
        return tls != null && tls.optBoolean("enabled", false) && !tls.optBoolean("insecure", false);
    }

    private static String buildLocalProxyConfig(JSONObject node) throws Exception {
        String tag = node.optString("tag", "");
        if (tag.isEmpty()) throw new IllegalArgumentException("Node has no outbound tag");
        JSONObject inbound = new JSONObject()
                .put("type", "mixed")
                .put("tag", "chatgpt-local")
                .put("listen", "127.0.0.1")
                .put("listen_port", LOCAL_PROXY_PORT);
        JSONObject route = new JSONObject().put("final", tag);
        return new JSONObject()
                .put("log", new JSONObject().put("level", "warn"))
                .put("inbounds", new JSONArray().put(inbound))
                .put("outbounds", new JSONArray().put(node))
                .put("route", route)
                .toString();
    }

    private static String downloadFeed() throws Exception {
        List<String> failures = new ArrayList<>();
        for (String feedUrl : NODE_FEEDS) {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(feedUrl).openConnection();
                connection.setConnectTimeout(12000);
                connection.setReadTimeout(25000);
                connection.setInstanceFollowRedirects(true);
                connection.setRequestProperty("User-Agent", "FCL-Custom-ChatGPT-Node/1.3.9.0");
                connection.setRequestProperty("Accept", "application/json");
                int code = connection.getResponseCode();
                if (code < 200 || code >= 300) {
                    throw new IllegalStateException("HTTP " + code);
                }
                try (InputStream input = connection.getInputStream();
                     BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                    StringBuilder body = new StringBuilder();
                    char[] buffer = new char[8192];
                    int read;
                    while ((read = reader.read(buffer)) != -1) {
                        body.append(buffer, 0, read);
                        if (body.length() > 2 * 1024 * 1024) {
                            throw new IllegalStateException("Node feed is too large");
                        }
                    }
                    String result = body.toString().trim();
                    if (!result.startsWith("{") && !result.startsWith("[")) {
                        throw new IllegalStateException("Feed did not return JSON");
                    }
                    return result;
                }
            } catch (Exception e) {
                String reason = e.getMessage();
                failures.add(new URL(feedUrl).getHost() + ": "
                        + (reason == null ? e.getClass().getSimpleName() : reason));
            } finally {
                if (connection != null) connection.disconnect();
            }
        }
        throw new IllegalStateException("All US node feed mirrors failed: " + String.join("; ", failures));
    }

    private static boolean probeChatGPT() {
        HttpURLConnection connection = null;
        try {
            Proxy proxy = new Proxy(Proxy.Type.SOCKS, new InetSocketAddress("127.0.0.1", LOCAL_PROXY_PORT));
            connection = (HttpURLConnection) new URL("https://chatgpt.com/").openConnection(proxy);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(12000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36");
            int code = connection.getResponseCode();
            return code >= 100 && code <= 599;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String safeMessage(Throwable e) {
        String message = e.getMessage();
        return message == null || message.trim().isEmpty() ? e.getClass().getSimpleName() : message;
    }

    private static void complete(Consumer<String> callback, String message) {
        if (callback != null) MAIN.post(() -> callback.accept(message));
    }
}
