/**
 * W11-07 —— 移动端设置屏的展示层控制器（可单测的核心 + 一层极薄 hook）。
 *
 * 六个区块，每个区块**要么接好端口、要么整块禁用并显示「未接线」**：
 *
 *   models    模型与 API Key（F04）：列来源 / 存 Key（只进安全槽，真值不回传）/ 探活三态 / 选当前
 *   accounts  账号认领（F05）：第三方身份 `bind`，认领只动身份、不动 token 槽
 *   redeem    卡密兑换（F06）：**同一卡密的重复提交必须用同一个幂等键**，否则服务端二次扣减
 *   ledger    钱包额度与流水（F06）：额度只显示服务端投影，缓存值 `authoritative:false`
 *   orders    订单流水（F07）：本地台账里的订单快照；服务端权威在 ledger 的 usage
 *   updates   检查更新（F14 + AppUpdatePort）：**验签失败 ⇒ 「更新已停用」，不是「可更新」**
 *   feedback  意见反馈与脱敏诊断导出（F12）：预览 → 导出 / 提交，没有预览不许提交
 *
 * 三条「失败关闭」在这里是结构性的：
 *   1. 端口缺 → 区块 `wired:false` + 「未接线：缺少 X」，动作返回 `{ok:false,code:'unwired'}`；
 *   2. 没有幂等键来源（`ids` 端口）就不许兑换 —— 绝不替调用方编一个随机 / 时间戳键；
 *   3. 更新检查里把「验签失败」映射成 `disabled`（文案 `更新已停用`），绝不落到 `available`。
 */
import { useSyncExternalStore } from 'react'

import type { AccountsService, BindInput } from '../../features/accounts/index.js'
import {
  createFeedbackDraft,
  exportFeedbackBundle,
  previewFeedback,
  submitFeedback,
} from '../../features/feedback/index.js'
import type { FeedbackDraft, FeedbackDraftInput, FeedbackPreview } from '../../features/feedback/index.js'
import { currentSelection, listSources, probe, select } from '../../features/models/index.js'
import type { ModelsDeps, ModelSelection, SourceId, SourceSummary } from '../../features/models/index.js'
import type { OrderSnapshot, PurchasesService } from '../../features/purchases/index.js'
import type {
  BalanceProjection,
  UsageRecord,
  WalletService,
} from '../../features/wallet/index.js'
import type {
  AppUpdatePort,
  UpdateChannelName,
} from '../../infrastructure/platform/appUpdatePort.js'

import {
  blockAvailability,
  describeError,
  errorKind,
  screenOk,
  screenRefuse,
  SIGNATURE_FAILURE_KINDS,
  unwiredDetail,
  UPDATE_DISABLED_LABEL,
  type ScreenOutcome,
} from './ports.js'

/** 设置屏的七个区块。 */
export const SETTINGS_BLOCK_IDS = [
  'models',
  'accounts',
  'redeem',
  'ledger',
  'orders',
  'updates',
  'feedback',
] as const
export type SettingsBlockId = (typeof SETTINGS_BLOCK_IDS)[number]

const BLOCK_LABELS: Readonly<Record<SettingsBlockId, string>> = {
  models: '模型与 API Key',
  accounts: '账号认领',
  redeem: '卡密兑换',
  ledger: '钱包额度与流水',
  orders: '订单流水',
  updates: '检查更新',
  feedback: '意见反馈',
}

const BLOCK_REQUIREMENTS: Readonly<Record<SettingsBlockId, readonly string[]>> = {
  models: ['models'],
  accounts: ['accounts'],
  // 兑换必须有幂等键来源：缺它就把「重试」与「第二次兑换」混成一件事，服务端会二次扣减。
  redeem: ['wallet', 'ids'],
  ledger: ['wallet'],
  orders: ['purchases'],
  updates: ['appUpdate'],
  feedback: ['feedbackPreview', 'feedbackSubmit'],
}

