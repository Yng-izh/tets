/**
 * consumeHttp.ts —— 消费网关（2.0.2 `https://api.nekoai.com.cn` 那一套 `/api/v1/*`）的传输基座。
 *
 * 这个文件只回答一个问题：**「带会话的一次服务端调用」怎么发、怎么失败、401 怎么办**。
 * 它不认识账号域、不认识界面、不读时钟、不落盘，也就不会替别人决定业务文案。
 *
 * 为什么做成注入式而不是直接 `fetch`：
 *   1. 单测要能拿着「谁先回来」的决定权去验并发 401（只有注入 NetworkPort 才控制得住）；
 *   2. 平台差异（WebView 的 fetch / CapacitorHttp）已经在 `src/services/net/` 的适配器里收口，
 *      这一层再自己 fetch 一次就等于开了第二个网络栈；
 *   3. 地址必须来自 `config/endpoints.json`（经 `ConsumeTransportDeps.baseUrl` 注入），
 *      门禁 `check:endpoints` 会拦住任何在代码行里写死端点地址的写法。
 *
 * 三条硬约束（上游 `LegacyMigration` / 认证网关文件头逐条写明的口径，这里照做）：
 *   - **JWT 只进 header**：`Authorization: Bearer <access_token>`，不拼进 URL、不进 cookie、
 *     不进日志、不进错误 message。token 从 `readAccessToken()` 拿，用完即走。
 *   - **401 单飞刷新 + 重放一次**：并发多个 401 只触发一次 `refreshOnce()`；刷新拿不到新 token
 *     就 `onSessionLost()` 并回 `kind: 'session'`，**不静默重试**（静默重试会把「会话真过期」
 *     伪装成「网络抖了一下」，用户永远停在转圈上）。
 *   - **错误按 kind 分类**：network / timeout / http / parse / session 五档，调用方据此决定
 *     文案与是否重试。分不清的时候宁可归 network（可以重试），不要归成 parse（不可重试）。
 */

import { isNetworkError } from '../../services/net/port.js'
import type { NetworkPort, NetworkRequest } from '../../services/net/port.js'

/**
 * 一次消费网关调用的结果。
 *
 * `ok: false` 里再分五档：
 *   - `network` 连接/读取失败（可重试）
 *   - `timeout` 超预算（可重试，但不是「地址错了」）
 *   - `http`    非 2xx 且**不是** 401（业务错误看 `status` 与 `body`）
 *   - `parse`   2xx 但正文不是约定格式（不可重试，是契约问题）
 *   - `session` 401 且刷新也救不回来（**必须回登录页**，不许静默重试）
 */
export type ConsumeCallResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | {
      readonly ok: false
      readonly kind: 'network' | 'timeout' | 'http' | 'parse' | 'session'
      readonly status: number | null
      readonly message: string
      readonly body?: unknown
    }

export type ConsumeRequestInit = {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** 形如 `/api/v1/auth/login`；只有 path，主机由 `baseUrl` 给（地址不许散落在调用点） */
  readonly path: string
  /** JSON 序列化的请求体；`undefined` 表示无体（GET 一般不传） */
  readonly body?: unknown
  /** 调用方取消（切号 / 退出时由 CancelScope 桥过来的 AbortSignal） */
  readonly signal?: AbortSignal
  /** 预算（毫秒），缺省 60000。到点回 `kind: 'timeout'` */
  readonly timeoutMs?: number
  /** 是否带 `Authorization`，缺省 true。登录 / 注册 / 刷新 / 忘记密码这类**必须显式传 false** */
  readonly auth?: boolean
  /** 401 是否走单飞刷新 + 重放，缺省 true。传 false 用在不该刷新的调用上（登录本身） */
  readonly retryOn401?: boolean
}

export type ConsumeTransportDeps = {
  readonly network: NetworkPort
  /** 网关根，来自 `config/endpoints.json` 的 `consume.baseUrl`（本层不自己拼、不自己写死） */
  readonly baseUrl: string
  /** 读当前 access token；本层**不缓存**，只现读。没有会话就回 null */
  readonly readAccessToken: () => string | null
  /**
   * 换一个新 token（内部由接线层去调 `/api/v1/auth/refresh`）。
   * 回 null / 抛错都视为「刷新失败」→ 清登录态。
   */
  readonly refreshOnce: () => Promise<{ readonly accessToken: string } | null>
  /** 会话真失效时的回调（清登录态、回登录页）。刷新失败时**只调一次** */
  readonly onSessionLost: () => void
}

export type ConsumeTransport = {
  readonly call: <T>(init: ConsumeRequestInit) => Promise<ConsumeCallResult<T>>
}

/** 缺省预算：上游 `consume.timeoutMs` 最宽的一档是 30000，这里再留一倍余量给弱网首包 */
export const DEFAULT_CONSUME_TIMEOUT_MS = 60000

/**
 * 拼地址：baseUrl 去掉尾部 `/`，path 补上前导 `/`。
 * 不做 `new URL(path, base)` —— 那会把 `/api/v1/...` 当成「换掉整条路径」，静默打到根上。
 */
export const joinConsumeUrl = (baseUrl: string, path: string): string => {
  const base = baseUrl.trim().replace(/\/+$/, '')
  const tail = path.trim()
  if (tail === '') {
    return base
  }
  return tail.startsWith('/') ? `${base}${tail}` : `${base}/${tail}`
}

/**
 * 把错误响应正文变成可携带的 `body`。
 * 只做「能解析就解析」：解析失败原样留字符串，**绝不**把它拼进 message
 * （正文里可能有服务端回显的凭据，进 message 就会被一起打进日志）。
 */
