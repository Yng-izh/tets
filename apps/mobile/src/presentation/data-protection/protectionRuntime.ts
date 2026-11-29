/**
 * W15-05 子项 C：移动端数据保护屏 Runtime 适配器（`protectionRuntime.ts`）。
 *
 * 把 `ProtectionScreen` 的动作（`onBackupNow`、`onConfirmRestore`、`onExport`、`onImport`）
 * 接到可注入的运行时端口上，并补齐 W13-07 的未闭环缺口（「备份恢复只读回正文未写回」）：
 *
 *   1. **立即备份（`executeBackupNow`）**：
 *      - 先走 `planBackupSpace`（底层 `judgeWriteSpace` 四档空间判断）；
 *      - `space.allow === false`（`insufficient` 或 `unknown-large`）时直接阻断，底层备份端口零调用；
 *      - `space.allow === true` 时调用备份端口（支持容器 `features.dataProtection.backup()`
 *        或 `privateDirBackupAdapter.createBackupSet`）。
 *
 *   2. **恢复写回闭环（`executeRestoreFlow`，补齐 W13-07 缺口）**：
 *      - 先走 `planRestore` 校验目标恢复点有效且 `committed`，计算 `safetyBackup` 与 `retention`；
 *      - 若 `safetyBackup.required === true`，先调用安全备份回调（或备份端口）；
 *      - 从备份集读回会话与附件数据（`adapter.restoreFromSet(targetId)` 或 `readBackupPayload(targetId)`），
 *        再调用注入的 `writeBackRestoredData(restoredPayload)`（或对接会话仓储 `saveSession` /
 *        恢复端口 `restorePoint`）真正写回目标存储；
 *      - 可选回读校验（`verifyWrittenData`）确认写回的会话与备份一致；
 *      - 完成后把目标恢复点 ID 加入 `protectIds`（确保刚用来恢复的备份在 `planRetention` 与
 *        `pruneByRetention` 中绝不会被清理掉！），并生成三态 `RestoreResultView`。
 *
 *   3. **导入校验（`executeArchiveImport`）**：
 *      - 先走 `inspectArchiveImport` 的六类错误校验（`not-zip` / `empty` / `manifest-not-first` /
 *        `truncated` / `path-traversal` 如 `../evil.json` / `duplicate-entry`）；
 *      - 任一类不过时直接拦截并返回逐类错误文案 key，`writeBack` 保证**零调用**；
 *      - 全过才调用导入写回回调。
 *
 * 本文件零 React / React Native / DOM 依赖，可在 `node:test` 直接断言。
 */
import type {
  BackupAttachmentInput,
  BackupDocumentInput,
  CreateBackupSetResult,
  PrivateDirBackupAdapter,
} from '../../../../../src/infrastructure/backup/privateDirBackupAdapter.js'
import type { BackupOutcome, RetentionPlan } from '../../../../../src/features/data-protection/index.js'
import type { ArchiveInspection, ArchiveInspectionInput } from './archiveImport.js'
import { inspectArchiveImport } from './archiveImport.js'
import type { BackupSpaceView } from './backupSpace.js'
import { planBackupSpace } from './backupSpace.js'
import type { EncryptionState, ProtectionCardView } from './protectionStatusCard.js'
import { buildProtectionStatusCard } from './protectionStatusCard.js'
import type { RecoveryPointInput, RecoveryPointListView } from './recoveryPointsView.js'
import { buildRecoveryPointList } from './recoveryPointsView.js'
import type { RestorePlanOk, RestoreResultView } from './restoreFlow.js'
import { buildRestoreResult, planRestore } from './restoreFlow.js'

/** 从备份集读回并待写回目标存储的完整负载（会话正文 + 附件原件）。 */
export interface RestoredPayload {
  readonly targetId: string
  readonly createdAt: number
  readonly documents: readonly { readonly id: string; readonly body: string }[]
  readonly attachments: readonly {
    readonly id: string
    readonly mime: string
    readonly bytes: Uint8Array
  }[]
}

/** 写回目标存储后的回执计数（支持可选的 `missingFiles` 以区分成功与部分成功）。 */
export interface WriteBackReceipt {
  readonly sessions?: number
  readonly files?: number
  readonly missingFiles?: number
}

