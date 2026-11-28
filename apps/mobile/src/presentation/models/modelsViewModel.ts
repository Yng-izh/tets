/**
 * 模型来源屏的 ViewModel（W14-03 子项 A + B）：**一个 reducer + 一组选择器**，纯函数、纯数据。
 *
 * 领域真源不在本文件：三行手风琴（`sourceAccordion`）、托管 Key 对齐（`managedKey`）、
 * 协议五档判定与探测策略（`protocolDetect`）都在 `src/features/models` 里，且是纯领域。
 * 本文件只做三件事：
 *
 *   1. **把领域状态装进一份界面状态**：手风琴 + 托管 Key + 协议草稿 + 探测状态 + 一条轻提示；
 *   2. **把「什么时候做什么」翻译成事件**：启动对齐 / 从设置页再对齐并清旧提示 / 进第三方子页探一次；
 *   3. **投影成界面只读视图**：文案只给 i18n key（本文件不出现任何中文句子）。
 *
 * 四条行为口径（与任务书逐条对应）：
 *   · 三行固定顺序：`rows` 直接取 `rowsView()`，顺序由 `SOURCE_ROW_ORDER` 决定，界面不许自己排；
 *   · 内置服务子页**结构上**没有 Key 区：`alignment.showKeySection` 是字面量 `false`，
 *     `subPage.showKeySection` 对 `builtin` 也恒 `false` —— 两处都堵死，渲染层没有可渲染的入口；
 *   · 切源不丢数据：草稿按行存在手风琴状态下，本文件**只**在用户编辑时写草稿（协议搬家是唯一例外，
 *     它把槽位里的值**写回**同一份草稿，所以界面上不会凭空消失）；
 *   · 协议不再让用户二选一：`protocol.showSelector` 是字面量 `false`，判定结果只作为**结论**显示。
 *
 * 纯性：无时钟、无定时器、无随机数、不碰网络与存储（`nowMs` 一律由事件携带），
 * 因此可被 `node:test` 直接加载逐条断言（见 tests/unit/w14-03-models-vm.test.mjs）。
 */
import {
  PROBE_TIMEOUT_MS,
  SOURCE_ROW_ORDER,
  accordionReducer,
  applyProtocolChange,
  commitProbeResult,
  detectProtocolWithReason,
  draftOf,
  editSlot,
  initialAccordionState,
  initialManagedKeyState,
  initialProtocolDraft,
  managedKeyReducer,
  managedKeyView,
  maskKeyTailForDisplay,
  planAlign,
  probePolicy,
  rowsView,
  slotOf,
  sourceMetaOf,
  subPageOf,
  type AccordionState,
  type AlignPlan,
  type AlignTrigger,
  type ManagedKeyState,
  type ManagedKeyView,
  type ModelProtocol,
  type ProbeDecision,
  type ProbeSurface,
  type ProtocolDetectResult,
  type ProtocolDraft,
  type ProtocolTier,
  type SourceDraft,
  type SourceRowId,
  type SubPageView,
} from '../../../../../src/features/models/index.js'

// ───────────────────────────── 状态 ─────────────────────────────

/** 后台探测的四个阶段。`failed` 在界面上**静默**（只留内部诊断），不弹错、不改配置 */
export type ProbeState = {
  readonly phase: 'idle' | 'probing' | 'done' | 'failed'
  /** 上次探测得到的结论；null = 没有结论（失败 / 还没探） */
  readonly protocol: ModelProtocol | null
  /** 失败原因（诊断用，不进界面文案） */
  readonly reason: string | null
}

/** 轻提示：界面按 kind 选一句文案，不自己拼句子 */
export type ModelsHint =
  | { readonly kind: 'aligning' }
  | { readonly kind: 'aligned'; readonly tailText: string | null }
  | { readonly kind: 'retry-needed'; readonly reason: string }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'probing'; readonly timeoutMs: number }
  | { readonly kind: 'protocol-detected'; readonly protocol: ModelProtocol }
  | { readonly kind: 'protocol-changed'; readonly protocol: ModelProtocol }

