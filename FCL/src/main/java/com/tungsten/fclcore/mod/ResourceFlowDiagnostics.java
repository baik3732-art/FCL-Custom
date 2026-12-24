package com.tungsten.fclcore.mod;

import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.net.URL;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Temporary end-to-end diagnostics for the resource search and download flow.
 * Values are correlated in memory only; no search text, credentials or API keys are persisted.
 *
 * <p>Keys use weak <em>identity</em> semantics. RemoteMod.Version is a record whose generated
 * hashCode traverses dependency objects; some valid dependency variants contain null fields.
 * A WeakHashMap therefore called application hashCode/equals while recording diagnostics and
 * could abort the UI callback after a successful versions response.</p>
 */
public final class ResourceFlowDiagnostics {
    private static final AtomicLong SEQUENCE = new AtomicLong();
    private static final ThreadLocal<Long> CURRENT_FLOW_ID = new ThreadLocal<>();
    private static final ReferenceQueue<Object> OBJECT_QUEUE = new ReferenceQueue<>();
    private static final Map<IdentityWeakReference, Long> OBJECT_FLOW_IDS = new HashMap<>();

    private ResourceFlowDiagnostics() {
    }

    /** Weak reference whose hash and equality are based only on object identity. */
    private static final class IdentityWeakReference extends WeakReference<Object> {
        private final int identityHash;

        IdentityWeakReference(Object value, ReferenceQueue<Object> queue) {
            super(value, queue);
            identityHash = System.identityHashCode(value);
        }

        IdentityWeakReference(Object value) {
            super(value);
            identityHash = System.identityHashCode(value);
        }

        @Override
        public int hashCode() {
            return identityHash;
        }

        @Override
        public boolean equals(Object other) {
            if (this == other) {
                return true;
            }
            if (!(other instanceof IdentityWeakReference)) {
                return false;
            }
            Object value = get();
            return value != null && value == ((IdentityWeakReference) other).get();
        }
    }

    private static void expungeCollectedObjects() {
        IdentityWeakReference collected;
        while ((collected = (IdentityWeakReference) OBJECT_QUEUE.poll()) != null) {
            OBJECT_FLOW_IDS.remove(collected);
        }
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
            synchronized (OBJECT_FLOW_IDS) {
                expungeCollectedObjects();
                OBJECT_FLOW_IDS.put(new IdentityWeakReference(value, OBJECT_QUEUE), flowId);
            }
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
        if (value == null) {
            return nextFlowId();
        }
        synchronized (OBJECT_FLOW_IDS) {
            expungeCollectedObjects();
            Long flowId = OBJECT_FLOW_IDS.get(new IdentityWeakReference(value));
            return flowId != null ? flowId : nextFlowId();
        }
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