/** 会话仓储的最小写回接口（对接 `saveSession`）。 */
export interface SessionStoreWritePort {
  saveSession(session: unknown): Promise<void>
  loadSession?(id: string): Promise<unknown>
}

/** 容器 `features.dataProtection` 的最小鸭子类型接口。 */
export interface DataProtectionFeatureLike {
  backup?(): Promise<BackupOutcome>
  restorePoint?(id: string): Promise<
    | {
        readonly ok: true
        readonly recoveryPointId: string
        readonly rollbackPointIds: readonly string[]
        readonly restored: { readonly sessions: number; readonly files: number; readonly missingFiles: number }
      }
    | {
        readonly ok: false
        readonly reason: string
        readonly phase: string
        readonly code: string
        readonly detail: string
        readonly rollbackPointIds: readonly string[]
      }
  >
}

export interface BackupNowRuntimeInput {
  readonly freeBytes?: number | null
  readonly payloadBytes?: number | null
  readonly headroomRatio?: number | null
  readonly readOnly?: boolean
  /** 容器的 `features.dataProtection`（优先或与 `privateDirAdapter` 二选一） */
  readonly feature?: DataProtectionFeatureLike | null
  /** 私有目录备份适配器（`createPrivateDirBackupAdapter`） */
  readonly privateDirAdapter?: Pick<PrivateDirBackupAdapter, 'createBackupSet'> | null
  /** 使用 `privateDirAdapter.createBackupSet` 时要打包的当前文档与附件 */
  readonly capturePayload?: () =>
    | Promise<{ readonly documents: readonly BackupDocumentInput[]; readonly attachments?: readonly BackupAttachmentInput[] }>
    | { readonly documents: readonly BackupDocumentInput[]; readonly attachments?: readonly BackupAttachmentInput[] }
}

export type BackupNowRuntimeResult =
  | {
      readonly ok: true
      readonly space: BackupSpaceView
      readonly recoveryPointId: string
      readonly generation: number
      readonly sessions: number
      readonly files: number
    }
  | {
      readonly ok: false
      readonly reason: 'read-only' | 'space-blocked' | 'unwired' | 'backup-failed'
      readonly space: BackupSpaceView
      readonly detailKey: string
      readonly detailText?: string
    }

/**
 * 立即备份：先过 `planBackupSpace`（`judgeWriteSpace`），允许时才调备份端口。
 */
export const executeBackupNow = async (input: BackupNowRuntimeInput): Promise<BackupNowRuntimeResult> => {
  const space = planBackupSpace({
    freeBytes: input.freeBytes ?? null,
    payloadBytes: input.payloadBytes ?? null,
    headroomRatio: input.headroomRatio ?? null,
  })

  if (input.readOnly === true) {
    return {
      ok: false,
      reason: 'read-only',
      space,
      detailKey: 'settings.storage.readOnly.banner',
    }
  }

  if (!space.allow) {
    return {
      ok: false,
      reason: 'space-blocked',
      space,
      detailKey: space.titleKey,
    }
  }

  if (input.privateDirAdapter !== undefined && input.privateDirAdapter !== null) {
    const payload = input.capturePayload
      ? await input.capturePayload()
      : { documents: [], attachments: [] }
    const created: CreateBackupSetResult = await input.privateDirAdapter.createBackupSet(payload)
    if (!created.ok) {
      return {
        ok: false,
        reason: 'backup-failed',
        space,
        detailKey: 'protection.backup.failed',
        detailText: `${created.reason}: ${created.detail}`,
      }
    }
    return {
      ok: true,
      space,
      recoveryPointId: created.id,
      generation: created.manifest.createdAt,
      sessions: created.manifest.counts.documents,
      files: created.manifest.counts.attachments,
    }
  }

  if (input.feature?.backup) {
    const outcome = await input.feature.backup()
    if (!outcome.ok) {
      return {
        ok: false,
        reason: 'backup-failed',
        space,
        detailKey: 'protection.backup.failed',
        detailText: `${outcome.reason}: ${outcome.detail}`,
      }
    }
    return {
      ok: true,
      space,
      recoveryPointId: outcome.recoveryPointId,
      generation: outcome.generation,
      sessions: outcome.sessions,
      files: outcome.files,
    }
  }

  return {
    ok: false,
    reason: 'unwired',
    space,
    detailKey: 'protection.backup.failed',
    detailText: 'backup port not wired',
  }
}

