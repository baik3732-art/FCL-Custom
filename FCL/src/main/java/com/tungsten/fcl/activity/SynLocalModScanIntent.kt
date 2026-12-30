package com.tungsten.fcl.activity

import java.util.Locale

/**
 * Deterministic intent gate for the launcher-owned, read-only local mod inventory scan.
 * Kept free of Android dependencies so the request-routing rules can be regression-tested.
 */
internal object SynLocalModScanIntent {
    private val actionTerms = listOf(
        "扫描", "检查", "查看", "列出", "盘点", "体检", "诊断", "分析", "统计", "读取", "检测", "有哪些"
    )
    private val modTerms = listOf("模组", "mods", "mod", "整合包")
    private val localScopeTerms = listOf(
        "本地", "本机", "手机", "设备", "已安装", "安装的", "我装", "我的", "现有", "已有",
        "当前", "全部", "所有"
    )
    private val explicitLocalPhrases = listOf(
        "本地模组", "本地的模组", "已安装模组", "已安装的模组", "安装的模组", "我装的模组",
        "装了哪些模组", "手机里的模组", "手机上的模组", "手机上已有的模组",
        "手机里的mod", "手机上的mod", "本机模组", "设备上的模组",
        "模组体检", "模组清单", "模组列表", "mods 文件夹", "mods文件夹", "模组文件夹"
    )

    @JvmStatic
    fun shouldScan(text: String): Boolean {
        val value = text.lowercase(Locale.ROOT).trim()
        if (value.isEmpty()) return false
        if (explicitLocalPhrases.any { value.contains(it) }) return true

        val asksToInspect = actionTerms.any { value.contains(it) }
        val mentionsMods = modTerms.any { value.contains(it) }
        val specifiesLocalScope = localScopeTerms.any { value.contains(it) }
        return asksToInspect && mentionsMods && specifiesLocalScope
    }
}
