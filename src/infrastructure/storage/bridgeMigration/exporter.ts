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
import { canonicalJson, withBinaryDescriptors } from '../../../services/chat/protection/canonical.js'
import { originalBytes, utf8Bytes } from './bytes.js'
import { BridgeRefusedError } from './errors.js'
import type { ExportDeps } from './ports.js'
import { settingsEntriesWithPrefix, settingsSemantics } from './settings.js'
import {
  BRIDGE_SUPPORTED_SOURCE_VERSIONS,
  BRIDGE_TARGET_SCHEMA_VERSION,
  LEGACY_ALL_MIGRATED_STORES,
  LEGACY_MIGRATED_OPTIONAL_STORES,
  LEGACY_MIGRATED_STORES,
  LEGACY_REQUIRED_STORES,
  LEGACY_SETTINGS_PREFIX,
  LEGACY_SKIPPED_STORES,
  legacyPrimaryKeyOf,
  type AttachmentRecord,
  type CorruptAttachment,
  type LegacyRow,
  type SnapshotBinary,
  type SnapshotStore,
  type SourceSnapshot,
} from './types.js'

/** 主键字段名。逐 store 查表（`appAssets` / `attachmentTexts` 的键是 `key`，其余是 `id`）。 */
const primaryKeyOf = (store: string): string => legacyPrimaryKeyOf(store)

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

/** 二进制字节在 staging 里的存放键（与附件的 `fileId` 命名空间分开，互不覆盖）。 */
export const binaryRefOf = (store: string, key: string, fieldPath: string): string =>
  `asset:${store}:${key}:${fieldPath}`

/**
 * `files` **之外**的 store 的规范化：把行里的二进制（`Blob` / `ArrayBuffer` / TypedArray）换成
 * 确定性摘要描述，并把真实字节登记进 `binaries` 清单。
 *
 * 为什么 `files` 不走这里：`files.blob` 是**附件原件**，它有专门的两条通道
 * （`attachment_meta` 的 digest 账 + 原件目录），且「行在、字节不在」属于损坏（`corruptAttachments`）。
 * 这里处理的是别的 store 里的二进制 —— 典型是 `appAssets` 的聊天背景图：
 *   · 摘要进规范化序列化（`{__blob, size, type, sha256}`）⇒ 参与 store 哈希与源指纹，保确定性；
 *   · 字节进 `binaries` ⇒ staging 按 sha256 校验后落盘，**背景图不会因为「规范化不认识 Blob」而丢**。
 *
 * 之前这里直接 `canonicalJson(row)`，遇到 `Blob` 抛错 ⇒ 只要用户设过自定义背景图，迁移必然
 * `record-corrupt`（W13-01 B 的现场证据）。现在的口径是：二进制有确定的表示，且字节照搬。
 */
const normalizeBinaryRows = async (
  store: string,
  rows: readonly LegacyRow[],
  deps: ExportDeps,
  binaries: SnapshotBinary[],
): Promise<LegacyRow[]> => {
  const keyField = primaryKeyOf(store)
  const normalized: LegacyRow[] = []
  for (const row of rows) {
    const rawKey = row[keyField]
    const keyText = typeof rawKey === 'string' ? rawKey : ''
    let value: unknown
    try {
      value = await withBinaryDescriptors(row, deps.checksum.sha256, {
        onBinary: (visit) => {
          binaries.push({
            ref: binaryRefOf(store, keyText, visit.path.join('.')),
            store,
            key: keyText,
            field: visit.path.join('.'),
            sha256: visit.sha256,
            bytes: visit.bytes.byteLength,
            type: visit.type,
          })
        },
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new BridgeRefusedError(
        'record-corrupt',
        `${store} 主键 ${keyText} 的行含无法规范化序列化的值（${detail}）：拒绝迁移`,
      )
    }
    normalized.push(isRecord(value) ? value : row)
  }
  return normalized
}

/** 会话里引用到的附件 id → 引用它的消息 id 列表（去重保序；只为定位方便，不参与判定）。 */const collectAttachmentRefs = (sessions: readonly LegacyRow[]): Map<string, string[]> => {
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
  const known = new Set([...LEGACY_ALL_MIGRATED_STORES, ...LEGACY_SKIPPED_STORES])
  const unknownStores = storeNames.filter((name) => !known.has(name))
  if (unknownStores.length > 0) {
    // 两种「没有」必须分开说（W13-01 A）：
    //   · 不认识 → 继续拒绝迁移（搬不走的 store 就是静默丢失）；
    //   · 认识但本机没有 → 不是错误（v12 库里根本没有 v13–v15 的三张表），下面按 0 条/不登记处理。
    const knownButMissing = [...known].filter((name) => !storeNames.includes(name)).sort()
    throw new BridgeRefusedError(
      'unknown-object-store',
      `旧库有未登记的 object store：${unknownStores.join(', ')}（搬不走 = 静默丢失，拒绝迁移）。` +
        `认识的 store 共 ${known.size} 个；本机没有的已知 store：` +
        `${knownButMissing.length === 0 ? '（无）' : knownButMissing.join(', ')}` +
        '。「本机没有」与「不认识」不是一回事：前者按 0 条或不进快照处理，只有后者才拒绝',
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
  const binaries: SnapshotBinary[] = []
  const stores: SnapshotStore[] = []
  let sessionRows: readonly LegacyRow[] = []

  /** 读一张表 → 规范化 → 记账。`files` 之外的表还要把二进制摘成「描述 + 字节清单」。 */
  const pushStore = async (name: string, raw: readonly LegacyRow[]): Promise<void> => {
    const records = name === 'files'
      ? await normalizeFiles(raw, deps, originals, corruptAttachments)
      : await normalizeBinaryRows(name, raw, deps, binaries)
    if (name === 'sessions') {
      sessionRows = raw
    }
    const ids = collectIds(name, raw)
    const sha256 = await deps.checksum.sha256(utf8Bytes(canonicalOf(records, name)))
    stores.push({ name, count: records.length, ids, sha256, records })
  }

  for (const name of LEGACY_MIGRATED_STORES) {
    if (!storeNames.includes(name)) {
      // 低版本旧库可能还没有这个 store：登记为 0 条，而不是假装读过。
      stores.push({ name, count: 0, ids: [], sha256: await deps.checksum.sha256(utf8Bytes(canonicalOf([], name))), records: [] })
      continue
    }
    await pushStore(name, await deps.source.readAll(name))
  }

  // v13–v15 新增的三张表：**源库有就必搬**（少搬一条就是静默丢失），没有就不进快照。
  // 为什么不登记成 0 条：v12 的对账基准就是那 4 张表，把「这个旧库没有这张表」写成
  // 「这张表 0 条」会让快照形状与 v12 的真实形状不再对应（分层理由见 types.ts）。
  for (const name of LEGACY_MIGRATED_OPTIONAL_STORES) {
    if (!storeNames.includes(name)) {
      continue
    }
    await pushStore(name, await deps.source.readAll(name))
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
    // 二进制字节的搬运清单（`files.blob` 之外）：staging 会重读源、核 sha256 后落盘。
    binaries,
    settings: { entries, semantics },
    sourceFingerprint,
  }
}
