package com.tungsten.fcl.ui.download.common;

import com.tungsten.fclcore.download.BMCLAPIDownloadProvider;
import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository;

import org.junit.Test;

import java.net.URL;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;

/** Regression tests for the original FCL single-source and aggregate repository routing policy. */
public class DownloadPageRepositoryRoutingTest {

    @Test
    public void aggregateSearchDeduplicatesSameTitleAndAuthorEvenWhenUpdatedFarApart() {
        RemoteMod curse = remote("iris", "Iris Shaders", "coderbot");
        RemoteMod modrinth = remote("irisshaders", "Iris Shaders", "coderbot");

        org.junit.Assert.assertTrue(DownloadPage.sameProjectIdentity(curse, modrinth));
    }

    @Test
    public void aggregateSearchDoesNotMergeSameTitleFromDifferentAuthors() {
        RemoteMod first = remote("project-one", "World Map", "author-one");
        RemoteMod second = remote("project-two", "World Map", "author-two");

        org.junit.Assert.assertFalse(DownloadPage.sameProjectIdentity(first, second));
    }

    @Test
    public void aggregateSearchUsesExactSlugAsStrongIdentity() {
        RemoteMod first = remote("Iris-Shaders", "Old title", "author-one");
        RemoteMod second = remote("iris_shaders", "New title", "author-two");

        org.junit.Assert.assertTrue(DownloadPage.sameProjectIdentity(first, second));
    }

    private static RemoteMod remote(String slug, String title, String author) {
        return new RemoteMod(slug, author, title, "", List.of(), "", "", null, 0, "");
    }

    @Test
    public void curseForgeDetailEndpointsKeepOfficialAndMirrorCandidates() {
        BMCLAPIDownloadProvider provider = new BMCLAPIDownloadProvider("https://bmclapi2.bangbang93.com");

        List<URL> versions = provider.injectURLWithCandidates(
                "https://api.curseforge.com/v1/mods/394468/files");
        assertEquals(2, versions.size());
        assertEquals("https://api.curseforge.com/v1/mods/394468/files", versions.get(0).toString());
        assertEquals("https://mod.mcimirror.top/curseforge/v1/mods/394468/files", versions.get(1).toString());

        List<URL> fingerprints = provider.injectURLWithCandidates(
                "https://api.curseforge.com/v1/fingerprints/432");
        assertEquals(2, fingerprints.size());
        assertEquals("https://api.curseforge.com/v1/fingerprints/432", fingerprints.get(0).toString());
        assertEquals("https://mod.mcimirror.top/curseforge/v1/fingerprints/432", fingerprints.get(1).toString());
    }

    @Test
    public void curseForgeCategoryEndpointKeepsOfficialAndMirrorCandidates() {
        BMCLAPIDownloadProvider provider = new BMCLAPIDownloadProvider("https://bmclapi2.bangbang93.com");

        List<URL> categories = provider.injectURLWithCandidates(
                "https://api.curseforge.com/v1/categories?gameId=432");
        assertEquals(2, categories.size());
        assertEquals("https://api.curseforge.com/v1/categories?gameId=432", categories.get(0).toString());
        assertEquals("https://mod.mcimirror.top/curseforge/v1/categories?gameId=432", categories.get(1).toString());
    }

    @Test
    public void modrinthSearchResultPayloadIsRecognizedByTheRenderer() {
        ModrinthRemoteModRepository.ProjectSearchResult result =
                new ModrinthRemoteModRepository.ProjectSearchResult(
                        "example-project", "Example Project", "description", List.of(),
                        "mod", 100, null, "project-id", "author", List.of(),
                        null, null, "latest-version-id");

        org.junit.Assert.assertTrue(DownloadPage.isSupportedSearchResultData(result));
        org.junit.Assert.assertTrue(result.hasDownloadableVersion());
    }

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
