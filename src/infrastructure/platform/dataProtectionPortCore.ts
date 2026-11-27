/**
 * DataProtectionPort 的**共享编排**：Web 实现与 fake 实现都用它，所以「先预览、再恢复」与
 * 「失败一律抛」这两条保证只有一份代码。
 *
 * 单独一个文件而不是塞进 web 实现：fake 若能绕开这段编排，合同测试就成了「两份实现互相印证」，
 * 而真正要守的东西（票据、抛出、确认）反而没人验。这里的分层是：
 *   端口契约（dataProtectionPort.ts） ← 本文件（编排） ← web / fake（后端从哪来）
 */
import {
  DATA_PROTECTION_PORT,
  DataProtectionError,
  createConfirmToken,
  type ArchiveBackend,
  type DataProtectionCapability,
  type DataProtectionPort,
  type RestoreConfirmation,
  type RestorePreviewSummary,
  type RestoreResult,
  type SnapshotBackend,
  type SnapshotSummary,
} from './dataProtectionPort.js'
import {
  capabilityAvailable,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from './capability.js'

export type DataProtectionCoreOptions = {
  /** null = 没有快照后端：快照 / 恢复两项能力都 blocked */
  snapshot: SnapshotBackend | null
  /** null = 没有归档后端：只剩快照与恢复可用 */
  archive: ArchiveBackend | null
}

export const createDataProtectionCore = (options: DataProtectionCoreOptions): DataProtectionPort => {
  const { snapshot, archive } = options
  /** 票据 → 快照 id。一次性：用掉即删；`restore` 不带票或带错票都拒绝 */
  const issued = new Map<string, string>()
  let issueSeq = 0
  const snapshotCapability = (): Capability =>
    snapshot === null
      ? capabilityBlocked('missing-bridge', '没有快照后端：本机快照列表与恢复都不可用')
      : capabilityAvailable()
  const archiveCapability = (): Capability =>
    archive === null
      ? capabilityBlocked('not-implemented', '没有归档后端：导出 / 导入不可用（快照与恢复不受影响）')
      : capabilityAvailable()
  const capability = (): DataProtectionCapability => ({
    snapshot: snapshotCapability(),
    restore: snapshotCapability(),
    archive: archiveCapability(),
  })
  const requireSnapshot = (): SnapshotBackend => {
    requireCapability(DATA_PROTECTION_PORT, snapshotCapability())
    if (snapshot === null) {
      throw new DataProtectionError('blocked', '没有快照后端')
    }
    return snapshot
  }
  const requireArchive = (): ArchiveBackend => {
    requireCapability(DATA_PROTECTION_PORT, archiveCapability())
    if (archive === null) {
      throw new DataProtectionError('blocked', '没有归档后端')
    }
    return archive
  }
  return {
    capability,
    async listSnapshots(): Promise<readonly SnapshotSummary[]> {
      return requireSnapshot().list()
    },
    async previewRestore(snapshotId: string): Promise<RestoreConfirmation> {
      const backend = requireSnapshot()
      const preview: RestorePreviewSummary = await backend.preview(snapshotId)
      issueSeq += 1
      const confirmToken = createConfirmToken(snapshotId, issueSeq)
      issued.set(confirmToken, snapshotId)
      return { ...preview, confirmToken }
    },
    async restore(input): Promise<RestoreResult> {
      const backend = requireSnapshot()
      const bound = issued.get(input.confirmToken)
      if (bound === undefined) {
        throw new DataProtectionError(
          'confirm-required',
          '恢复必须先预览：票据不存在、已用过或来自另一次预览'
        )
      }
      // 一次性：先删再执行。恢复中途失败也不给第二次机会 —— 现场已经动过，必须重新预览。
      issued.delete(input.confirmToken)
      if (bound !== input.snapshotId) {
        throw new DataProtectionError(
          'confirm-required',
          `票据与快照不匹配：票据对应 ${bound}，请求恢复 ${input.snapshotId}`
        )
      }
      const outcome = await backend.restore(input.snapshotId)
      if (!outcome.ok) {
        throw new DataProtectionError(
          'restore-failed',
          `恢复失败（停在 ${outcome.phase} / ${outcome.code}）：${outcome.detail}`,
          {
            phase: outcome.phase,
            code: outcome.code,
            rollbackPointIds: outcome.rollbackPointIds,
          }
        )
      }
      return {
        restored: true,
        sessions: outcome.restored.sessions,
        files: outcome.restored.files,
        rollbackPointIds: outcome.rollbackPointIds,
      }
    },
    async setProtected(snapshotId, value) {
      await requireSnapshot().setProtected(snapshotId, value)
    },
    async exportArchive() {
      // 先取后端（能力缺失要原样抛 CapabilityError），再进 try —— 否则「没有归档后端」
      // 会被下面的包装改写成 archive-failed，调用方就看不到「这个宿主不支持」这件事。
      const backend = requireArchive()
      try {
        return await backend.exportArchive()
      } catch (error) {
        if (error instanceof DataProtectionError) {
          throw error
        }
        throw new DataProtectionError('archive-failed', `导出归档失败: ${String(error)}`, { cause: error })
      }
    },
    async importArchive(input) {
      const backend = requireArchive()
      if (input.acknowledgeOverwrite !== true) {
        // 运行时再判一次：`acknowledgeOverwrite: true` 只是类型约束，JS 调用方可以传 false
        throw new DataProtectionError(
          'overwrite-not-acknowledged',
          '覆盖型导入必须先显式确认会覆盖现有历史'
        )
      }
      try {
        return await backend.importArchive(input.file)
      } catch (error) {
        if (error instanceof DataProtectionError) {
          throw error
        }
        throw new DataProtectionError('archive-failed', `导入归档失败: ${String(error)}`, { cause: error })
      }
    },
  }
}
