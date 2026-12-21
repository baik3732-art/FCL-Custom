package com.tungsten.fclcore.mod.curse;

import com.tungsten.fclcore.download.DownloadProvider;
import com.tungsten.fclcore.download.DownloadProviderWrapper;
import com.tungsten.fclcore.util.io.ResponseCodeException;

import java.net.SocketTimeoutException;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Safe, structured diagnostics for CurseForge-backed resource searches.
 *
 * URLs are deliberately sanitized: free-text search filters and unknown query parameters
 * are never written to launcher logs. Authentication headers and API keys are never exposed.
 */
public final class WorldSearchDiagnostics {
    private static final AtomicLong REQUEST_SEQUENCE = new AtomicLong();
    private static final ThreadLocal<Long> CURRENT_REQUEST_ID = new ThreadLocal<>();
    private static final Set<String> SAFE_QUERY_KEYS = Collections.unmodifiableSet(
            new java.util.HashSet<>(Arrays.asList(
                    "gameId", "classId", "categoryId", "gameVersion", "index", "pageSize"
            ))
    );

    private WorldSearchDiagnostics() {
    }

    public static long nextRequestId() {
        return REQUEST_SEQUENCE.incrementAndGet();
    }

    /** Bind one request ID to the current worker thread so page, repository and API logs correlate. */
    public static void bindRequestId(long requestId) {
        if (requestId > 0L) {
            CURRENT_REQUEST_ID.set(requestId);
        } else {
            CURRENT_REQUEST_ID.remove();
        }
    }

    public static void clearRequestId() {
        CURRENT_REQUEST_ID.remove();
    }

    public static long currentOrNewRequestId() {
        Long current = CURRENT_REQUEST_ID.get();
        return current != null ? current : nextRequestId();
    }

    public static Long currentRequestIdOrNull() {
        return CURRENT_REQUEST_ID.get();
    }

    public static String providerName(DownloadProvider provider) {
        while (provider instanceof DownloadProviderWrapper wrapper) {
            provider = wrapper.getProvider();
        }
        return provider == null ? "none" : provider.getClass().getSimpleName();
    }

    public static String safeUrl(URL url) {
        if (url == null) {
            return "<null>";
        }
        StringBuilder result = new StringBuilder()
                .append(url.getProtocol()).append("://").append(url.getHost())
                .append(url.getPath());
        String query = url.getQuery();
        if (query == null || query.isEmpty()) {
            return result.toString();
        }

        List<String> safeParameters = new ArrayList<>();
        for (String parameter : query.split("&")) {
            int separator = parameter.indexOf('=');
            String key = separator >= 0 ? parameter.substring(0, separator) : parameter;
            if (SAFE_QUERY_KEYS.contains(key)) {
                safeParameters.add(parameter);
            }
        }
        if (!safeParameters.isEmpty()) {
            result.append('?').append(String.join("&", safeParameters));
        }
        return result.toString();
    }

    public static String candidateList(List<URL> candidates) {
        if (candidates == null || candidates.isEmpty()) {
            return "[]";
        }
        List<String> safe = new ArrayList<>(candidates.size());
        for (URL candidate : candidates) {
            safe.add(safeUrl(candidate));
        }
        return safe.toString();
    }

    public static String errorSummary(Throwable error) {
        Throwable current = error;
        while (current != null) {
            if (current instanceof ResponseCodeException response) {
                return "HTTP " + response.getResponseCode();
            }
            if (current instanceof SocketTimeoutException) {
                return "SocketTimeoutException";
            }
            current = current.getCause();
        }
        return error == null ? "unknown" : error.getClass().getSimpleName();
    }

    public static String elapsed(long startedNanos) {
        return String.format(Locale.ROOT, "%.1fms",
                (System.nanoTime() - startedNanos) / 1_000_000.0);
    }
}
