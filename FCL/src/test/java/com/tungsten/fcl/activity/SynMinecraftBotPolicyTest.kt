package com.tungsten.fcl.activity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SynMinecraftBotPolicyTest {
    @Test
    fun rejectsOfflineLoginUnlessServerModeWasExplicitlyConfirmed() {
        val config = SynMinecraftBotPolicy.ConnectionConfig(
            host = "mc.example.net",
            port = 25565,
            username = "SYN_Bot",
            serverOfflineModeConfirmed = false
        )
        assertTrue(SynMinecraftBotPolicy.validate(config)?.contains("offline-mode") == true)
        assertNull(SynMinecraftBotPolicy.validate(config.copy(serverOfflineModeConfirmed = true)))
    }

    @Test
    fun validatesHostPortAndOfflineUsername() {
        val valid = SynMinecraftBotPolicy.ConnectionConfig(
            host = "mc.example.net",
            port = 25565,
            username = "SYN_Bot",
            serverOfflineModeConfirmed = true
        )
        assertNull(SynMinecraftBotPolicy.validate(valid))
        assertTrue(SynMinecraftBotPolicy.validate(valid.copy(host = "https://mc.example.net")) != null)
        assertTrue(SynMinecraftBotPolicy.validate(valid.copy(port = 70000)) != null)
        assertTrue(SynMinecraftBotPolicy.validate(valid.copy(username = "bad name")) != null)
    }

    @Test
    fun acceptsIpv4Ipv6AndInternationalDomainNames() {
        assertTrue(SynMinecraftBotPolicy.isValidHost("127.0.0.1"))
        assertTrue(SynMinecraftBotPolicy.isValidHost("[2001:db8::1]"))
        assertTrue(SynMinecraftBotPolicy.isValidHost("例子.测试"))
        assertFalse(SynMinecraftBotPolicy.isValidHost("server.example/path"))
        assertFalse(SynMinecraftBotPolicy.isValidHost("user@server.example"))
    }

    @Test
    fun nicknameValidationAllowsUnicodeButRejectsControls() {
        assertTrue(SynMinecraftBotPolicy.isValidDisplayName("小铁"))
        assertTrue(SynMinecraftBotPolicy.isValidDisplayName("SYN 小铁"))
        assertFalse(SynMinecraftBotPolicy.isValidDisplayName("line\nbreak"))
        assertFalse(SynMinecraftBotPolicy.isValidDisplayName("§c红色"))
        assertFalse(SynMinecraftBotPolicy.isValidDisplayName("".padEnd(25, 'a')))
    }

    @Test
    fun callingBotByNameTriggersAiWithoutAtPrefix() {
        assertEquals(
            "你能做什么？",
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "小铁，你能做什么？")
        )
        assertEquals(
            "你在干嘛？",
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "小铁你在干嘛？")
        )
        assertEquals(
            "有人呼唤了我的名字，请自然回应。",
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "小铁")
        )
        assertEquals(
            "你好",
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "@小铁 你好")
        )
        assertEquals(
            "查一下附近的村庄",
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "!syn ask 查一下附近的村庄")
        )
        assertNull(
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "大家晚上好")
        )
        assertNull(
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "小铁猫 你好")
        )
        assertEquals(
            "大家好，你在吗？",
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "大家好，小铁你在吗？")
        )
        assertNull(
            SynMinecraftBotPolicy.extractAddressedPrompt("SYN_Bot", "小铁", "我昨天见到小铁了")
        )
    }
    @Test
    fun localCommandsDoNotNeedModelCalls() {
        assertTrue(SynMinecraftBotPolicy.isLocalCommand("!syn help"))
        assertTrue(SynMinecraftBotPolicy.isLocalCommand("!syn name 小铁"))
        assertFalse(SynMinecraftBotPolicy.isLocalCommand("@小铁 你好"))
    }

    @Test
    fun everyConnectedBotStateCanAcceptAnotherTask() {
        val liveStates = listOf(
            "connected", "idle", "mining", "collecting_ore", "searching_ore", "prospecting",
            "defending", "retreating", "following", "returning_home", "returning_home_inventory",
            "returning_home_low_health", "at_home", "needs_food", "inventory_full",
            "inventory_full_no_home", "low_health_no_home", "waiting_for_storage",
            "pvp_engaged", "survival", "waiting_for_targets",
            "hunting_resource", "waiting_for_hunt_target"
        )
        liveStates.forEach { assertTrue("$it should accept a new task", SynMinecraftBotPolicy.isReadyBotState(it)) }
        assertFalse(SynMinecraftBotPolicy.isReadyBotState("disconnected"))
        assertFalse(SynMinecraftBotPolicy.isReadyBotState("kicked"))
        assertFalse(SynMinecraftBotPolicy.isReadyBotState("runtime_error"))
        assertFalse(SynMinecraftBotPolicy.isReadyBotState("connecting"))
    }

    @Test
    fun requestBudgetEnforcesCooldownAndHourlyLimit() {
        val budget = SynMinecraftBotPolicy.RequestBudget(cooldownMillis = 5_000L, maximumPerHour = 2)
        assertTrue(budget.tryAcquire(1_000L))
        assertFalse(budget.tryAcquire(2_000L))
        assertTrue(budget.tryAcquire(6_000L))
        assertFalse(budget.tryAcquire(12_000L))
        assertTrue(budget.tryAcquire(3_601_000L))
    }
    @Test
    fun persistentBudgetReturnsCooldownAndRollingWindowRetryDelays() {
        val cooldown = SynMinecraftBotPolicy.evaluateRequestBudget(
            nowMillis = 10_000L,
            requestTimestamps = listOf(9_000L),
            cooldownMillis = 2_000L,
            maximumRequests = 120
        )
        assertFalse(cooldown.allowed)
        assertEquals(1_000L, cooldown.retryAfterMillis)

        val hourlyCap = SynMinecraftBotPolicy.evaluateRequestBudget(
            nowMillis = 10_000L,
            requestTimestamps = listOf(1_000L, 9_000L),
            cooldownMillis = 0L,
            maximumRequests = 2,
            windowMillis = 60_000L
        )
        assertFalse(hourlyCap.allowed)
        assertEquals(51_000L, hourlyCap.retryAfterMillis)

        val expiredRequest = SynMinecraftBotPolicy.evaluateRequestBudget(
            nowMillis = 61_000L,
            requestTimestamps = listOf(1_000L, 9_000L),
            cooldownMillis = 0L,
            maximumRequests = 2,
            windowMillis = 60_000L
        )
        assertTrue(expiredRequest.allowed)
    }

}
