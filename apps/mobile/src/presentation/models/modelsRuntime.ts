/**
 * 模型来源屏的运行时控制器（W15-03 子项 A）：把 `modelsViewModel` 的纯状态机接上
 * 托管 Key 下发（`/api/v1/keys` + 本地安全存储）与第三方 3 秒协议探测（`probeProtocol`）。
 *
 * 设计纪律（与 `accountsRuntime.ts` 同一条口径）：
 *   1. **鸭子类型结构接口，不 import `src/shell/**`**：presentation 不反向依赖壳；
 *   2. **活开关由端口驱动**：`isAlignWired(deps)` / `isProbeWired(deps)` 由 `deps` 是否提供
 *      真实函数动态决定，消除路由层硬编码的 `ALIGN_WIRED = false` / `PROBE_WIRED = false`；
 *   3. **零明文进 ViewModel**：`issueManagedKey` 返回的 `apiKey` 只通过 `saveManagedKey` 写入
 *      安全存储回调，dispatch 进 ViewModel 的只有 `maskKeyTail` 截出的 4 位 `keyTail`；
 *   4. **W13-03 自动重试一次契约**：`planAlign` 给出 `issue` 时首次失败自动重试一次，
 *      二次仍失败才落到 `retryable-failed`（交给用户手动点重试）；
 *   5. **3000ms 协议探测静默降级**：进第三方子页且 `probeDecisionOf(state).kind === 'probe'` 时
 *      触发一次 ≤3000ms 探测；成功写入缓存并按需搬移槽位，超时/异常静默 dispatch `protocol: null`
 *      （不改配置、不写缓存、不弹错）。
 */
import {
  PROBE_TIMEOUT_MS,
  draftOf,
  hostOfBaseUrl,
  maskKeyTail,
  planAlign,
  type AlignPlan,
  type AlignTrigger,
  type ModelProtocol,
} from '../../../../../src/features/models/index.js'
import type { ConsumeCommercialGateway } from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import { probeDecisionOf, type ModelsEvent, type ModelsState } from './modelsViewModel.js'

// ───────────────────────────── 端口契约 ─────────────────────────────

export type AuthSnapshotLike = {
  readonly signedIn: boolean
  readonly hasLocalKey: boolean
  readonly hasIssuedMarker: boolean
  readonly localKeyTail?: string
}

export type IssueManagedKeyResult =
  | {
      readonly ok: true
      readonly apiKey: string
      readonly keyTail: string
      readonly source?: 'issued' | 'existing' | 'remote'
    }
  | {
      readonly ok: false
      readonly reason: string
    }

export interface ModelsRuntimeDeps {
  /** 对接 `ConsumeCommercialGateway.fetchManagedKey` / `claimManagedKey` + 写入本地安全存储 */
  readonly issueManagedKey?: () => Promise<IssueManagedKeyResult>
  /** 安全存储落盘回调（当 `issueManagedKey` 返回明文 `apiKey` 时，可额外由控制器写入安全存储，绝不进 VM state） */
  readonly saveManagedKey?: (input: { readonly apiKey: string; readonly keyTail: string }) => Promise<void> | void
  /** 对接 ≤3s 超时的协议探测 */
  readonly probeProtocol?: (input: { readonly baseUrl: string; readonly timeoutMs: number }) => Promise<ModelProtocol | null>
  /** 读取当前登录态与本地托管 Key 状态快照 */
  readonly readAuthSnapshot?: () => AuthSnapshotLike
  /** 探测成功后按主机写入协议缓存（失败/超时绝不调用） */
  readonly saveProtocolCache?: (host: string, protocol: ModelProtocol) => Promise<void> | void
  /** 时钟注入（测试用确定性时钟，生产缺省 `Date.now`） */
  readonly nowMs?: () => number
}

/** 壳容器的最小鸭子类型结构（无需 import `src/shell/**`） */
export interface ModelsContainerLike {
  readonly modelsRuntime?: ModelsRuntimeDeps | null
  readonly features?: {
    readonly accounts?: {
      readonly service?: {
        getSnapshot?: () => {
          readonly phase?: string
          readonly identity?: { readonly accountId: string } | null
          readonly modelKey?: { readonly key: string | null }
        }
      }
    }
    readonly models?: {
      readonly probe?: (input: { readonly baseUrl: string; readonly timeoutMs?: number }) => Promise<unknown>
    }
  }
}

