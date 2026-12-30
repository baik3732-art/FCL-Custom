package com.tungsten.fcl.activity

/**
 * Stops an Agent only when it repeats the exact same tool-call round without changing its plan.
 * It does not impose a total round or tool-call budget.
 */
internal class SynAgentLoopGuard(
    private val repeatedRoundThreshold: Int = 3
) {
    private var previousRound: String? = null
    private var repeatedRounds = 0

    fun recordRound(callSignatures: List<String>): Boolean {
        if (callSignatures.isEmpty()) return false
        val fingerprint = callSignatures.sorted().joinToString("\n")
        if (fingerprint == previousRound) {
            repeatedRounds++
        } else {
            previousRound = fingerprint
            repeatedRounds = 1
        }
        return repeatedRounds >= repeatedRoundThreshold
    }
}
