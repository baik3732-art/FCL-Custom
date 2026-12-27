package com.tungsten.fcl.activity

/** Safe filename transitions for reversible mod enable/disable. */
internal object SynModTogglePolicy {
    fun isRecognizedModFile(name: String): Boolean =
        name.endsWith(".jar", ignoreCase = true) ||
            name.endsWith(".jar.disabled", ignoreCase = true)

    /** Returns a destination for a real state transition, or null when unchanged/unsupported. */
    fun targetName(currentName: String, enabled: Boolean): String? {
        if (currentName.endsWith(".jar.disabled", ignoreCase = true)) {
            return if (enabled) currentName.dropLast(".disabled".length) else null
        }
        if (currentName.endsWith(".jar", ignoreCase = true)) {
            return if (enabled) null else currentName + ".disabled"
        }
        return null
    }
}
