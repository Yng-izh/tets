/**
 * W8-12：快照写入 staging（08 §5.2 第 3 步 / §5.1「长操作分批并有事务边界」）。
 *
 * 三条硬口径：
 *  1. **先算空间再动笔**。磁盘余量不足时在写第一个字节之前就中止（`insufficient-space`）——
 *     「写到一半 ENOSPC」留下的正是最危险的半迁移。
 *  2. **每批一个事务**，批大小有界（STAGING_BATCH_ROWS）。中途失败只回滚当前批，
 *     已提交的批留在 staging 上；重放靠主键 upsert 覆盖，不产生重复记录（也**没有**清表路径）。
 *  3. **原件按哈希校验后才落盘**。写入前重新从旧库读一次字节并核对导出时的 SHA-256：
 *     旧数据在迁移过程中被改动（或原件消失）必须当场失败，不能写进一份对不上的原件。
 *
 * 提交（`committed_at`）不在这里做，见 `commitStaging`：它必须是整个流程的最后一步，
 * 且在全部对账通过之后才允许调用。
 */
import { canonicalJson, binaryBytesOf, isBinaryValue } from '../../../services/chat/protection/canonical.js'
import { utf8Bytes } from './bytes.js'
import { BridgeRefusedError } from './errors.js'
import type { LegacySourcePort, StageDeps } from './ports.js'
import {
  STAGING_BATCH_ROWS,
  STAGING_META_KEYS,
  STAGING_RESERVE_BYTES,
  STAGING_ROW_OVERHEAD_BYTES,
  STAGING_TABLES,
  legacyPrimaryKeyOf,
  legacyStagingTableOf,
  type AttachmentRecord,
  type LegacyRow,
  type SnapshotBinary,
  type SourceSnapshot,
} from './types.js'

/**
 * `staged` 里「二进制字节搬运条数」的键。
 *
 * 为什么单独一个键而不是塞进 `STAGING_TABLES`：它统计的是**字节对象**（背景图这类），
 * 不是某张表的行数；混进表名集合会让「这张表写了几行」这句话失真。
 * 只在真的有二进制时才写这个键 —— 没有背景图的旧库，`staged` 的键集合与 v12 时代逐字相同。
 */
export const STAGED_BINARIES_KEY = 'binaries'

export type StagingSpaceEstimate = {
  /** 规范化行 + 原件字节的净负载。 */
  readonly payloadBytes: number
  /** 行数 × 每行估算开销。 */
  readonly rowOverheadBytes: number
  /** 必须留出的余量（journal/WAL/系统临时文件）。 */
  readonly reserveBytes: number
  /** 允许开始写入的最低可用余量。 */
  readonly requiredBytes: number
  readonly rows: number
}

const chunked = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size))
  }
  return out
}

/** 快照落盘需要多少字节。**宁可高估**：低估的后果是「设备刚好满」时写死在一半。 */
export const estimateStagingBytes = (snapshot: SourceSnapshot): StagingSpaceEstimate => {
  let payloadBytes = 0
  let rows = 0
  const add = (value: unknown): void => {
    payloadBytes += utf8Bytes(canonicalJson(value)).byteLength
    rows += 1
  }
  for (const store of snapshot.stores) {
    for (const record of store.records) {
      add(record)
    }
  }
  for (const attachment of snapshot.attachments) {
    add(attachmentRow(attachment))
    payloadBytes += attachment.bytes ?? 0
  }
  // 二进制字节（背景图这类）也要算进余量：它们要落到 staging 的原件目录里，不是白写的。
  for (const binary of snapshot.binaries ?? []) {
    payloadBytes += binary.bytes
  }
  for (const row of settingsRows(snapshot)) {
    add(row)
  }
  const rowOverheadBytes = rows * STAGING_ROW_OVERHEAD_BYTES
  return {
    payloadBytes,
    rowOverheadBytes,
    reserveBytes: STAGING_RESERVE_BYTES,
    requiredBytes: payloadBytes + rowOverheadBytes + STAGING_RESERVE_BYTES,
    rows,
  }
}

/** 附件表的一行。原件字节不在这张表里（走附件 staging 目录），这里只留可对账的 digest。 */
export const attachmentRow = (attachment: AttachmentRecord): LegacyRow => ({
  id: attachment.fileId,
  origin: attachment.origin,
  sha256: attachment.sha256 ?? null,
  bytes: attachment.bytes ?? null,
})

/**
 * 设置表的全部行。
 *
 * 为什么要写出「语义为 default 但没有显式条目」的行：只看显式条目的话，
 * 「旧库没这个键」和「旧库有这个键但值是脏值」在 staging 上是同一个样子，
 * 而这两件事在旧库里的原始事实不同（一个是没配过，一个是配过但无效）。保留这个区别，
 * 对账才能同时比原始值与会话语义，而不是二选一。
 */
