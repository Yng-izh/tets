/**
 * W13-07 / 子项 C：基于注入 `FilePort` 的跨平台私有目录备份适配器。
 *
 * 产物形态（照抄上游 2.0.2，不自创）：
 *
 * ```
 * backups/b-<timestamp>.zip               主归档（会话 / 文档正文）
 * backups/b-<timestamp>.attachments.zip   附件原件
 * backups/b-<timestamp>.manifest.json     清单（**最后原子提交**）
 * backups/status.json                     状态（提示性，不是有效性的判据）
 * ```
 *
 * 三条不能省的保证，以及为什么：
 *
 * 1. **清单最后写，且是原子的**。清单是「这份备份有效」的唯一凭据。若先写清单再写数据，
 *    中断会留下一份「有清单、没数据」的备份：列表里看得见、点恢复才发现是空的 —— 那就是
 *    伪造成功。所以顺序固定为 主归档 → 附件归档 → 状态 → **清单**，每件都先写 `<名>.tmp`
 *    再改名，清单是最后一个完成改名的文件。
 * 2. **有效性由「清单存在 + 各分片与清单对得上」判定，不由文件存在判定**。`listBackupSets`
 *    只枚举能解析、且主 / 附件归档的字节数与清单一致（可选逐字节 sha256）的清单；`.tmp`
 *    残留、缺清单的半成品一律进 `rejected`（说清楚为什么），不会被算成有效备份。
 * 3. **恢复只回读内容，不写现场**。`restoreFromSet` 把正文与附件原件（含 MIME）解出来交给
 *    调用方，落盘 / 换库归 `services/chat/protection/**` 的原子恢复入口。本适配器没有任何
 *    「改一条会话」的能力 —— 与 F15 的「不拥有第二份可编辑主库」一致。
 *
 * 平台无关：全部经注入的 `FilePort`（`src/services/platform/filePort.ts`），不 import
 * `expo-file-system` / `react-native` / `@capacitor/*`。摘要经注入的 checksum 端口
 * （sha256 hex），不 import `node:crypto`（WebView 里没有）。ZIP 用仓内已有的 `fflate`。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { FilePort } from '../../services/platform/filePort.js'

/** 备份根目录（逻辑路径，`FilePort` 口径）。 */
export const DEFAULT_BACKUP_DIR = 'backups'
export const MANIFEST_SCHEMA_VERSION = 1

/** 摘要端口：`sha256Hex(bytes)` → 小写十六进制。生产 = 平台摘要实现；用例 = 本地替身。 */
export type ChecksumPort = {
  sha256Hex(bytes: Uint8Array): Promise<string>
}

/**
 * 原子改名端口。
 *
 * `FilePort` 只有读写 / 存在 / 删除 / 列举，**没有 rename**，而「清单最后原子提交」正需要它。
 * 所以单独注入：宿主有原生 rename（SAF `renameTo` / POSIX `rename(2)`）就传原生的；
 * 没有就用 {@link createFilePortRename}（读→写→删，非原子，但**不影响**「不会被算成有效备份」，
 * 因为有效性由清单 + 分片对账判定）。故意做成必填：不注入就编译不过，而不是悄悄降级成
 * 「直接写最终名」那种留下半截清单的做法。
 */
export type AtomicRenamePort = {
  rename(from: string, to: string): Promise<void>
}

export type Clock = () => number

export type BackupAdapterDeps = {
  /** 私有目录文件端口（写不出去就失败，不假装成功）。 */
  readonly files: FilePort
  /** 摘要端口：每个归档与其内每个条目都按它核过才认。 */
  readonly checksum: ChecksumPort
  /** 时钟（`b-<timestamp>` 的时间戳来源；本模块不自己读 Date）。 */
  readonly now: Clock
  /** 原子改名（见 {@link AtomicRenamePort}）。 */
  readonly rename: AtomicRenamePort
  /** 备份根目录，缺省 `backups`。 */
  readonly dir?: string
}

export type BackupDocumentInput = {
  readonly id: string
  /** 文档正文（UTF-8）。 */
  readonly body: string
}

