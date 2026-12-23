package com.tungsten.fcl.ui.download.common;

import com.tungsten.fclcore.mod.RemoteMod;
import com.tungsten.fclcore.mod.curse.CurseAddon;
import com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository;
import com.tungsten.fclcore.util.Logging;

import java.util.ArrayList;
import java.util.List;
import java.util.logging.Level;

/** Shared validation for remote search results before they are displayed or used for fallback routing. */
final class SearchResultFilters {

    private SearchResultFilters() {
    }

    /**
     * Search APIs occasionally return incomplete project records. They cannot be opened safely
     * by the FCL detail page, so discard only malformed entries instead of rendering blank rows.
     */
    // Modrinth search results normalize a nullable slug to the project ID before reaching this filter.
    // The same checks run before source fallback and again before final rendering.
    static ArrayList<RemoteMod> filterRenderableSearchResults(List<RemoteMod> results) {
        ArrayList<RemoteMod> valid = new ArrayList<>(results.size());
        int nullRecords = 0;
        int missingSource = 0;
        int missingTitle = 0;
        int missingSlug = 0;
        int missingProjectIdentity = 0;
        int missingVersionMetadata = 0;
        int curseForgeRecords = 0;
        int modrinthRecords = 0;
        for (RemoteMod mod : results) {
            if (mod == null) {
                nullRecords++;
                continue;
            }
            Object data = mod.getData();
            boolean modrinthSource = data instanceof ModrinthRemoteModRepository.Project
                    || data instanceof ModrinthRemoteModRepository.ProjectSearchResult;
            boolean supportedSource = isSupportedSearchResultData(data);
            boolean hasValidProjectIdentity = !(data instanceof ModrinthRemoteModRepository.ProjectSearchResult searchResult)
                    || searchResult.hasSearchIdentity();
            boolean hasVersionMetadata = !(data instanceof ModrinthRemoteModRepository.ProjectSearchResult searchResult)
                    || searchResult.hasVersionMetadata();
            if (!hasValidProjectIdentity) missingProjectIdentity++;
            if (!hasVersionMetadata) missingVersionMetadata++;
            if (data instanceof CurseAddon) {
                curseForgeRecords++;
            } else if (modrinthSource) {
                modrinthRecords++;
            } else {
                missingSource++;
            }
            boolean hasTitle = mod.getTitle() != null && !mod.getTitle().trim().isEmpty();
            boolean hasSlug = mod.getSlug() != null && !mod.getSlug().trim().isEmpty();
            if (!hasTitle) missingTitle++;
            if (!hasSlug) missingSlug++;
            if (!supportedSource || !hasValidProjectIdentity || !hasVersionMetadata || !hasTitle || !hasSlug) {
                continue;
            }
            valid.add(mod);
        }
        int rejected = results.size() - valid.size();
        if (rejected > 0) {
            Logging.LOG.log(Level.WARNING, "[MOD_DIAG] search_result_filter input=" + results.size()
                    + " kept=" + valid.size() + " rejected=" + rejected
                    + " nullRecords=" + nullRecords + " unsupportedOrMissingSource=" + missingSource
                    + " missingTitle=" + missingTitle + " missingSlug=" + missingSlug
                    + " missingProjectIdentity=" + missingProjectIdentity
                    + " missingVersionMetadata=" + missingVersionMetadata
                    + " curseForgeRecords=" + curseForgeRecords + " modrinthRecords=" + modrinthRecords);
        }
        return valid;
    }

    static boolean isSupportedSearchResultData(Object data) {
        return data instanceof CurseAddon
                || data instanceof ModrinthRemoteModRepository.Project
                || data instanceof ModrinthRemoteModRepository.ProjectSearchResult;
    }
}