export type SettingsScreenPorts = {
  /** F04 的端口组（catalog / credentials / transport / selection）。 */
  readonly models?: ModelsDeps
  readonly accounts?: AccountsService
  readonly wallet?: WalletService
  readonly purchases?: PurchasesService
  /** 应用内更新端口（组合根 `adapters.appUpdate`）。 */
  readonly appUpdate?: AppUpdatePort
  /** 幂等键来源：兑换**必须**由它给键，本层不生成随机 / 时间戳键。 */
  readonly ids?: { next(): string }
  /** 反馈预览的端口组（脱敏端口 + 诊断采集端口 + 时钟）。 */
  readonly feedbackPreview?: Parameters<typeof previewFeedback>[1]
  /** 反馈提交的端口组（上传端口 + 时钟）。 */
  readonly feedbackSubmit?: Omit<Parameters<typeof submitFeedback>[1], 'preview'>
}

export type SettingsBlockView = {
  readonly id: SettingsBlockId
  readonly label: string
  readonly wired: boolean
  readonly missing: readonly string[]
  readonly note: string
}

/** 探活的 pending / ok / fail 三态（`pending` 是状态机里真实存在的一态，不是「还没开始」）。 */
export type ProbeView =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending'; readonly sourceId: string }
  | { readonly kind: 'ok'; readonly sourceId: string; readonly model: string; readonly latencyMs: number }
  | { readonly kind: 'fail'; readonly sourceId: string; readonly model: string; readonly reason: string }

export type OpView = {
  readonly kind: 'idle' | 'pending' | 'ok' | 'fail'
  readonly detail: string | null
}

export type RedeemView =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending'; readonly cardNo: string; readonly requestId: string }
  | {
      readonly kind: 'ok'
      readonly cardNo: string
      readonly requestId: string
      readonly points: number
      /** 服务端 202：**不是失败，也不是已到账**。 */
      readonly pending: boolean
    }
  | { readonly kind: 'fail'; readonly cardNo: string; readonly detail: string }

/** 更新检查的七态。`disabled` 就是「更新已停用」——验签不过或被策略挡住时只许落在这里。 */
export type UpdateView =
  | { readonly kind: 'unwired'; readonly note: string }
  | { readonly kind: 'idle' }
  | { readonly kind: 'checking' }
  | { readonly kind: 'up-to-date'; readonly version: string }
  | {
      readonly kind: 'available'
      readonly version: string
      readonly versionCode: number
      readonly channel: string
    }
  | { readonly kind: 'notice-only'; readonly noticeUrl: string; readonly reason: string }
  | { readonly kind: 'disabled'; readonly label: string; readonly detail: string }
  | { readonly kind: 'failed'; readonly detail: string }

export type FeedbackView = {
  readonly status: 'idle' | 'previewing' | 'previewed' | 'sending' | 'sent' | 'failed'
  readonly draft: FeedbackDraft | null
  readonly preview: FeedbackPreview | null
  /** 导出给用户的脱敏诊断文本（`exportFeedbackBundle` 的产出）。 */
  readonly bundle: string | null
  readonly detail: string | null
}

export type SettingsScreenState = {
  readonly blocks: Readonly<Record<SettingsBlockId, SettingsBlockView>>
  readonly sources: readonly SourceSummary[]
  readonly selection: ModelSelection | null
  readonly probe: ProbeView
  readonly saveKey: OpView
  readonly selectModel: OpView
  readonly account: { readonly phase: string; readonly displayName: string | null; readonly epoch: number } | null
  readonly claim: OpView
  readonly redeem: RedeemView
  readonly balance: BalanceProjection | null
  readonly usage: readonly UsageRecord[]
  readonly usageCursor: string | null
  readonly ledgerError: string | null
  readonly orders: readonly OrderSnapshot[]
  readonly ordersError: string | null
  readonly update: UpdateView
  readonly feedback: FeedbackView
  readonly refusal: { readonly code: string; readonly detail: string } | null
}