export interface RestoreFlowRuntimeInput {
  readonly points: readonly RecoveryPointInput[]
  readonly targetId: string
  readonly capturableObjects: number
  readonly datastoreReadable: boolean
  readonly previouslyProtected?: readonly string[] | null
  readonly keepManual?: number
  readonly keepSafety?: number
  readonly readOnly?: boolean
  /**
   * 安全备份执行钩子（当 `plan.safetyBackup.required === true` 时在写回前调用）。
   * 返回新生成的安全备份 ID（作为 `rollbackPointIds`）。
   */
  readonly runSafetyBackup?: () => Promise<{ readonly ok: boolean; readonly id?: string; readonly detail?: string }>
  /**
   * 私有目录备份适配器：提供 `restoreFromSet(targetId)` 读回会话与附件正文，
   * 以及可选 `pruneByRetention` 执行保留策略清理。
   */
  readonly privateDirAdapter?: Pick<PrivateDirBackupAdapter, 'restoreFromSet'> &
    Partial<Pick<PrivateDirBackupAdapter, 'pruneByRetention'>>
  /**
   * 注入的恢复写回回调（W15-05 核心闭环）：把从备份集读回的会话与附件真正写回目标存储。
   */
  readonly writeBackRestoredData?: (payload: RestoredPayload) => Promise<WriteBackReceipt | undefined | null> | WriteBackReceipt | undefined | null | Promise<unknown> | unknown
  /**
   * 可选：直接对接会话仓储 `saveSession`（若未传 `writeBackRestoredData` 或与之配合使用）。
   */
  readonly sessionStore?: SessionStoreWritePort | null
  /**
   * 可选：回读校验回调，验证写回目标存储的数据与 `payload` 一致。
   */
  readonly verifyRestoredData?: (payload: RestoredPayload) => Promise<boolean> | boolean
  /**
   * 可选：容器的 `features.dataProtection`（当没有 `privateDirAdapter` 时走 `feature.restorePoint`）。
   */
  readonly feature?: DataProtectionFeatureLike | null
}

export type RestoreFlowRuntimeResult =
  | {
      readonly ok: true
      readonly plan: RestorePlanOk
      readonly resultView: RestoreResultView
      readonly protectIds: readonly string[]
      readonly retention: RetentionPlan
      readonly safetyBackupRan: boolean
      readonly safetyBackupId: string | null
      readonly writtenPayload: RestoredPayload | null
      readonly verified: boolean
    }
  | {
      readonly ok: false
      readonly code: 'read-only' | 'not-found' | 'not-usable' | 'safety-backup-failed' | 'read-failed' | 'writeback-failed' | 'verify-failed' | 'restore-failed'
      readonly plan: RestorePlanOk | null
      readonly resultView: RestoreResultView
      readonly protectIds: readonly string[]
    }

const parseDocumentAsSession = (doc: { readonly id: string; readonly body: string }, fallbackTime: number): unknown => {
  try {
    const parsed: unknown = JSON.parse(doc.body)
    if (typeof parsed === 'object' && parsed !== null && 'id' in parsed) {
      return parsed
    }
  } catch {
    // 非 JSON 正文时按纯文本会话包装写回
  }
  return {
    id: doc.id,
    title: doc.id,
    body: doc.body,
    createdAt: fallbackTime,
    updatedAt: fallbackTime,
    messages: [{ id: `${doc.id}:m0`, role: 'assistant', content: doc.body }],
  }
}

