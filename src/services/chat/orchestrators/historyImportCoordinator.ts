/**
 * 历史导入编排器（W8-05）：导入 / 合并 / 替换历史的提交编排。
 *
 * 这段代码原先长在 `store.ts` 里，和消息流、草稿、界面状态混在一起，但它真正关心的只有三件事：
 *   1. **进入前排空**：停掉在飞的流、等单条删除落定、把世代号加一（让并发读写全部作废）；
 *   2. **暂存 → 提交**：解析阶段只写暂存，提交这一步按模式分叉（整包替换 / 合并 / 跳过）；
 *   3. **保护点**：提交必须经过 `protection/guard.ts` 的快照守卫，守卫抛错就不提交、旧数据不动。
 *
 * 拆分只搬位置、不改顺序：错误分类（整包失败 vs 部分成功）、`importSkipped` 上报、
 * 增量模式只清被写入会话的草稿、失败后恢复详情读取，全部保持原样。
 * 保护点本身没有改一行——守卫仍是**必填参数**，漏传直接 `TypeError`（失败关闭，不退化成无保护覆盖）。
 */
import type { MergePlan } from '../history/mergeSessions.js'
import type { ImportMode } from '../history/mergeSessions.js'
import type { ImportSkip } from '../history/toLocal.js'
import { clearAllDrafts, clearDraft } from '../drafts.js'
import type { SessionRepositoryWithFiles } from '../storage/sessionRepository.js'
import type { SessionSummary } from '../types.js'
import type { ChatRuntime } from '../slices/runtime.js'
import type { SessionsSlice } from '../slices/sessionsSlice.js'
import type {
  ChatDiagnostics,
  HistoryImportResult,
  HistoryImportSummary,
  StoreGet,
  StoreSet,
} from '../slices/types.js'

/**
 * 暂存事务的存储端口（`chat/db.ts` 的三入口 + 诊断上报）。
 * 形状直接从 db.ts 取：`DbModuleSatisfiesSessionRepository` 那套编译期钉法的思路一样，
 * 换存储实现时类型会先红，而不是等到导入时才炸。
 */
export type HistoryStoragePorts = Pick<
  typeof import('../db.js'),
  'clearStaging' | 'commitStaging' | 'mergeStaging' | 'reportStorageError'
>

export type HistoryImportCoordinatorPorts = {
  get: StoreGet
  set: StoreSet
  runtime: ChatRuntime
  sessions: SessionsSlice
  repository: () => SessionRepositoryWithFiles
  storage: HistoryStoragePorts
  /** 诊断写入口（注入，见 slices/types.ts 的 ChatDiagnostics） */
  diagnostics: ChatDiagnostics
}

/** 从 write() 的返回值里取 skipped；旧调用方不返回值，按「没有跳过」处理。 */
const readSkipped = (value: unknown): ImportSkip[] => {
  const skipped = (value as HistoryImportResult | undefined)?.skipped
  return Array.isArray(skipped) ? skipped : []
}

/**
 * write() 抛出本错误表示「已写入暂存 staged 条，其余无法导入」（#49）。
 * replaceHistory 据此提交已写入部分并记录 skipped，而不是整包回滚。
 */
