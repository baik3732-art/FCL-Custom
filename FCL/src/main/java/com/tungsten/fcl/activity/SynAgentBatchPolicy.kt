package com.tungsten.fcl.activity

// Batch limits are covered by SynAgentBatchPolicyTest.

/** Shared memory/storage budgets for sequential, reversible mod operations. */
internal object SynAgentBatchPolicy {
    const val MAX_ITEMS = 256
    const val MAX_FILE_BYTES = 256L * 1024L * 1024L
    const val MAX_BATCH_BYTES = 2L * 1024L * 1024L * 1024L

    fun rejection(queuedItems: Int, queuedBytes: Long, nextFileBytes: Long, availableBytes: Long): String? {
        if (queuedItems >= MAX_ITEMS) return "本批次已达到安全文件数上限 $MAX_ITEMS。"
        if (nextFileBytes < 0L || nextFileBytes > MAX_FILE_BYTES) return "单个模组文件必须在 256 MiB 以内。"
        if (queuedBytes < 0L || queuedBytes > MAX_BATCH_BYTES - nextFileBytes) {
            return "本批次累计文件量超过 2 GiB 安全预算，请拆成多个批次。"
        }
        if (availableBytes > 0L && nextFileBytes > availableBytes) return "目标存储空间不足以安全执行当前文件操作。"
        return null
    }
}