export type ModelsState = {
  /** 三行手风琴（领域真源：行顺序、草稿、子页可见性都由它决定） */
  readonly accordion: AccordionState
  /** 内置服务托管 Key 的对齐状态（只有一个尾号，没有明文） */
  readonly managedKey: ManagedKeyState
  /** 第三方协议的两套槽位（切协议时搬家） */
  readonly protocol: ProtocolDraft
  /** 本地同步判定结果（零网络零等待，界面显示的就是这一条） */
  readonly detect: ProtocolDetectResult
  readonly probe: ProbeState
  readonly signedIn: boolean
  readonly hint: ModelsHint | null
  /** 最近一次对齐的触发源（诊断 + 用例断言「启动一次、从设置页再一次」） */
  readonly alignTrigger: AlignTrigger | null
  /** 已经探过的地址（原样存，比对时由 `probePolicy` 归一化） */
  readonly probedBaseUrls: readonly string[]
}

export const IDLE_PROBE: ProbeState = { phase: 'idle', protocol: null, reason: null }

export const createModelsState = (overrides: Partial<ModelsState> = {}): ModelsState => ({
  accordion: initialAccordionState(),
  managedKey: initialManagedKeyState(),
  protocol: initialProtocolDraft(),
  detect: detectProtocolWithReason({ baseUrl: '', model: '' }),
  probe: IDLE_PROBE,
  signedIn: false,
  hint: null,
  alignTrigger: null,
  probedBaseUrls: [],
  ...overrides,
})

// ───────────────────────────── 事件 ─────────────────────────────

export type ModelsEvent =
  /** 屏启动：按 `planAlign('startup')` 决定对齐还是跳过（未登录 → signed-out 提示） */
  | {
      readonly type: 'startup'
      readonly signedIn: boolean
      readonly hasLocalKey: boolean
      readonly hasIssuedMarker: boolean
      readonly localKeyTail?: string | null
      readonly nowMs: number
    }
  /** 从设置页进入：**再对齐一次**（`settings-open-after-block`）并清掉旧提示 */
  | {
      readonly type: 'open-from-settings'
      readonly signedIn: boolean
      readonly hasLocalKey: boolean
      readonly hasIssuedMarker: boolean
      readonly localKeyTail?: string | null
      readonly nowMs: number
    }
  /** 点某一行 → 进该行子页（手风琴只有一层） */
  | { readonly type: 'open-row'; readonly row: SourceRowId }
  | { readonly type: 'back' }
  | { readonly type: 'edit-draft'; readonly row: SourceRowId; readonly patch: Partial<SourceDraft> }
  | { readonly type: 'reset-draft'; readonly row: SourceRowId }
  | {
      readonly type: 'retry-align'
      readonly hasLocalKey: boolean
      readonly hasIssuedMarker: boolean
      readonly localKeyTail?: string | null
      readonly nowMs: number
    }
  | { readonly type: 'issue-succeeded'; readonly keyTail: string | null; readonly source: 'issued' | 'existing'; readonly nowMs: number }
  | { readonly type: 'issue-failed'; readonly reason: string; readonly nowMs: number }
  | { readonly type: 'notice'; readonly notice: string }
  | { readonly type: 'probe-started' }
  | { readonly type: 'probe-finished'; readonly protocol: ModelProtocol | null; readonly reason?: string }

// ───────────────────────────── reducer ─────────────────────────────

/** 对齐计划 → 轻提示（`issue` 一律「对齐中」：界面此时不给可点按钮） */
const hintOfAlign = (plan: AlignPlan, managedKey: ManagedKeyState): ModelsHint => {
  if (plan.kind === 'skip') {
    return { kind: 'signed-out' }
  }
  if (plan.kind === 'issue') {
    return { kind: 'aligning' }
  }
  return { kind: 'aligned', tailText: maskKeyTailForDisplay(managedKey.keyTail) }
}

const applyAlign = (
  state: ModelsState,
  plan: AlignPlan,
  trigger: AlignTrigger,
  localKeyTail: string | null,
  nowMs: number,
  signedIn: boolean,
): ModelsState => {
  const managedKey = managedKeyReducer(state.managedKey, { type: 'align', plan, localKeyTail, nowMs })
  return {
    ...state,
    managedKey,
    signedIn,
    // 对齐是「清掉旧提示」的时刻：拦截提示属于上一次现场，重对齐后不该再挂着
    hint: hintOfAlign(plan, managedKey),
    alignTrigger: trigger,
  }
}

const detectOf = (draft: SourceDraft, cached: ModelProtocol | null): ProtocolDetectResult =>
  detectProtocolWithReason({ baseUrl: draft.baseUrl, model: draft.model, cached })