export type SettingsScreen = {
  getState(): SettingsScreenState
  subscribe(listener: () => void): () => void
  load(): Promise<ScreenOutcome<{ readonly loaded: readonly SettingsBlockId[] }>>
  saveKey(sourceId: SourceId, secret: string): Promise<ScreenOutcome<{ readonly sourceId: string }>>
  probeSource(sourceId: SourceId, model?: string): Promise<ScreenOutcome<{ readonly latencyMs: number }>>
  chooseModel(sourceId: SourceId, model?: string): Promise<ScreenOutcome<ModelSelection>>
  claimAccount(input: BindInput): Promise<ScreenOutcome<{ readonly epoch: number }>>
  redeemCard(cardNo: string): Promise<ScreenOutcome<{ readonly requestId: string; readonly points: number; readonly pending: boolean }>>
  reloadLedger(): Promise<ScreenOutcome<{ readonly points: number | null }>>
  reloadOrders(): Promise<ScreenOutcome<readonly OrderSnapshot[]>>
  checkUpdate(channel: UpdateChannelName): Promise<ScreenOutcome<UpdateView>>
  previewFeedbackDraft(input: FeedbackDraftInput): Promise<ScreenOutcome<FeedbackPreview>>
  exportFeedback(): ScreenOutcome<{ readonly bundle: string }>
  sendFeedback(): Promise<ScreenOutcome<{ readonly id: string }>>
}

const blocksOf = (ports: SettingsScreenPorts): Readonly<Record<SettingsBlockId, SettingsBlockView>> => {
  const view = {} as Record<SettingsBlockId, SettingsBlockView>
  for (const id of SETTINGS_BLOCK_IDS) {
    const required: Record<string, unknown> = {}
    for (const key of BLOCK_REQUIREMENTS[id]) {
      required[key] = (ports as Record<string, unknown>)[key]
    }
    const availability = blockAvailability(required)
    view[id] = {
      id,
      label: BLOCK_LABELS[id],
      wired: availability.wired,
      missing: availability.missing,
      note: unwiredDetail(availability.missing),
    }
  }
  return view
}

const IDLE_OP: OpView = { kind: 'idle', detail: null }
const EMPTY_FEEDBACK: FeedbackView = {
  status: 'idle',
  draft: null,
  preview: null,
  bundle: null,
  detail: null,
}

/**
 * 验签失败判定 → 状态。这是本文件里唯一一处「错误 → 界面状态」的映射，
 * 单测直接对着它断言：`signature-invalid` / `signature-required` 必须得到 `disabled`。
 */
export const classifyUpdateFailure = (
  error: unknown,
  installed: { readonly version: string } | null,
  channel: string
): UpdateView => {
  const kind = errorKind(error)
  const detail = describeError(error)
  if (kind !== null && SIGNATURE_FAILURE_KINDS.includes(kind)) {
    // 验签不过 = 这个包不是我们签的（或缺验签实现）。此时说「可更新」就是让用户去装来路不明的包。
    return { kind: 'disabled', label: UPDATE_DISABLED_LABEL, detail: `${kind}: ${detail}` }
  }
  return {
    kind: 'failed',
    detail: `${channel}${installed === null ? '' : ` @ ${installed.version}`}: ${detail}`,
  }
}