export type ModelsDispatch = (event: ModelsEvent) => void

export type RunModelsAlignOutcome = {
  readonly aligned: boolean
  readonly plan: AlignPlan
  readonly attempts: number
  readonly keyTail: string | null
  readonly reason: string | null
}

export type RunModelsProbeOutcome = {
  readonly probed: boolean
  readonly protocol: ModelProtocol | null
  readonly host: string
}

// ───────────────────────────── 活开关判定 ─────────────────────────────

export const isAlignWired = (deps: ModelsRuntimeDeps | null | undefined): boolean =>
  typeof deps?.issueManagedKey === 'function'

export const isProbeWired = (deps: ModelsRuntimeDeps | null | undefined): boolean =>
  typeof deps?.probeProtocol === 'function'

/**
 * 从壳容器提取 `ModelsRuntimeDeps`。
 * 容器为 `null` 或未装配对应网关时安全退回空对象（开关保持 `false`，如实显示未接线）。
 */
export const createModelsRuntimeDeps = (
  container: ModelsContainerLike | null | undefined,
  overrides: ModelsRuntimeDeps = {},
): ModelsRuntimeDeps => {
  const fromContainer: ModelsRuntimeDeps = container?.modelsRuntime ?? {}
  const accountService = container?.features?.accounts?.service

  const readAuthSnapshot: (() => AuthSnapshotLike) | undefined =
    overrides.readAuthSnapshot ??
    fromContainer.readAuthSnapshot ??
    (typeof accountService?.getSnapshot === 'function'
      ? () => {
          const snap = accountService.getSnapshot!()
          const signedIn = snap.phase === 'signedIn' && snap.identity !== null && snap.identity !== undefined
          const key = snap.modelKey?.key ?? null
          const hasLocalKey = typeof key === 'string' && key.trim().length > 0
          const tail = maskKeyTail(key) ?? undefined
          return {
            signedIn,
            hasLocalKey,
            hasIssuedMarker: hasLocalKey,
            ...(tail === undefined ? {} : { localKeyTail: tail }),
          }
        }
      : undefined)

  return {
    ...fromContainer,
    ...overrides,
    ...(readAuthSnapshot === undefined ? {} : { readAuthSnapshot }),
  }
}

/**
 * 将 `ConsumeCommercialGateway`（`/api/v1/keys`）与安全存储回调装配成 `issueManagedKey` 端口：
 * 先 `fetchManagedKey()`（取回已有 Key），若 `not-found` 再 `claimManagedKey()`（新建下发），
 * 拿到明文 `secret` 后立即写入安全存储，对外只暴露结果与 4 位尾号。
 */
export const createGatewayIssueManagedKey = (input: {
  readonly gateway: Pick<ConsumeCommercialGateway, 'fetchManagedKey' | 'claimManagedKey'>
  readonly writeSecureKey?: (secret: string, tail: string) => Promise<void> | void
}): (() => Promise<IssueManagedKeyResult>) => {
  return async (): Promise<IssueManagedKeyResult> => {
    const existing = await input.gateway.fetchManagedKey()
    if (existing.ok) {
      const tail = maskKeyTail(existing.value.secret) ?? existing.value.tail
      await input.writeSecureKey?.(existing.value.secret, tail)
      return {
        ok: true,
        apiKey: existing.value.secret,
        keyTail: tail,
        source: 'existing',
      }
    }
    if (existing.error.kind !== 'not-found') {
      return { ok: false, reason: existing.error.kind }
    }
    const claimed = await input.gateway.claimManagedKey()
    if (!claimed.ok) {
      return { ok: false, reason: claimed.error.kind }
    }
    const tail = maskKeyTail(claimed.value.secret) ?? claimed.value.tail
    await input.writeSecureKey?.(claimed.value.secret, tail)
    return {
      ok: true,
      apiKey: claimed.value.secret,
      keyTail: tail,
      source: 'issued',
    }
  }
}

// ───────────────────────────── 控制器函数 ─────────────────────────────

const DEFAULT_AUTH_SNAPSHOT: AuthSnapshotLike = {
  signedIn: false,
  hasLocalKey: false,
  hasIssuedMarker: false,
}

