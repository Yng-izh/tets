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
  detectProtocol,
  draftOf,
  hostOfBaseUrl,
  maskKeyTail,
  planAlign,
  type AlignPlan,
  type AlignTrigger,
  type ModelProtocol,
  type SourceRowId,
} from '../../../../../src/features/models/index.js'
import {
  createConsumeCommercialGateway,
  type ConsumeCommercialGateway,
} from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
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
  /** 消费服务根地址（注入优先；缺省回落到生产网关常量，不读死地址字面量以外的来源） */
  readonly consumeBaseUrl?: string
  /**
   * 「确认」落库：把来源（地址 / 模型）写进 `features.models` 的当前选择，把 Key 写进该来源自己的凭证槽。
   * 聊天侧的 `models.selection.read()` + `credentials.read()` 读的是同一份，所以确认之后下一条消息就按它走。
   * 未提供（容器没装配）时「确认」只收起表单并如实提示「未保存」。
   */
  readonly saveSource?: (input: SaveSourceInput) => Promise<SaveSourceResult>
  /** 读回已保存的当前选择（打开页面时预填地址 / 模型；Key 永不回显） */
  readonly readSelection?: () => Promise<SavedSelectionLike | null>
}

export type SaveSourceInput = {
  readonly sourceId: string
  /** 仅「可自填地址」的来源才给；其它来源不传，领域层会拒绝多余字段 */
  readonly baseUrl?: string
  readonly model?: string
  /** 明文只在这条调用里经过，进凭证端口后即丢；不进 ViewModel、不进日志 */
  readonly apiKey?: string
}

export type SaveSourceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'credential-missing' | 'invalid' | 'failed' }

export type SavedSelectionLike = {
  readonly sourceId: string
  readonly baseUrl: string
  readonly model: string
  readonly explicitModel: boolean
}

/** 端点注入的最小形状（壳容器里若有 `endpoints` 就按这个读） */
export interface ModelsEndpointsLike {
  readonly consume?: { readonly baseUrl?: string } | null
  readonly consumeBaseUrl?: string
}

/** 消费服务生产网关（`config/endpoints.json` 的 `consume.baseUrl`）；注入缺失时才用 */
export const DEFAULT_CONSUME_BASE_URL = 'https://api.nekoai.com.cn'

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
        setModelKey?: (key: string | null) => Promise<void>
      }
    }
    readonly models?: {
      readonly probe?: (input: { readonly sourceId?: string; readonly baseUrl?: string; readonly timeoutMs?: number }) => Promise<unknown>
      readonly select?: (input: {
        readonly sourceId: string
        readonly baseUrl?: string
        readonly model?: string
      }) => Promise<unknown>
      readonly current?: () => Promise<SavedSelectionLike | null>
    }
  }
  readonly ports?: {
    readonly network?: unknown
    readonly features?: {
      readonly accounts?: {
        readonly readAccessToken?: () => string | null
      }
      readonly models?: {
        /** 目录：用 `locked` 判断「来源不需要用户自己的 Key」（builtin / ours 的 Key 是托管下发，不存凭证槽） */
        readonly catalog?: {
          get(sourceId: string): Promise<{ readonly locked: boolean } | undefined>
        }
        readonly credentials?: {
          read(sourceId: string): Promise<string | null>
          write(sourceId: string, secret: string): Promise<void>
        }
      }
    }
  }
  /** 端点表（若有：`endpoints.consume.baseUrl` 就是消费服务根） */
  readonly endpoints?: ModelsEndpointsLike | null
  /** 端点表的扁平写法（与 `endpoints` 二选一，注入方给哪个就用哪个） */
  readonly consumeBaseUrl?: string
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

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

/**
 * 消费服务根地址解析：**注入优先，常量兜底**。
 *
 * 读取顺序：`endpoints.consume.baseUrl` → `endpoints.consumeBaseUrl` →
 * 容器/依赖上的 `consumeBaseUrl` → `DEFAULT_CONSUME_BASE_URL`。
 *
 * 为什么不再看 `__ENDPOINTS__.chatBaseUrl`：它是**对话上游**地址（`providers.ts` 的
 * `ours.defaults.baseUrl`），不是消费服务网关；拿它当 `/api/v1/keys` 的根会打错主机。
 * 原来那段三元的两条分支字面量相同，等于永远只用常量，属于死代码。
 */