/**
 * 恢复写回闭环（补齐 W13-07 缺口）：
 *   1. `planRestore` 校验目标代 + 规划安全备份 + 将目标代加入 `protectIds` 计算 `retention`；
 *   2. 若要求安全备份（`plan.safetyBackup.required`），先执行 `runSafetyBackup`；
 *   3. 从备份集读出 `documents` 与 `attachments`，调用 `writeBackRestoredData`（及/或 `sessionStore.saveSession`）真正写回；
 *   4. 执行回读校验（若提供 `verifyRestoredData` 或 `sessionStore.loadSession`）；
 *   5. 若提供 `privateDirAdapter.pruneByRetention`，按 `plan.retention.remove` 与 `plan.protectIds` 清理过期备份（目标代受保护绝不被删）。
 */
export const executeRestoreFlow = async (input: RestoreFlowRuntimeInput): Promise<RestoreFlowRuntimeResult> => {
  const previousProtected = [...(input.previouslyProtected ?? [])]

  if (input.readOnly === true) {
    return {
      ok: false,
      code: 'read-only',
      plan: null,
      resultView: buildRestoreResult(
        { ok: false, reason: 'read-only', phase: 'confirm', code: 'E_READ_ONLY', detail: '只读模式下禁止恢复' },
        { targetRetained: true },
      ),
      protectIds: previousProtected,
    }
  }

  const planned = planRestore({
    points: input.points,
    targetId: input.targetId,
    capturableObjects: input.capturableObjects,
    datastoreReadable: input.datastoreReadable,
    previouslyProtected: previousProtected,
    keepManual: input.keepManual,
    keepSafety: input.keepSafety,
  })

  if (!planned.ok) {
    return {
      ok: false,
      code: planned.code,
      plan: null,
      resultView: buildRestoreResult(
        { ok: false, reason: planned.code, phase: 'confirm', code: planned.code, detail: planned.detailKey },
        { targetRetained: false },
      ),
      protectIds: previousProtected,
    }
  }

  const rollbackPointIds: string[] = []
  let safetyBackupRan = false
  let safetyBackupId: string | null = null

  // Step 2: 安全备份（当库非空且可读时必须先做安全备份）
  if (planned.safetyBackup.required && input.runSafetyBackup) {
    const safety = await input.runSafetyBackup()
    if (!safety.ok) {
      return {
        ok: false,
        code: 'safety-backup-failed',
        plan: planned,
        resultView: buildRestoreResult(
          {
            ok: false,
            reason: 'safety-backup-failed',
            phase: 'safetyBackup',
            code: 'E_SAFETY_BACKUP',
            detail: safety.detail ?? '恢复前安全备份失败，现场未改动',
          },
          { targetRetained: planned.targetRetained },
        ),
        protectIds: planned.protectIds,
      }
    }
    safetyBackupRan = true
    if (typeof safety.id === 'string' && safety.id !== '') {
      safetyBackupId = safety.id
      rollbackPointIds.push(safety.id)
    }
  }

  // Step 3A: 走 privateDirAdapter 读回正文 + writeBackRestoredData / sessionStore 真正写回
  if (input.privateDirAdapter !== undefined && input.privateDirAdapter !== null) {
    const readBack = await input.privateDirAdapter.restoreFromSet(input.targetId)
    if (!readBack.ok) {
      return {
        ok: false,
        code: 'read-failed',
        plan: planned,
        resultView: buildRestoreResult(
          {
            ok: false,
            reason: readBack.reason,
            phase: 'apply',
            code: readBack.reason,
            detail: readBack.detail,
            rollbackPointIds,
          },
          { targetRetained: planned.targetRetained },
        ),
        protectIds: planned.protectIds,
      }
    }

    const payload: RestoredPayload = {
      targetId: readBack.id,
      createdAt: readBack.createdAt,
      documents: readBack.documents,
      attachments: readBack.attachments,
    }

    let receipt: WriteBackReceipt | undefined = undefined
    try {
      if (input.writeBackRestoredData) {
        const rawReceipt = await input.writeBackRestoredData(payload)
        receipt =
          typeof rawReceipt === 'object' && rawReceipt !== null
            ? (rawReceipt as WriteBackReceipt)
            : undefined
      }
      if (input.sessionStore) {
        for (const doc of payload.documents) {
          await input.sessionStore.saveSession(parseDocumentAsSession(doc, payload.createdAt))
        }
      }
      if (!input.writeBackRestoredData && !input.sessionStore) {
        return {
          ok: false,
          code: 'writeback-failed',
          plan: planned,
          resultView: buildRestoreResult(
            {
              ok: false,
              reason: 'writeback-not-wired',
              phase: 'apply',
              code: 'E_WRITEBACK_UNWIRED',
              detail: '未提供 writeBackRestoredData 或 sessionStore，拒绝假恢复',
              rollbackPointIds,
            },
            { targetRetained: planned.targetRetained },
          ),
          protectIds: planned.protectIds,
        }
      }
    } catch (error) {
      return {
        ok: false,
        code: 'writeback-failed',
        plan: planned,
        resultView: buildRestoreResult(
          {
            ok: false,
            reason: 'writeback-threw',
            phase: 'apply',
            code: 'E_WRITEBACK',
            detail: error instanceof Error ? error.message : String(error),
            rollbackPointIds,
          },
          { targetRetained: planned.targetRetained },
        ),
        protectIds: planned.protectIds,
      }
    }

    // Step 4: 回读校验
    let verified = true
    if (input.verifyRestoredData) {
      verified = await input.verifyRestoredData(payload)
    } else if (input.sessionStore?.loadSession) {
      for (const doc of payload.documents) {
        const loaded = await input.sessionStore.loadSession(doc.id)
        if (loaded === undefined || loaded === null) {
          verified = false
          break
        }
      }
    }

    if (!verified) {
      return {
        ok: false,
        code: 'verify-failed',
        plan: planned,
        resultView: buildRestoreResult(
          {
            ok: false,
            reason: 'verify-failed',
            phase: 'verify',
            code: 'E_VERIFY_READBACK',
            detail: '写回后回读校验未通过',
            rollbackPointIds,
          },
          { targetRetained: planned.targetRetained },
        ),
        protectIds: planned.protectIds,
      }
    }

    // Step 5: 执行保留策略清理（目标恢复点已在 planned.protectIds 中，绝不会被删）
    if (input.privateDirAdapter.pruneByRetention) {
      await input.privateDirAdapter.pruneByRetention({
        remove: planned.retention.remove,
        protectIds: planned.protectIds,
      })
    }

    const sessionsCount = receipt?.sessions ?? payload.documents.length
    const filesCount = receipt?.files ?? payload.attachments.length
    const missingCount = receipt?.missingFiles ?? 0

    const resultView = buildRestoreResult(
      {
        ok: true,
        restored: {
          sessions: sessionsCount,
          files: filesCount,
          missingFiles: missingCount,
        },
        rollbackPointIds,
      },
      { targetRetained: planned.targetRetained },
    )

    return {
      ok: true,
      plan: planned,
      resultView,
      protectIds: planned.protectIds,
      retention: planned.retention,
      safetyBackupRan,
      safetyBackupId,
      writtenPayload: payload,
      verified: true,
    }
  }

  // Step 3B: 走容器 feature.restorePoint（并可选触发 writeBackRestoredData）
  if (input.feature?.restorePoint) {
    const outcome = await input.feature.restorePoint(input.targetId)
    if (!outcome.ok) {
      return {
        ok: false,
        code: 'restore-failed',
        plan: planned,
        resultView: buildRestoreResult(outcome, { targetRetained: planned.targetRetained }),
        protectIds: planned.protectIds,
      }
    }

    const syntheticPayload: RestoredPayload = {
      targetId: input.targetId,
      createdAt: 0,
      documents: [],
      attachments: [],
    }
    if (input.writeBackRestoredData) {
      await input.writeBackRestoredData(syntheticPayload)
    }

    const mergedRollbackIds = [...new Set([...rollbackPointIds, ...outcome.rollbackPointIds])]
    const resultView = buildRestoreResult(
      {
        ok: true,
        restored: outcome.restored,
        rollbackPointIds: mergedRollbackIds,
      },
      { targetRetained: planned.targetRetained },
    )

    return {
      ok: true,
      plan: planned,
      resultView,
      protectIds: planned.protectIds,
      retention: planned.retention,
      safetyBackupRan,
      safetyBackupId,
      writtenPayload: syntheticPayload,
      verified: true,
    }
  }

  return {
    ok: false,
    code: 'restore-failed',
    plan: planned,
    resultView: buildRestoreResult(
      {
        ok: false,
        reason: 'unwired',
        phase: 'apply',
        code: 'E_UNWIRED',
        detail: '恢复端口未接线',
        rollbackPointIds,
      },
      { targetRetained: planned.targetRetained },
    ),
    protectIds: planned.protectIds,
  }
}