const sanitizeTail = (keyTail: string, apiKey: string): string => {
  const fromTail = keyTail.trim()
  if (fromTail.length > 0 && fromTail.length <= 4 && !fromTail.startsWith('sk-')) {
    return fromTail
  }
  return maskKeyTail(apiKey) ?? fromTail.slice(-4)
}

const callIssueOnce = async (deps: ModelsRuntimeDeps): Promise<IssueManagedKeyResult> => {
  if (typeof deps.issueManagedKey !== 'function') {
    return { ok: false, reason: 'align-unwired' }
  }
  try {
    const res = await deps.issueManagedKey()
    if (!res.ok) {
      return { ok: false, reason: res.reason || 'issue-failed' }
    }
    const tail = sanitizeTail(res.keyTail, res.apiKey)
    await deps.saveManagedKey?.({ apiKey: res.apiKey, keyTail: tail })
    return { ok: true, apiKey: res.apiKey, keyTail: tail, source: res.source }
  } catch (error: unknown) {
    const reason = error instanceof Error && error.message.trim() !== '' ? error.message.trim() : 'network'
    return { ok: false, reason }
  }
}

/**
 * 驱动一次托管 Key 对齐（启动 / 从设置页进入 / 手动重试 / 登录成功）。
 *
 * 流程：
 *   1. 读取 `readAuthSnapshot()`，向 ViewModel 派发对齐触发事件（`startup` / `open-from-settings` / `retry-align`）；
 *   2. 用同一套 `planAlign` 计算对齐计划：
 *      - `skip` / `adopt-local` / `aligned`：同步落位，零网络请求；
 *      - `issue`（远程下发）：当 `deps.issueManagedKey` 已接线时真正发起调用：
 *        - 首次失败 → dispatch `issue-failed`（进入 `retrying`，界面保持「对齐中」）并**自动重试一次**；
 *        - 任一次成功 → dispatch `{ type: 'issue-succeeded', keyTail, source, nowMs }`
 *          （明文 `apiKey` 只进 `saveManagedKey` 安全存储回调，绝不进入 ViewModel state）；
 *        - 二次仍失败 → dispatch 第二次 `issue-failed`（落 `retryable-failed`，亮起手动重试按钮）。
 */
export const runModelsAlign = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
  trigger: AlignTrigger = 'startup',
): Promise<RunModelsAlignOutcome> => {
  const now = deps.nowMs ?? (() => Date.now())
  const snapshot: AuthSnapshotLike = deps.readAuthSnapshot
    ? deps.readAuthSnapshot()
    : trigger === 'manual-retry'
      ? { signedIn: state.signedIn, hasLocalKey: false, hasIssuedMarker: false }
      : DEFAULT_AUTH_SNAPSHOT
  const signedIn = trigger === 'manual-retry' && !deps.readAuthSnapshot ? state.signedIn : snapshot.signedIn
  const localKeyTail = snapshot.localKeyTail ?? null
  const t0 = now()

  if (trigger === 'settings-open-after-block') {
    dispatch({
      type: 'open-from-settings',
      signedIn,
      hasLocalKey: snapshot.hasLocalKey,
      hasIssuedMarker: snapshot.hasIssuedMarker,
      localKeyTail,
      nowMs: t0,
    })
  } else if (trigger === 'manual-retry') {
    dispatch({
      type: 'retry-align',
      hasLocalKey: snapshot.hasLocalKey,
      hasIssuedMarker: snapshot.hasIssuedMarker,
      localKeyTail,
      nowMs: t0,
    })
  } else {
    dispatch({
      type: 'startup',
      signedIn,
      hasLocalKey: snapshot.hasLocalKey,
      hasIssuedMarker: snapshot.hasIssuedMarker,
      localKeyTail,
      nowMs: t0,
    })
  }

  const plan = planAlign({
    trigger,
    signedIn,
    hasLocalKey: snapshot.hasLocalKey,
    hasIssuedMarker: snapshot.hasIssuedMarker,
    phase: state.managedKey.phase,
  })

  if (plan.kind !== 'issue') {
    return {
      aligned: plan.kind === 'aligned' || plan.kind === 'adopt-local',
      plan,
      attempts: 0,
      keyTail: plan.kind === 'adopt-local' ? localKeyTail : state.managedKey.keyTail,
      reason: null,
    }
  }

  if (!isAlignWired(deps)) {
    return {
      aligned: false,
      plan,
      attempts: 0,
      keyTail: null,
      reason: 'align-unwired',
    }
  }

  // 第 1 次尝试
  const first = await callIssueOnce(deps)
  if (first.ok) {
    dispatch({
      type: 'issue-succeeded',
      keyTail: first.keyTail,
      source: first.source === 'existing' ? 'existing' : 'issued',
      nowMs: now(),
    })
    return {
      aligned: true,
      plan,
      attempts: 1,
      keyTail: first.keyTail,
      reason: null,
    }
  }

  // 第 1 次失败：按 W13-03 契约先落 `retrying`，自动重试一次
  dispatch({
    type: 'issue-failed',
    reason: first.reason,
    nowMs: now(),
  })

  if (!plan.retryOnce) {
    return {
      aligned: false,
      plan,
      attempts: 1,
      keyTail: null,
      reason: first.reason,
    }
  }

  // 第 2 次尝试（自动重试一次）
  const second = await callIssueOnce(deps)
  if (second.ok) {
    dispatch({
      type: 'issue-succeeded',
      keyTail: second.keyTail,
      source: second.source === 'existing' ? 'existing' : 'issued',
      nowMs: now(),
    })
    return {
      aligned: true,
      plan,
      attempts: 2,
      keyTail: second.keyTail,
      reason: null,
    }
  }

  // 二次仍失败：落 `retryable-failed`，交给用户手动点重试
  dispatch({
    type: 'issue-failed',
    reason: second.reason,
    nowMs: now(),
  })
  return {
    aligned: false,
    plan,
    attempts: 2,
    keyTail: null,
    reason: second.reason,
  }
}