export const resolveConsumeBaseUrl = (
  container: ModelsContainerLike | null | undefined,
  injected: string | undefined | null,
): string => {
  const endpoints = container?.endpoints ?? null
  return (
    nonEmptyString(endpoints?.consume?.baseUrl) ??
    nonEmptyString(endpoints?.consumeBaseUrl) ??
    nonEmptyString(container?.consumeBaseUrl) ??
    nonEmptyString(injected) ??
    DEFAULT_CONSUME_BASE_URL
  )
}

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

  const getSnapshotFn = accountService?.getSnapshot
  const readAuthSnapshot: (() => AuthSnapshotLike) | undefined =
    overrides.readAuthSnapshot ??
    fromContainer.readAuthSnapshot ??
    (typeof getSnapshotFn === 'function'
      ? () => {
          const snap = getSnapshotFn.call(accountService)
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

  const network = container?.ports?.network as NetworkPort | undefined
  const readAccessToken = container?.ports?.features?.accounts?.readAccessToken
  const consumedBaseUrl = resolveConsumeBaseUrl(container, overrides.consumeBaseUrl ?? fromContainer.consumeBaseUrl)

  const autoIssueManagedKey: (() => Promise<IssueManagedKeyResult>) | undefined =
    overrides.issueManagedKey ??
    fromContainer.issueManagedKey ??
    (network !== undefined && typeof network.fetchJson === 'function' && typeof readAccessToken === 'function'
      ? createGatewayIssueManagedKey({
          gateway: createConsumeCommercialGateway({
            network,
            baseUrl: consumedBaseUrl,
            accessToken: () => readAccessToken(),
          }),
          writeSecureKey: async (secret) => {
            await accountService?.setModelKey?.(secret)
          },
        })
      : undefined)

  const autoProbeProtocol: ((input: { readonly baseUrl: string; readonly timeoutMs: number }) => Promise<ModelProtocol | null>) | undefined =
    overrides.probeProtocol ??
    fromContainer.probeProtocol ??
    (network !== undefined && typeof network.fetchJson === 'function'
      ? async ({ baseUrl, timeoutMs }) => {
          const heuristic = detectProtocol({ baseUrl, model: '' })
          const base = baseUrl.trim().replace(/\/+$/, '')
          if (base === '') {
            return null
          }
          const path = base.endsWith('/v1') ? '/models' : '/v1/models'
          try {
            await network.fetchJson({
              url: `${base}${path}`,
              method: 'GET',
              headers: { Accept: 'application/json' },
              timeoutMs,
            })
            return heuristic
          } catch {
            return null
          }
        }
      : undefined)

  const modelsFeature = container?.features?.models
  const credentials = container?.ports?.features?.models?.credentials
  const catalog = container?.ports?.features?.models?.catalog
  const autoSaveSource: ModelsRuntimeDeps['saveSource'] | undefined =
    overrides.saveSource ??
    fromContainer.saveSource ??
    (typeof modelsFeature?.select === 'function' && credentials !== undefined
      ? async (input) => {
          const select = modelsFeature.select
          if (typeof select !== 'function') {
            return { ok: false, reason: 'failed' }
          }
          try {
            const typed = (input.apiKey ?? '').trim()
            // 不需要用户 Key 的来源（目录里 `locked`：builtin / ours）：Key 是登录后托管下发的，
            // 存在账号的 modelKey 里、从不进凭证槽；对它们要求「槽里已有 Key」会让保存恒失败。
            // 判定读目录事实，不在这里写死来源 id。
            const facts = catalog === undefined ? undefined : await catalog.get(input.sourceId)
            const managed = facts?.locked === true
            if (typed === '' && !managed) {
              // 没填新 Key：必须该来源槽里已经有一把，否则聊天侧会回落到别的凭证（串号），宁可不保存
              const existing = await credentials.read(input.sourceId)
              if (existing === null || existing.trim() === '') {
                return { ok: false, reason: 'credential-missing' }
              }
            }
            // 先写 Key 再切选择：反过来的话 Key 写失败时「当前选择」已指向新来源、槽里却没有它的 Key，
            // 聊天侧会回落到别的凭证去打这个来源的地址（串号）。
            if (typed !== '' && !managed) {
              await credentials.write(input.sourceId, typed)
            }
            await select.call(modelsFeature, {
              sourceId: input.sourceId,
              ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
              ...(input.model === undefined ? {} : { model: input.model }),
            })
            return { ok: true }
          } catch (error: unknown) {
            // 只看错误码类别，不回显 message：它可能带地址，更不能带 Key
            const code = (error as { code?: unknown } | null)?.code
            return { ok: false, reason: code === 'field-required' || code === 'field-not-allowed' ? 'invalid' : 'failed' }
          }
        }
      : undefined)
  const autoReadSelection: ModelsRuntimeDeps['readSelection'] | undefined =
    overrides.readSelection ??
    fromContainer.readSelection ??
    (typeof modelsFeature?.current === 'function' ? () => modelsFeature.current!() : undefined)

  return {
    ...fromContainer,
    ...overrides,
    ...(autoSaveSource === undefined ? {} : { saveSource: autoSaveSource }),
    ...(autoReadSelection === undefined ? {} : { readSelection: autoReadSelection }),
    ...(readAuthSnapshot === undefined ? {} : { readAuthSnapshot }),
    ...(autoIssueManagedKey === undefined ? {} : { issueManagedKey: autoIssueManagedKey }),
    ...(autoProbeProtocol === undefined ? {} : { probeProtocol: autoProbeProtocol }),
  }
}

/**
 * 将 `ConsumeCommercialGateway`（`/api/v1/keys`）与安全存储回调装配成 `issueManagedKey` 端口：
 * 先 `fetchManagedKey()`（取回已有 Key），若 `not-found` 再 `claimManagedKey()`（新建下发），
 * 拿到明文 `secret` 后立即写入安全存储，对外只暴露结果与 4 位尾号。
 *
 * 「服务端还没有 Key」由网关侧落成 `not-found`（`data.items` 为空数组就是这一档），
 * 所以下面的 `error.kind === 'not-found'` 分支是**首次领用**的唯一入口 —— 网关若把它
 * 误报成 `bad-response`，`claimManagedKey()` 就永远走不到。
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

  const probeFn = deps.probeProtocol
  if (!isProbeWired(deps) || typeof probeFn !== 'function' || decision.kind !== 'probe') {
    return { probed: false, protocol: null, host }
  }

  dispatch({ type: 'probe-started' })
  const timeoutMs = decision.timeoutMs ?? PROBE_TIMEOUT_MS
  const protocol = await invokeProbeWithTimeout(probeFn, baseUrl, timeoutMs)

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

// ───────────────────────────── 确认落库 ─────────────────────────────

export type ConfirmOutcome =
  | { readonly status: 'saved'; readonly sourceId: string }
  | { readonly status: 'unwired' }
  | { readonly status: 'nothing-to-save' }
  | { readonly status: 'failed'; readonly reason: 'credential-missing' | 'invalid' | 'failed' }

/** 草稿行 → 领域来源 id。第三方且已识别为 Anthropic 协议时用 `anthropic` 来源（协议/鉴权头才对得上）。 */
const sourceIdOfRow = (row: SourceRowId, protocol: ModelProtocol): string =>
  row === 'thirdparty' ? (protocol === 'anthropic' ? 'anthropic' : 'thirdparty') : row

/** 已保存选择 → 草稿行（反向映射，预填用） */
export const rowOfSavedSource = (sourceId: string): SourceRowId | null => {
  if (sourceId === 'builtin' || sourceId === 'ours') {
    return 'builtin'
  }
  if (sourceId === 'thirdparty' || sourceId === 'openai' || sourceId === 'anthropic') {
    return 'thirdparty'
  }
  if (sourceId === 'deepseek-official' || sourceId === 'deepseek') {
    return 'deepseek-official'
  }
  return null
}

/**
 * 「确认」：把当前打开的那一行（地址 / 模型 / Key）写进 `features.models`。
 *
 *   · 内置服务：只写「当前选择 = builtin」，没有任何用户字段（Key 走托管下发，不在此处）；
 *   · 第三方：地址 + 模型必填，Key 必须是新填的或该来源槽里已有；
 *   · 官方：只有 Key 是用户字段（地址与模型由内置值钉死，领域层拒绝自填），草稿里的地址/模型不会写入。
 *
 * 成功后清掉草稿里的明文 Key（reducer 的 `edit-draft` 把 apiKey 置空），界面不再持有它。
 */
export const runModelsConfirm = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<ConfirmOutcome> => {
  const row = state.accordion.openRow
  if (row === null) {
    return { status: 'nothing-to-save' }
  }
  if (typeof deps.saveSource !== 'function') {
    return { status: 'unwired' }
  }
  const draft = draftOf(state.accordion, row)
  const sourceId = sourceIdOfRow(row, state.detect.protocol)
  let input: SaveSourceInput
  if (row === 'builtin') {
    input = { sourceId }
  } else if (row === 'thirdparty') {
    const baseUrl = draft.baseUrl.trim()
    const model = draft.model.trim()
    if (baseUrl === '' || model === '') {
      return { status: 'failed', reason: 'invalid' }
    }
    input = { sourceId, baseUrl, model, apiKey: draft.apiKey }
  } else {
    input = { sourceId, apiKey: draft.apiKey }
  }
  const result = await deps.saveSource(input)
  if (!result.ok) {
    return { status: 'failed', reason: result.reason }
  }
  if (draft.apiKey !== '') {
    dispatch({ type: 'edit-draft', row, patch: { apiKey: '' } })
  }
  return { status: 'saved', sourceId }
}

/** 打开页面时把已保存的选择预填进草稿（只含地址 / 模型；Key 永不回显） */
export const runModelsHydrate = async (
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<void> => {
  if (typeof deps.readSelection !== 'function') {
    return
  }
  let saved: SavedSelectionLike | null
  try {
    saved = await deps.readSelection()
  } catch {
    return
  }
  if (saved === null) {
    return
  }
  const row = rowOfSavedSource(saved.sourceId)
  if (row === null) {
    return
  }
  if (row === 'thirdparty') {
    dispatch({ type: 'edit-draft', row, patch: { baseUrl: saved.baseUrl, model: saved.model } })
  }
}
