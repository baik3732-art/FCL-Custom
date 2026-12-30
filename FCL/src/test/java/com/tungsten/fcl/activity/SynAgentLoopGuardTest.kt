package com.tungsten.fcl.activity

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SynAgentLoopGuardTest {
    @Test
    fun doesNotLimitDistinctToolRounds() {
        val guard = SynAgentLoopGuard()
        repeat(200) { index ->
            assertFalse(guard.recordRound(listOf("search_mods:{\"query\":\"mod-$index\"}")))
        }
    }

    @Test
    fun stopsOnlyAfterTheSameRoundRepeatsWithoutProgress() {
        val guard = SynAgentLoopGuard()
        val round = listOf("inspect_local_mod_inventory:{}")
        assertFalse(guard.recordRound(round))
        assertFalse(guard.recordRound(round))
        assertTrue(guard.recordRound(round))
    }

    @Test
    fun changedToolResultsCountAsProgress() {
        val guard = SynAgentLoopGuard()
        assertFalse(guard.recordRound(listOf("search:{}:{\"count\":1}")))
        assertFalse(guard.recordRound(listOf("search:{}:{\"count\":2}")))
        assertFalse(guard.recordRound(listOf("search:{}:{\"count\":3}")))
    }

    @Test
    fun callOrderDoesNotHideAnIdenticalRound() {
        val guard = SynAgentLoopGuard()
        assertFalse(guard.recordRound(listOf("a:{}","b:{}")))
        assertFalse(guard.recordRound(listOf("b:{}","a:{}")))
        assertTrue(guard.recordRound(listOf("a:{}","b:{}")))
    }
}
