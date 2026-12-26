package com.tungsten.fcl.activity

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SynLocalModScanIntentTest {
    @Test
    fun scansNaturalChineseRequestForAllPhoneMods() {
        assertTrue(SynLocalModScanIntent.shouldScan("请先扫描手机上已有的全部模组"))
    }

    @Test
    fun scansDirectInstalledModsRequest() {
        assertTrue(SynLocalModScanIntent.shouldScan("检查我手机上的模组"))
        assertTrue(SynLocalModScanIntent.shouldScan("盘点当前安装的 Mods"))
        assertTrue(SynLocalModScanIntent.shouldScan("分析所有模组的冲突"))
    }

    @Test
    fun ordinaryOnlineResourceSearchDoesNotScanLocalStorage() {
        assertFalse(SynLocalModScanIntent.shouldScan("帮我找一个轻量 Fabric 小地图模组"))
        assertFalse(SynLocalModScanIntent.shouldScan("搜索所有版本的模组"))
        assertFalse(SynLocalModScanIntent.shouldScan("推荐几个热门 Modrinth 模组"))
    }
}
