package com.tungsten.fclcore.mod;

import com.tungsten.fclcore.task.FileDownloadTask;

import org.junit.Test;

import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class RemoteModFileIntegrityTest {

    @Test
    public void mapsSupportedProviderHashesToIntegrityChecks() {
        RemoteMod.File file = new RemoteMod.File(
                Map.of("sha256", "abc123"),
                "https://example.invalid/mod.jar",
                "mod.jar"
        );

        FileDownloadTask.IntegrityCheck check = file.getIntegrityCheck();
        assertEquals("SHA-256", check.getAlgorithm());
        assertEquals("abc123", check.getChecksum());
    }

    @Test
    public void prefersSha512WhenProviderSuppliesMultipleHashes() {
        RemoteMod.File file = new RemoteMod.File(
                Map.of("md5", "old", "sha1", "middle", "sha256", "strong", "sha512", "strongest"),
                "https://example.invalid/mod.jar",
                "mod.jar"
        );

        FileDownloadTask.IntegrityCheck check = file.getIntegrityCheck();
        assertEquals("SHA-512", check.getAlgorithm());
        assertEquals("strongest", check.getChecksum());
    }

    @Test
    public void returnsNoIntegrityCheckWhenProviderHasNoSupportedHash() {
        RemoteMod.File file = new RemoteMod.File(
                Map.of("unsupported", "abc123"),
                "https://example.invalid/mod.jar",
                "mod.jar"
        );

        assertNull(file.getIntegrityCheck());
    }
}