const previewBody = (text: string | undefined): unknown => {
  if (typeof text !== 'string') {
    return undefined
  }
  const trimmed = text.trim()
  if (trimmed === '') {
    return undefined
  }
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

/** 归一化一个「不是 NetworkError」的异常：一律算 network（可重试），不把原始 message 往上传 */
const unknownFailure = (): ConsumeCallResult<never> => ({
  ok: false,
  kind: 'network',
  status: null,
  message: '网络请求失败',
})

/**
 * 把 NetworkPort 的异常翻译成消费网关的五档。
 * 注意每一条 message 都是**写死的**：原始错误里可能带着 URL / header，原样透传就是泄密路径。
 */
const classifyPortError = (error: unknown): ConsumeCallResult<never> => {
  if (!isNetworkError(error)) {
    return unknownFailure()
  }
  switch (error.kind) {
    case 'timeout':
      return { ok: false, kind: 'timeout', status: null, message: '请求超时' }
    case 'aborted':
      // 取消是正常路径（用户切号了），不该弹错误；调用方看 signal.cancelled 自己决定
      return { ok: false, kind: 'network', status: null, message: '请求已取消' }
    case 'protocol':
      return { ok: false, kind: 'parse', status: error.status ?? null, message: '响应体不是合法 JSON' }
    case 'http-status': {
      const status = typeof error.status === 'number' ? error.status : null
      const body = previewBody(error.bodyText)
      if (status === 401) {
        // 401 先归 session：是否「还能刷新」由 call() 决定，刷新失败才算会话真的没了
        return { ok: false, kind: 'session', status, message: '登录状态已失效', ...(body === undefined ? {} : { body }) }
      }
      return {
        ok: false,
        kind: 'http',
        status,
        message: status === null ? '服务端返回了错误' : `服务端返回 HTTP ${status}`,
        ...(body === undefined ? {} : { body }),
      }
    }
    case 'network':
    default:
      return unknownFailure()
  }
}

export const createConsumeTransport = (deps: ConsumeTransportDeps): ConsumeTransport => {
  /**
   * 单飞刷新：同一个传输实例（≈ 同一个会话）里，并发 401 共用同一个刷新 Promise。
   * 刷新失败时 `onSessionLost()` 只在**发起刷新的那一次**里被调用一次 —— 三个并发的 401
   * 不该弹三次「登录已失效」。
   */
  let refreshInFlight: Promise<string | null> | null = null

  const refreshToToken = async (): Promise<string | null> => {
    try {
      const next = await deps.refreshOnce()
      if (next === null || typeof next.accessToken !== 'string' || next.accessToken === '') {
        deps.onSessionLost()
        return null
      }
      return next.accessToken
    } catch {
      // 刷新失败 = refresh token 过期 / 服务端拒绝：清登录态回登录页，不许静默重试
      deps.onSessionLost()
      return null
    } finally {
      refreshInFlight = null
    }
  }

  const singleFlightRefresh = (): Promise<string | null> => {
    if (refreshInFlight !== null) {
      return refreshInFlight
    }
    const started = refreshToToken()
    refreshInFlight = started
    return started
  }

  const readToken = (): string | null => {
    try {
      const token = deps.readAccessToken()
      return typeof token === 'string' && token !== '' ? token : null
    } catch {
      return null
    }
  }

  /** 发一次（不重试）。`token` 显式传入：重放时用的是刚刷新的那一个，不是 readAccessToken 的旧值 */
  const sendOnce = async <T>(
    init: ConsumeRequestInit,
    token: string | null
  ): Promise<ConsumeCallResult<T>> => {
    const method = init.method ?? 'GET'
    const timeoutMs =
      init.timeoutMs !== undefined && init.timeoutMs > 0 ? init.timeoutMs : DEFAULT_CONSUME_TIMEOUT_MS
    const headers: Record<string, string> = { Accept: 'application/json' }
    let payload: string | undefined
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      try {
        payload = JSON.stringify(init.body)
      } catch {
        return { ok: false, kind: 'parse', status: null, message: '请求体无法序列化' }
      }
    }
    if (token !== null) {
      // JWT 只进 header：不进 URL、不进 body、不进日志
      headers.Authorization = `Bearer ${token}`
    }
    const request: NetworkRequest = {
      url: joinConsumeUrl(deps.baseUrl, init.path),
      method,
      headers,
      timeoutMs,
      ...(payload === undefined ? {} : { body: payload }),
    }
    try {
      const response = await deps.network.fetchJson<T>(
        request,
        init.signal === undefined ? undefined : { signal: init.signal }
      )
      return { ok: true, status: response.status, data: response.data as T }
    } catch (error) {
      return classifyPortError(error)
    }
  }

  const call = async <T>(init: ConsumeRequestInit): Promise<ConsumeCallResult<T>> => {
    const auth = init.auth !== false
    const retryOn401 = init.retryOn401 !== false
    const first = await sendOnce<T>(init, auth ? readToken() : null)
    if (first.ok) {
      return first
    }
    if (first.kind !== 'session' || !auth || !retryOn401) {
      return first
    }
    // 走到这里 = 401 且允许刷新：单飞刷新 + 重放一次
    const fresh = await singleFlightRefresh()
    if (fresh === null) {
      return first
    }
    const replay = await sendOnce<T>({ ...init, retryOn401: false }, fresh)
    if (!replay.ok && replay.kind === 'session') {
      // 拿刚换的 token 还是 401：这把 token 被服务端拒了，会话确实没了
      deps.onSessionLost()
    }
    return replay
  }

  return { call }
}
