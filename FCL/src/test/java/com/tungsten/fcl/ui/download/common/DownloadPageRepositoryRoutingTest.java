package com.tungsten.fcl.ui.download.common;

import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.RemoteModRepository;
import com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository;
import org.junit.Test;

import java.util.Collections;

import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_MOD;
import static com.tungsten.fcl.ui.download.DownloadUI.PAGE_ID_DOWNLOAD_MODPACK;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

public class DownloadPageRepositoryRoutingTest {

    @Test
    public void recognizesBothModrinthProjectRepresentations() {
        assertTrue(DownloadPage.isModrinthSearchResultClass(ModrinthRemoteModRepository.Project.class));
        assertTrue(DownloadPage.isModrinthSearchResultClass(
                ModrinthRemoteModRepository.ProjectSearchResult.class));
        assertFalse(DownloadPage.isModrinthSearchResultClass(String.class));
        assertFalse(DownloadPage.isModrinthSearchResultClass(null));
    }

    @Test
    public void modrinthProjectWithNullableSlugAndNoLatestVersionRemainsRenderable() {
        ModrinthRemoteModRepository.ProjectSearchResult hit =
                new ModrinthRemoteModRepository.ProjectSearchResult(
                        null, "Iris", "A shader loader", Collections.emptyList(),
                        "mod", 1000, null, "iris-project-id", "author",
                        Collections.singletonList("1.21.1"), null, null, null);

        assertTrue("Project identity must not depend on optional slug",
                hit.hasSearchIdentity());
        assertTrue("Supported game-version metadata remains a valid search hint",
                hit.hasVersionMetadata());
        RemoteMod mod = hit.toMod();
        assertEquals("iris-project-id", mod.getSlug());
        assertEquals(1, SearchResultFilters.filterRenderableSearchResults(
                Collections.singletonList(mod)).size());
    }

    @Test
    public void modrinthProjectWithMissingIdentityIsRejected() {
        ModrinthRemoteModRepository.ProjectSearchResult hit =
                new ModrinthRemoteModRepository.ProjectSearchResult(
                        "iris", "Iris", "A shader loader", Collections.emptyList(),
                        "mod", 1000, null, null, "author",
                        Collections.emptyList(), null, null, null);
        assertFalse(hit.hasSearchIdentity());
    }

    @Test
    public void modrinthProjectWithoutAnyVersionMetadataIsRejected() {
        ModrinthRemoteModRepository.ProjectSearchResult hit =
                new ModrinthRemoteModRepository.ProjectSearchResult(
                        "iris", "Iris", "A shader loader", Collections.emptyList(),
                        "mod", 1000, null, "iris-project-id", "author",
                        Collections.emptyList(), null, null, null);
        assertFalse(hit.hasVersionMetadata());
        assertEquals(0, SearchResultFilters.filterRenderableSearchResults(
                Collections.singletonList(hit.toMod())).size());
    }

    @Test
    public void aggregateSearchRoutesEachProviderToItsOwnRepository() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        assertEquals(curse, DownloadPage.repositoryForSource(
                true, true, false, curse, modrinth, fallback));
        assertEquals(modrinth, DownloadPage.repositoryForSource(
                false, true, false, curse, modrinth, fallback));
    }

    @Test
    public void singleSourceSearchDoesNotRedirectTheSelectedProvider() {
        Object curse = new Object();
        Object modrinth = new Object();
        Object fallback = new Object();

        assertEquals(fallback, DownloadPage.repositoryForSource(
                true, false, true, curse, modrinth, fallback));
        assertEquals(modrinth, DownloadPage.repositoryForSource(
                false, false, true, curse, modrinth, fallback));
        assertEquals(curse, DownloadPage.repositoryForSource(
                true, false, false, curse, modrinth, fallback));
        assertEquals(fallback, DownloadPage.repositoryForSource(
                false, false, false, curse, modrinth, fallback));
    }

    @Test
    public void missingProviderRepositoryUsesCurrentRepositoryFallback() {
        Object fallback = new Object();
        assertEquals(fallback, DownloadPage.repositoryForSource(
                true, true, false, null, new Object(), fallback));
        assertEquals(fallback, DownloadPage.repositoryForSource(
                false, true, false, new Object(), null, fallback));
    }

    @Test
    public void identicalSearchInputsProduceIdenticalRequestKeys() {
        assertEquals(key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 0, "Iris", 1),
                key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 0, "Iris", 1));
    }

    @Test
    public void requestKeyChangesWhenSearchInputsChange() {
        String baseline = key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 0, "Iris", 1);
        assertNotEquals(baseline, key(PAGE_ID_DOWNLOAD_MOD, "CurseForge", 0, "Iris", 1));
        assertNotEquals(baseline, key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 1, "Iris", 1));
        assertNotEquals(baseline, key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 0, "Sodium", 1));
        assertNotEquals(baseline, key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 0, "Iris", 2));
        assertNotEquals(baseline, key(PAGE_ID_DOWNLOAD_MODPACK, "Aggregate", 0, "Iris", 1));
    }

    @Test
    public void duplicateRequestIsSuppressedOnlyWhileSameRequestIsLoading() {
        String key = key(PAGE_ID_DOWNLOAD_MOD, "Aggregate", 0, "Iris", 1);
        assertTrue(DownloadPage.shouldSuppressDuplicateSearch(true, key, key));
        assertFalse(DownloadPage.shouldSuppressDuplicateSearch(false, key, key));
        assertFalse(DownloadPage.shouldSuppressDuplicateSearch(true, key, key + "|different"));
        assertFalse(DownloadPage.shouldSuppressDuplicateSearch(true, key, null));
    }

    private static String key(int pageId, String source, int offset, String filter, int loader) {
        return DownloadPage.buildSearchRequestKey(pageId, source, "1.20.1", null, offset,
                filter, RemoteModRepository.SortType.POPULARITY, loader);
    }
}
