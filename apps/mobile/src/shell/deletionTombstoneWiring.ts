/**
 * W11-08：删除会话的**墓碑写入端**注入口（W10-04 只做了读端）。
 *
 * 现状（W10-04 交付的东西）：落盘后端 `tombstoneStore.recordTombstones / recordObjectDeletion`
 * 已经能写，恢复链路也真的会去读它（`backup.openRestoreRuntime` → `restoreFromIdb`）。缺的是
 * **删除会话那条路径从来没调过写入端** —— 于是「删掉的会话还会被旧快照装回来」这个 B12 失效形态
 * 在真机上依然成立：读端等着一份永远为空的墓碑集。
 *
 * 为什么写入端落在这里而不是直接改 `sessionsSlice.ts` / `features/sessions/application/deleteSession.ts`：
 *   这两处都在本 WP 的写入范围之外（`src/services/**` 与 `src/features/**`）。按 WP-BRIEF 铁律 1，
 *   范围外只提供**注入口**并写进报告，不越界改。所以本文件给出：
 *     · {@link DeletionTombstoneWiring.onSessionDeleted} —— 删除会话后调它（逐对象一条墓碑）；
 *     · {@link DeletionTombstoneWiring.onHistoryCleared} —— 清空历史后调它（**明确不写墓碑**）。
 *   接线点（一行调用）由 Lead 在合并时落到删除路径上，报告里给了精确文件与行号。
 *
 * 两条口径：
 *   1. **删除会话 ⇒ 必须留墓碑**。写失败不许静默（返回 `ok:false` 并把「旧快照可能把它带回来」
 *      说出来）——墓碑写不进去时，这次删除在恢复判定眼里就等于「没删过」。
 *   2. **清空历史 ⇒ 不写墓碑**（这不是疏漏）。`clearHistory()` 是「整包空替换 + 事前拍一代
 *      `clear-history` 快照」，它存在的意义就是让用户能整包退回；若给每个会话都写墓碑，
 *      那一代快照就再也恢复不了 —— 与 DP-2 拍快照的目的直接冲突。逐对象永久删除才写墓碑。
 *
 * 本文件只做「造墓碑 + 调注入的写端口 + 把结果如实带出」，不读时钟（`now` 注入）、
 * 不碰 IndexedDB（写端口注入），因此可在 Node 单测里逐条驱动。
 */
import {
  objectRef,
  objectTombstone,
  readTombstone,
} from '../../../../src/services/chat/protection/deletionContract.js'
import type { DeletionTombstone } from '../../../../src/services/chat/protection/deletionContract.js'

/**
 * 「没有账号体系」时墓碑的归属（与 `protection/activeScope.ts` 的 `DEVICE_SCOPE_ID` 同一个值）。
 *
 * 为什么在这里再写一次字面量：`activeScope.ts` 会连带 import 诊断采集器，把整条 Web 诊断链
 * 拉进移动端启动路径不值得。**值必须相等**由单测钉住（`w11-08` 用例里直接 import
 * `activeScope.DEVICE_SCOPE_ID` 比对），所以这里不是第二份「真源」。
 */
export const SHELL_DEVICE_SCOPE_ID = 'device-global'

/** 落盘写入端口：生产 = `tombstoneStore.recordTombstones`（一次校验后批量写）。返回写入后的记录。 */
export type TombstoneWriterPort = (raw: readonly unknown[]) => Promise<unknown>

export type TombstoneWriteFailureCode =
  | 'writer-not-wired'
  | 'write-failed'
  | 'scope-unknown'
  | 'shape-invalid'

export type TombstoneWriteResult =
  | { readonly ok: true; readonly written: number; readonly objects: readonly string[] }
  | {
      readonly ok: false
      readonly code: TombstoneWriteFailureCode
      /** 给用户看的一句话（明确说「旧快照可能把它带回来」）。 */
      readonly message: string
    }

/** 清空历史的结果：恒 0 条，`skipped` 写明为什么（让审计能区分「删了但没留痕」与「本来就不该留痕」）。 */
export const HISTORY_CLEAR_POLICY = 'history-clear-writes-no-tombstone' as const

export type HistoryClearResult = {
  readonly ok: true
  readonly written: 0
  readonly skipped: typeof HISTORY_CLEAR_POLICY
  readonly reason: string
}