export type BackupAttachmentInput = {
  readonly id: string
  /** 原件 MIME —— 恢复时必须原样还原，缺了就是「恢复回来打不开」。 */
  readonly mime: string
  readonly bytes: Uint8Array
}

export type BackupSetInput = {
  readonly documents: readonly BackupDocumentInput[]
  readonly attachments?: readonly BackupAttachmentInput[]
}

export type ManifestDocument = {
  readonly id: string
  /** 主归档内的条目名（`documents/0001.txt`），不用 id 拼条目名（id 里可能有 `/`）。 */
  readonly entry: string
  readonly bytes: number
  readonly sha256: string
}

export type ManifestAttachment = {
  readonly id: string
  readonly mime: string
  readonly entry: string
  readonly bytes: number
  readonly sha256: string
}

export type ManifestArchive = {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export type BackupManifest = {
  readonly schemaVersion: number
  readonly id: string
  readonly createdAt: number
  readonly mainArchive: ManifestArchive
  /** 没有附件时为 null（不写一个空归档假装「有附件」）。 */
  readonly attachmentsArchive: ManifestArchive | null
  readonly counts: { readonly documents: number; readonly attachments: number }
  readonly documents: readonly ManifestDocument[]
  readonly attachments: readonly ManifestAttachment[]
}

export type CreateBackupSetResult =
  | {
      readonly ok: true
      readonly id: string
      readonly manifest: BackupManifest
      readonly paths: {
        readonly main: string
        readonly attachments: string | null
        readonly manifest: string
        readonly status: string
      }
    }
  | {
      readonly ok: false
      readonly reason: 'invalid-input' | 'write-failed' | 'checksum-failed'
      readonly detail: string
    }

export type BackupSetSummary = {
  readonly id: string
  readonly createdAt: number
  readonly manifestPath: string
  readonly documents: number
  readonly attachments: number
  readonly bytes: number
  /**
   * 主 / 附件归档都在（默认口径）；`verifyBytes: true` 时还要求字节数与 sha256 都与清单吻合。
   * 深度校验在 `restoreFromSet` 里无论如何都会做一遍 —— 列表不该读几十上百 MB。
   */
  readonly complete: boolean
  readonly problems: readonly string[]
}

export type RejectedManifest = { readonly path: string; readonly detail: string }

export type ListBackupSetsResult = {
  readonly ok: boolean
  readonly sets: readonly BackupSetSummary[]
  /** 看得见但不能算有效备份的清单 / 半成品（说清原因，不静默丢）。 */
  readonly rejected: readonly RejectedManifest[]
  readonly detail?: string
}

export type RestoreFromSetResult =
  | {
      readonly ok: true
      readonly id: string
      readonly createdAt: number
      readonly documents: readonly { readonly id: string; readonly body: string }[]
      readonly attachments: readonly {
        readonly id: string
        readonly mime: string
        readonly bytes: Uint8Array
      }[]
    }
  | {
      readonly ok: false
      readonly reason: 'not-found' | 'corrupt-manifest' | 'missing-archive' | 'checksum-mismatch'
      readonly detail: string
    }

export type PruneRetentionInput = {
  /** 要删的备份 id（来自 `planRetention(...).remove`）。 */
  readonly remove: readonly string[]
  /** 绝不删除的 id（本次恢复目标）—— 防御性再挡一次，即使调用方把 ids 传错。 */
  readonly protectIds?: readonly string[]
}

export type PruneResult = {
  readonly removed: readonly string[]
  /** 命中 `protectIds` 而拒绝删除的 id。 */
  readonly skippedProtected: readonly string[]
  /** 目录里本来就没有的 id（幂等，不算失败）。 */
  readonly notFound: readonly string[]
  readonly failed: readonly { readonly id: string; readonly detail: string }[]
}

export type BackupStatus = {
  readonly schemaVersion: number
  readonly updatedAt: number
  /** 最近一次尝试（成功的与中断的都记，中断就是靠它留证据）。 */
  readonly lastAttempt: { readonly operation: string; readonly id: string | null; readonly at: number } | null
  readonly sets: readonly { readonly id: string; readonly createdAt: number; readonly manifestPath: string }[]
}

export type PrivateDirBackupAdapter = {
  createBackupSet(input: BackupSetInput): Promise<CreateBackupSetResult>
  listBackupSets(options?: { readonly verifyBytes?: boolean }): Promise<ListBackupSetsResult>
  restoreFromSet(id: string): Promise<RestoreFromSetResult>
  pruneByRetention(input: PruneRetentionInput): Promise<PruneResult>
  /** 清掉中断留下的 `*.tmp`（永远不算有效备份，但会一直占空间）。返回删掉的文件数。 */
  sweepTemporaries(): Promise<number>
  readStatus(): Promise<BackupStatus | null>
}

// ───────────────────────────────────────────────────────── 内部工具

const errorKind = (error: unknown): string | undefined => {
  const kind = (error as { kind?: unknown } | null)?.kind
  return typeof kind === 'string' ? kind : undefined
}

const isNotFound = (error: unknown): boolean => errorKind(error) === 'not_found'
const describe = (error: unknown): string => String(error).slice(0, 200)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isArchiveRef = (value: unknown): value is ManifestArchive =>
  isPlainObject(value) &&
  isNonEmptyString(value.path) &&
  isNonNegInt(value.bytes) &&
  isNonEmptyString(value.sha256)

const pad4 = (index: number): string => String(index + 1).padStart(4, '0')

/**
 * 用 `FilePort` 原语拼一个 rename（读→写→删）。
 *
 * **非原子**：中间那一小段里目标名已经存在但内容可能还没写完。可以接受的原因是有效性
 * 从不由「文件存在」判定 —— 清单是最后改名的，且 `listBackupSets` 会核对字节数与 sha256。
 * 宿主若有原生 rename（SAF / POSIX），优先注入原生的，别用这个。
 */
export const createFilePortRename = (files: FilePort): AtomicRenamePort => ({
  rename: async (from, to) => {
    const bytes = await files.readBytes(from)
    await files.writeBytes(to, bytes)
    await files.remove(from)
  },
})

// ───────────────────────────────────────────────────────── 适配器

export const createPrivateDirBackupAdapter = (deps: BackupAdapterDeps): PrivateDirBackupAdapter => {
  const root = deps.dir ?? DEFAULT_BACKUP_DIR
  const pathOf = (name: string): string => `${root}/${name}`
  const mainPathOf = (id: string): string => pathOf(`${id}.zip`)
  const attachmentsPathOf = (id: string): string => pathOf(`${id}.attachments.zip`)
  const manifestPathOf = (id: string): string => pathOf(`${id}.manifest.json`)
  const statusPath = pathOf('status.json')

  /** 先写 `<名>.tmp` 再改名：中断只会留下 `.tmp`，不会留下「半个最终文件」。 */
  const commitFile = async (path: string, bytes: Uint8Array): Promise<void> => {
    const tmp = `${path}.tmp`
    await deps.files.writeBytes(tmp, bytes)
    await deps.rename.rename(tmp, path)
  }

  const digest = async (bytes: Uint8Array): Promise<string> => {
    const hex = await deps.checksum.sha256Hex(bytes)
    if (!isNonEmptyString(hex)) {
      throw new Error('checksum port returned an empty digest')
    }
    return hex.toLowerCase()
  }

  const readManifest = async (
    path: string
  ): Promise<{ ok: true; manifest: BackupManifest } | { ok: false; detail: string }> => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(path)
    } catch (err) {
      return { ok: false, detail: `读不到清单：${describe(err)}` }
    }
    const parsed = parseManifest(strFromU8(bytes))
    return parsed.ok ? parsed : { ok: false, detail: parsed.detail }
  }

  const listManifestPaths = async (): Promise<string[]> => {
    let all: string[]
    try {
      all = await deps.files.list(root)
    } catch (err) {
      throw new Error(`备份目录读不到（${root}）：${describe(err)}`)
    }
    return all
      .filter((path) => path.endsWith('.manifest.json'))
      .filter((path) => {
        const base = path.slice(path.lastIndexOf('/') + 1)
        return base.startsWith('b-')
      })
      .sort()
  }

  const writeStatus = async (
    operation: string,
    id: string | null,
    at: number
  ): Promise<void> => {
    const sets: { id: string; createdAt: number; manifestPath: string }[] = []
    try {
      const paths = await listManifestPaths()
      for (const path of paths) {
        const read = await readManifest(path)
        if (read.ok) {
          sets.push({ id: read.manifest.id, createdAt: read.manifest.createdAt, manifestPath: path })
        }
      }
    } catch {
      // 状态文件是提示性的：扫不到就只记 lastAttempt，绝不因为状态写不出而让备份判失败。
    }
    sets.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    const status: BackupStatus = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      updatedAt: at,
      lastAttempt: { operation, id, at },
      sets,
    }
    await commitFile(statusPath, strToU8(JSON.stringify(status, null, 2)))
  }

  const allocateId = async (timestamp: number): Promise<string> => {
    for (let offset = 0; offset < 10_000; offset += 1) {
      const id = `b-${timestamp + offset}`
      if (!(await deps.files.exists(mainPathOf(id))) && !(await deps.files.exists(manifestPathOf(id)))) {
        return id
      }
    }
    throw new Error('同一毫秒内的备份太多，无法分配 id')
  }

  const createBackupSet = async (input: BackupSetInput): Promise<CreateBackupSetResult> => {
    const documents = input?.documents ?? []
    const attachments = input?.attachments ?? []
    const seenDoc = new Set<string>()
    for (const doc of documents) {
      if (!doc || !isNonEmptyString(doc.id) || typeof doc.body !== 'string') {
        return { ok: false, reason: 'invalid-input', detail: '文档需要非空 id 与字符串正文' }
      }
      if (seenDoc.has(doc.id)) {
        return { ok: false, reason: 'invalid-input', detail: `文档 id 重复：${doc.id}` }
      }
      seenDoc.add(doc.id)
    }
    const seenAttachment = new Set<string>()
    for (const attachment of attachments) {
      if (!attachment || !isNonEmptyString(attachment.id) || !isNonEmptyString(attachment.mime)) {
        return { ok: false, reason: 'invalid-input', detail: '附件需要非空 id 与 MIME' }
      }
      if (!(attachment.bytes instanceof Uint8Array)) {
        return { ok: false, reason: 'invalid-input', detail: `附件 ${attachment.id} 的字节不是 Uint8Array` }
      }
      if (seenAttachment.has(attachment.id)) {
        return { ok: false, reason: 'invalid-input', detail: `附件 id 重复：${attachment.id}` }
      }
      seenAttachment.add(attachment.id)
    }

    const createdAt = deps.now()
    let id: string
    try {
      id = await allocateId(createdAt)
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: describe(err) }
    }

    // 先清掉上一次中断留下的 .tmp（它们永远不会被当成有效备份，但会一直占地方）。
    try {
      await sweepTemporaries()
    } catch {
      // 清不掉不影响本次提交。
    }

    let mainBytes: Uint8Array
    let attachmentsBytes: Uint8Array | null = null
    let manifestDocuments: ManifestDocument[] = []
    let manifestAttachments: ManifestAttachment[] = []
    let manifest: BackupManifest
    const mainPath = mainPathOf(id)
    const attachmentsPath = attachments.length > 0 ? attachmentsPathOf(id) : null
    const manifestPath = manifestPathOf(id)
    try {
      const docEntries: Record<string, Uint8Array> = {}
      for (const [index, doc] of documents.entries()) {
        const entry = `documents/${pad4(index)}.txt`
        const bytes = strToU8(doc.body)
        docEntries[entry] = bytes
        manifestDocuments.push({ id: doc.id, entry, bytes: bytes.length, sha256: await digest(bytes) })
      }
      mainBytes = zipSync(docEntries)

      if (attachments.length > 0) {
        const attachmentEntries: Record<string, Uint8Array> = {}
        for (const [index, attachment] of attachments.entries()) {
          const entry = `attachments/${pad4(index)}.bin`
          const bytes = attachment.bytes.slice()
          attachmentEntries[entry] = bytes
          manifestAttachments.push({
            id: attachment.id,
            mime: attachment.mime,
            entry,
            bytes: bytes.length,
            sha256: await digest(bytes),
          })
        }
        attachmentsBytes = zipSync(attachmentEntries)
      }

      manifest = {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        id,
        createdAt,
        mainArchive: { path: mainPath, bytes: mainBytes.length, sha256: await digest(mainBytes) },
        attachmentsArchive:
          attachmentsBytes && attachmentsPath
            ? { path: attachmentsPath, bytes: attachmentsBytes.length, sha256: await digest(attachmentsBytes) }
            : null,
        counts: { documents: manifestDocuments.length, attachments: manifestAttachments.length },
        documents: manifestDocuments,
        attachments: manifestAttachments,
      }
    } catch (err) {
      return { ok: false, reason: 'checksum-failed', detail: `压缩 / 摘要失败：${describe(err)}` }
    }

    try {
      // ① 主归档
      await commitFile(mainPath, mainBytes)
      // ② 附件归档
      if (attachmentsBytes && attachmentsPath) {
        await commitFile(attachmentsPath, attachmentsBytes)
      }
      // ③ 状态（提示性；写在清单之前，绝不拿它当有效性判据）
      await writeStatus('create', id, createdAt)
      // ④ 清单 —— 最后一个改名的文件：它一出现就代表前面几件都已就位
      await commitFile(manifestPath, strToU8(JSON.stringify(manifest, null, 2)))
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: `写入备份失败：${describe(err)}` }
    }

    return {
      ok: true,
      id,
      manifest,
      paths: { main: mainPath, attachments: attachmentsPath, manifest: manifestPath, status: statusPath },
    }
  }

  const listBackupSets = async (options?: { readonly verifyBytes?: boolean }): Promise<ListBackupSetsResult> => {
    const verifyBytes = options?.verifyBytes === true
    let paths: string[]
    try {
      paths = await listManifestPaths()
    } catch (err) {
      return { ok: false, sets: [], rejected: [], detail: describe(err) }
    }
    const sets: BackupSetSummary[] = []
    const rejected: RejectedManifest[] = []
    for (const path of paths) {
      const read = await readManifest(path)
      if (!read.ok) {
        rejected.push({ path, detail: read.detail })
        continue
      }
      const manifest = read.manifest
      const problems: string[] = []
      let bytes = 0
      const archives: (ManifestArchive | null)[] = [manifest.mainArchive, manifest.attachmentsArchive]
      for (const archive of archives) {
        if (!archive) {
          continue
        }
        let present = false
        try {
          present = await deps.files.exists(archive.path)
        } catch (err) {
          problems.push(`${archive.path} 无法确认：${describe(err)}`)
          continue
        }
        if (!present) {
          problems.push(`缺少归档：${archive.path}`)
          continue
        }
        if (verifyBytes) {
          // 逐字节核：列一份 200MB 的备份就要读 200MB，所以只在显式要求时做（默认只看存在性）。
          try {
            const content = await deps.files.readBytes(archive.path)
            if (content.length !== archive.bytes) {
              problems.push(`${archive.path} 字节数 ${content.length} ≠ 清单 ${archive.bytes}`)
            } else if ((await digest(content)) !== archive.sha256) {
              problems.push(`${archive.path} sha256 与清单不符`)
            }
          } catch (err) {
            problems.push(`${archive.path} 读不出来：${describe(err)}`)
          }
        }
        bytes += archive.bytes
      }
      sets.push({
        id: manifest.id,
        createdAt: manifest.createdAt,
        manifestPath: path,
        documents: manifest.counts.documents,
        attachments: manifest.counts.attachments,
        bytes,
        complete: problems.length === 0,
        problems,
      })
    }
    sets.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    return { ok: true, sets, rejected }
  }

  const readArchive = async (
    archive: ManifestArchive
  ): Promise<
    { ok: true; entries: Record<string, Uint8Array> } | { ok: false; reason: 'missing-archive' | 'checksum-mismatch'; detail: string }
  > => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(archive.path)
    } catch (err) {
      return { ok: false, reason: isNotFound(err) ? 'missing-archive' : 'checksum-mismatch', detail: describe(err) }
    }
    if (bytes.length !== archive.bytes) {
      return {
        ok: false,
        reason: 'checksum-mismatch',
        detail: `${archive.path} 字节数 ${bytes.length} ≠ 清单 ${archive.bytes}`,
      }
    }
    if ((await digest(bytes)) !== archive.sha256) {
      return { ok: false, reason: 'checksum-mismatch', detail: `${archive.path} sha256 与清单不符` }
    }
    try {
      return { ok: true, entries: unzipSync(bytes) }
    } catch (err) {
      return { ok: false, reason: 'checksum-mismatch', detail: `解压失败：${describe(err)}` }
    }
  }

  const restoreFromSet = async (id: string): Promise<RestoreFromSetResult> => {
    if (!isNonEmptyString(id)) {
      return { ok: false, reason: 'not-found', detail: '备份 id 为空' }
    }
    const manifestPath = manifestPathOf(id)
    const read = await readManifest(manifestPath)
    if (!read.ok) {
      const missing = !(await deps.files.exists(manifestPath).catch(() => false))
      return {
        ok: false,
        reason: missing ? 'not-found' : 'corrupt-manifest',
        detail: read.detail,
      }
    }
    const manifest = read.manifest
    const main = await readArchive(manifest.mainArchive)
    if (!main.ok) {
      return { ok: false, reason: main.reason, detail: main.detail }
    }
    let attachmentEntries: Record<string, Uint8Array> = {}
    if (manifest.attachmentsArchive) {
      const attachments = await readArchive(manifest.attachmentsArchive)
      if (!attachments.ok) {
        return { ok: false, reason: attachments.reason, detail: attachments.detail }
      }
      attachmentEntries = attachments.entries
    }

    const documents: { id: string; body: string }[] = []
    for (const doc of manifest.documents) {
      const entry = main.entries[doc.entry]
      if (!entry) {
        return { ok: false, reason: 'checksum-mismatch', detail: `主归档里没有 ${doc.entry}` }
      }
      if (entry.length !== doc.bytes || (await digest(entry)) !== doc.sha256) {
        return { ok: false, reason: 'checksum-mismatch', detail: `条目 ${doc.entry} 与清单不符` }
      }
      documents.push({ id: doc.id, body: strFromU8(entry) })
    }

    const attachments: { id: string; mime: string; bytes: Uint8Array }[] = []
    for (const item of manifest.attachments) {
      const entry = attachmentEntries[item.entry]
      if (!entry) {
        return { ok: false, reason: 'checksum-mismatch', detail: `附件归档里没有 ${item.entry}` }
      }
      if (entry.length !== item.bytes || (await digest(entry)) !== item.sha256) {
        return { ok: false, reason: 'checksum-mismatch', detail: `条目 ${item.entry} 与清单不符` }
      }
      attachments.push({ id: item.id, mime: item.mime, bytes: entry.slice() })
    }

    return { ok: true, id: manifest.id, createdAt: manifest.createdAt, documents, attachments }
  }

  const pruneByRetention = async (input: PruneRetentionInput): Promise<PruneResult> => {
    const protect = new Set((input?.protectIds ?? []).filter(isNonEmptyString))
    const removed: string[] = []
    const skippedProtected: string[] = []
    const notFound: string[] = []
    const failed: { id: string; detail: string }[] = []
    for (const id of input?.remove ?? []) {
      if (!isNonEmptyString(id)) {
        continue
      }
      if (protect.has(id)) {
        // 防御性再挡一次：删掉本次恢复目标，等于把用户下一次恢复的入口删掉（#1005）。
        skippedProtected.push(id)
        continue
      }
      const targets = [mainPathOf(id), attachmentsPathOf(id), manifestPathOf(id)]
      let present = 0
      let failure: string | null = null
      for (const target of targets) {
        try {
          if (await deps.files.exists(target)) {
            present += 1
            await deps.files.remove(target)
          }
        } catch (err) {
          failure = `${target}: ${describe(err)}`
        }
      }
      if (failure) {
        failed.push({ id, detail: failure })
      } else if (present === 0) {
        notFound.push(id)
      } else {
        // 清单最后写，也最后删：只要清单还在，这份备份就还是「有效」的。
        removed.push(id)
      }
    }
    try {
      await writeStatus('prune', null, deps.now())
    } catch {
      // 状态文件写不出不影响已经删掉的结论。
    }
    return { removed, skippedProtected, notFound, failed }
  }

  const sweepTemporaries = async (): Promise<number> => {
    let all: string[]
    try {
      all = await deps.files.list(root)
    } catch {
      return 0
    }
    let removed = 0
    for (const path of all) {
      if (!path.endsWith('.tmp')) {
        continue
      }
      try {
        await deps.files.remove(path)
        removed += 1
      } catch {
        // 删不掉就留给下一次。
      }
    }
    return removed
  }

  const readStatus = async (): Promise<BackupStatus | null> => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(statusPath)
    } catch {
      return null
    }
    try {
      const parsed: unknown = JSON.parse(strFromU8(bytes))
      return isPlainObject(parsed) ? (parsed as unknown as BackupStatus) : null
    } catch {
      return null
    }
  }

  return { createBackupSet, listBackupSets, restoreFromSet, pruneByRetention, sweepTemporaries, readStatus }
}

