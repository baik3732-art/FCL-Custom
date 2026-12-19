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
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/** User-controlled multi-region node manager backed by Android VpnService TUN. */
public final class ChatGPTProxyManager {
    public static final int LOCAL_PROXY_PORT = 20808;
    // Regional public feeds. Keep a small, diverse pool rather than relying on US only.
    // Only request country feeds currently published by the upstream repository.
    // Start with nearby Asian regions, then retain a broad international fallback.
    private static final List<String> NODE_REGIONS = Arrays.asList(
            "JP", "SG", "HK", "KR", "TW", "TH", "IN",
            "AU", "CA", "DE", "US"
    );
    private static final int MAX_CANDIDATES = 33;
    private static final int CANDIDATES_PER_REGION = 3;
    private static final List<String> ALLOWED_TYPES = Arrays.asList(
            "vless", "vmess", "shadowsocks", "trojan", "hysteria2", "tuic", "socks", "http");
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final ExecutorService STOP_WORKER = Executors.newSingleThreadExecutor();
    private static final AtomicLong REQUEST_SEQUENCE = new AtomicLong();
    private static final Object REQUEST_LOCK = new Object();
    private static volatile long ACTIVE_REQUEST_ID = -1L;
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
        final long requestId;
        synchronized (REQUEST_LOCK) {
            android.content.SharedPreferences prefs =
                    app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE);
            String state = prefs.getString(ChatGPTProxyService.KEY_STATE,
                    ChatGPTProxyService.STATE_DISCONNECTED);
            if (ChatGPTProxyService.STATE_DISCONNECTING.equals(state)
                    && !ChatGPTProxyService.isServiceActive()
                    && !ChatGPTProxyService.isProxyCoreRunning()) {
                prefs.edit()
                        .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED)
                        .putString(ChatGPTProxyService.KEY_ERROR, "")
                        .commit();
                state = ChatGPTProxyService.STATE_DISCONNECTED;
            }
            if (ChatGPTProxyService.STATE_DISCONNECTING.equals(state)) {
                ChatGPTProxyService.recordDiagnostic(app, "manager.connect.rejected",
                        "reason=previous_service_still_releasing");
                complete(callback, "上一次 VPN 连接仍在释放，请稍后再试。");
                return;
            }
            if (ChatGPTProxyService.STATE_CONNECTING.equals(state)
                    || ChatGPTProxyService.STATE_CORE_READY.equals(state)) {
                if (ACTIVE_REQUEST_ID > 0L || ChatGPTProxyService.isServiceActive()) {
                    ChatGPTProxyService.recordDiagnostic(app, "manager.connect.rejected",
                            "reason=connection_already_in_progress");
                    complete(callback, "VPN 正在连接或检测节点，请勿重复点击。");
                    return;
                }
                prefs.edit()
                        .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED)
                        .putString(ChatGPTProxyService.KEY_ERROR, "")
                        .commit();
            }
            requestId = REQUEST_SEQUENCE.incrementAndGet();
            ACTIVE_REQUEST_ID = requestId;
            prefs.edit()
                    .putLong(ChatGPTProxyService.KEY_REQUEST_ID, requestId)
                    .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_CONNECTING)
                    .putString(ChatGPTProxyService.KEY_ERROR, "")
                    .commit();
        }
        WORKER.execute(() -> {
            try {
                ChatGPTProxyService.recordDiagnostic(app, "manager.connect.begin", "request=" + requestId);
                saveConnectionReport(app, "正在获取并检测节点…");
                ChatGPTProxyService.recordDiagnostic(app, "feed.download.begin", "");
                JSONObject root = new JSONObject(downloadFeed(app));
                if (!isCurrentRequest(requestId)) return;
                JSONArray outbounds = root.optJSONArray("outbounds");
                if (outbounds == null) throw new IllegalStateException("Regional node feed has no outbounds array");
                ChatGPTProxyService.recordDiagnostic(app, "feed.download.done", "outbounds=" + outbounds.length());

                List<JSONObject> candidates = new ArrayList<>();
                for (int i = 0; i < outbounds.length() && candidates.size() < MAX_CANDIDATES; i++) {
                    JSONObject node = outbounds.optJSONObject(i);
                    if (isCandidate(node)) candidates.add(node);
                }
                if (candidates.isEmpty()) throw new IllegalStateException("No valid TLS-enabled node candidates found");
                // Try literal-IP endpoints first so a broken bootstrap DNS path cannot
                // prevent every node attempt. Domain endpoints remain available afterward.
                candidates.sort((left, right) -> Boolean.compare(
                        !isIpLiteral(left.optString("server", "")),
                        !isIpLiteral(right.optString("server", ""))));

                String lastFailure = "No candidate node connected";
                int candidateIndex = 0;
                // DNS diagnostics are expensive and describe the active tunnel path, not
                // each candidate independently. Run them once after the first TUN is ready.
                DnsDiagnostic dnsDiagnostic = null;
                for (JSONObject node : candidates) {
                    candidateIndex++;
                    JSONObject tls = node.optJSONObject("tls");
                    ChatGPTProxyService.recordDiagnostic(app, "node.attempt",
                            "index=" + candidateIndex
                                    + " type=" + node.optString("type", "unknown")
                                    + " server=" + node.optString("server", "")
                                    + " tls_sni=" + (tls == null ? "" : tls.optString("server_name", "")));
                    if (!isCurrentRequest(requestId)) return;
                    startOrReconfigure(app, buildTunConfig(node), requestId);
                    String state = awaitState(app, 15000, requestId);
                    if (!isCurrentRequest(requestId)) return;
                    if (!ChatGPTProxyService.STATE_CORE_READY.equals(state)) {
                        ChatGPTProxyService.recordDiagnostic(app, "node.start.failed",
                                "index=" + candidateIndex + " state=" + state);
                        lastFailure = readError(app, "Node startup failed");
                        continue;
                    }
                    if (dnsDiagnostic == null) dnsDiagnostic = runDnsDiagnostics(app);
                    ProbeResult probe = probeChatGPT(app);
                    String region = regionForNode(node);
                    if (probe.isUsable()) {
                        if (!markConnected(app, requestId)) return;
                        clearActiveRequest(requestId);
                        String report = region + " · HTTP " + probe.httpStatus + " · " + probe.latencyMs
                                + " ms · DNS " + dnsDiagnostic.summary;
                        saveConnectionReport(app, report);
                        ChatGPTProxyService.recordDiagnostic(app, "node.connected",
                                "index=" + candidateIndex + " region=" + region
                                        + " http=" + probe.httpStatus + " latency_ms=" + probe.latencyMs);
                        completeIfCurrent(callback,
                                "已连接：" + report + "。公共节点不受 FCL 控制，请勿传输敏感信息。", requestId);
                        return;
                    }
                    ChatGPTProxyService.recordDiagnostic(app, "node.probe.failed",
                            "index=" + candidateIndex + " region=" + region
                                    + " http=" + probe.httpStatus + " error=" + probe.error);
                    lastFailure = probe.error;
                }
                throw new IllegalStateException(lastFailure);
            } catch (Throwable e) {
                if (!isCurrentRequest(requestId)) return;
                ChatGPTProxyService.recordDiagnostic(app, "manager.connect.failed", e);
                saveConnectionReport(app, "连接失败：" + safeMessage(e));
                boolean released = stopAfterConnectFailure(app);
                String message = "连接失败：" + safeMessage(e);
                if (!released) {
                    message += "；旧 VPN 隧道尚未确认释放，请勿立即重连。可以再次点断开，或强行停止 FCL 后重试。";
                }
                complete(callback, message);
            }
        });
    }

    private static boolean isCurrentRequest(long requestId) {
        return REQUEST_SEQUENCE.get() == requestId;
    }

    public static boolean isConnecting(Context context) {
        String state = context.getApplicationContext()
                .getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                .getString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED);
        return ChatGPTProxyService.STATE_CONNECTING.equals(state)
                || ChatGPTProxyService.STATE_CORE_READY.equals(state);
    }

    public static boolean isStopping(Context context) {
        return ChatGPTProxyService.STATE_DISCONNECTING.equals(
                context.getApplicationContext()
                        .getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                        .getString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED));
    }

    public static void stop(Context context) {
        stop(context, null);
    }

    public static void stop(Context context, Consumer<Boolean> callback) {
        Context app = context.getApplicationContext();
        synchronized (REQUEST_LOCK) {
            REQUEST_SEQUENCE.incrementAndGet();
            ACTIVE_REQUEST_ID = -1L;
            markDisconnecting(app, "user_requested");
        }
        ChatGPTProxyService.recordDiagnostic(app, "manager.stop.requested", "source=user");
        clearWebViewProxy();
        STOP_WORKER.execute(() -> {
            boolean released = stopServiceAndAwait(app, "user");
            if (callback != null) MAIN.post(() -> callback.accept(released));
        });
    }

    private static boolean stopAfterConnectFailure(Context app) {
        synchronized (REQUEST_LOCK) {
            REQUEST_SEQUENCE.incrementAndGet();
            ACTIVE_REQUEST_ID = -1L;
            markDisconnecting(app, "connect_failed");
        }
        ChatGPTProxyService.recordDiagnostic(app, "manager.stop.requested", "source=connect_failure");
        clearWebViewProxy();
        return stopServiceAndAwait(app, "connect_failure");
    }

    private static void clearActiveRequest(long requestId) {
        synchronized (REQUEST_LOCK) {
            if (ACTIVE_REQUEST_ID == requestId) ACTIVE_REQUEST_ID = -1L;
        }
    }

    private static void markDisconnecting(Context app, String reason) {
        app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE).edit()
                .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTING)
                .putString(ChatGPTProxyService.KEY_ERROR, "VPN service is releasing: " + reason)
                .commit();
    }

    private static boolean stopServiceAndAwait(Context app, String source) {
        boolean requested = app.stopService(new Intent(app, ChatGPTProxyService.class));
        ChatGPTProxyService.recordDiagnostic(app, "manager.stop.service.requested",
                "source=" + source + " accepted=" + requested
                        + " serviceActive=" + ChatGPTProxyService.isServiceActive()
                        + " coreRunning=" + ChatGPTProxyService.isProxyCoreRunning());

        long deadline = System.currentTimeMillis() + 12000L;
        while (ChatGPTProxyService.isServiceActive() || ChatGPTProxyService.isProxyCoreRunning()) {
            if (System.currentTimeMillis() >= deadline) {
                ChatGPTProxyService.recordDiagnostic(app, "manager.stop.timeout",
                        "source=" + source + " serviceActive=" + ChatGPTProxyService.isServiceActive()
                                + " coreRunning=" + ChatGPTProxyService.isProxyCoreRunning());
                app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE).edit()
                        .putString(ChatGPTProxyService.KEY_ERROR, "VPN service shutdown timed out")
                        .commit();
                return false;
            }
            try {
                Thread.sleep(50L);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                ChatGPTProxyService.recordDiagnostic(app, "manager.stop.interrupted",
                        "source=" + source);
                return false;
            }
        }

        boolean saved = app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE).edit()
                .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_DISCONNECTED)
                .putString(ChatGPTProxyService.KEY_ERROR, "")
                .commit();
        ChatGPTProxyService.recordDiagnostic(app, "manager.stop.completed",
                "source=" + source + " stateSaved=" + saved);
        return saved;
    }

    public static void clearWebViewProxy() {
        try {
            ProxyController.getInstance().clearProxyOverride(Runnable::run, () -> { });
        } catch (Throwable ignored) {
            // The WebView provider may not expose proxy override on older builds.
        }
    }

    private static void startOrReconfigure(Context app, String config, long requestId) {
        // Replace any previous terminal state before starting the next candidate. The request
        // id prevents a late result from an older configure task being mistaken for this one.
        app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE).edit()
                .putLong(ChatGPTProxyService.KEY_REQUEST_ID, requestId)
                .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_CONNECTING)
                .putString(ChatGPTProxyService.KEY_ERROR, "")
                .commit();
        Intent intent = new Intent(app, ChatGPTProxyService.class)
                .setAction(ChatGPTProxyService.ACTION_CONFIGURE)
                .putExtra(ChatGPTProxyService.EXTRA_CONFIG, config)
                .putExtra(ChatGPTProxyService.EXTRA_REQUEST_ID, requestId);
        ContextCompat.startForegroundService(app, intent);
    }

    private static String awaitState(Context app, long timeoutMs, long requestId) throws InterruptedException {
        long end = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < end && isCurrentRequest(requestId)) {
            android.content.SharedPreferences prefs =
                    app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE);
            long activeRequestId = prefs.getLong(ChatGPTProxyService.KEY_REQUEST_ID, -1L);
            String state = prefs.getString(ChatGPTProxyService.KEY_STATE,
                    ChatGPTProxyService.STATE_DISCONNECTED);
            if (activeRequestId == requestId
                    && (ChatGPTProxyService.STATE_CORE_READY.equals(state)
                    || ChatGPTProxyService.STATE_ERROR.equals(state))) return state;
            Thread.sleep(200);
        }
        return ChatGPTProxyService.STATE_ERROR;
    }

    private static boolean markConnected(Context app, long requestId) {
        if (!isCurrentRequest(requestId)) return false;
        android.content.SharedPreferences prefs =
                app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE);
        synchronized (prefs) {
            if (!isCurrentRequest(requestId)
                    || prefs.getLong(ChatGPTProxyService.KEY_REQUEST_ID, -1L) != requestId
                    || !ChatGPTProxyService.STATE_CORE_READY.equals(
                            prefs.getString(ChatGPTProxyService.KEY_STATE, ""))) {
                ChatGPTProxyService.recordDiagnostic(app, "manager.connected.reject",
                        "request=" + requestId + " reason=stale_or_not_core_ready");
                return false;
            }
            boolean saved = prefs.edit()
                    .putString(ChatGPTProxyService.KEY_STATE, ChatGPTProxyService.STATE_CONNECTED)
                    .putString(ChatGPTProxyService.KEY_ERROR, "")
                    .commit();
            if (saved) {
                ChatGPTProxyService.recordDiagnostic(app, "manager.connected.verified",
                        "request=" + requestId + " probe=chatgpt_https");
            }
            return saved;
        }
    }

    private static String readError(Context app, String fallback) {
        return app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                .getString(ChatGPTProxyService.KEY_ERROR, fallback);
    }

    private static boolean isIpLiteral(String host) {
        String value = host == null ? "" : host.trim();
        return value.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}") || value.indexOf(':') >= 0;
    }

    private static boolean isCandidate(JSONObject node) {
        if (node == null || !ALLOWED_TYPES.contains(node.optString("type", ""))) return false;
        String server = node.optString("server", "").trim();
        int port = node.optInt("server_port", -1);
        if (server.isEmpty() || port < 1 || port > 65535) return false;
        JSONObject tls = node.optJSONObject("tls");
        return tls != null && tls.optBoolean("enabled", false) && !tls.optBoolean("insecure", false);
    }

    /**
     * Stable identity for an outbound, ignoring only its display tag.
     * Sorting object keys prevents JSON key order from changing identity, while
     * retaining every connection-relevant field (TLS/SNI, Reality, transport,
     * authentication, flow, packet encoding, multiplex and future sing-box fields).
     */
    private static String nodeIdentity(JSONObject node) throws Exception {
        JSONObject identity = new JSONObject(node.toString());
        identity.remove("tag");
        return canonicalJson(identity);
    }

    private static String canonicalJson(Object value) throws Exception {
        if (value instanceof JSONObject) {
            JSONObject object = (JSONObject) value;
            List<String> keys = new ArrayList<>();
            Iterator<String> iterator = object.keys();
            while (iterator.hasNext()) keys.add(iterator.next());
            Collections.sort(keys);
            StringBuilder result = new StringBuilder("{");
            for (String key : keys) {
                if (result.length() > 1) result.append(',');
                result.append(JSONObject.quote(key)).append(':')
                        .append(canonicalJson(object.get(key)));
            }
            return result.append('}').toString();
        }
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value;
            StringBuilder result = new StringBuilder("[");
            for (int i = 0; i < array.length(); i++) {
                if (i > 0) result.append(',');
                result.append(canonicalJson(array.get(i)));
            }
            return result.append(']').toString();
        }
        if (value == JSONObject.NULL) return "null";
        if (value instanceof String) return JSONObject.quote((String) value);
        return String.valueOf(value);
    }

    private static String buildTunConfig(JSONObject node) throws Exception {
        String tag = node.optString("tag", "");
        if (tag.isEmpty()) throw new IllegalArgumentException("Node has no outbound tag");
        // Resolve domain-based node endpoints through Android's platform resolver.
        // Do not make the node depend on the remote DNS server that itself detours through it.
        node.put("domain_resolver", "fcl-bootstrap-dns");

        // Android VpnService supplies the file descriptor through PlatformInterface.openTun.
        // auto_route installs the default IPv4/IPv6 routes so all applications use this tunnel.
        JSONObject inbound = new JSONObject()
                .put("type", "tun")
                .put("tag", "fcl-global-tun")
                .put("address", new JSONArray()
                        .put("172.19.0.1/30")
                        .put("fdfe:dcba:9876::1/126"))
                .put("mtu", 1500)
                .put("stack", "system")
                .put("dns_mode", "hijack")
                .put("auto_route", true);

        // Resolve DNS through the selected proxy node instead of leaking queries to
        // the carrier or Wi-Fi resolver. The TUN's DNS address is handled by hijack mode.
        JSONObject dnsServer = new JSONObject()
                .put("tag", "fcl-remote-dns")
                .put("type", "tls")
                .put("server", "1.1.1.1")
                .put("server_port", 853)
                .put("tls", new JSONObject()
                        .put("enabled", true)
                        .put("server_name", "cloudflare-dns.com"))
                .put("detour", tag);
        JSONObject bootstrapDns = new JSONObject()
                .put("type", "local")
                .put("tag", "fcl-bootstrap-dns");
        JSONObject dns = new JSONObject()
                .put("servers", new JSONArray().put(bootstrapDns).put(dnsServer))
                .put("final", "fcl-remote-dns");

        JSONObject dnsRule = new JSONObject()
                .put("protocol", "dns")
                .put("action", "hijack-dns");
        JSONObject route = new JSONObject()
                .put("auto_detect_interface", true)
                .put("default_domain_resolver", "fcl-bootstrap-dns")
                .put("rules", new JSONArray().put(dnsRule))
                .put("final", tag);

        return new JSONObject()
                .put("log", new JSONObject().put("level", "warn"))
                .put("dns", dns)
                .put("inbounds", new JSONArray().put(inbound))
                .put("outbounds", new JSONArray().put(node))
                .put("route", route)
                .toString();
    }

    private static String downloadFeed(Context app) throws Exception {
        ExecutorService fetchers = Executors.newFixedThreadPool(6);
        try {
            List<java.util.concurrent.Future<String>> tasks = new ArrayList<>();
            for (String region : NODE_REGIONS) {
                tasks.add(fetchers.submit(() -> downloadRegionFeed(region)));
            }

            JSONArray combined = new JSONArray();
            java.util.Set<String> seen = new java.util.HashSet<>();
            List<String> failures = new ArrayList<>();
            for (int i = 0; i < tasks.size(); i++) {
                String region = NODE_REGIONS.get(i);
                try {
                    String body = tasks.get(i).get(24, java.util.concurrent.TimeUnit.SECONDS);
                    JSONObject root = new JSONObject(body);
                    JSONArray outbounds = root.optJSONArray("outbounds");
                    if (outbounds == null) throw new IllegalStateException("Missing outbounds");
                    int accepted = 0;
                    for (int n = 0; n < outbounds.length() && accepted < CANDIDATES_PER_REGION
                            && combined.length() < MAX_CANDIDATES; n++) {
                        JSONObject node = outbounds.optJSONObject(n);
                        if (!isCandidate(node)) continue;
                        // Same endpoint does not mean same node: TLS/SNI, Reality,
                        // transport, credentials and protocol options can differ.
                        String identity = nodeIdentity(node);
                        if (!seen.add(identity)) {
                            ChatGPTProxyService.recordDiagnostic(app, "feed.node.duplicate",
                                    "region=" + region + " identity=full_outbound");
                            continue;
                        }
                        JSONObject copy = new JSONObject(node.toString());
                        String tag = copy.optString("tag", "node-" + n);
                        copy.put("tag", region + "-" + tag);
                        combined.put(copy);
                        accepted++;
                    }
                    ChatGPTProxyService.recordDiagnostic(app, "feed.region.done",
                            "region=" + region + " accepted=" + accepted);
                    if (accepted == 0) failures.add(region + ": no TLS-verified candidates");
                } catch (Exception e) {
                    ChatGPTProxyService.recordDiagnostic(app, "feed.region.failed",
                            "region=" + region + " error=" + e.getClass().getSimpleName());
                    tasks.get(i).cancel(true);
                    failures.add(region + ": " + (e.getMessage() == null
                            ? e.getClass().getSimpleName() : e.getMessage()));
                }
                if (combined.length() >= MAX_CANDIDATES) break;
            }
            if (combined.length() == 0) {
                throw new IllegalStateException("No regional feeds yielded usable nodes: "
                        + String.join("; ", failures));
            }
            return new JSONObject().put("outbounds", combined).toString();
        } finally {
            fetchers.shutdownNow();
        }
    }

    private static String downloadRegionFeed(String region) throws Exception {
        String base = "output/by-country/singbox-" + region + ".json";
        List<String> urls = Arrays.asList(
                "https://raw.githubusercontent.com/Au1rxx/free-vpn-subscriptions/main/" + base,
                "https://cdn.jsdelivr.net/gh/Au1rxx/free-vpn-subscriptions@main/" + base,
                "https://github.com/Au1rxx/free-vpn-subscriptions/raw/main/" + base
        );
        List<String> failures = new ArrayList<>();
        for (String feedUrl : urls) {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(feedUrl).openConnection();
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(8000);
                connection.setInstanceFollowRedirects(true);
                connection.setRequestProperty("User-Agent", "FCL-Custom-ChatGPT-Node/1.3.9.0");
                connection.setRequestProperty("Accept", "application/json");
                int code = connection.getResponseCode();
                if (code < 200 || code >= 300) throw new IllegalStateException("HTTP " + code);
                try (InputStream input = connection.getInputStream();
                     BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                    StringBuilder body = new StringBuilder();
                    char[] buffer = new char[8192];
                    int read;
                    while ((read = reader.read(buffer)) != -1) {
                        body.append(buffer, 0, read);
                        if (body.length() > 2 * 1024 * 1024) {
                            throw new IllegalStateException("Feed too large");
                        }
                    }
                    String result = body.toString().trim();
                    if (!result.startsWith("{")) throw new IllegalStateException("Invalid JSON response");
                    return result;
                }
            } catch (Exception e) {
                failures.add(new URL(feedUrl).getHost() + ": "
                        + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            } finally {
                if (connection != null) connection.disconnect();
            }
        }
        throw new IllegalStateException(String.join("; ", failures));
    }

    /**
     * Compares Android's resolver (which should be routed through the TUN DNS hijack)
     * with two independent DNS-over-HTTPS resolvers. A mismatch is evidence of
     * inconsistent DNS answers, not proof of deliberate DNS poisoning: CDN answers
     * can legitimately vary by resolver and location.
     */
    private static DnsDiagnostic runDnsDiagnostics(Context app) {
        final String domain = "chatgpt.com";
        long systemStarted = System.nanoTime();
        java.util.Set<String> systemAnswers = new java.util.TreeSet<>();
        String systemError = "";
        try {
            for (java.net.InetAddress address : java.net.InetAddress.getAllByName(domain)) {
                systemAnswers.add(address.getHostAddress());
            }
        } catch (Exception e) {
            systemError = e.getClass().getSimpleName() + ": " + safeMessage(e);
        }
        long systemMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(
                System.nanoTime() - systemStarted);

        DnsOverHttpsResult cloudflare = queryDnsOverHttps(
                "https://cloudflare-dns.com/dns-query?name=" + domain + "&type=A",
                "application/dns-json");
        DnsOverHttpsResult google = queryDnsOverHttps(
                "https://dns.google/resolve?name=" + domain + "&type=A",
                "application/dns-json");

        boolean hasSystem = !systemAnswers.isEmpty();
        boolean hasReference = !cloudflare.addresses.isEmpty() || !google.addresses.isEmpty();
        boolean overlap = intersects(systemAnswers, cloudflare.addresses)
                || intersects(systemAnswers, google.addresses);
        String classification;
        if (!hasSystem && !hasReference
                && (cloudflare.error.contains("UnknownHostException")
                || google.error.contains("UnknownHostException"))) {
            // Both DoH endpoints are addressed by hostname. If the tunnel's resolver
            // is broken, these probes fail before reaching either resolver; this is
            // not evidence that all upstream DNS services are down.
            classification = "DNS_DIAGNOSTIC_PATH_UNAVAILABLE";
        } else if (!hasSystem && !hasReference) {
            classification = "DNS_ALL_FAILED";
        } else if (!hasSystem) {
            classification = "SYSTEM_DNS_FAILED";
        } else if (!hasReference) {
            classification = "DOH_UNAVAILABLE";
        } else if (overlap) {
            classification = "DNS_MATCH_OR_CDN_VARIANCE";
        } else {
            classification = "DNS_ANSWER_MISMATCH_POSSIBLE_INTERFERENCE";
        }

        String detail = "domain=" + domain
                + " system_ms=" + systemMs
                + " system=" + joinAddresses(systemAnswers)
                + " system_error=" + systemError
                + " cloudflare_http=" + cloudflare.httpStatus
                + " cloudflare_ms=" + cloudflare.latencyMs
                + " cloudflare=" + joinAddresses(cloudflare.addresses)
                + " cloudflare_error=" + cloudflare.error
                + " google_http=" + google.httpStatus
                + " google_ms=" + google.latencyMs
                + " google=" + joinAddresses(google.addresses)
                + " google_error=" + google.error
                + " classification=" + classification;
        ChatGPTProxyService.recordDiagnostic(app, "dns.diagnostic", detail);

        String summary;
        switch (classification) {
            case "DNS_ALL_FAILED":
                summary = "解析全部失败";
                break;
            case "DNS_DIAGNOSTIC_PATH_UNAVAILABLE":
                summary = "诊断域名解析链路不可用（尚不能判断上游 DNS）";
                break;
            case "SYSTEM_DNS_FAILED":
                summary = "系统 DNS 失败";
                break;
            case "DOH_UNAVAILABLE":
                summary = "加密 DNS 不可达";
                break;
            case "DNS_ANSWER_MISMATCH_POSSIBLE_INTERFERENCE":
                summary = "解析结果不一致（待核实）";
                break;
            default:
                summary = "解析有响应";
                break;
        }
        return new DnsDiagnostic(classification, summary);
    }

    private static DnsOverHttpsResult queryDnsOverHttps(String endpoint, String accept) {
        HttpURLConnection connection = null;
        long started = System.nanoTime();
        try {
            connection = (HttpURLConnection) new URL(endpoint).openConnection();
            connection.setConnectTimeout(7000);
            connection.setReadTimeout(7000);
            connection.setRequestProperty("Accept", accept);
            connection.setRequestProperty("User-Agent", "FCL-Custom-VPN-Diagnostics/1.3.8.1");
            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) {
                return new DnsOverHttpsResult(code, elapsedMs(started),
                        new java.util.TreeSet<>(), "HTTP " + code);
            }
            try (InputStream input = connection.getInputStream();
                 BufferedReader reader = new BufferedReader(
                         new InputStreamReader(input, StandardCharsets.UTF_8))) {
                StringBuilder body = new StringBuilder();
                char[] buffer = new char[4096];
                int count;
                while ((count = reader.read(buffer)) != -1) {
                    body.append(buffer, 0, count);
                    if (body.length() > 128 * 1024) throw new IllegalStateException("DNS response too large");
                }
                JSONObject root = new JSONObject(body.toString());
                int status = root.optInt("Status", -1);
                if (status != 0) {
                    return new DnsOverHttpsResult(code, elapsedMs(started),
                            new java.util.TreeSet<>(), "DNS status " + status);
                }
                java.util.Set<String> addresses = new java.util.TreeSet<>();
                JSONArray answers = root.optJSONArray("Answer");
                if (answers != null) {
                    for (int i = 0; i < answers.length(); i++) {
                        JSONObject answer = answers.optJSONObject(i);
                        if (answer != null && answer.optInt("type", -1) == 1) {
                            String data = answer.optString("data", "").trim();
                            if (!data.isEmpty()) addresses.add(data);
                        }
                    }
                }
                return new DnsOverHttpsResult(code, elapsedMs(started), addresses, "");
            }
        } catch (Exception e) {
            return new DnsOverHttpsResult(-1, elapsedMs(started),
                    new java.util.TreeSet<>(), e.getClass().getSimpleName() + ": " + safeMessage(e));
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static boolean intersects(java.util.Set<String> first, java.util.Set<String> second) {
        for (String value : first) if (second.contains(value)) return true;
        return false;
    }

    private static String joinAddresses(java.util.Set<String> addresses) {
        return addresses.isEmpty() ? "none" : String.join(",", addresses);
    }

    private static long elapsedMs(long startedAt) {
        return java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt);
    }

    private static final class DnsDiagnostic {
        final String classification;
        final String summary;

        DnsDiagnostic(String classification, String summary) {
            this.classification = classification;
            this.summary = summary;
        }
    }

    private static final class DnsOverHttpsResult {
        final int httpStatus;
        final long latencyMs;
        final java.util.Set<String> addresses;
        final String error;

        DnsOverHttpsResult(int httpStatus, long latencyMs,
                           java.util.Set<String> addresses, String error) {
            this.httpStatus = httpStatus;
            this.latencyMs = latencyMs;
            this.addresses = addresses;
            this.error = error;
        }
    }

    private static ProbeResult probeChatGPT(Context app) {
        HttpURLConnection connection = null;
        long startedAt = System.nanoTime();
        try {
            // This request is intentionally direct: this app is included in the Android
            // VPN, so it validates the actual system TUN path rather than a loopback proxy.
            connection = (HttpURLConnection) new URL("https://chatgpt.com/").openConnection();
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(10000);
            connection.setInstanceFollowRedirects(false);
            // Use a tiny ranged GET: some edge/CDN endpoints reject HEAD even when
            // normal WebView GET requests are allowed.
            connection.setRequestProperty("Range", "bytes=0-0");
            connection.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36");
            int code = connection.getResponseCode();
            long latencyMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(
                    System.nanoTime() - startedAt);
            ChatGPTProxyService.recordDiagnostic(app, "chatgpt.probe.response",
                    "http=" + code + " latency_ms=" + latencyMs);
            return new ProbeResult(code, latencyMs,
                    code >= 200 && code < 400 ? "" : "ChatGPT HTTP " + code);
        } catch (Exception e) {
            long latencyMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(
                    System.nanoTime() - startedAt);
            ChatGPTProxyService.recordDiagnostic(app, "chatgpt.probe.failed",
                    e.getClass().getSimpleName() + " latency_ms=" + latencyMs);
            return new ProbeResult(-1, latencyMs,
                    e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String regionForNode(JSONObject node) {
        String tag = node.optString("tag", "");
        int separator = tag.indexOf('-');
        return separator > 0 ? tag.substring(0, separator).toUpperCase(java.util.Locale.ROOT) : "未知地区";
    }

    private static void saveConnectionReport(Context app, String report) {
        app.getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE).edit()
                .putString(ChatGPTProxyService.KEY_LAST_REPORT, report)
                .apply();
    }

    public static String getConnectionReport(Context context) {
        return context.getApplicationContext()
                .getSharedPreferences(ChatGPTProxyService.PREFS_NAME, Context.MODE_PRIVATE)
                .getString(ChatGPTProxyService.KEY_LAST_REPORT, "");
    }

    private static final class ProbeResult {
        final int httpStatus;
        final long latencyMs;
        final String error;

        ProbeResult(int httpStatus, long latencyMs, String error) {
            this.httpStatus = httpStatus;
            this.latencyMs = latencyMs;
            this.error = error;
        }

        boolean isUsable() {
            return httpStatus >= 200 && httpStatus < 400;
        }
    }

    private static String safeMessage(Throwable e) {
        String message = e.getMessage();
        return message == null || message.trim().isEmpty() ? e.getClass().getSimpleName() : message;
    }

    private static void complete(Consumer<String> callback, String message) {
        if (callback != null) MAIN.post(() -> callback.accept(message));
    }

    private static void completeIfCurrent(Consumer<String> callback, String message, long requestId) {
        if (callback != null) MAIN.post(() -> {
            if (isCurrentRequest(requestId)) callback.accept(message);
        });
    }
}