export const reduceModels = (state: ModelsState, event: ModelsEvent): ModelsState => {
  switch (event.type) {
    case 'startup': {
      const plan = planAlign({
        trigger: 'startup',
        signedIn: event.signedIn,
        hasLocalKey: event.hasLocalKey,
        hasIssuedMarker: event.hasIssuedMarker,
        phase: state.managedKey.phase,
      })
      return applyAlign(state, plan, 'startup', event.localKeyTail ?? null, event.nowMs, event.signedIn)
    }

    case 'open-from-settings': {
      const plan = planAlign({
        trigger: 'settings-open-after-block',
        signedIn: event.signedIn,
        hasLocalKey: event.hasLocalKey,
        hasIssuedMarker: event.hasIssuedMarker,
        phase: state.managedKey.phase,
      })
      return applyAlign(state, plan, 'settings-open-after-block', event.localKeyTail ?? null, event.nowMs, event.signedIn)
    }

    case 'open-row':
      return { ...state, accordion: accordionReducer(state.accordion, { type: 'open-row', row: event.row }) }

    case 'back':
      return { ...state, accordion: accordionReducer(state.accordion, { type: 'back' }) }

    case 'edit-draft': {
      const accordion = accordionReducer(state.accordion, {
        type: 'edit-draft',
        row: event.row,
        patch: event.patch,
      })
      // 第三方行同时写进协议槽位：槽位是「切协议时搬家」的那份数据，不写就会搬空
      const protocol =
        event.row === 'thirdparty'
          ? editSlot(state.protocol, { baseUrl: event.patch.baseUrl, model: event.patch.model })
          : state.protocol
      return {
        ...state,
        accordion,
        protocol,
        detect: detectOf(draftOf(accordion, 'thirdparty'), state.probe.protocol),
      }
    }

    case 'reset-draft': {
      const accordion = accordionReducer(state.accordion, { type: 'reset-draft', row: event.row })
      return {
        ...state,
        accordion,
        detect: detectOf(draftOf(accordion, 'thirdparty'), state.probe.protocol),
      }
    }

    case 'retry-align': {
      const plan = planAlign({
        trigger: 'manual-retry',
        signedIn: state.signedIn,
        hasLocalKey: event.hasLocalKey,
        hasIssuedMarker: event.hasIssuedMarker,
        phase: state.managedKey.phase,
      })
      return applyAlign(state, plan, 'manual-retry', event.localKeyTail ?? null, event.nowMs, state.signedIn)
    }

    case 'issue-succeeded': {
      const managedKey = managedKeyReducer(state.managedKey, {
        type: 'issue-succeeded',
        keyTail: event.keyTail,
        source: event.source,
        nowMs: event.nowMs,
      })
      return {
        ...state,
        managedKey,
        hint: { kind: 'aligned', tailText: maskKeyTailForDisplay(managedKey.keyTail) },
      }
    }

    case 'issue-failed': {
      const managedKey = managedKeyReducer(state.managedKey, {
        type: 'issue-failed',
        reason: event.reason,
        nowMs: event.nowMs,
      })
      // 第 1 次失败还在自动重试（retrying）→ 界面仍是「对齐中」，不提前报错
      return {
        ...state,
        managedKey,
        hint: managedKey.phase === 'retrying' ? { kind: 'aligning' } : { kind: 'retry-needed', reason: managedKey.reason },
      }
    }

    case 'notice':
      return {
        ...state,
        managedKey: managedKeyReducer(state.managedKey, { type: 'notice', notice: event.notice }),
      }

    case 'probe-started': {
      const baseUrl = draftOf(state.accordion, 'thirdparty').baseUrl
      return {
        ...state,
        probe: { phase: 'probing', protocol: state.probe.protocol, reason: null },
        probedBaseUrls: baseUrl === '' ? state.probedBaseUrls : [...state.probedBaseUrls, baseUrl],
        hint: { kind: 'probing', timeoutMs: PROBE_TIMEOUT_MS },
      }
    }

    case 'probe-finished': {
      const commit = commitProbeResult({ current: state.protocol.active, probed: event.protocol })
      if (event.protocol === null) {
        // 探测失败：**静默**（不留提示、不写缓存、不动配置）—— 一次网络抖动不该变成一条用户可见的错误
        return {
          ...state,
          probe: { phase: 'failed', protocol: state.probe.protocol, reason: event.reason ?? 'probe-failed' },
          hint: null,
        }
      }
      let protocol = state.protocol
      let accordion = state.accordion
      if (commit.configChanged) {
        // 协议变了：把已填的「服务地址 / 模型」搬进目标槽位，再写回同一份草稿 —— 界面上不许凭空消失
        protocol = applyProtocolChange(state.protocol, commit.protocol)
        const slot = slotOf(protocol)
        accordion = accordionReducer(state.accordion, {
          type: 'edit-draft',
          row: 'thirdparty',
          patch: { baseUrl: slot.baseUrl, model: slot.model },
        })
      }
      return {
        ...state,
        accordion,
        protocol,
        detect: detectOf(draftOf(accordion, 'thirdparty'), commit.cacheWrite),
        probe: { phase: 'done', protocol: commit.protocol, reason: null },
        hint: commit.configChanged
          ? { kind: 'protocol-changed', protocol: commit.protocol }
          : { kind: 'protocol-detected', protocol: commit.protocol },
      }
    }

    default:
      return state
  }
}