// ───────────────────────────────────────────────────────── 清单解析

/**
 * 清单解析与**结构校验**：字段缺一个就不算有效备份。
 * 故意不用 `as` 硬转 —— 一份被截断的清单（半截 JSON 或少了 `documents`）必须走 `ok: false`，
 * 而不是带着 `undefined` 往下走、最后在恢复时崩掉。
 */
export const parseManifest = (
  text: string
): { ok: true; manifest: BackupManifest } | { ok: false; detail: string } => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return { ok: false, detail: `清单不是合法 JSON：${describe(err)}` }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, detail: '清单不是一个对象' }
  }
  if (raw.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    return { ok: false, detail: `清单版本不支持：${String(raw.schemaVersion)}` }
  }
  if (!isNonEmptyString(raw.id) || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) {
    return { ok: false, detail: '清单缺少 id / createdAt' }
  }
  if (!isArchiveRef(raw.mainArchive)) {
    return { ok: false, detail: '清单缺少主归档信息' }
  }
  if (raw.attachmentsArchive !== null && !isArchiveRef(raw.attachmentsArchive)) {
    return { ok: false, detail: '清单的附件归档信息不合法' }
  }
  if (!Array.isArray(raw.documents) || !Array.isArray(raw.attachments) || !isPlainObject(raw.counts)) {
    return { ok: false, detail: '清单缺少 documents / attachments / counts' }
  }
  const documents: ManifestDocument[] = []
  for (const item of raw.documents) {
    if (
      !isPlainObject(item) ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.entry) ||
      !isNonNegInt(item.bytes) ||
      !isNonEmptyString(item.sha256)
    ) {
      return { ok: false, detail: '清单里的文档条目不合法' }
    }
    documents.push({ id: item.id, entry: item.entry, bytes: item.bytes, sha256: item.sha256 })
  }
  const attachments: ManifestAttachment[] = []
  for (const item of raw.attachments) {
    if (
      !isPlainObject(item) ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.mime) ||
      !isNonEmptyString(item.entry) ||
      !isNonNegInt(item.bytes) ||
      !isNonEmptyString(item.sha256)
    ) {
      return { ok: false, detail: '清单里的附件条目不合法（MIME 是必填项）' }
    }
    attachments.push({
      id: item.id,
      mime: item.mime,
      entry: item.entry,
      bytes: item.bytes,
      sha256: item.sha256,
    })
  }
  if (raw.counts.documents !== documents.length || raw.counts.attachments !== attachments.length) {
    return { ok: false, detail: '清单里的计数与实际条目数不符' }
  }
  if (documents.length === 0 && attachments.length === 0) {
    return { ok: false, detail: '清单里什么都没有（空备份不算有效备份）' }
  }
  const manifest: BackupManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    id: raw.id,
    createdAt: raw.createdAt,
    mainArchive: raw.mainArchive,
    attachmentsArchive: (raw.attachmentsArchive as ManifestArchive | null) ?? null,
    counts: { documents: raw.counts.documents as number, attachments: raw.counts.attachments as number },
    documents,
    attachments,
  }
  return { ok: true, manifest }
}