export class PartialHistoryImportError extends Error {
  /** 被跳过的条目，按会话 / 消息给出定位信息 */
  skipped: ImportSkip[]
  /** 已成功写入暂存的会话数；<=0 时仍按整包失败处理 */
  staged: number
  constructor(skipped: ImportSkip[], staged: number, cause?: unknown) {
    super(`history import partially failed: ${skipped.length} skipped`)
    this.name = 'PartialHistoryImportError'
    this.skipped = skipped
    this.staged = staged
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

/** 抛出物是否代表「部分成功」：显式类，或任意带 skipped / staged 的、由导入方构造的错误。 */
const skippedOf = (error: unknown): { skipped: ImportSkip[]; staged: number } | null => {
  if (error instanceof PartialHistoryImportError) {
    return { skipped: error.skipped, staged: error.staged }
  }
  const value = error as { skipped?: unknown; staged?: unknown } | null
  if (!Array.isArray(value?.skipped)) {
    return null
  }
  return {
    skipped: value.skipped as ImportSkip[],
    staged: typeof value.staged === 'number' ? value.staged : value.skipped.length,
  }
}

export const createHistoryImportCoordinator = (ports: HistoryImportCoordinatorPorts) => {
  const { get, set, runtime, sessions, repository, storage, diagnostics } = ports
  const { record } = diagnostics

  /**
   * 历史导入（#390）：与 `replaceHistory` 同一条解析 / 暂存路径，只在**提交**这一步按模式分叉——
   *   - `overwrite`（现有行为）：清空本地会话与附件后整包替换；
   *   - `merge` / `skip`：本地会话一条都不删，只把暂存里的会话合并进来
   *     （同 id 冲突按更新时间取舍 / 一律跳过，口径见 `history/mergeSessions.ts`）。
   */
  const importHistoryInto = async (
    // 允许返回 skipped 清单；返回 void / 数字的旧调用方照旧可用（返回类型统一按 unknown 收）
    write: () => Promise<unknown>,
    mode: ImportMode = 'overwrite',
    // 覆盖提交前的快照守卫（DP-2；merge/skip 由 D4 的预判守卫传入）：守卫抛错则不提交，走既有失败路径清暂存、旧数据不动。
    guardOverwrite: <T>(run: () => Promise<T>) => Promise<T>
  ): Promise<HistoryImportSummary> => {
    // D6：guard 必填——JS 调用方漏传时拒绝执行，不退化成无保护覆盖（在占锁之前检查）。
    if (typeof guardOverwrite !== 'function') {
      throw new TypeError('importHistoryInto requires a snapshot guard (guardOverwrite)')
    }
    if (get().importingHistory) {
      throw new Error('History replacement is already in progress')
    }
    set({ importingHistory: true })
    try {
      for (const controller of Object.values(get().streaming)) {
        controller.abort()
      }
      // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
      await Promise.all(runtime.deletionTasks)
      runtime.bumpEpoch()
      runtime.setInitTask(undefined)
      runtime.sessionLoads.clear()
      await runtime.waitForIdle()
      await storage.clearStaging()
      type Committed = { summaries: SessionSummary[]; plan: MergePlan | null }
      /** 提交暂存：整包覆盖是「清空 + 整体搬入」，增量模式是「按冲突口径合并」。 */
      const commit = async (): Promise<Committed> => {
        if (mode === 'overwrite') {
          return { summaries: await guardOverwrite(storage.commitStaging), plan: null }
        }
        const plan = await guardOverwrite(() => storage.mergeStaging(mode))
        // 合并后本地会话是「原有的 + 新增的」，与包内会话数无关，必须重新读一遍列表。
        return { summaries: await repository().loadSessionSummaries(), plan }
      }
      let committed: Committed
      let skipped: ImportSkip[] = []
      try {
        skipped = readSkipped(await write())
        committed = await commit()
      } catch (error) {
        // 部分成功：调用方已确认有会话写进暂存（staged > 0）并带上了 skipped，
        // 此时按「能导入的先导入」提交已写入部分，不整包回滚。
        const partial = skippedOf(error)
        if (partial === null || partial.staged <= 0) {
          await storage
            .clearStaging()
            .catch(storage.reportStorageError('clear unfinished history replacement'))
          throw error
        }
        skipped = partial.skipped
        record('import_done', 'warn', 'history import committed partially', {
          imported: partial.staged,
          skipped: partial.skipped.length,
        })
        try {
          committed = await commit()
        } catch (commitError) {
          await storage
            .clearStaging()
            .catch(storage.reportStorageError('clear unfinished history replacement'))
          throw commitError
        }
      }
      const { summaries, plan } = committed
      const summary: HistoryImportSummary = {
        mode,
        count: plan === null ? summaries.length : plan.added + plan.overwritten,
        added: plan === null ? summaries.length : plan.added,
        overwritten: plan?.overwritten ?? 0,
        skipped: plan?.skipped ?? 0,
        skippedTitles: plan?.skippedTitles ?? [],
      }
      runtime.sessionAccess.clear()
      runtime.unsavedSessions.clear()
      runtime.pendingFiles.clear()
      if (mode === 'overwrite') {
        clearAllDrafts()
        set({
          ready: true,
          initError: false,
          sessions: runtime.sortSessions(summaries),
          sessionCache: {},
          sessionLoadErrors: {},
          sessionSaveErrors: {},
          importSkipped: skipped,
          importSummary: summary,
          activeId: null,
        })
      } else {
        // 增量模式只丢弃「本次被写入」那些会话的草稿：其余本地会话连草稿都不该被动到。
        for (const id of plan?.written ?? []) {
          clearDraft(id)
        }
        const activeId = get().activeId
        set({
          ready: true,
          initError: false,
          sessions: runtime.sortSessions(summaries),
          sessionCache: {},
          sessionLoadErrors: {},
          sessionSaveErrors: {},
          importSkipped: skipped,
          importSummary: summary,
          // 当前打开的会话本地还在就继续停在它上面，别把用户从正在看的那条会话上踢走。
          activeId:
            activeId !== null && summaries.some((item) => item.id === activeId) ? activeId : null,
        })
      }
      return summary
    } finally {
      set({ importingHistory: false })
      runtime.retrySaveSessions()
      const { activeId, ready } = get()
      // 替换失败时恢复被取消的详情读取，原有记录继续可用。
      if (activeId !== null) {
        void sessions.ensureSessionLoaded(activeId)
      } else if (!ready) {
        void sessions.initChat()
      }
    }
  }

  /**
   * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
   * 期间停止生成并禁止修改会话。
   *
   * 事务语义（#49）：仍按「整包一次原子替换」提交（db 的暂存→提交是单事务交换，按条提交需要 db 层的
   * 逐条事务与摘要记账，不在本条 lane 的所有权内），但**不再整包回滚**——write() 正常返回并带上
   * skipped，或抛出「已暂存部分」的部分成功错误时，已写入的会话照常提交，失败条目记进
   * state.importSkipped 上报；只有整包不可用（一条都没写成）才清暂存并抛错。
   *
   * 返回写入的会话数（= 提交后本地会话总数），供旧调用方沿用。
   */
  const replaceHistory = async (
    write: () => Promise<unknown>,
    guardOverwrite: <T>(run: () => Promise<T>) => Promise<T>
  ): Promise<number> => (await importHistoryInto(write, 'overwrite', guardOverwrite)).count

  return { importHistoryInto, replaceHistory }
}

export type HistoryImportCoordinator = ReturnType<typeof createHistoryImportCoordinator>
