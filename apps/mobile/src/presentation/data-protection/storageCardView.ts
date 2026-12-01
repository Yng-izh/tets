/**
 * 「存储空间」卡片的视图（规格 §2 卡片三）。纯函数，数据只来自 `StorageSummaryPort` 的真实读数。
 *
 * 三条红线：
 *   · 读失败显示「暂时无法读取占用情况」，**不得**显示 0；
 *   · 端口没注入（`null`）时按钮置灰并说明「暂不可用」，**不得**编数据；
 *   · 「已自动合并重复文件」只在节省 >= 1 MB 时出现。
 */
import type { StorageSummary } from './storageSummaryPort.js'
import { formatBytesHuman } from './storageSummaryPort.js'
import { COPY } from './userMessages.js'

/** 去重节省的展示门槛（规格：>= 1 MB 才提）。 */
export const DEDUPE_DISPLAY_MIN_BYTES = 1024 * 1024

/** 读数状态：`unavailable` = 端口没接；`loading` = 还在读；`unreadable` = 读失败；`ready` = 读到了。 */
export type StorageReading =
  | { readonly phase: 'unavailable' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'unreadable' }
  | { readonly phase: 'ready'; readonly summary: StorageSummary }

export interface StorageCardView {
  /** 「已使用」行右侧的值（如 `42 MB`）；读不到 / 不可用 / 加载中时为 null，此时行标题改用 `statusText` */
  readonly usedValue: string | null
  /** 「已使用 X」整句；读不到 / 不可用 / 加载中时为 null */
  readonly usedText: string | null
  /** 读失败或端口不可用时的说明；正常为 null */
  readonly statusText: string | null
  /** 去重节省那一行；不到门槛为 null */
  readonly dedupeText: string | null
  readonly clearLabel: string
  /** 按钮是否置灰（端口不可用 / 正在清理） */
  readonly clearDisabled: boolean
  readonly promise: string
}

export const buildStorageCardView = (reading: StorageReading, clearing: boolean): StorageCardView => {
  const base = { clearLabel: COPY.clearCacheButton, promise: COPY.clearCachePromise }
  if (reading.phase === 'unavailable') {
    return { ...base, usedValue: null, usedText: null, statusText: COPY.unavailable, dedupeText: null, clearDisabled: true }
  }
  if (reading.phase === 'loading') {
    return { ...base, usedValue: null, usedText: null, statusText: COPY.loading, dedupeText: null, clearDisabled: clearing }
  }
  if (reading.phase === 'unreadable') {
    // 读失败：清理按钮仍可点（清理走独立方法），但占用行不得是 0。
    return { ...base, usedValue: null, usedText: null, statusText: COPY.storageUnreadable, dedupeText: null, clearDisabled: clearing }
  }
  const { usedBytes, dedupeSavedBytes } = reading.summary
  const usedValid = Number.isFinite(usedBytes) && usedBytes >= 0
  return {
    ...base,
    usedValue: usedValid ? formatBytesHuman(usedBytes) : null,
    usedText: usedValid ? COPY.storageUsed(formatBytesHuman(usedBytes)) : null,
    statusText: usedValid ? null : COPY.storageUnreadable,
    dedupeText:
      Number.isFinite(dedupeSavedBytes) && dedupeSavedBytes >= DEDUPE_DISPLAY_MIN_BYTES
        ? COPY.storageDedupe(formatBytesHuman(dedupeSavedBytes))
        : null,
    clearDisabled: clearing,
  }
}

/** 清理结果 → 一句提示（成功 / 无内容）。 */
export const describeClearResult = (freedBytes: number): string =>
  Number.isFinite(freedBytes) && freedBytes > 0
    ? COPY.clearCacheFreed(formatBytesHuman(freedBytes))
    : COPY.clearCacheNothing
