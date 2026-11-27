/**
 * 本机快照恢复入口的**编排**（W6-B / T2）。
 *
 * 这里不放 React、不放 IndexedDB、不放密码学：端口由调用方注入（生产装配见
 * `services/chat/backup.ts` 的 `openRestoreRuntime`，单测用假替身）。这么切的原因是可验收：
 * 「列出 → 预览 → 二次确认 → 恢复 → 结果」每一步的**失败关闭**语义都能在裸 Node 里断言，
 * 不必伪造点击。
 *
 * 三条不变式（对应 10 §5.9 DS05/DS10——没有证据就不许画「可恢复」的饼）：
 *   1. 列表读不到 ≠ 没有快照：`loaded=false` 时界面不得显示「暂无快照」。
 *   2. 预览没成功就没有「可恢复」：`preview === null` 时 `requestRestore()` 不进入确认台。
 *   3. 执行失败要说清现场状态：`failure.dataState` 只在这几种情况下是 `unchanged`
 *      （preview / guard / stage / verify-staged / commit 各阶段失败，以及纯粹的只读操作失败）；
 *      `post-commit` 记为 `changed`，**无法证明**的（端口抛错）记为 `unknown` —— 绝不写成「未改动」。
 *
 * 失败文案的契约（W7-5 收口）：`RestoreFailure` 直接给出翻译 key（`textKey` + `params`），
 * 与 `services/chat/history/errors.ts` 的 `BackupError(key, params)` 同一口径 —— 谁能判定失败原因，
 * 谁就交出 key；UI 侧只做 `t(textKey, params)`，不再自己拼句子（也就不会把自由文本塞进只认 key 的
 * `Status`）。`detail` 因此只作为占位符 `{detail}` 的参数携带端口原始错误原文，它本身不是用户文案。
 */
import type { TranslationKey, TranslationParams } from '../../i18n/index.js'
import type {
  RestoreOutcome,
  RestorePort,
  RestorePreviewRow,
  SnapshotRow,
} from '../../services/chat/backup.js'

/** 哪一步失败：列举 / 预览 / 执行 / 标记保护点。 */
export type RestoreFailureStep = 'list' | 'preview' | 'restore' | 'protect'

/**
 * 现场数据状态：`unchanged` = 有保证未改动；`changed` = 可能已提交（post-commit 阶段无法回滚）；
 * `unknown` = 实现抛错，无法确认（不许说成未改动）。
 */
export type RestoreDataState = 'unchanged' | 'changed' | 'unknown'

export type RestoreFailure = {
  step: RestoreFailureStep
  /** 恢复流程停在哪个阶段（restoreSnapshot 的 RestoreError.phase）；非恢复步骤为 null。 */
  phase: string | null
  code: string
  /** 端口原始错误原文。只作 `{detail}` 占位符参数，**不是**给用户看的最终文案。 */
  detail: string
  dataState: RestoreDataState
  /** 已落盘的回滚点（post-commit 之后也保留，用户可据此再恢复一次）。 */
  rollbackPointIds: readonly string[]
  /** 失败文案的翻译 key（`keyof typeof zh`，写错由 tsc 挡住）。UI 侧只 `t(textKey, params)`。 */
  textKey: TranslationKey
  /** `textKey` 的占位符参数：`detail` / `rollbackPoints` / `rollback`。`phase` 后缀由 UI 排版。 */
  params: TranslationParams
}

/** 阶段：`confirming` 就是「已经看过预览、等用户二次确认」的那一格。 */
export type RestoreEntryStage = 'idle' | 'listing' | 'previewing' | 'confirming' | 'restoring'

export type RestoreRestored = { sessions: number; files: number; missingFiles: number }

export type RestoreEntryState = {
  stage: RestoreEntryStage
  /** 成功读到过列表才会有 true。false + failure 时界面只能显示错误，不能显示「暂无快照」。 */
  loaded: boolean
  rows: readonly SnapshotRow[]
  selectedId: string | null
  preview: RestorePreviewRow | null
  result: { rollbackPointIds: readonly string[]; restored: RestoreRestored } | null
  failure: RestoreFailure | null
  /** 最近一次成功的保护点标记（界面用来回一句「已标记为保护点」）。 */
  lastProtect: { snapshotId: string; protected: boolean } | null
}