/** 带 3000ms 硬超时保护的探测调用：超时或抛错一律静默返回 `null` */
const invokeProbeWithTimeout = async (
  probeProtocol: NonNullable<ModelsRuntimeDeps['probeProtocol']>,
  baseUrl: string,
  timeoutMs: number,
): Promise<ModelProtocol | null> => {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })
    const result = await Promise.race([probeProtocol({ baseUrl, timeoutMs }), timeoutPromise])
    return result === 'anthropic' || result === 'openai-compatible' ? result : null
  } catch {
    return null
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

/**
 * 驱动一次第三方子页的后台协议探测（≤3000ms、同一地址只探一次）。
 *
 * 流程：
 *   1. 若 `deps.probeProtocol` 未提供或 `probeDecisionOf(state).kind !== 'probe'`，零网络直接返回；
 *   2. dispatch `probe-started`；
 *   3. 调 `deps.probeProtocol({ baseUrl, timeoutMs: 3000 })`；
 *   4. 成功返回协议 → dispatch `{ type: 'probe-finished', protocol }` 并写入 `saveProtocolCache(host, protocol)`；
 *   5. 返回 `null` / 超时 / 抛异常 → dispatch `{ type: 'probe-finished', protocol: null }`（静默、不改配置、不写缓存）。
 */
export const runModelsProbe = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<RunModelsProbeOutcome> => {
  const decision = probeDecisionOf(state)
  const baseUrl = draftOf(state.accordion, 'thirdparty').baseUrl
  const host = hostOfBaseUrl(baseUrl)

  if (!isProbeWired(deps) || decision.kind !== 'probe') {
    return { probed: false, protocol: null, host }
  }

  dispatch({ type: 'probe-started' })
  const timeoutMs = decision.timeoutMs ?? PROBE_TIMEOUT_MS
  const protocol = await invokeProbeWithTimeout(deps.probeProtocol!, baseUrl, timeoutMs)

  if (protocol === null) {
    dispatch({ type: 'probe-finished', protocol: null })
    return { probed: true, protocol: null, host }
  }

  dispatch({ type: 'probe-finished', protocol })
  if (host !== '') {
    try {
      await deps.saveProtocolCache?.(host, protocol)
    } catch {
      // 缓存写入异常不回滚已探测出的协议结论
    }
  }
  return { probed: true, protocol, host }
}