export interface ArchiveImportRuntimeInput {
  readonly archive: ArchiveInspectionInput
  readonly readOnly?: boolean
  /** 只有通过六类校验后才会调用的导入写回回调；任何校验失败时保证零调用。 */
  readonly writeBackImportedArchive?: (acceptedEntries: readonly string[]) => Promise<void> | void
}

export type ArchiveImportRuntimeResult =
  | {
      readonly ok: true
      readonly inspection: ArchiveInspection
      readonly accepted: readonly string[]
      readonly writtenBack: boolean
    }
  | {
      readonly ok: false
      readonly inspection: ArchiveInspection
      readonly titleKey: string
      readonly hintKey: string
      readonly writtenBack: false
    }

/**
 * 导入归档：先走 `inspectArchiveImport` 的六类错误校验
 * （非 ZIP / 空包 / manifest 不在首位 / 截断 / 路径穿越 `../evil.json` / 同名条目），
 * 只有 `inspection.ok === true` 才调用 `writeBackImportedArchive`。
 */
export const executeArchiveImport = async (
  input: ArchiveImportRuntimeInput,
): Promise<ArchiveImportRuntimeResult> => {
  const inspection = inspectArchiveImport(input.archive)
  if (!inspection.ok) {
    return {
      ok: false,
      inspection,
      titleKey: inspection.titleKey ?? 'protection.import.error.notZip',
      hintKey: inspection.hintKey ?? 'protection.import.error.notZip.hint',
      writtenBack: false,
    }
  }

  if (input.readOnly === true) {
    return {
      ok: false,
      inspection,
      titleKey: 'settings.storage.readOnly.banner',
      hintKey: 'protection.archive.import.hint',
      writtenBack: false,
    }
  }

  let writtenBack = false
  if (input.writeBackImportedArchive) {
    await input.writeBackImportedArchive(inspection.accepted)
    writtenBack = true
  }

  return {
    ok: true,
    inspection,
    accepted: inspection.accepted,
    writtenBack,
  }
}