export type RestoreEntry = {
  getState(): RestoreEntryState
  subscribe(listener: () => void): () => void
  /** 读快照列表（只读）。失败保留上一次的列表，只挂错误。 */
  refresh(options?: { keepSelection?: boolean }): Promise<void>
  /** 选中一代；校验不通过 / 不存在的一代不会进入选中态（也就谈不上可恢复）。 */
  select(snapshotId: string): void
  /** 预览选中的那一代（只读）。失败后 preview 一定为 null。 */
  preview(): Promise<void>
  /** 进入二次确认台；没有成功预览时调用无效。 */
  requestRestore(): void
  /** 退出确认台（不改变任何数据）。 */
  cancel(): void
  /** 用户二次确认后执行恢复。 */
  confirm(): Promise<void>
  /** 标记 / 取消保护点（不改变数据对象）。 */
  toggleProtected(snapshotId: string): Promise<void>
}

/** 除 post-commit 之外，restoreSnapshot 保证正式数据原样未动（见 protection/restoreSnapshot.ts 头部）。 */
const UNTOUCHED_PHASES: ReadonlySet<string> = new Set([
  'preview',
  'guard',
  'stage',
  'verify-staged',
  'commit',
])

/** 阶段的语义 → 给用户看的「现场有没有变」。 */
export const dataStateOfRestorePhase = (phase: string): RestoreDataState => {
  if (phase === 'post-commit') {
    return 'changed'
  }
  return UNTOUCHED_PHASES.has(phase) ? 'unchanged' : 'unknown'
}

/** 回滚点列表在文案里的写法：`rollbackPoints` 是占位符值，分隔符不进任何一句话。 */
const rollbackPointsText = (ids: readonly string[]): string => ids.join(', ')

/**
 * 执行失败（端口返回 `!ok`）：按与 `dataStateOfRestorePhase` **同一份判定**选文案 key，
 * 不另写一套「哪些阶段算没改动」的规则（两套判定迟早会分叉）。
 */
const restoreFailureOf = (
  phase: string,
  outcome: { code: string; detail: string; rollbackPointIds: readonly string[] }
): RestoreFailure => {
  const dataState = dataStateOfRestorePhase(phase)
  return {
    step: 'restore',
    phase,
    code: outcome.code,
    detail: outcome.detail,
    dataState,
    rollbackPointIds: outcome.rollbackPointIds,
    textKey:
      dataState === 'unchanged'
        ? 'snapshotRestoreFailureRestoreUnchanged'
        : dataState === 'changed'
          ? 'snapshotRestoreFailureRestoreChanged'
          : 'snapshotRestoreFailureRestoreUnknown',
    params: { detail: outcome.detail, rollbackPoints: rollbackPointsText(outcome.rollbackPointIds) },
  }
}

const BUSY_STAGES: ReadonlySet<RestoreEntryStage> = new Set(['listing', 'previewing', 'restoring'])

const detailOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 400)

/**
 * 只读操作的失败文案 key：列举 / 预览 / 标记各自一格。
 * 写成字面量是为了让 i18n 门禁（R4）能静态看到引用，也让 `TranslationKey` 在编译期校验。
 */
const READ_FAILURE_KEYS = {
  list: 'snapshotRestoreFailureList',
  preview: 'snapshotRestoreFailurePreview',
  protect: 'snapshotRestoreFailureProtect',
} as const satisfies Record<'list' | 'preview' | 'protect', TranslationKey>

/** 只读操作（列举 / 预览 / 标记）失败：数据对象一个字节都没动，所以是 unchanged。 */
const readFailure = (step: keyof typeof READ_FAILURE_KEYS, error: unknown): RestoreFailure => {
  const detail = detailOf(error)
  return {
    step,
    phase: null,
    code: error instanceof Error ? error.name : 'unknown',
    detail,
    dataState: 'unchanged',
    rollbackPointIds: [],
    textKey: READ_FAILURE_KEYS[step],
    params: { detail },
  }
}

const initialState = (): RestoreEntryState => ({
  stage: 'idle',
  loaded: false,
  rows: [],
  selectedId: null,
  preview: null,
  result: null,
  failure: null,
  lastProtect: null,
})