// ───────────────────────────── 选择器 ─────────────────────────────

/** 对齐状态 → i18n key（五档一一对应，界面按 key 取文案） */
export type AlignmentStatusKey =
  | 'models.managedKeyIdle'
  | 'models.managedKeyAligning'
  | 'models.managedKeyAligned'
  | 'models.managedKeyRetry'
  | 'models.managedKeySignedOut'

export const alignmentStatusKeyOf = (status: ManagedKeyView['status']): AlignmentStatusKey => {
  switch (status) {
    case 'aligning':
      return 'models.managedKeyAligning'
    case 'ready':
      return 'models.managedKeyAligned'
    case 'needs-retry':
      return 'models.managedKeyRetry'
    case 'signed-out':
      return 'models.managedKeySignedOut'
    default:
      return 'models.managedKeyIdle'
  }
}

export type AlignmentView = {
  readonly status: ManagedKeyView['status']
  readonly statusKey: AlignmentStatusKey
  /** 内置服务 Sub 页**结构上**没有 Key 区：恒 false（不是「渲染了但禁用」） */
  readonly showKeySection: false
  /** Key 由服务下发（= 内置服务行），界面给的是对齐状态而不是输入框 */
  readonly usesManagedKey: boolean
  /** 尾号只在「已对齐」时给：`••••abcd`。其它状态一律 null —— 没对齐就没有可信尾号 */
  readonly tailText: string | null
  readonly canRetry: boolean
  readonly isAligning: boolean
  readonly notice: string | null
  readonly reason: string
}

/** 托管 Key 的界面投影。四态：对齐中（不可操作）/ 已对齐（尾号 + 重新对齐）/ 失败可重试 / 未登录 */
export const alignmentViewOf = (state: ModelsState): AlignmentView => {
  const view = managedKeyView(state.managedKey)
  const sub = subPageOf(state.accordion)
  return {
    status: view.status,
    statusKey: alignmentStatusKeyOf(view.status),
    showKeySection: false,
    usesManagedKey: sub.usesManagedKey,
    tailText: view.status === 'ready' ? view.tailText : null,
    canRetry: view.canRetry,
    isAligning: view.isAligning,
    notice: view.notice,
    reason: state.managedKey.reason,
  }
}

export type ProtocolLabelKey = 'models.protocolDetectedOpenai' | 'models.protocolDetectedAnthropic'

/** 协议结论 → 文案 key。界面上**没有**「请选择协议」这类二选一控件，只显示这一句结论 */
export const protocolLabelKeyOf = (protocol: ModelProtocol): ProtocolLabelKey =>
  protocol === 'anthropic' ? 'models.protocolDetectedAnthropic' : 'models.protocolDetectedOpenai'

export type ProtocolView = {
  /** 取消二选一：界面上不存在协议选择控件（字面量 false，不是「禁用」） */
  readonly showSelector: false
  readonly protocol: ModelProtocol
  readonly labelKey: ProtocolLabelKey
  /** 判定依据的档位（诊断用；界面只显示 labelKey） */
  readonly tier: ProtocolTier
  readonly reason: string
  readonly probe: ProbeState
  /** 探测中给一条轻提示；失败/无事时 null（失败静默） */
  readonly probeHintKey: 'models.protocolProbing' | null
}