export const settingsRows = (snapshot: SourceSnapshot): LegacyRow[] => {
  const keys = [...new Set([...Object.keys(snapshot.settings.entries), ...Object.keys(snapshot.settings.semantics)])].sort()
  return keys.map((key) => {
    const explicit = Object.hasOwn(snapshot.settings.entries, key)
    return {
      key,
      explicit,
      value: explicit ? (snapshot.settings.entries[key] ?? null) : null,
      semantics: snapshot.settings.semantics[key] ?? 'default',
    }
  })
}

/**
 * 从旧库重读一处二进制字节（按 store + 主键 + 字段路径）。读不到返回 `undefined`
 * （由调用方判 `source-changed`：行没了 / 那一格不是二进制了，都算源在变）。
 */
const readBinaryFromSource = async (
  source: LegacySourcePort,
  binary: SnapshotBinary,
): Promise<Uint8Array | undefined> => {
  const keyField = legacyPrimaryKeyOf(binary.store)
  const rows = await source.readAll(binary.store)
  const row = rows.find((candidate) => candidate[keyField] === binary.key)
  if (row === undefined) {
    return undefined
  }
  let node: unknown = row
  for (const segment of binary.field.split('.')) {
    if (node === null || typeof node !== 'object') {
      return undefined
    }
    node = Array.isArray(node) ? node[Number(segment)] : (node as LegacyRow)[segment]
  }
  return isBinaryValue(node) ? binaryBytesOf(node) : undefined
}

/** 磁盘余量检查（在写第一个字节之前调用）。 */export const ensureStagingSpace = async (
  deps: Pick<StageDeps, 'disk'>,
  requiredBytes: number,
): Promise<{ readonly freeBytes: number; readonly requiredBytes: number }> => {
  const freeBytes = await deps.disk.freeBytes()
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    // 查不出余量就开始写等于赌不会满；这里的失败关闭比「先试着写」诚实。
    throw new BridgeRefusedError('insufficient-space', `磁盘余量不可用（${String(freeBytes)}）：拒绝开始写入`)
  }
  if (freeBytes < requiredBytes) {
    throw new BridgeRefusedError(
      'insufficient-space',
      `磁盘余量 ${freeBytes} 字节 < 需要 ${requiredBytes} 字节（含保留量 ${STAGING_RESERVE_BYTES}）：` +
        '拒绝开始写入，避免写到一半 ENOSPC 留下半迁移',
    )
  }
  return { freeBytes, requiredBytes }
}

export type StageResult = {
  /** 每个表实际写入的记录数（sqlite 行数，不是批次数）。 */
  readonly staged: Readonly<Record<string, number>>
  readonly batches: number
  readonly estimate: StagingSpaceEstimate
}

/**
 * 把快照写进 staging。
 *
 * 幂等：一切写入都是按主键 upsert，同一份快照写两遍行数与内容不变（重放路径依赖这一点）。
 */