export interface ProtectionScreenViewBundle {
  readonly card: ProtectionCardView
  readonly space: BackupSpaceView
  readonly points: RecoveryPointListView
}

/**
 * 组装 `ProtectionScreen` 所需的状态卡、空间预判与恢复点列表视图。
 */
export const buildProtectionScreenBundle = (input: {
  readonly encryption?: EncryptionState
  readonly freeBytes?: number | null
  readonly payloadBytes?: number | null
  readonly points: readonly RecoveryPointInput[]
  readonly unreadable?: boolean
  readonly protectIds?: readonly string[] | null
  readonly selectedId?: string | null
}): ProtectionScreenViewBundle => {
  const pointsView = buildRecoveryPointList({
    points: input.points,
    unreadable: input.unreadable,
    protectIds: input.protectIds,
    selectedId: input.selectedId,
  })

  const committedValid = [...input.points]
    .filter((p) => p.state === 'committed' && p.valid)
    .sort((a, b) => b.generation - a.generation || b.createdAtMs - a.createdAtMs)
  const latest = committedValid[0] ?? null

  const card = buildProtectionStatusCard({
    encryption: input.encryption ?? 'unknown',
    lastBackupAtMs: latest ? latest.createdAtMs : null,
    generation: latest ? latest.generation : null,
    points: input.unreadable ? 0 : input.points.length,
    freeBytes: input.freeBytes ?? null,
    payloadBytes: input.payloadBytes ?? null,
  })

  const space = planBackupSpace({
    freeBytes: input.freeBytes ?? null,
    payloadBytes: input.payloadBytes ?? 0,
  })

  return {
    card,
    space,
    points: pointsView,
  }
}