export const protocolViewOf = (state: ModelsState): ProtocolView => ({
  showSelector: false,
  protocol: state.detect.protocol,
  labelKey: protocolLabelKeyOf(state.detect.protocol),
  tier: state.detect.tier,
  reason: state.detect.reason,
  probe: state.probe,
  probeHintKey: state.probe.phase === 'probing' ? 'models.protocolProbing' : null,
})

/**
 * 这次进子页要不要后台探一次（≤3s、同址一次）。
 *
 * 只有「停留在第三方子页」才算 `settings-thirdparty-subpage`；其它情形（含发送链路）一律 skip ——
 * 发送链路的 skip 由领域 `probePolicy` 保证，本函数只是把 surface 传对。
 */
export const probeDecisionOf = (state: ModelsState): ProbeDecision => {
  const sub = subPageOf(state.accordion)
  const surface: ProbeSurface = sub.row === 'thirdparty' ? 'settings-thirdparty-subpage' : 'other'
  return probePolicy({
    surface,
    baseUrl: draftOf(state.accordion, 'thirdparty').baseUrl,
    probedBaseUrls: state.probedBaseUrls,
  })
}

/** 三行各自的文案 key（本片段真源）。领域里的 `titleKey` 是旧扁平 key，界面不使用 */
const ROW_LABEL_KEYS: Readonly<Record<SourceRowId, { readonly titleKey: string; readonly subtitleKey: string }>> = {
  builtin: { titleKey: 'models.rowBuiltin', subtitleKey: 'models.rowBuiltinDesc' },
  thirdparty: { titleKey: 'models.rowThirdParty', subtitleKey: 'models.rowThirdPartyDesc' },
  'deepseek-official': { titleKey: 'models.rowOfficial', subtitleKey: 'models.rowOfficialDesc' },
}

/** 某一行的标题 key（子页标题也用它） */
export const rowLabelKeyOf = (row: SourceRowId): string => ROW_LABEL_KEYS[row].titleKey

export type ModelsRowView = {
  readonly id: SourceRowId
  /** 本片段的文案 key（`models.rowXxx`）；领域给的 `titleKey` 是旧扁平 key，界面不用它 */
  readonly titleKey: string
  readonly subtitleKey: string
  readonly isActive: boolean
  readonly isOpen: boolean
  readonly hasDraft: boolean
  /** 是否需要用户自己维护 Key（内置服务为 false —— 那一行子页里没有 Key 区） */
  readonly userManagedKey: boolean
}

/**
 * 三行固定顺序的界面投影。
 *
 * 顺序直接取领域 `rowsView()`（= `SOURCE_ROW_ORDER`），**界面不许自己排** ——
 * 「第一行是内置服务」是行为，不是样式。
 */
export const modelsRowViews = (state: ModelsState): readonly ModelsRowView[] =>
  rowsView(state.accordion).map((row) => ({
    id: row.id,
    titleKey: ROW_LABEL_KEYS[row.id].titleKey,
    subtitleKey: ROW_LABEL_KEYS[row.id].subtitleKey,
    isActive: row.isActive,
    isOpen: row.isOpen,
    hasDraft: row.hasDraft,
    userManagedKey: sourceMetaOf(row.id)?.userManagedKey ?? true,
  }))

export type ModelsScreenView = {
  /** 三行固定顺序（直接来自领域的 `rowsView`，界面不许重排） */
  readonly rows: readonly ModelsRowView[]
  readonly subPage: SubPageView
  /** 子页标题的文案 key（同样用本片段的 key，不用领域的旧扁平 key） */
  readonly subPageTitleKey: string | null
  readonly alignment: AlignmentView
  readonly protocol: ProtocolView
  readonly hint: ModelsHint | null
}

export const modelsScreenView = (state: ModelsState): ModelsScreenView => {
  const subPage = subPageOf(state.accordion)
  return {
    rows: modelsRowViews(state),
    subPage,
    subPageTitleKey: subPage.row === null ? null : rowLabelKeyOf(subPage.row),
    alignment: alignmentViewOf(state),
    protocol: protocolViewOf(state),
    hint: state.hint,
  }
}

/** 三行顺序的断言口径（用例与界面都从这里读，避免两处各写一份数组） */
export const MODELS_ROW_ORDER: readonly SourceRowId[] = SOURCE_ROW_ORDER
