/**
 * Phase 4 门面：写盘空间预判真源已迁到 `packages/core/src/data-protection/writeSpaceJudge.ts`。
 *
 * 本文件只剩两件事（**注入点**，不要在这里加判定逻辑）：
 *   1. 把字节数格式化端口 `formatBytes` 注入 core 的纯判定函数 —— core 不许反向依赖
 *      `src/utils/formatBytes.ts`，所以格式化规则留在应用层，由这里传进去；
 *   2. 继续导出 `formatBytes`，既有调用方与单测（`format-byte-size.test.mjs` 钉着 `1.5 KiB`）不变。
 */
import { formatByteSize } from '../../utils/formatBytes.js'
import {
  judgeWriteSpace as judgeWriteSpaceWithFormatter,
  type ByteSizeFormatter,
  type WriteSpaceInput,
  type WriteSpaceVerdict,
} from '../../../packages/core/src/data-protection/writeSpaceJudge.js'

export * from '../../../packages/core/src/data-protection/writeSpaceJudge.js'

/**
 * 字节数 → 给人看的短串。分档规则在 `utils/formatBytes.ts`（含 GB 档，否则 5 GB 会显示成「5120.0 MB」）；
 * 本模块自己的口径：KB 档写 `KiB`（单测钉着 `1.5 KiB`），脏值（NaN / 负数）说「字节」而不是编一个单位。
 */
export const formatBytes: ByteSizeFormatter = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return `${String(bytes)} 字节`
  }
  return formatByteSize(bytes, { kiloLabel: 'KiB' })
}

/** 生产入口：判定逻辑全部在 core，这里只把格式化端口接上。 */
export const judgeWriteSpace = (input: WriteSpaceInput): WriteSpaceVerdict =>
  judgeWriteSpaceWithFormatter(input, formatBytes)
