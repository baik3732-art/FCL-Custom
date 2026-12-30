package com.tungsten.fcl.activity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SynAgentBatchPolicyTest {
    @Test
    fun allowsBatchesLargerThanThreeItems() {
        assertNull(SynAgentBatchPolicy.rejection(3, 12L, 4L, 1024L))
    }

    @Test
    fun rejectsAtTheMemorySafeItemBudget() {
        assertNull(SynAgentBatchPolicy.rejection(255, 0L, 1L, 1024L))
        assertEquals("本批次已达到安全文件数上限 256。",
            SynAgentBatchPolicy.rejection(256, 0L, 1L, 1024L))
    }

    @Test
    fun enforcesPerFileAndAggregateByteBudgets() {
        assertEquals("单个模组文件必须在 256 MiB 以内。",
            SynAgentBatchPolicy.rejection(0, 0L, SynAgentBatchPolicy.MAX_FILE_BYTES + 1L, Long.MAX_VALUE))
        assertEquals("本批次累计文件量超过 2 GiB 安全预算，请拆成多个批次。",
            SynAgentBatchPolicy.rejection(0, SynAgentBatchPolicy.MAX_BATCH_BYTES, 1L, Long.MAX_VALUE))
    }

    @Test
    fun refusesInsufficientStorage() {
        assertEquals("目标存储空间不足以安全执行当前文件操作。",
            SynAgentBatchPolicy.rejection(0, 0L, 1024L, 512L))
    }
}
