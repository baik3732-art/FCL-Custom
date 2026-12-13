package com.tungsten.fcl.ui.download.common;

import org.junit.Test;

import static org.junit.Assert.assertSame;

/** Regression tests for the original FCL single-source and aggregate repository routing policy. */
public class DownloadPageRepositoryRoutingTest {

    @Test
    public void aggregateSearchRoutesByResultProvider() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        assertSame(curse, DownloadPage.repositoryForSource(true, true, false, curse, modrinth, fallback));
        assertSame(modrinth, DownloadPage.repositoryForSource(false, true, true, curse, modrinth, fallback));
    }

    @Test
    public void selectedSingleSourceUsesDynamicCurrentRepository() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        // CurseForge selected: CurseForge results use the current repository.
        assertSame(fallback, DownloadPage.repositoryForSource(true, false, false, curse, modrinth, fallback));
        // Modrinth selected: Modrinth results use the current repository.
        assertSame(fallback, DownloadPage.repositoryForSource(false, false, true, curse, modrinth, fallback));
    }

    @Test
    public void cachedResultFromOtherProviderUsesPinnedProviderRepository() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        // Current source is CurseForge, but cached item belongs to Modrinth.
        assertSame(modrinth, DownloadPage.repositoryForSource(false, false, false, curse, modrinth, fallback));
        // Current source is Modrinth, but cached item belongs to CurseForge.
        assertSame(curse, DownloadPage.repositoryForSource(true, false, true, curse, modrinth, fallback));
    }
}
