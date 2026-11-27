/**
 * W8-12：旧 IDB → 规范化快照的导出器（08 §5.2 第 2 步）。
 *
 * 职责边界：**只读旧库，写出一份可对账的快照**。它不打开 SQLite、不写 staging、不改旧数据。
 * 这样「在受控源上下文里读旧库」这一段可以整体被替换（受控 WebView / 演练替身 / 单测 fake），
 * 而快照的形状与口径保持唯一。
 *
 * 快照必须自证四件事（08 §5.1「计数 / 校验 / schemaVersion / sourceFingerprint」）：
 *   1. 来源版本 → `sourceVersion`（未知版本在这里就拒绝，不往下走）；
 *   2. 记录数 → 每个 store 的 `count`；
 *   3. 每对象 SHA-256 → 每个 store 的整批规范化序列化哈希（staging 与对账两端同源）；
 *   4. 源指纹 → `sourceFingerprint`（版本 + 各 store 计数与哈希 + 附件 + 设置，规范化后取哈希）。
 *
 * 两条「不许猜」的判定：
 *   · 旧库里有我们不认识的 object store → 拒绝（搬不走的 store 就是静默数据丢失）；
 *   · `files` 行在但原件字节读不出来 → 记为损坏并**拒绝迁移**；而「消息引用了一个根本没有
 *     原件的附件」是旧产品既有降级状态（contracts/chat.ts 里写明「只展示文件名、不进请求」），
 *     如实登记为 `origin: 'absent'`，不算迁移制造的丢失。
 */
import { canonicalJson } from '../../../services/chat/protection/canonical.js'
import { originalBytes, utf8Bytes } from './bytes.js'
import { BridgeRefusedError } from './errors.js'
import type { ExportDeps } from './ports.js'
import { settingsEntriesWithPrefix, settingsSemantics } from './settings.js'
import {
  BRIDGE_SUPPORTED_SOURCE_VERSIONS,
  BRIDGE_TARGET_SCHEMA_VERSION,
  LEGACY_MIGRATED_STORES,
  LEGACY_REQUIRED_STORES,
  LEGACY_SETTINGS_PREFIX,
  LEGACY_SKIPPED_STORES,
  type AttachmentRecord,
  type CorruptAttachment,
  type LegacyRow,
  type SnapshotStore,
  type SourceSnapshot,
} from './types.js'

/** 主键字段名。`appAssets` 用固定 key（背景图等全局素材），其余用 id。 */
const primaryKeyOf = (store: string): string => (store === 'appAssets' ? 'key' : 'id')

const isRecord = (value: unknown): value is LegacyRow =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 未知值 → 干净的行数组（非对象元素直接丢掉：它们连主键都没有，后面的校验会拦）。 */
const asRows = (value: unknown): LegacyRow[] => (Array.isArray(value) ? value.filter(isRecord) : [])

/** 规范化序列化失败一律当损坏：宁可拒绝，也不写一份「看起来一致」的错误字节。 */
const canonicalOf = (value: unknown, where: string): string => {
  try {
    return canonicalJson(value)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new BridgeRefusedError(
      'record-corrupt',
      `${where} 含无法规范化序列化的值（${detail}）：拒绝迁移，避免把错误字节写成「已迁移」`,
    )
  }
}

const idOf = (store: string, row: LegacyRow): string => {
  const raw = row[primaryKeyOf(store)]
  return typeof raw === 'string' ? raw : ''
}

