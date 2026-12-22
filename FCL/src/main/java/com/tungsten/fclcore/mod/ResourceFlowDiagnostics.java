package com.tungsten.fclcore.mod;

import java.net.URL;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.WeakHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Temporary end-to-end diagnostics for the resource search and download flow.
 * Values are correlated in memory only; no search text, credentials or API keys are persisted.
 */
public final class ResourceFlowDiagnostics {
    private static final AtomicLong SEQUENCE = new AtomicLong();
    private static final ThreadLocal<Long> CURRENT_FLOW_ID = new ThreadLocal<>();
    private static final Map<Object, Long> OBJECT_FLOW_IDS =
            Collections.synchronizedMap(new WeakHashMap<>());

    private ResourceFlowDiagnostics() {
    }

    public static long nextFlowId() {
        return SEQUENCE.incrementAndGet();
    }

    public static void bindFlowId(long flowId) {
        if (flowId > 0L) {
            CURRENT_FLOW_ID.set(flowId);
        } else {
            CURRENT_FLOW_ID.remove();
        }
    }

    public static void clearFlowId() {
        CURRENT_FLOW_ID.remove();
    }

    public static Long currentFlowIdOrNull() {
        return CURRENT_FLOW_ID.get();
    }

    public static long currentOrNewFlowId() {
        Long current = CURRENT_FLOW_ID.get();
        return current != null ? current : nextFlowId();
    }

    public static void associate(Object value, long flowId) {
        if (value != null && flowId > 0L) {
            OBJECT_FLOW_IDS.put(value, flowId);
        }
    }

    public static <T> List<T> associateAll(List<T> values, long flowId) {
        if (values != null) {
            for (T value : values) {
                associate(value, flowId);
            }
        }
        return values;
    }

    public static long flowIdFor(Object value) {
        Long flowId = value == null ? null : OBJECT_FLOW_IDS.get(value);
        return flowId != null ? flowId : nextFlowId();
    }

    public static String safeUrl(URL url) {
        if (url == null) {
            return "<null>";
        }
        return url.getProtocol() + "://" + url.getHost() + url.getPath();
    }

    public static String elapsed(long startedNanos) {
        return String.format(java.util.Locale.ROOT, "%.1fms",
                (System.nanoTime() - startedNanos) / 1_000_000.0);
    }

    public static String errorType(Throwable error) {
        Throwable current = error;
        while (current != null && (current instanceof java.util.concurrent.CompletionException
                || current instanceof java.util.concurrent.ExecutionException) && current.getCause() != null) {
            current = current.getCause();
        }
        return current == null ? "unknown" : current.getClass().getSimpleName();
    }
}
