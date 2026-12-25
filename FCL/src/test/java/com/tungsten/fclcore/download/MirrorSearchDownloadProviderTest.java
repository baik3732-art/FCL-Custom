package com.tungsten.fclcore.download;

import org.junit.Test;

import java.net.URL;
import java.util.List;

import static org.junit.Assert.assertEquals;

/** URL-routing regression tests for the official-first MCIM mirror provider. */
public class MirrorSearchDownloadProviderTest {

    private final MirrorSearchDownloadProvider provider = new MirrorSearchDownloadProvider(false);

    @Test
    public void mapsModrinthApiToMirrorNamespace() {
        List<URL> candidates = provider.injectURLWithCandidates(
                "https://api.modrinth.com/v2/project/example/version?limit=10");
        assertEquals(2, candidates.size());
        assertEquals("https://api.modrinth.com/v2/project/example/version?limit=10",
                candidates.get(0).toString());
        assertEquals("https://mod.mcimirror.top/modrinth/v2/project/example/version?limit=10",
                candidates.get(1).toString());
    }

    @Test
    public void usesMirrorFirstWhenConfiguredForMainland() {
        List<URL> candidates = new MirrorSearchDownloadProvider(true)
                .injectURLWithCandidates("https://api.modrinth.com/v2/project/example/version");
        assertEquals(2, candidates.size());
        assertEquals("https://mod.mcimirror.top/modrinth/v2/project/example/version",
                candidates.get(0).toString());
        assertEquals("https://api.modrinth.com/v2/project/example/version",
                candidates.get(1).toString());
    }

    @Test
    public void mapsBothCurseForgeCdnHostsToMirror() {
        assertMirror("https://edge.forgecdn.net/files/1/2/mod.jar",
                "https://mod.mcimirror.top/files/1/2/mod.jar");
        assertMirror("https://mediafilez.forgecdn.net/files/1/2/mod.jar",
                "https://mod.mcimirror.top/files/1/2/mod.jar");
    }

    @Test
    public void leavesUnknownHostsOfficialOnly() {
        List<URL> candidates = provider.injectURLWithCandidates(
                "https://example.org/resource");
        assertEquals(1, candidates.size());
        assertEquals("https://example.org/resource", candidates.get(0).toString());
    }

    private void assertMirror(String source, String expectedMirror) {
        List<URL> candidates = provider.injectURLWithCandidates(source);
        assertEquals(2, candidates.size());
        assertEquals(source, candidates.get(0).toString());
        assertEquals(expectedMirror, candidates.get(1).toString());
    }
}