export const createSettingsScreen = (ports: SettingsScreenPorts): SettingsScreen => {
  const blocks = blocksOf(ports)
  const listeners = new Set<() => void>()

  /**
   * 卡密 → 幂等键。**这条 Map 就是「重复提交只扣一次」的机械保证**：
   * 同一张卡密无论提交多少次，拿到的 requestId 都一样，服务端据此回放同一次入账。
   * 成功后也不清 —— 清掉就等于把下一次重试变成「第二次兑换」。
   */
  const requestIds = new Map<string, string>()

  let state: SettingsScreenState = {
    blocks,
    sources: [],
    selection: null,
    probe: { kind: 'idle' },
    saveKey: IDLE_OP,
    selectModel: IDLE_OP,
    account: null,
    claim: IDLE_OP,
    redeem: { kind: 'idle' },
    balance: null,
    usage: [],
    usageCursor: null,
    ledgerError: null,
    orders: [],
    ordersError: null,
    update: blocks.updates.wired ? { kind: 'idle' } : { kind: 'unwired', note: blocks.updates.note },
    feedback: EMPTY_FEEDBACK,
    refusal: null,
  }

  const emit = (next: SettingsScreenState): void => {
    state = next
    for (const listener of listeners) {
      listener()
    }
  }

  const refuse = <T>(code: 'unwired' | 'failed' | 'rejected', detail: string): ScreenOutcome<T> => {
    emit({ ...state, refusal: { code, detail } })
    return screenRefuse<T>(code, detail)
  }

  const requireBlock = (id: SettingsBlockId): { readonly ok: true } | { readonly ok: false; readonly detail: string } => {
    const block = blocks[id]
    return block.wired ? { ok: true } : { ok: false, detail: block.note }
  }

  const load = async (): Promise<ScreenOutcome<{ readonly loaded: readonly SettingsBlockId[] }>> => {
    const loaded: SettingsBlockId[] = []
    const missing: string[] = []
    let failure: string | null = null

    if (requireBlock('models').ok) {
      const models = ports.models as ModelsDeps
      try {
        const [sources, selection] = await Promise.all([listSources(models), currentSelection(models)])
        emit({ ...state, sources, selection })
        loaded.push('models')
      } catch (error) {
        failure = `读取模型来源失败：${describeError(error)}`
      }
    } else {
      missing.push('models')
    }

    if (requireBlock('accounts').ok) {
      const snapshot = (ports.accounts as AccountsService).getSnapshot()
      emit({
        ...state,
        account: {
          phase: snapshot.phase,
          displayName: snapshot.identity === null ? null : snapshot.identity.displayName,
          epoch: snapshot.epoch,
        },
      })
      loaded.push('accounts')
    } else {
      missing.push('accounts')
    }

    if (requireBlock('ledger').ok) {
      const wallet = ports.wallet as WalletService
      const balance = await wallet.getBalance()
      if (balance.ok) {
        emit({ ...state, balance: balance.value, ledgerError: null })
        const usage = await wallet.getUsage()
        if (usage.ok) {
          emit({ ...state, usage: usage.value.records, usageCursor: usage.value.nextCursor })
        } else {
          emit({ ...state, ledgerError: usage.error.message })
        }
        loaded.push('ledger')
      } else {
        // 额度读不到就如实显示失败，不拿 0 顶上。
        emit({ ...state, ledgerError: balance.error.message })
        failure = balance.error.message
      }
    } else {
      missing.push('ledger')
    }

    if (requireBlock('orders').ok) {
      emit({ ...state, orders: (ports.purchases as PurchasesService).orders(), ordersError: null })
      loaded.push('orders')
    } else {
      missing.push('orders')
    }

    if (requireBlock('updates').ok) {
      loaded.push('updates')
    } else {
      missing.push('updates')
    }

    if (requireBlock('feedback').ok) {
      loaded.push('feedback')
    } else {
      missing.push('feedback')
    }

    if (failure !== null) {
      return refuse('failed', failure)
    }
    if (loaded.length === 0) {
      return refuse('unwired', unwiredDetail(missing))
    }
    return screenOk({ loaded })
  }

  const saveKey = async (sourceId: SourceId, secret: string): Promise<ScreenOutcome<{ readonly sourceId: string }>> => {
    const gate = requireBlock('models')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const trimmed = secret.trim()
    if (trimmed === '') {
      return refuse('rejected', 'Key 为空：清空请用「删除 Key」，不要提交空串')
    }
    const models = ports.models as ModelsDeps
    emit({ ...state, saveKey: { kind: 'pending', detail: sourceId } })
    try {
      await models.credentials.write(sourceId, trimmed)
    } catch (error) {
      const detail = describeError(error)
      emit({ ...state, saveKey: { kind: 'fail', detail } })
      return refuse('failed', detail)
    }
    // 只重列摘要（`hasCredential`），Key 真值不会回到界面。
    try {
      const sources = await listSources(models)
      emit({ ...state, sources, saveKey: { kind: 'ok', detail: sourceId } })
    } catch (error) {
      emit({ ...state, saveKey: { kind: 'ok', detail: sourceId }, refusal: { code: 'failed', detail: describeError(error) } })
    }
    return screenOk({ sourceId })
  }

  const probeSource = async (sourceId: SourceId, model?: string): Promise<ScreenOutcome<{ readonly latencyMs: number }>> => {
    const gate = requireBlock('models')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const models = ports.models as ModelsDeps
    emit({ ...state, probe: { kind: 'pending', sourceId } })
    try {
      const outcome = await probe(models, model === undefined ? { sourceId } : { sourceId, model })
      if (outcome.ok) {
        emit({
          ...state,
          probe: { kind: 'ok', sourceId: outcome.sourceId, model: outcome.model, latencyMs: outcome.latencyMs },
          refusal: null,
        })
        return screenOk({ latencyMs: outcome.latencyMs })
      }
      const detail = outcome.reason
      emit({ ...state, probe: { kind: 'fail', sourceId: outcome.sourceId, model: outcome.model, reason: detail } })
      return refuse('failed', detail)
    } catch (error) {
      // `credential-missing` 这类拒绝也走 fail：界面上就是「探活失败：还没填 Key」，
      // 不许停在 pending 或悄悄变成「成功」。
      const detail = describeError(error)
      emit({ ...state, probe: { kind: 'fail', sourceId, model: model ?? '', reason: detail } })
      return refuse('rejected', detail)
    }
  }

  const chooseModel = async (sourceId: SourceId, model?: string): Promise<ScreenOutcome<ModelSelection>> => {
    const gate = requireBlock('models')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const models = ports.models as ModelsDeps
    emit({ ...state, selectModel: { kind: 'pending', detail: sourceId } })
    try {
      const selection = await select(models, model === undefined ? { sourceId } : { sourceId, model })
      emit({ ...state, selection, selectModel: { kind: 'ok', detail: selection.model }, refusal: null })
      return screenOk(selection)
    } catch (error) {
      const detail = describeError(error)
      emit({ ...state, selectModel: { kind: 'fail', detail } })
      return refuse('rejected', detail)
    }
  }

  const claimAccount = async (input: BindInput): Promise<ScreenOutcome<{ readonly epoch: number }>> => {
    const gate = requireBlock('accounts')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const accounts = ports.accounts as AccountsService
    emit({ ...state, claim: { kind: 'pending', detail: input.provider } })
    const result = await accounts.bind(input)
    if (!result.ok) {
      emit({ ...state, claim: { kind: 'fail', detail: `${result.error.kind}: ${result.error.message}` } })
      return refuse('failed', `${result.error.kind}: ${result.error.message}`)
    }
    emit({
      ...state,
      claim: { kind: 'ok', detail: result.snapshot.identity === null ? null : result.snapshot.identity.displayName },
      account: {
        phase: result.snapshot.phase,
        displayName: result.snapshot.identity === null ? null : result.snapshot.identity.displayName,
        epoch: result.snapshot.epoch,
      },
      refusal: null,
    })
    return screenOk({ epoch: result.snapshot.epoch })
  }

  const redeemCard = async (cardNo: string): Promise<ScreenOutcome<{ readonly requestId: string; readonly points: number; readonly pending: boolean }>> => {
    const gate = requireBlock('redeem')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const trimmed = cardNo.trim()
    if (trimmed === '') {
      return refuse('rejected', '卡密为空')
    }
    const ids = ports.ids as { next(): string }
    const wallet = ports.wallet as WalletService

    // 幂等键先取后发：取不到（端口抛错）就不发请求，绝不自己编一个。
    const existing = requestIds.get(trimmed)
    let requestId: string
    if (existing !== undefined) {
      requestId = existing
    } else {
      try {
        requestId = ids.next()
      } catch (error) {
        return refuse('failed', `幂等键生成失败，未发起兑换：${describeError(error)}`)
      }
      if (requestId.trim() === '') {
        return refuse('failed', '幂等键来源给了空串：拒绝兑换（否则服务端无法区分重试与二次兑换）')
      }
      requestIds.set(trimmed, requestId)
    }

    emit({ ...state, redeem: { kind: 'pending', cardNo: trimmed, requestId } })
    const result = await wallet.redeem({ cardNo: trimmed, requestId })
    if (!result.ok) {
      // 失败也**不清**幂等键：下一次重试必须还是同一把键（否则就成了第二次兑换）。
      emit({ ...state, redeem: { kind: 'fail', cardNo: trimmed, detail: `${result.error.kind}: ${result.error.message}` } })
      return refuse('failed', `${result.error.kind}: ${result.error.message}`)
    }
    const value = result.value
    if (value.balance !== null) {
      // 走服务自己的投影路径（`projectFromServer`），不在界面手搓一个 authoritative 值。
      const refreshed = await wallet.getBalance()
      if (refreshed.ok) {
        emit({ ...state, balance: refreshed.value })
      }
    }
    emit({
      ...state,
      redeem: {
        kind: 'ok',
        cardNo: trimmed,
        requestId,
        points: value.points,
        pending: value.pending,
      },
      refusal: null,
    })
    return screenOk({ requestId, points: value.points, pending: value.pending })
  }

  const reloadLedger = async (): Promise<ScreenOutcome<{ readonly points: number | null }>> => {
    const gate = requireBlock('ledger')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const wallet = ports.wallet as WalletService
    const balance = await wallet.getBalance({ force: true })
    if (!balance.ok) {
      emit({ ...state, ledgerError: balance.error.message })
      return refuse('failed', balance.error.message)
    }
    const usage = await wallet.getUsage()
    emit({
      ...state,
      balance: balance.value,
      usage: usage.ok ? usage.value.records : state.usage,
      usageCursor: usage.ok ? usage.value.nextCursor : state.usageCursor,
      ledgerError: usage.ok ? null : usage.error.message,
      refusal: null,
    })
    return screenOk({ points: balance.value.points })
  }

  const reloadOrders = async (): Promise<ScreenOutcome<readonly OrderSnapshot[]>> => {
    const gate = requireBlock('orders')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    try {
      const orders = (ports.purchases as PurchasesService).orders()
      emit({ ...state, orders, ordersError: null })
      return screenOk(orders)
    } catch (error) {
      const detail = describeError(error)
      emit({ ...state, ordersError: detail })
      return refuse('failed', detail)
    }
  }

  const checkUpdate = async (channel: UpdateChannelName): Promise<ScreenOutcome<UpdateView>> => {
    const gate = requireBlock('updates')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const appUpdate = ports.appUpdate as AppUpdatePort
    let installed: { readonly version: string; readonly versionCode: number } | null = null
    try {
      const capability = appUpdate.capability()
      if (capability.status === 'blocked') {
        // 能力被阻断：说「更新已停用」+ 原因，不显示「有新版本」。
        const disabled: UpdateView = {
          kind: 'disabled',
          label: UPDATE_DISABLED_LABEL,
          detail: capability.detail === '' ? capability.reason : capability.detail,
        }
        emit({ ...state, update: disabled })
        return screenOk<UpdateView>(disabled)
      }
      installed = await appUpdate.installed()
    } catch (error) {
      const failed = classifyUpdateFailure(error, installed, channel)
      emit({
        ...state,
        update: failed,
        refusal: failed.kind === 'failed' ? { code: 'failed', detail: failed.detail } : null,
      })
      return screenRefuse<UpdateView>('failed', describeError(error))
    }

    emit({ ...state, update: { kind: 'checking' } })
    try {
      const result = await appUpdate.check({ channel })
      if (result.kind === 'up-to-date') {
        const view: UpdateView = { kind: 'up-to-date', version: result.installed.version }
        emit({ ...state, update: view, refusal: null })
        return screenOk(view)
      }
      if (result.kind === 'notice-only') {
        const view: UpdateView = { kind: 'notice-only', noticeUrl: result.noticeUrl, reason: result.reason }
        emit({ ...state, update: view, refusal: null })
        return screenOk(view)
      }
      const view: UpdateView = {
        kind: 'available',
        version: result.candidate.version,
        versionCode: result.candidate.versionCode,
        channel: result.candidate.channel,
      }
      emit({ ...state, update: view, refusal: null })
      return screenOk(view)
    } catch (error) {
      const view = classifyUpdateFailure(error, installed, channel)
      if (view.kind === 'disabled') {
        // 验签不过：这是一次**已完成**的检查，结论就是「更新已停用」，不是「有可更新版本」。
        emit({ ...state, update: view, refusal: { code: 'failed', detail: view.detail } })
        return screenOk<UpdateView>(view)
      }
      const detail = view.kind === 'failed' ? view.detail : describeError(error)
      emit({ ...state, update: view, refusal: { code: 'failed', detail } })
      return screenRefuse<UpdateView>('failed', detail)
    }
  }

  const previewFeedbackDraft = async (input: FeedbackDraftInput): Promise<ScreenOutcome<FeedbackPreview>> => {
    const gate = requireBlock('feedback')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const previewPorts = ports.feedbackPreview as Parameters<typeof previewFeedback>[1]
    const draft = createFeedbackDraft(input, previewPorts.now)
    emit({ ...state, feedback: { ...state.feedback, status: 'previewing', draft } })
    try {
      const preview = await previewFeedback(draft, previewPorts)
      emit({ ...state, feedback: { status: 'previewed', draft, preview, bundle: null, detail: null }, refusal: null })
      return screenOk(preview)
    } catch (error) {
      const detail = describeError(error)
      emit({ ...state, feedback: { status: 'failed', draft, preview: null, bundle: null, detail } })
      return refuse('failed', detail)
    }
  }

  const exportFeedback = (): ScreenOutcome<{ readonly bundle: string }> => {
    const gate = requireBlock('feedback')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const { draft, preview } = state.feedback
    if (draft === null || preview === null) {
      return refuse('rejected', '还没有预览：导出的诊断必须来自一次真实的脱敏预览')
    }
    const bundle = exportFeedbackBundle(draft, preview)
    emit({ ...state, feedback: { ...state.feedback, bundle } })
    return screenOk({ bundle })
  }

  const sendFeedback = async (): Promise<ScreenOutcome<{ readonly id: string }>> => {
    const gate = requireBlock('feedback')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const submitPorts = ports.feedbackSubmit as Omit<Parameters<typeof submitFeedback>[1], 'preview'>
    const { draft, preview } = state.feedback
    if (draft === null) {
      return refuse('rejected', '没有草稿')
    }
    emit({ ...state, feedback: { ...state.feedback, status: 'sending' } })
    const outcome = await submitFeedback(draft, { ...submitPorts, preview })
    if (!outcome.ok) {
      emit({
        ...state,
        feedback: { ...state.feedback, status: 'failed', detail: `${outcome.code}: ${outcome.detail}` },
      })
      return refuse('failed', `${outcome.code}: ${outcome.detail}`)
    }
    emit({ ...state, feedback: { ...state.feedback, status: 'sent', detail: outcome.id }, refusal: null })
    return screenOk({ id: outcome.id })
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    load,
    saveKey,
    probeSource,
    chooseModel,
    claimAccount,
    redeemCard,
    reloadLedger,
    reloadOrders,
    checkUpdate,
    previewFeedbackDraft,
    exportFeedback,
    sendFeedback,
  }
}

/** React 绑定：只有「订阅 + 快照」，业务判断全在 `createSettingsScreen` 里。 */
export const useSettingsScreen = (screen: SettingsScreen): SettingsScreenState =>
  useSyncExternalStore(screen.subscribe, screen.getState, screen.getState)
