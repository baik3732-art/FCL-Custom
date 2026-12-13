package com.tungsten.fcl.ui.download.common;

import org.junit.Test;

import static org.junit.Assert.assertSame;

/** Guards against detail pages using the currently selected source instead of the result source. */
public class DownloadPageRepositoryRoutingTest {

    @Test
    public void routesCurseForgeResultToCurseForgeRepository() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        assertSame(curse, DownloadPage.repositoryForSource(true, curse, modrinth, fallback));
    }

    @Test
    public void routesModrinthResultToModrinthRepository() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        assertSame(modrinth, DownloadPage.repositoryForSource(false, curse, modrinth, fallback));
    }

    @Test
    public void fallsBackWhenSourceRepositoryIsUnavailable() {
        Object fallback = new Object();

        assertSame(fallback, DownloadPage.repositoryForSource(true, null, new Object(), fallback));
        assertSame(fallback, DownloadPage.repositoryForSource(false, new Object(), null, fallback));
    }
}
