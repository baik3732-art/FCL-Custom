package com.tungsten.fcl.setting

import com.google.gson.Gson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MenuSettingPerformanceProfileTest {

    private val gson = Gson()

    @Test
    fun defaultsToBalancedProfile() {
        assertEquals(PerformanceProfile.BALANCED, MenuSetting().performanceProfile)
    }

    @Test
    fun roundTripsSelectedProfileAndKeepsLegacyCompatibilityFields() {
        val setting = MenuSetting().apply {
            performanceProfile = PerformanceProfile.AGGRESSIVE
        }

        val json = gson.toJson(setting)
        assertTrue(json.contains("\"performanceProfile\":\"AGGRESSIVE\""))
        assertTrue(json.contains("\"requestMaxRefreshRate\":true"))
        assertTrue(json.contains("\"requestMaxRefreshRateConfigured\":true"))

        val restored = gson.fromJson(json, MenuSetting::class.java)
        assertEquals(PerformanceProfile.AGGRESSIVE, restored.performanceProfile)
    }

    @Test
    fun migratesExplicitLegacyMaxRefreshRequestToAggressiveProfile() {
        val restored = gson.fromJson(
            """{"performanceMode":false,"requestMaxRefreshRate":true,"requestMaxRefreshRateConfigured":true}""",
            MenuSetting::class.java
        )

        assertEquals(PerformanceProfile.AGGRESSIVE, restored.performanceProfile)
    }

    @Test
    fun migratesLegacySustainedModeAndUnconfiguredRefreshToBalancedProfile() {
        val legacySustained = gson.fromJson(
            """{"performanceMode":true,"requestMaxRefreshRate":false,"requestMaxRefreshRateConfigured":true}""",
            MenuSetting::class.java
        )
        val legacyUnconfigured = gson.fromJson(
            """{"performanceMode":false,"requestMaxRefreshRate":true}""",
            MenuSetting::class.java
        )

        assertEquals(PerformanceProfile.BALANCED, legacySustained.performanceProfile)
        assertEquals(PerformanceProfile.BALANCED, legacyUnconfigured.performanceProfile)
    }

    @Test
    fun unknownProfileNameFallsBackToBalanced() {
        val restored = gson.fromJson(
            """{"performanceProfile":"FUTURE_PROFILE","requestMaxRefreshRate":true,"requestMaxRefreshRateConfigured":true}""",
            MenuSetting::class.java
        )

        assertEquals(PerformanceProfile.BALANCED, restored.performanceProfile)
    }
}