/** 主键必须是唯一的非空字符串；否则条数对得上也没有意义（对账会被同一 id 掩盖）。 */
const collectIds = (store: string, rows: readonly LegacyRow[]): string[] => {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const id = idOf(store, row)
    if (id.length === 0) {
      throw new BridgeRefusedError('record-corrupt', `${store} 有一条记录缺主键 ${primaryKeyOf(store)}`)
    }
    if (seen.has(id)) {
      throw new BridgeRefusedError('record-corrupt', `${store} 主键 ${id} 重复：无法判断哪一条才是真的`)
    }
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** 附件原件的 digest（只在此层算一次，staging 写入后由对账重新算并比对）。 */
type OriginalDigest = { readonly sha256: string; readonly bytes: number }

/**
 * `files` 的规范化：把原件字节从行里摘出来单独记账。
 *
 * 为什么必须摘出来：SQLite 侧原件走附件 staging 目录（按 sha256 校验），行里只留元数据；
 * 而 Blob 也无法进规范化 JSON（会产生不可复现的序列化）。摘除是唯一必要的字段变换。
 */
const normalizeFiles = async (
  rows: readonly LegacyRow[],
  deps: ExportDeps,
  originals: Map<string, OriginalDigest>,
  corrupt: CorruptAttachment[],
): Promise<LegacyRow[]> => {
  const ids = collectIds('files', rows)
  const normalized: LegacyRow[] = []
  for (const [index, row] of rows.entries()) {
    const fileId = ids[index] ?? ''
    const rest: LegacyRow = {}
    for (const [key, value] of Object.entries(row)) {
      if (key === 'blob') {
        continue
      }
      rest[key] = value
    }
    const bytes = await originalBytes(row.blob)
    if (bytes === undefined) {
      // 行在、字节不在：这不是降级，是损坏。缺原件的事实必须上报，不能让迁移「成功」。
      corrupt.push({
        fileId,
        reason: row.blob === undefined ? 'blob-missing' : `blob-unreadable:${typeof row.blob}`,
      })
    } else {
      originals.set(fileId, { sha256: await deps.checksum.sha256(bytes), bytes: bytes.byteLength })
    }
    normalized.push(rest)
  }
  return normalized
}

/** 会话里引用到的附件 id → 引用它的消息 id 列表（去重保序；只为定位方便，不参与判定）。 */
const collectAttachmentRefs = (sessions: readonly LegacyRow[]): Map<string, string[]> => {
  const refs = new Map<string, string[]>()
  const push = (fileId: string, messageId: string): void => {
    const list = refs.get(fileId) ?? []
    if (!list.includes(messageId)) {
      list.push(messageId)
    }
    refs.set(fileId, list)
  }
  for (const session of sessions) {
    for (const message of asRows(session.messages)) {
      if (message.role !== 'user') {
        continue
      }
      const messageId = typeof message.id === 'string' ? message.id : ''
      for (const file of asRows(message.files)) {
        const fileId = typeof file.id === 'string' ? file.id : ''
        if (fileId.length > 0) {
          push(fileId, messageId)
        }
      }
    }
  }
  return refs
}

/**
 * 导出旧库快照。
 *
 * 抛错即**拒绝迁移**（`BridgeRefusedError`），此时一个字节都没写 —— 调用方应原样保留旧数据。
 */
export const exportLegacySnapshot = async (deps: ExportDeps): Promise<SourceSnapshot> => {
  const sourceVersion = await deps.source.version()
  if (!BRIDGE_SUPPORTED_SOURCE_VERSIONS.includes(sourceVersion)) {
    throw new BridgeRefusedError(
      'unsupported-version',
      `旧库 schema v${sourceVersion} 不在支持列表 [${BRIDGE_SUPPORTED_SOURCE_VERSIONS.join(', ')}]：` +
        '未知 schema 一律拒绝（08 §5.2 禁止假定能读），不猜也不硬迁',
    )
  }

  const storeNames = [...(await deps.source.storeNames())]
  const known = new Set([...LEGACY_MIGRATED_STORES, ...LEGACY_SKIPPED_STORES])
  const unknownStores = storeNames.filter((name) => !known.has(name))
  if (unknownStores.length > 0) {
    throw new BridgeRefusedError(
      'unknown-object-store',
      `旧库有未登记的 object store：${unknownStores.join(', ')}（搬不走 = 静默丢失，拒绝迁移）`,
    )
  }
  const missingRequired = LEGACY_REQUIRED_STORES.filter((name) => !storeNames.includes(name))
  if (missingRequired.length > 0) {
    throw new BridgeRefusedError(
      'missing-required-store',
      `旧库缺少必需的 store：${missingRequired.join(', ')}（不像 chat-demo 库，拒绝猜测）`,
    )
  }

  const originals = new Map<string, OriginalDigest>()
  const corruptAttachments: CorruptAttachment[] = []
  const stores: SnapshotStore[] = []
  let sessionRows: readonly LegacyRow[] = []

  for (const name of LEGACY_MIGRATED_STORES) {
    if (!storeNames.includes(name)) {
      // 低版本旧库可能还没有这个 store：登记为 0 条，而不是假装读过。
      stores.push({ name, count: 0, ids: [], sha256: await deps.checksum.sha256(utf8Bytes(canonicalOf([], name))), records: [] })
      continue
    }
    const raw = await deps.source.readAll(name)
    const records = name === 'files'
      ? await normalizeFiles(raw, deps, originals, corruptAttachments)
      : raw
    if (name === 'sessions') {
      sessionRows = raw
    }
    const ids = name === 'files' ? collectIds(name, raw) : collectIds(name, records)
    const sha256 = await deps.checksum.sha256(utf8Bytes(canonicalOf(records, name)))
    stores.push({ name, count: records.length, ids, sha256, records })
  }

  const refs = collectAttachmentRefs(sessionRows)
  const fileIds = [...new Set([...originals.keys(), ...refs.keys()])].sort()
  const attachments: AttachmentRecord[] = fileIds.map((fileId) => {
    const digest = originals.get(fileId)
    const referencedBy = refs.get(fileId) ?? []
    if (digest === undefined) {
      return { fileId, origin: 'absent', referencedBy }
    }
    return { fileId, origin: 'original', sha256: digest.sha256, bytes: digest.bytes, referencedBy }
  })

  const entries = settingsEntriesWithPrefix(await deps.settings.readAll(), LEGACY_SETTINGS_PREFIX)
  const semantics = settingsSemantics(entries)

  const sourceFingerprint = await deps.checksum.sha256(
    utf8Bytes(
      canonicalOf(
        {
          sourceVersion,
          targetVersion: BRIDGE_TARGET_SCHEMA_VERSION,
          stores: stores.map((store) => ({ name: store.name, count: store.count, sha256: store.sha256 })),
          attachments: attachments.map((attachment) => ({
            fileId: attachment.fileId,
            origin: attachment.origin,
            sha256: attachment.sha256 ?? null,
            bytes: attachment.bytes ?? null,
          })),
          settings: { entries, semantics },
        },
        'sourceFingerprint',
      ),
    ),
  )

  return {
    sourceVersion,
    targetVersion: BRIDGE_TARGET_SCHEMA_VERSION,
    exportedAt: deps.clock.now(),
    stores,
    attachments,
    corruptAttachments,
    settings: { entries, semantics },
    sourceFingerprint,
  }
}
