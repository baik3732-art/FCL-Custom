package com.tungsten.fcl.activity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SynModTogglePolicyTest {
    @Test fun disablingAnEnabledJarUsesDisabledSuffix() {
        assertEquals("example.jar.disabled", SynModTogglePolicy.targetName("example.jar", false))
    }

    @Test fun enablingADisabledJarRestoresJarSuffix() {
        assertEquals("example.jar", SynModTogglePolicy.targetName("example.jar.disabled", true))
    }

    @Test fun unchangedStateDoesNotProduceRenameTarget() {
        assertNull(SynModTogglePolicy.targetName("example.jar", true))
        assertNull(SynModTogglePolicy.targetName("example.jar.disabled", false))
    }

    @Test fun rejectsUnrelatedFiles() {
        assertNull(SynModTogglePolicy.targetName("config.json", false))
        assertFalse(SynModTogglePolicy.isRecognizedModFile("config.json"))
        assertTrue(SynModTogglePolicy.isRecognizedModFile("example.jar"))
        assertTrue(SynModTogglePolicy.isRecognizedModFile("example.jar.disabled"))
    }
}
