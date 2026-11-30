/**
 * 归档 ZIP 的编解码（移动端）。
 *
 * 为什么需要这一层：Web 版的导入导出链路（`src/services/chat/history/zipReader.ts` /
 * `zipWriter.ts`）**吃的是 Web 的 `File` / `Blob`**，而 Hermes 里没有能用的
 * `Blob.arrayBuffer()` / `Blob.text()`。所以在移动端不搬那两个文件，直接用同一套底层库
 * `fflate`（`zipReader` 内部用的就是它）在这里做「字节 ↔ 条目」的转换：
 *   · 导入：ZIP 字节 → `ArchiveEntry[]`（`inspectArchive` 要的形状）
 *   · 导出：`ArchiveEntry[]` → ZIP 字节 → base64 → 落盘
 *
 * 安全闸沿用 Web 版的取值（见 `zipReader.ts` 顶部注释的实测依据），只是换成整包解压后
 * 逐条校验；条目数、单条解压尺寸、总解压量、路径安全都由 `inspectArchive` 再做一遍，
 * 这里只拦「解压前就能看出来」的异常，避免先把炸弹解进内存。
 */
import { unzipSync, zipSync } from 'fflate'

import type { ArchiveEntry } from '@jingluo/core/history'

/** 单条解压后上限（200:1 之外的兜底，Web 版 `MAX_INFLATE_TOTAL_BYTES` 同源） */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024
/** 整包解压后总上限 */
const MAX_TOTAL_BYTES = 800 * 1024 * 1024
/** 条目数上限（与 `DEFAULT_ARCHIVE_LIMITS.maxEntries` 同档） */
const MAX_ENTRIES = 20000

export class ArchiveZipError extends Error {
  // 不用构造器参数属性：本文件要能在 node strip-only 模式下被用例直接加载（真代码进测试，不用替身）
  readonly reason: 'not-zip' | 'too-many-entries' | 'too-large' | 'corrupt'
  readonly detail: string | undefined

  constructor(reason: 'not-zip' | 'too-many-entries' | 'too-large' | 'corrupt', detail?: string) {
    super(`archive zip error: ${reason}`)
    this.name = 'ArchiveZipError'
    this.reason = reason
    this.detail = detail
  }
}

/** ZIP 本地文件头签名 `PK\x03\x04`：先认字节，避免把任意文件丢进解压器 */
export const looksLikeZip = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  bytes[2] === 0x03 &&
  bytes[3] === 0x04

/** 解压 ZIP 字节成条目列表。目录条目与空条目丢掉（`inspectArchive` 只要文件）。 */
export const unzipArchive = async (bytes: Uint8Array): Promise<ArchiveEntry[]> => {
  if (!looksLikeZip(bytes)) {
    throw new ArchiveZipError('not-zip')
  }
  // 必须用同步 API（`unzipSync`）：fflate 的异步 `unzip` 对「解压后 ≥ 512KB 且压缩率 > 20%」的条目会
  // 起 Web Worker（浏览器构建 `new Worker(...)`），Hermes 没有 `Worker`，抛 `Worker is not defined`。
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes)
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
  }

  const paths = Object.keys(files)
  if (paths.length > MAX_ENTRIES) {
    throw new ArchiveZipError('too-many-entries', String(paths.length))
  }

  const entries: ArchiveEntry[] = []
  let total = 0
  for (const path of paths) {
    const chunk = files[path]
    if (chunk === undefined || path.endsWith('/')) {
      continue
    }
    if (chunk.byteLength > MAX_ENTRY_BYTES) {
      throw new ArchiveZipError('too-large', path)
    }
    total += chunk.byteLength
    if (total > MAX_TOTAL_BYTES) {
      throw new ArchiveZipError('too-large', 'total')
    }
    entries.push({ path, bytes: chunk })
  }
  return entries
}

/** 把条目列表打包成 ZIP 字节（导出用）。 */
export const zipArchive = async (entries: readonly ArchiveEntry[]): Promise<Uint8Array> => {
  const files: Record<string, Uint8Array> = {}
  for (const entry of entries) {
    files[entry.path] = entry.bytes
  }
  // 同步 `zipSync`：异步 `zip` 对 ≥ 160000 字节的条目起 Web Worker，Hermes 里 `Worker is not defined`
  // （设备实测：导出带附件的备份，307200B 原件触发，原因被包成 `archive zip error: corrupt`）。
  try {
    return zipSync(files, { level: 6 })
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
  }
}

/* ── base64 ↔ 字节（expo-file-system 只能读写字符串，压缩包必须走 base64）──────────── */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export const bytesToBase64 = (bytes: Uint8Array): string => {
  let out = ''
  const chunk = 3 * 1000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, Math.min(offset + chunk, bytes.length))
    let i = 0
    // 用 `?? 0` 取字节而不是非空断言：`.oxlintrc.json` 禁用 `!`，而这里的越界在循环条件下不会发生
    for (; i + 2 < slice.length; i += 3) {
      const n = ((slice[i] ?? 0) << 16) | ((slice[i + 1] ?? 0) << 8) | (slice[i + 2] ?? 0)
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63) + B64.charAt(n & 63)
    }
    if (i < slice.length) {
      const remain = slice.length - i
      const n = ((slice[i] ?? 0) << 16) | (remain === 2 ? (slice[i + 1] ?? 0) << 8 : 0)
      out +=
        B64.charAt((n >> 18) & 63) +
        B64.charAt((n >> 12) & 63) +
        (remain === 2 ? B64.charAt((n >> 6) & 63) : '=') +
        '='
    }
  }
  return out
}

export const base64ToBytes = (base64: string): Uint8Array => {
  const clean = base64.replace(/[^A-Za-z0-9+/]/g, '')
  const length = Math.floor((clean.length * 3) / 4)
  const out = new Uint8Array(length)
  let outIndex = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64.indexOf(clean.charAt(i) || 'A')
    const c1 = B64.indexOf(clean.charAt(i + 1) || 'A')
    const c2 = B64.indexOf(clean.charAt(i + 2) || 'A')
    const c3 = B64.indexOf(clean.charAt(i + 3) || 'A')
    if (outIndex < length) {
      out[outIndex++] = ((c0 << 2) | (c1 >> 4)) & 0xff
    }
    if (outIndex < length) {
      out[outIndex++] = ((c1 << 4) | (c2 >> 2)) & 0xff
    }
    if (outIndex < length) {
      out[outIndex++] = ((c2 << 6) | c3) & 0xff
    }
  }
  return out
}