export const createRestoreEntry = (ports: RestorePort): RestoreEntry => {
  let state = initialState()
  const listeners = new Set<() => void>()

  const set = (patch: Partial<RestoreEntryState>): void => {
    state = { ...state, ...patch }
    for (const listener of listeners) {
      listener()
    }
  }

  const refresh = async (options: { keepSelection?: boolean } = {}): Promise<void> => {
    if (BUSY_STAGES.has(state.stage)) {
      return
    }
    set({ stage: 'listing', failure: null })
    let rows: SnapshotRow[]
    try {
      rows = await ports.list()
    } catch (error) {
      // 读不到不是「没有快照」：rows 保持原样，只把错误摆出来。
      set({ stage: 'idle', failure: readFailure('list', error) })
      return
    }
    const keep = options.keepSelection === true ? state.selectedId : null
    set({
      stage: 'idle',
      loaded: true,
      rows,
      selectedId: rows.some((row) => row.snapshotId === keep) ? keep : null,
      preview: null,
      failure: null,
    })
  }

  const select = (snapshotId: string): void => {
    if (BUSY_STAGES.has(state.stage)) {
      return
    }
    const row = state.rows.find((item) => item.snapshotId === snapshotId)
    if (!row) {
      set({
        selectedId: null,
        preview: null,
        failure: {
          step: 'preview',
          phase: null,
          code: 'snapshot-not-found',
          detail: snapshotId,
          dataState: 'unchanged',
          rollbackPointIds: [],
          textKey: 'snapshotRestoreFailurePreviewMissing',
          params: { detail: snapshotId },
        },
      })
      return
    }
    if (!row.valid) {
      // 校验没过的一代连预览都不给：先把原因摆出来，而不是让用户点进一个「能恢复」的假象。
      const reasons = row.invalidReasons.join('; ') || 'verify-failed'
      set({
        selectedId: null,
        preview: null,
        failure: {
          step: 'preview',
          phase: null,
          code: 'snapshot-invalid',
          detail: reasons,
          dataState: 'unchanged',
          rollbackPointIds: [],
          textKey: 'snapshotRestoreFailurePreviewInvalid',
          params: { detail: reasons },
        },
      })
      return
    }
    set({ selectedId: snapshotId, preview: null, result: null, failure: null, stage: 'idle' })
  }

  const preview = async (): Promise<void> => {
    const id = state.selectedId
    if (id === null || BUSY_STAGES.has(state.stage)) {
      return
    }
    set({ stage: 'previewing', failure: null })
    try {
      const next = await ports.preview(id)
      set({ stage: 'idle', preview: next })
    } catch (error) {
      set({ stage: 'idle', preview: null, failure: readFailure('preview', error) })
    }
  }

  const requestRestore = (): void => {
    if (state.preview === null || state.selectedId === null || BUSY_STAGES.has(state.stage)) {
      return
    }
    set({ stage: 'confirming', failure: null })
  }

  const cancel = (): void => {
    if (BUSY_STAGES.has(state.stage)) {
      return
    }
    set({ stage: 'idle' })
  }

  const confirm = async (): Promise<void> => {
    const current = state.preview
    if (state.stage !== 'confirming' || current === null) {
      return
    }
    set({ stage: 'restoring', failure: null })
    let outcome: RestoreOutcome
    try {
      outcome = await ports.restore(current.snapshotId)
    } catch (error) {
      // 端口自己抛错（不是返回 !ok）：没有任何证据说明现场没变，按 unknown 报。
      const detail = detailOf(error)
      set({
        stage: 'idle',
        preview: null,
        failure: {
          step: 'restore',
          phase: null,
          code: 'restore-threw',
          detail,
          dataState: 'unknown',
          rollbackPointIds: [],
          textKey: 'snapshotRestoreFailureRestoreUnknown',
          params: { detail },
        },
      })
      return
    }
    if (!outcome.ok) {
      // 预览作废：失败后必须重新预览一次才能再点恢复（不做「再点一次就好」的暗示）。
      set({
        stage: 'idle',
        preview: null,
        result: null,
        failure: restoreFailureOf(outcome.phase, {
          code: outcome.code,
          detail: outcome.detail,
          rollbackPointIds: outcome.rollbackPointIds,
        }),
      })
      return
    }
    set({
      stage: 'idle',
      preview: null,
      failure: null,
      selectedId: null,
      result: { rollbackPointIds: outcome.rollbackPointIds, restored: outcome.restored },
    })
    // 恢复后代数与保护点都变了：重读一次列表。失败只挂「读列表」错误，结果不受影响。
    await refresh()
  }

  const toggleProtected = async (snapshotId: string): Promise<void> => {
    if (BUSY_STAGES.has(state.stage)) {
      return
    }
    const row = state.rows.find((item) => item.snapshotId === snapshotId)
    if (!row) {
      return
    }
    const next = !row.protected
    set({ failure: null, lastProtect: null })
    try {
      await ports.setProtected(snapshotId, next)
    } catch (error) {
      set({ failure: readFailure('protect', error) })
      return
    }
    // 标记只改代记录上的一个布尔值，按已知结果就地更新，不重读整个列表（也不打断用户的选择）。
    set({
      rows: state.rows.map((item) =>
        item.snapshotId === snapshotId ? { ...item, protected: next } : item
      ),
      lastProtect: { snapshotId, protected: next },
    })
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    select,
    preview,
    requestRestore,
    cancel,
    confirm,
    toggleProtected,
  }
}
