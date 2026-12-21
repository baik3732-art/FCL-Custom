package com.tungsten.fclcore.mod.curse;

import org.junit.Test;

import java.net.URL;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class WorldSearchDiagnosticsTest {
    @Test
    public void safeUrlKeepsUsefulApiParametersButOmitsFreeText() throws Exception {
        URL url = new URL("https://api.curseforge.com/v1/mods/search?gameId=432&classId=17&gameVersion=1.20.1&searchFilter=private+search&pageSize=30");

        String safe = WorldSearchDiagnostics.safeUrl(url);

        assertTrue(safe.contains("gameId=432"));
        assertTrue(safe.contains("classId=17"));
        assertTrue(safe.contains("gameVersion=1.20.1"));
        assertTrue(safe.contains("pageSize=30"));
        assertFalse(safe.contains("searchFilter"));
        assertFalse(safe.contains("private"));
    }

    @Test
    public void propagatesRequestIdWithinTheCurrentWorkerThread() {
        long requestId = Long.MAX_VALUE - 10L;
        WorldSearchDiagnostics.bindRequestId(requestId);
        try {
            assertTrue(WorldSearchDiagnostics.currentRequestIdOrNull() == requestId);
            assertTrue(WorldSearchDiagnostics.currentOrNewRequestId() == requestId);
        } finally {
            WorldSearchDiagnostics.clearRequestId();
        }
        assertTrue(WorldSearchDiagnostics.currentRequestIdOrNull() == null);
    }

    @Test
    public void safeUrlDoesNotExposeUnknownQueryParameters() throws Exception {
        URL url = new URL("https://mod.mcimirror.top/curseforge/v1/mods/17/files?api_key=hidden&pageSize=50&token=hidden-token");

        String safe = WorldSearchDiagnostics.safeUrl(url);

        assertTrue(safe.contains("pageSize=50"));
        assertFalse(safe.contains("api_key"));
        assertFalse(safe.contains("hidden"));
        assertFalse(safe.contains("token="));
    }
}