export const stageSnapshot = async (
  deps: StageDeps,
  snapshot: SourceSnapshot,
  options: { readonly batchRows?: number } = {},
): Promise<StageResult> => {
  if (snapshot.corruptAttachments.length > 0) {
    // 导出器已经把这些列出来了；这里再拦一次是刻意的冗余：损坏数据绝不进 staging。
    const first = snapshot.corruptAttachments[0]
    throw new BridgeRefusedError(
      'attachment-corrupt',
      `旧库有 ${snapshot.corruptAttachments.length} 个附件原件读不出来（首个 ${first?.fileId}: ${first?.reason}）：拒绝写入 staging`,
    )
  }
  const batchRows = options.batchRows ?? STAGING_BATCH_ROWS
  if (!Number.isInteger(batchRows) || batchRows < 1) {
    throw new Error(`stageSnapshot: batchRows 必须是正整数，收到 ${String(batchRows)}`)
  }

  const estimate = estimateStagingBytes(snapshot)
  await ensureStagingSpace(deps, estimate.requiredBytes)

  let batches = 0
  const staged: Record<string, number> = {}

  for (const store of snapshot.stores) {
    // 落 staging 的表名走映射（见 `legacyStagingTableOf`）：旧 store 的 `attachments` 不能和
    // 桥自己的附件账撞同一张表。未登记的 store（v12 那四张）映射是恒等，历史口径不变。
    const table = legacyStagingTableOf(store.name)
    for (const slice of chunked(store.records, batchRows)) {
      await deps.staging.transaction(async (tx) => {
        await tx.putRows(table, slice)
      })
      batches += 1
    }
    staged[table] = store.records.length
  }

  for (const slice of chunked(snapshot.attachments, batchRows)) {
    await deps.staging.transaction(async (tx) => {
      for (const attachment of slice) {
        if (attachment.origin === 'original') {
          const bytes = await deps.source.readOriginal(attachment.fileId)
          if (bytes === undefined) {
            // 导出到这里之间原件消失了：源在变，不能继续写一份对不上的原件。
            throw new BridgeRefusedError(
              'source-changed',
              `附件 ${attachment.fileId} 的原件在迁移过程中读不到了：中止（旧数据可能正被旧壳写入）`,
            )
          }
          const digest = await deps.checksum.sha256(bytes)
          if (digest !== attachment.sha256) {
            throw new BridgeRefusedError(
              'source-changed',
              `附件 ${attachment.fileId} 的原件哈希变了（${attachment.sha256} → ${digest}）：中止`,
            )
          }
          await tx.putOriginal(attachment.fileId, bytes)
        }
        await tx.putRows(STAGING_TABLES.attachments, [attachmentRow(attachment)])
      }
    })
    batches += 1
  }
  staged[STAGING_TABLES.attachments] = snapshot.attachments.length

  /**
   * `files.blob` 之外的二进制（`appAssets.blob` 的聊天背景图是典型）：**重读源、核 sha256 再落盘**。
   *
   * 与附件的口径逐条对齐（这是「摘要是校验用的、不是替换用的」的落点）：
   *   · 规范化行里只剩 `{__blob, size, type, sha256}` 描述，真实字节必须由这里搬；
   *   · 搬之前重新从旧库读一次并核对导出时的摘要，对不上就是 `source-changed`（旧壳还在写）；
   *   · 字节落在 staging 的原件区，键是 `asset:<store>:<key>:<field>`（与附件 `fileId` 不互相覆盖）。
   * 少搬一份等于「用户的背景图在迁移后不见了」，比迁移失败严重得多，所以读不到就中止。
   */
  const binaries = snapshot.binaries ?? []
  for (const slice of chunked(binaries, batchRows)) {
    await deps.staging.transaction(async (tx) => {
      for (const binary of slice) {
        const bytes = await readBinaryFromSource(deps.source, binary)
        if (bytes === undefined) {
          throw new BridgeRefusedError(
            'source-changed',
            `${binary.store}.${binary.field}（主键 ${binary.key}）的字节在迁移过程中读不到了：中止（旧数据可能正被旧壳写入）`,
          )
        }
        const digest = await deps.checksum.sha256(bytes)
        if (digest !== binary.sha256) {
          throw new BridgeRefusedError(
            'source-changed',
            `${binary.store}.${binary.field}（主键 ${binary.key}）的字节摘要变了（${binary.sha256} → ${digest}）：中止`,
          )
        }
        await tx.putOriginal(binary.ref, bytes)
      }
    })
    batches += 1
  }
  if (binaries.length > 0) {
    staged[STAGED_BINARIES_KEY] = binaries.length
  }

  const settingRows = settingsRows(snapshot)
  for (const slice of chunked(settingRows, batchRows)) {
    await deps.staging.transaction(async (tx) => {
      await tx.putRows(STAGING_TABLES.settings, slice)
    })
    batches += 1
  }
  staged[STAGING_TABLES.settings] = settingRows.length

  await deps.staging.transaction(async (tx) => {
    await tx.putMeta(STAGING_META_KEYS.sourceVersion, String(snapshot.sourceVersion))
    await tx.putMeta(STAGING_META_KEYS.targetSchema, String(snapshot.targetVersion))
    await tx.putMeta(STAGING_META_KEYS.sourceFingerprint, snapshot.sourceFingerprint)
    await tx.putMeta(STAGING_META_KEYS.exportedAt, String(snapshot.exportedAt))
    await tx.putMeta(STAGING_META_KEYS.stagingStartedAt, String(deps.clock.now()))
  })
  batches += 1

  return { staged, batches, estimate }
}

/**
 * 提交：写 `committed_at` 这一行第二见证人。
 *
 * **只能在对账全部通过之后调用**，且必须是流程的最后一步（与 p3-b 的迁移实现同序：
 * 先写目标库见证，再写 journal）。反过来做的话，进程在两者之间被杀就会留下
 * 「journal 说成功、库里没有见证」的甜言蜜语状态。
 */
export const commitStaging = async (
  deps: Pick<StageDeps, 'staging' | 'clock'>,
  input: { readonly fromVersion: number; readonly toVersion: number; readonly sourceFingerprint: string },
): Promise<number> => {
  const at = deps.clock.now()
  await deps.staging.transaction(async (tx) => {
    await tx.putMeta(STAGING_META_KEYS.committedAt, String(at))
    await tx.putMeta(STAGING_META_KEYS.migratedFrom, String(input.fromVersion))
    await tx.putMeta(STAGING_META_KEYS.targetSchema, String(input.toVersion))
    await tx.putMeta(STAGING_META_KEYS.sourceFingerprint, input.sourceFingerprint)
  })
  return at
}
