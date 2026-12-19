package com.tungsten.fcl.ui.download.common;

import java.time.Duration;
import java.time.Instant;
import java.util.Locale;

/**
 * Conservative identity matching for Modrinth/CurseForge search aggregation.
 *
 * <p>Titles are not unique identifiers. Only an equal normalized slug, opposite
 * providers, and known update timestamps within the seven-day merge window are
 * enough evidence to hide one cross-provider duplicate.</p>
 */
final class CrossSourceProjectDeduplicator {
    private static final Duration MAX_UPDATE_DISTANCE = Duration.ofDays(7);

    private CrossSourceProjectDeduplicator() {
    }

    static String normalizeSlug(String slug) {
        if (slug == null) {
            return null;
        }
        String normalized = slug.trim().toLowerCase(Locale.ROOT);
        // Keep punctuation intact: deleting separators could falsely equate distinct slugs.
        return normalized.isEmpty() ? null : normalized;
    }

    static boolean shouldReplaceExisting(boolean existingHasVersions, boolean incomingHasVersions) {
        return !existingHasVersions && incomingHasVersions;
    }

    static boolean isSameCrossSourceProject(
            String firstSlug,
            Instant firstModified,
            boolean firstIsCurseForge,
            String secondSlug,
            Instant secondModified,
            boolean secondIsCurseForge) {
        return isSameCrossSourceProject(firstSlug, firstModified, firstIsCurseForge,
                secondSlug, secondModified, secondIsCurseForge, null);
    }

    /**
     * A curated mapping from the launcher metadata is stronger evidence than slug/date
     * similarity. It safely handles projects whose CurseForge and Modrinth slugs differ
     * (for example, CurseForge "irisshaders" and Modrinth "iris").
     */
    static boolean isSameCrossSourceProject(
            String firstSlug,
            Instant firstModified,
            boolean firstIsCurseForge,
            String secondSlug,
            Instant secondModified,
            boolean secondIsCurseForge,
            String curatedModrinthSlug) {
        if (firstIsCurseForge == secondIsCurseForge) {
            return false;
        }

        String modrinthSlug = firstIsCurseForge ? secondSlug : firstSlug;
        String curatedKey = normalizeSlug(curatedModrinthSlug);
        if (curatedKey != null && curatedKey.equals(normalizeSlug(modrinthSlug))) {
            return true;
        }

        if (firstModified == null || secondModified == null) {
            return false;
        }
        String firstKey = normalizeSlug(firstSlug);
        String secondKey = normalizeSlug(secondSlug);
        if (firstKey == null || !firstKey.equals(secondKey)) {
            return false;
        }

        return Duration.between(firstModified, secondModified)
                .abs()
                .compareTo(MAX_UPDATE_DISTANCE) <= 0;
    }
}
