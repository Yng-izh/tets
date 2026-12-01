/**
 * 「导出所有聊天记录」：**不设密码**的普通 ZIP 导出（纯逻辑，无平台依赖，`node --test` 可直接加载）。
 *
 * 走现有的明文打包路径：`history.export()` 取条目 → `pack`（`zipArchive`）打成 ZIP → `deliver`（写缓存 + 系统分享）。
 * 与旧的加密归档导出（`portableArchive.exportPortableArchive`，JLPK）互不相干：那条代码保留，
 * 导入仍要读旧 .jlpk，折叠区与测试仍会用到；只是主界面的导出按钮不再走它。
 *
 * 文件名 `jingluo-chats-YYYYMMDD-HHmm.zip`（本地时间），MIME `application/zip`。
 * 失败只给结论码（`empty-export` / `invalid-input` / `share-unavailable`），文案由 `toUserMessage` 翻译。
 */
import type { ArchiveEntry, ArchiveStats, ArchiveWarning } from '@jingluo/core/history'

export const PLAIN_ARCHIVE_MIME = 'application/zip'
export const PLAIN_ARCHIVE_EXTENSION = '.zip'

/** 导出缓存清扫认的文件名（与 `exportCacheSweep.EXPORT_CACHE_NAME_PATTERN` 的 ZIP 分支一致）。 */
export const PLAIN_ARCHIVE_NAME_PATTERN = /^jingluo-chats-\d{8}-\d{4}\.zip$/

const pad2 = (value: number): string => String(value).padStart(2, '0')

export const plainArchiveFileName = (atMs: number): string => {
  const at = new Date(atMs)
  return (
    `jingluo-chats-${String(at.getFullYear())}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}` +
    `-${pad2(at.getHours())}${pad2(at.getMinutes())}${PLAIN_ARCHIVE_EXTENSION}`
  )
}

export interface PlainExportPorts {
  readonly history: {
    export(options?: { readonly sessionIds?: readonly string[] }): Promise<{
      readonly entries: readonly ArchiveEntry[]
      readonly stats?: ArchiveStats
      readonly warnings?: readonly ArchiveWarning[]
    }>
  }
  readonly pack: (entries: readonly ArchiveEntry[]) => Promise<Uint8Array>
  readonly now: () => number
  /** 交出文件（生产 = 写缓存 + 系统分享面板，MIME 为 {@link PLAIN_ARCHIVE_MIME}） */
  readonly deliver: (
    bytes: Uint8Array,
    fileName: string,
  ) => Promise<{ readonly ok: true; readonly uri: string } | { readonly ok: false; readonly reason: string }>
}

export type PlainExportResult =
  | {
      readonly ok: true
      readonly fileName: string
      readonly bytes: number
      readonly sessions: number
      readonly attachments: number
      readonly deliveredTo: string
    }
  | { readonly ok: false; readonly code: 'empty-export' | 'invalid-input' | 'share-unavailable'; readonly raw: string }

const reasonOf = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error))

/** 导出全部聊天记录为普通 ZIP。只在用户主动点了「导出所有聊天记录」时被调用。 */
export const exportPlainArchive = async (ports: PlainExportPorts): Promise<PlainExportResult> => {
  let exported: Awaited<ReturnType<PlainExportPorts['history']['export']>>
  try {
    exported = await ports.history.export()
  } catch (error) {
    return { ok: false, code: 'invalid-input', raw: reasonOf(error) }
  }
  if (exported.entries.length === 0) {
    return { ok: false, code: 'empty-export', raw: 'history.export 没有条目' }
  }
  let bytes: Uint8Array
  try {
    bytes = await ports.pack(exported.entries)
  } catch (error) {
    return { ok: false, code: 'invalid-input', raw: reasonOf(error) }
  }
  const fileName = plainArchiveFileName(ports.now())
  let delivered: Awaited<ReturnType<PlainExportPorts['deliver']>>
  try {
    delivered = await ports.deliver(bytes, fileName)
  } catch (error) {
    return { ok: false, code: 'share-unavailable', raw: reasonOf(error) }
  }
  if (!delivered.ok) {
    return { ok: false, code: 'share-unavailable', raw: delivered.reason }
  }
  return {
    ok: true,
    fileName,
    bytes: bytes.length,
    sessions: exported.stats?.sessions ?? 0,
    attachments: exported.stats?.attachments ?? 0,
    deliveredTo: delivered.uri,
  }
}
