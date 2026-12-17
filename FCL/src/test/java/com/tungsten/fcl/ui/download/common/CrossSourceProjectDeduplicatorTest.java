package com.tungsten.fcl.ui.download.common;

import org.junit.Test;

import java.time.Instant;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class CrossSourceProjectDeduplicatorTest {
    private static final Instant UPDATED = Instant.parse("2026-12-01T12:00:00Z");

    @Test
    public void mergesEqualNormalizedSlugOnlyAcrossProviders() {
        assertTrue(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "Xaeros-Minimap", UPDATED, true,
                "xaeros-minimap", UPDATED.plusSeconds(60), false));
    }

    @Test
    public void doesNotMergeDifferentSlugsEvenWhenTitlesMayMatch() {
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "minimap-alpha", UPDATED, true,
                "minimap-beta", UPDATED.plusSeconds(60), false));
    }

    @Test
    public void doesNotMergeTwoEntriesFromTheSameProvider() {
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "same-project", UPDATED, true,
                "same-project", UPDATED.plusSeconds(60), true));
    }

    @Test
    public void requiresBothUpdateTimestamps() {
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "same-project", null, true,
                "same-project", UPDATED, false));
    }

    @Test
    public void sevenDayBoundaryIsInclusiveButAnythingLaterIsNot() {
        assertTrue(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "same-project", UPDATED, true,
                "same-project", UPDATED.plusSeconds(7L * 24 * 60 * 60), false));
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "same-project", UPDATED, true,
                "same-project", UPDATED.plusSeconds(7L * 24 * 60 * 60 + 1), false));
    }


    @Test
    public void curatedMappingDeduplicatesDifferentPlatformSlugsWithoutTimestampGuessing() {
        assertTrue(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "irisshaders", null, true,
                "iris", null, false,
                "iris"));
    }

    @Test
    public void curatedMappingDoesNotMergeSameProviderResults() {
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "irisshaders", UPDATED, true,
                "iris", UPDATED, true,
                "iris"));
    }

    @Test
    public void replacesBrokenEarlierSourceWithUsableMirror() {
        assertTrue(CrossSourceProjectDeduplicator.shouldReplaceExisting(false, true));
    }

    @Test
    public void keepsEarlierSourceWhenItAlreadyHasVersions() {
        assertFalse(CrossSourceProjectDeduplicator.shouldReplaceExisting(true, true));
        assertFalse(CrossSourceProjectDeduplicator.shouldReplaceExisting(true, false));
    }

    @Test
    public void keepsEarlierSourceWhenNeitherMirrorHasVersions() {
        assertFalse(CrossSourceProjectDeduplicator.shouldReplaceExisting(false, false));
    }

    @Test
    public void doesNotCollapseDifferentSlugSeparators() {
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "project-one", UPDATED, true,
                "project_one", UPDATED.plusSeconds(60), false));
    }

    @Test
    public void rejectsEmptyOrPunctuationOnlySlugs() {
        assertFalse(CrossSourceProjectDeduplicator.isSameCrossSourceProject(
                "!!!", UPDATED, true,
                "???", UPDATED, false));
    }
}