export type SessionDeletionInput = {
  readonly sessionId: string
  /** 闭包回收一并带走的对象（附件 / 资源），形如 `file:<id>` / `asset:<key>`。 */
  readonly collected?: readonly string[]
}

export type DeletionTombstoneDeps = {
  /** 写端口；`null` = 没接线（如实报 `writer-not-wired`，不假装写过了）。 */
  readonly write: TombstoneWriterPort | null
  /** 删除时刻（毫秒）。必须注入 —— 本文件不读 Date。 */
  readonly now: () => number
  /** 当前账号 scope；不给 = 退化到 {@link SHELL_DEVICE_SCOPE_ID}（与恢复侧的退化口径一致）。 */
  readonly scopeId?: unknown
  /** 闭包回收：返回「只被这个会话引用」的对象 id（可选，缺失即不登记 collected）。 */
  readonly collect?: (sessionId: string) => Promise<readonly string[]> | readonly string[]
  /** 允许调用方覆盖退化值（测试用来构造跨 scope 的负向对照）。 */
  readonly deviceScopeId?: string
}

export type DeletionTombstoneWiring = {
  /** 删除会话后调：写一条对象级墓碑（含闭包回收登记）。 */
  readonly onSessionDeleted: (input: SessionDeletionInput) => Promise<TombstoneWriteResult>
  /** 清空历史后调：**不写墓碑**，返回固定口径。 */
  readonly onHistoryCleared: () => Promise<HistoryClearResult>
}

const errorCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : ''
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const CODE_BY_CONTRACT_ERROR: Readonly<Record<string, TombstoneWriteFailureCode>> = {
  'scope-unknown': 'scope-unknown',
  'tombstone-shape': 'shape-invalid',
  'tombstone-version': 'shape-invalid',
  'object-ref-invalid': 'shape-invalid',
}

const HISTORY_CLEAR_REASON =
  '清空历史是整包空替换（事先拍了 clear-history 快照），不是逐对象永久删除；写墓碑会让那一代快照再也恢复不了'

/**
 * 造一副删除侧的墓碑写入器。调用方只需要在删除成功后 `await onSessionDeleted({ sessionId })`。
 */
export const createDeletionTombstoneWiring = (deps: DeletionTombstoneDeps): DeletionTombstoneWiring => {
  const onSessionDeleted = async (input: SessionDeletionInput): Promise<TombstoneWriteResult> => {
    if (deps.write === null) {
      return {
        ok: false,
        code: 'writer-not-wired',
        message: '墓碑写入端口未接线：这次删除没有留下墓碑，旧快照可能把这个会话装回来',
      }
    }
    const scopeId = deps.scopeId ?? deps.deviceScopeId ?? SHELL_DEVICE_SCOPE_ID
    let tombstone: DeletionTombstone
    try {
      const collected = deps.collect === undefined ? [] : await deps.collect(input.sessionId)
      tombstone = objectTombstone({
        objectId: objectRef('session', input.sessionId),
        reason: 'session-delete',
        deletedAt: deps.now(),
        scopeId,
        collected: [...(input.collected ?? []), ...collected],
      })
      // 写出去之前先按**读端**的规则校验一遍：读不回来的墓碑等于没写（W10-04 的 readTombstone）。
      readTombstone(tombstone)
    } catch (error) {
      const mapped = CODE_BY_CONTRACT_ERROR[errorCodeOf(error)] ?? 'shape-invalid'
      return {
        ok: false,
        code: mapped,
        message: `墓碑造不出来（${errorCodeOf(error) || 'unknown'}：${errorMessage(error)}），这次删除没有留痕，旧快照可能把它装回来`,
      }
    }
    try {
      await deps.write([tombstone])
    } catch (error) {
      // 写失败不许吞：用户必须知道「删了但没留痕」，否则下次恢复会拿到一个他以为删掉的会话。
      return {
        ok: false,
        code: 'write-failed',
        message: `墓碑写入失败（${errorMessage(error)}）：这次删除在恢复判定眼里等于没删过`,
      }
    }
    const objects = tombstone.objectId === null ? [] : [tombstone.objectId]
    return { ok: true, written: 1, objects }
  }

  return {
    onSessionDeleted,
    // 清空历史：恒 0 条，且**一次都不碰**写端口（负向对照：注入一个会记账的写端口，写完仍是 0 次）。
    onHistoryCleared: async () => ({ ok: true, written: 0, skipped: HISTORY_CLEAR_POLICY, reason: HISTORY_CLEAR_REASON }),
  }
}
