/**
 * consumeAuthGateway.ts —— 把「消费网关的 HTTP」翻译成账号域的 `AccountGateway`。
 *
 * 分层：`ports.ts` 是**契约**（账号域拥有），这里是**适配器**（基础设施实现它）。
 * 依赖方向是「适配器 → 契约」，所以本文件 import 账号域的类型/端口，反过来不成立。
 *
 * 白名单端点（上游 2.0.2 逐条写明；越界由 `pnpm check:consume-api` 拦）：
 *   GET  /api/v1/settings/public          功能开关
 *   POST /api/v1/auth/register            注册（可带 verify_code / invitation_code / aff_code / deviceId）
 *   POST /api/v1/auth/login               登录
 *   POST /api/v1/auth/login/2fa           两步验证
 *   POST /api/v1/auth/send-verify-code    发邮箱验证码（5/min）
 *   POST /api/v1/auth/refresh             刷新 token（30/min）
 *   POST /api/v1/auth/forgot-password     忘记密码
 *   POST /api/v1/auth/reset-password      重置密码
 *   POST /api/v1/auth/revoke-all-sessions 退出所有设备
 *   GET  /api/v1/user/profile             账号资料 / 邮箱绑定 / 余额（元）—— **「当前用户」只走它**
 *
 * 四条口径：
 *   1. **身份归一化**：`/api/v1/user/profile` 与登录 / 注册体里的 `user` 是子集关系，
 *      两边都用 `toConsumeUser` 吃，形状差异（`id` / `account_id` / `user_id`、
 *      `display_name` / `nickname`、`balance` / `quota`）在这一处收口。
 *   2. **「当前用户」只走 `/api/v1/user/profile`**：契约里没有 `/auth/me`，不许自己发明一个。
 *   3. **403 分三种**：注册关闭 / 账号停用 / 无权限。一律归因「凭据错误」会让用户
 *      在注册关闭的窗口里反复改密码。
 *   4. **凭据不进日志**：明文密码只出现在请求体里，token 只出现在 `AuthTokens` 返回值里；
 *      本文件没有任何 console，错误文案全部是写死的程序文案（唯一的服务端原文透传是
 *      「忘记密码」的成功应答，那是上游明确要求的口径）。
 */

import type { AccountGateway, CancelSignal, GatewayOutcome } from '../../features/accounts/ports.js'
import type {
  AccountErrorBody,
  AccountIdentity,
  AuthTokens,
  BindInput,
  LoginInput,
  RegisterInput,
} from '../../features/accounts/types.js'
import type { ConsumeCallResult, ConsumeRequestInit, ConsumeTransport } from './consumeHttp.js'

// ───────────────────────────── 归一化后的用户 ─────────────────────────────

/**
 * 消费网关的用户对象（profile 与 login/register 体的**并集**里我们能认的那几个字段）。
 * `balanceYuan` 是服务端给的**元**：本层不换算、不缓存、不推导（1 元 = 1 额度，没有 USD 概念）。
 */
export type ConsumeUser = {
  readonly accountId: string
  readonly email: string
  readonly displayName: string
  readonly emailVerified: boolean | null
  readonly balanceYuan: number | null
}

export type ConsumePublicSettings = {
  readonly registrationOpen: boolean | null
  readonly twoFactorRequired: boolean | null
  readonly emailVerificationRequired: boolean | null
  /** 服务端原文，给「按开关做灰度」的调用方自己读；本层不猜字段含义 */
  readonly raw: unknown
}

export type SendVerifyCodeInput = {
  readonly email: string
  /** 发码用途（注册 / 找回密码）。服务端按用途限流 5/min */
  readonly purpose?: 'register' | 'reset_password'
}

export type SendVerifyCodeResult = {
  readonly sentAtMs: number
}

export type TwoFactorLoginInput = {
  readonly email: string
  readonly code: string
  /** 一步登录回给客户端的挑战票据（服务端给了就带，没给就不带） */
  readonly challengeToken?: string
}

export type ForgotPasswordInput = {
  readonly email: string
}

export type ResetPasswordInput = {
  readonly token: string
  readonly password: string
}

/** 忘记密码 / 重置密码的应答：`message` 是服务端原话（上游要求原文透传） */
export type PasswordResetAck = {
  readonly message: string
}

export type RevokeSessionsAck = {
  readonly revoked: number
}

/**
 * 注册入参：账号域 `RegisterInput` 的**超集**（多出来的全是可选字段，
 * 所以 `AccountGateway.register(input: RegisterInput)` 的旧调用点原样能过）。
 */
export type ConsumeRegisterInput = RegisterInput & {
  readonly verifyCode?: string
  readonly invitationCode?: string
  readonly affCode?: string
  readonly deviceId?: string
}

/**
 * 账号域契约 + 消费网关多出来的那几条。
 * 用 `AccountGateway & {...}` 而不是重写一遍：现有契约（login / register / refresh / bind）
 * 一个字都不改，`src/features/accounts/service.ts` 原样能注入。
 */
export type ConsumeAuthGateway = AccountGateway & {
  sendVerifyCode(input: SendVerifyCodeInput, signal: CancelSignal): Promise<GatewayOutcome<SendVerifyCodeResult>>
  loginWithTwoFactor(input: TwoFactorLoginInput, signal: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  forgotPassword(input: ForgotPasswordInput, signal: CancelSignal): Promise<GatewayOutcome<PasswordResetAck>>
  resetPassword(input: ResetPasswordInput, signal: CancelSignal): Promise<GatewayOutcome<PasswordResetAck>>
  fetchPublicSettings(signal: CancelSignal): Promise<GatewayOutcome<ConsumePublicSettings>>
  fetchProfile(signal: CancelSignal): Promise<GatewayOutcome<ConsumeUser>>
  revokeAllSessions(signal: CancelSignal): Promise<GatewayOutcome<RevokeSessionsAck>>
}

export type ConsumeAuthGatewayDeps = {
  readonly transport: ConsumeTransport
  /**
   * 注入时钟：`AuthTokens.expiresAtMs` 由「服务端 expires_in」+ 这个时钟算出。
   * 不传就用 `Date.now`（本层不是纯函数层，允许缺省实现；用例一律注入固定值）。
   */
  readonly nowMs?: () => number
  /**
   * 刷新时用：`/api/v1/auth/refresh` 的响应通常**不带 user**，需要把当前身份接回去。
   * 不传就以「刷新响应里必须自带身份」为准，缺了按 badResponse 失败（不臆造身份）。
   */
  readonly readIdentity?: () => AccountIdentity | null
  /** 设备码 / 指纹来源：注册时可选带上。回 null 或不传就不带这个字段 */
  readonly readDeviceId?: () => string | null
}

// ───────────────────────────── 小工具 ─────────────────────────────

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const readText = (record: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return null
}

/** 账号 id：服务端可能给数字（自增 id）或字符串（uuid），统一成字符串 */
const readId = (record: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
  }
  return null
}

const readNumber = (record: Record<string, unknown>, keys: readonly string[]): number | null => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value)
    }
  }
  return null
}

const readBoolean = (record: Record<string, unknown>, keys: readonly string[]): boolean | null => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'boolean') {
      return value
    }
    if (value === 1 || value === '1' || value === 'true') {
      return true
    }
    if (value === 0 || value === '0' || value === 'false') {
      return false
    }
  }
  return null
}

const ID_KEYS = ['id', 'account_id', 'accountId', 'user_id', 'userId'] as const
const EMAIL_KEYS = ['email', 'mail'] as const
const NAME_KEYS = ['display_name', 'displayName', 'nickname', 'name', 'username'] as const
const BALANCE_KEYS = ['balance', 'balance_yuan', 'balanceYuan', 'amount', 'credits'] as const

/**
 * 用户对象归一化：`/api/v1/user/profile` 的返回与登录 / 注册体里的 `user` 都是它的子集，
 * 两边都走这里。认不出来的字段一律给中性值、绝不 throw —— 一个陌生的 profile 字段
 * 不该让整次登录失败。
 */
export const toConsumeUser = (raw: unknown): ConsumeUser => {
  const record = asRecord(raw)
  if (record === null) {
    return { accountId: '', email: '', displayName: '', emailVerified: null, balanceYuan: null }
  }
  const email = readText(record, EMAIL_KEYS) ?? ''
  const displayName = readText(record, NAME_KEYS) ?? email
  return {
    accountId: readId(record, ID_KEYS) ?? '',
    email,
    displayName,
    emailVerified: readBoolean(record, ['email_verified', 'emailVerified', 'verified', 'email_confirmed']),
    balanceYuan: readNumber(record, BALANCE_KEYS),
  }
}

const toIdentity = (user: ConsumeUser): AccountIdentity => ({
  accountId: user.accountId,
  email: user.email,
  displayName: user.displayName,
})

/** 服务端没回 user 时，用规范化邮箱当账号键：同一邮箱稳定，不臆造昵称与 id */
const identityFromEmail = (email: string): AccountIdentity => {
  const normalized = email.trim().toLowerCase()
  return { accountId: normalized, email: normalized, displayName: normalized }
}

/**
 * 设备码校验：注册可带 `deviceId`，**非法值不发**。
 * 判据（宁可少发，也不发脏值）：
 *   - 必须是字符串，去空白后 8–128 字符；
 *   - 字符集限定 `[A-Za-z0-9._:-]`，且不能以分隔符开头（挡掉 `-` / `:` 开头的探针值）；
 *   - 全是同一个字符的常量（全零 / 全 f / `aaaaaaaa`）不是设备标识，是占位符；
 *   - `undefined` / `null` / `unknown` / `deviceid` 这类字面占位。
 */
export const normalizeDeviceId = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (trimmed.length < 8 || trimmed.length > 128) {
    return null
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(trimmed)) {
    return null
  }
  if (/^(.)\1*$/.test(trimmed)) {
    return null
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'undefined' || lower === 'null' || lower === 'unknown' || lower === 'deviceid') {
    return null
  }
  return trimmed
}

/** 验证码 / 邀请码 / 推广码：去空白后 1–64 字符才发，空串与超长一律不发 */
const normalizeCode = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 64) {
    return null
  }
  return trimmed
}

// ───────────────────────────── 错误映射 ─────────────────────────────

/** 403 的三种文案：注册关闭 / 账号停用 / 其余（无权限） */
export const FORBIDDEN_COPY = {
  registerClosed: '注册通道已关闭，暂不开放新账号注册',
  accountSuspended: '该账号已被停用，请联系客服处理',
  noPermission: '当前账号没有执行该操作的权限',
} as const

const REGISTER_CLOSED_RE =
  /(regist|signup|sign-up)[\s\S]{0,24}?(clos|disabl|forbid|not[\s_-]?allow)|(clos|disabl)[\s\S]{0,24}?(regist|signup)|不可注册|注册关闭|注册已关闭/
const SUSPENDED_RE = /suspend|banned|account_disabl|user_disabl|inactive|deactivat|停用|封禁|冻结/

/** 把 403 的响应体归类：先看「注册关闭」，再看「账号停用」，都不像才落到「无权限」 */
export const classifyForbidden = (body: unknown): AccountErrorBody => {
  const record = asRecord(body)
  const parts: string[] = []
  if (record !== null) {
    const code = readText(record, ['code', 'error', 'error_code', 'reason'])
    const message = readText(record, ['message', 'msg', 'error_description', 'detail'])
    if (code !== null) {
      parts.push(code)
    }
    if (message !== null) {
      parts.push(message)
    }
  } else if (typeof body === 'string') {
    parts.push(body)
  }
  const haystack = parts.join(' ').toLowerCase()
  if (REGISTER_CLOSED_RE.test(haystack)) {
    return { kind: 'server', message: FORBIDDEN_COPY.registerClosed, status: 403 }
  }
  if (SUSPENDED_RE.test(haystack)) {
    return { kind: 'server', message: FORBIDDEN_COPY.accountSuspended, status: 403 }
  }
  return { kind: 'server', message: FORBIDDEN_COPY.noPermission, status: 403 }
}

/** 服务端原话（「忘记密码」要原文透传；其余场景只在兜底文案时用） */
const serverMessage = (body: unknown): string | null => {
  const record = asRecord(body)
  if (record === null) {
    return typeof body === 'string' && body.trim() !== '' ? body.trim() : null
  }
  return readText(record, ['message', 'msg', 'detail', 'error_description'])
}

type Operation = 'login' | 'register' | 'refresh' | 'twoFactor' | 'verifyCode' | 'reset' | 'generic'

const statusOf = (status: number | null): number | undefined =>
  status === null || status <= 0 ? undefined : status

const withStatus = (status: number | null): { readonly status?: number } => {
  const value = statusOf(status)
  return value === undefined ? {} : { status: value }
}

/**
 * 非 2xx 的业务错误 → 账号域错误体。
 * 「401 → invalidCredentials」只对**登录类**调用成立：登录本来就没带 token，401 只能是凭据不对；
 * 其它带着 token 的调用 401 一律是会话失效（`session` → `noSession`）。
 */
const mapHttpFailure = (status: number | null, body: unknown, operation: Operation): AccountErrorBody => {
  if (status === 403) {
    return classifyForbidden(body)
  }
  if (status === 429) {
    return { kind: 'rateLimited', message: '操作太频繁，请稍后再试', status }
  }
  if (status === 409 && operation === 'register') {
    return { kind: 'emailTaken', message: '该邮箱已被注册，请直接登录', status: 409 }
  }
  if (status !== null && status >= 500) {
    return { kind: 'server', message: '服务端暂时不可用，请稍后再试', status }
  }
  if (status === 400 || status === 422) {
    return {
      kind: 'badResponse',
      message: serverMessage(body) ?? '提交的内容不符合要求，请检查后重试',
      status,
    }
  }
  return { kind: 'badResponse', message: serverMessage(body) ?? '请求失败，请稍后再试', ...withStatus(status) }
}

const mapCallFailure = (
  result: Extract<ConsumeCallResult<unknown>, { ok: false }>,
  operation: Operation
): AccountErrorBody => {
  switch (result.kind) {
    case 'session':
      if (operation === 'login' || operation === 'twoFactor') {
        return { kind: 'invalidCredentials', message: '邮箱或密码不正确', status: statusOf(result.status) ?? 401 }
      }
      return { kind: 'noSession', message: '登录状态已失效，请重新登录', status: statusOf(result.status) ?? 401 }
    case 'timeout':
      return { kind: 'network', message: '请求超时，请检查网络后重试' }
    case 'network':
      return { kind: 'network', message: '网络不可用，请检查网络后重试' }
    case 'parse':
      return { kind: 'badResponse', message: '服务端返回了无法解析的内容' }
    case 'http':
    default:
      return mapHttpFailure(result.status, result.body, operation)
  }
}

const fail = (body: AccountErrorBody): GatewayOutcome<never> => ({ kind: 'failed', error: body })

// ───────────────────────────── token 解析 ─────────────────────────────

/** token 响应可能被包一层（`{ data: … }` / `{ tokens: … }`），逐层看一眼就够，不做深度搜索 */
const unwrapTokenBody = (body: unknown): Record<string, unknown> | null => {
  const record = asRecord(body)
  if (record === null) {
    return null
  }
  if (readText(record, ['access_token', 'accessToken', 'token']) !== null) {
    return record
  }
  for (const key of ['data', 'tokens', 'result', 'auth'] as const) {
    const nested = asRecord(record[key])
    if (nested !== null) {
      return nested
    }
  }
  return record
}

/** 服务端没回有效期时的保守估计：1 小时（宁可早刷新，也不要拿着过期 token 打业务接口） */
const DEFAULT_EXPIRES_IN_SEC = 3600

type TokenPayload = {
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAtMs: number
  readonly user: ConsumeUser | null
}

const parseTokenPayload = (body: unknown, nowMs: number): TokenPayload | null => {
  const record = unwrapTokenBody(body)
  if (record === null) {
    return null
  }
  const accessToken = readText(record, ['access_token', 'accessToken', 'token'])
  if (accessToken === null) {
    return null
  }
  const expiresInSec = readNumber(record, ['expires_in', 'expiresIn'])
  const absolute = readNumber(record, ['expires_at', 'expiresAt'])
  let expiresAtMs: number
  if (expiresInSec !== null && expiresInSec > 0) {
    expiresAtMs = nowMs + expiresInSec * 1000
  } else if (absolute !== null) {
    // 秒级与毫秒级都出现过：> 1e12 只可能是毫秒（1e12 秒 ≈ 公元 33658 年）
    expiresAtMs = absolute > 1e12 ? absolute : absolute * 1000
  } else {
    expiresAtMs = nowMs + DEFAULT_EXPIRES_IN_SEC * 1000
  }
  const rawUser = asRecord(record.user) ?? asRecord(record.profile)
  return {
    accessToken,
    refreshToken: readText(record, ['refresh_token', 'refreshToken']),
    expiresAtMs,
    user: rawUser === null ? null : toConsumeUser(rawUser),
  }
}

// ───────────────────────────── 工厂 ─────────────────────────────

/** 取消信号 → AbortSignal：账号域的 `CancelSignal` 与传输层的 `AbortSignal` 之间唯一的一座桥 */
const toAbort = (signal: CancelSignal | undefined): {
  readonly abort: AbortSignal | undefined
  readonly dispose: () => void
} => {
  if (signal === undefined) {
    return { abort: undefined, dispose: () => undefined }
  }
  const controller = new AbortController()
  if (signal.cancelled) {
    controller.abort()
  }
  const off = signal.onCancel(() => controller.abort())
  let disposed = false
  return {
    abort: controller.signal,
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      off()
    },
  }
}

const wasCancelled = (signal: CancelSignal | undefined): boolean => signal?.cancelled === true

export const createConsumeAuthGateway = (deps: ConsumeAuthGatewayDeps): ConsumeAuthGateway => {
  const now = (): number => (deps.nowMs === undefined ? Date.now() : deps.nowMs())

  /**
   * 发一次并归一化。取消是**正常路径**（用户切号了）：不产生错误态、不重试、不弹文案。
   */
  const invoke = async <T>(
    init: ConsumeRequestInit,
    signal: CancelSignal | undefined
  ): Promise<{ readonly result: ConsumeCallResult<T>; readonly cancelled: boolean }> => {
    const { abort, dispose } = toAbort(signal)
    try {
      const result = abort === undefined
        ? await deps.transport.call<T>(init)
        : await deps.transport.call<T>({ ...init, signal: abort })
      return { result, cancelled: wasCancelled(signal) }
    } finally {
      dispose()
    }
  }

  /** token 响应 + 身份兜底 → `AuthTokens` */
  const readTokens = (data: unknown, fallback: AccountIdentity | null): GatewayOutcome<AuthTokens> => {
    const parsed = parseTokenPayload(data, now())
    if (parsed === null) {
      return fail({ kind: 'badResponse', message: '认证响应里没有 access token' })
    }
    const identity =
      parsed.user !== null && parsed.user.accountId !== '' ? toIdentity(parsed.user) : fallback
    if (identity === null || identity.accountId === '') {
      return fail({ kind: 'badResponse', message: '认证响应里没有可用的账号身份' })
    }
    return {
      kind: 'ok',
      value: {
        identity,
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
        expiresAtMs: parsed.expiresAtMs,
      },
    }
  }

  const readAck = (data: unknown, fallbackText: string): PasswordResetAck => ({
    message: serverMessage(data) ?? fallbackText,
  })

  const parseTwoFactorChallenge = (
    body: unknown,
    status: number | null,
  ): AccountErrorBody | null => {
    const record = unwrapTokenBody(body) ?? asRecord(body)
    if (record === null) {
      return null
    }
    if (readText(record, ['access_token', 'accessToken', 'token']) !== null) {
      return null
    }
    const challengeToken = readText(record, ['challenge_token', 'challengeToken'])
    const flag = readBoolean(record, [
      'two_factor_required',
      'twoFactorRequired',
      'requires_2fa',
      'requires2fa',
      '2fa_required',
    ])
    const code = readText(record, ['code', 'error', 'error_code', 'reason'])?.toLowerCase() ?? null
    const isTwoFactorCode =
      code !== null &&
      (code === 'two_factor_required' ||
        code === 'requires_2fa' ||
        code === '2fa_required' ||
        code === 'mfa_required')
    if (flag !== true && !isTwoFactorCode && challengeToken === null) {
      return null
    }
    return {
      kind: 'badResponse',
      message: serverMessage(body) ?? '需要两步验证',
      twoFactorRequired: true,
      ...(challengeToken === null ? {} : { challengeToken }),
      ...withStatus(status),
    }
  }

  const login = async (input: LoginInput, signal: CancelSignal): Promise<GatewayOutcome<AuthTokens>> => {
    const { result, cancelled } = await invoke<unknown>(
      {
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: input.email, password: input.password },
        auth: false,
        retryOn401: false,
      },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      const challenge = parseTwoFactorChallenge(result.body, result.status)
      if (challenge !== null) {
        return fail(challenge)
      }
      return fail(mapCallFailure(result, 'login'))
    }
    const challenge = parseTwoFactorChallenge(result.data, result.status)
    if (challenge !== null) {
      return fail(challenge)
    }
    return readTokens(result.data, identityFromEmail(input.email))
  }

  const register = async (
    input: ConsumeRegisterInput,
    signal: CancelSignal
  ): Promise<GatewayOutcome<AuthTokens>> => {
    const body: Record<string, unknown> = { email: input.email, password: input.password }
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
    if (displayName !== '') {
      body.display_name = displayName
    }
    const verifyCode = normalizeCode(input.verifyCode)
    if (verifyCode !== null) {
      body.verify_code = verifyCode
    }
    const invitationCode = normalizeCode(input.invitationCode)
    if (invitationCode !== null) {
      body.invitation_code = invitationCode
    }
    const affCode = normalizeCode(input.affCode)
    if (affCode !== null) {
      body.aff_code = affCode
    }
    // 设备指纹：非法值**不发**这个字段（发了脏值会让服务端的设备维度直接错位）
    const deviceId = normalizeDeviceId(
      input.deviceId ?? (deps.readDeviceId === undefined ? null : deps.readDeviceId())
    )
    if (deviceId !== null) {
      body.deviceId = deviceId
    }
    const { result, cancelled } = await invoke<unknown>(
      { method: 'POST', path: '/api/v1/auth/register', body, auth: false, retryOn401: false },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'register'))
    }
    return readTokens(result.data, identityFromEmail(input.email))
  }

  const refresh = async (
    refreshToken: string,
    signal: CancelSignal
  ): Promise<GatewayOutcome<AuthTokens>> => {
    const { result, cancelled } = await invoke<unknown>(
      {
        method: 'POST',
        path: '/api/v1/auth/refresh',
        body: { refresh_token: refreshToken },
        auth: false,
        retryOn401: false,
      },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'refresh'))
    }
    // 刷新响应通常不带 user：用注入的当前身份接回去，缺了就按 badResponse 失败（不臆造）
    const fallback = deps.readIdentity === undefined ? null : deps.readIdentity()
    return readTokens(result.data, fallback)
  }

  /**
   * 绑定第三方身份：**上游白名单里没有绑定端点**（只有 auth/* 与 user/profile）。
   * 这里不造一个 URL 出来，直接给显式失败 —— 「做不到」比「打到一个不存在的路径」好排查。
   */
  const bind = async (
    input: BindInput,
    signal: CancelSignal
  ): Promise<GatewayOutcome<AccountIdentity>> => {
    if (wasCancelled(signal)) {
      return { kind: 'cancelled' }
    }
    const providerText = input.provider === 'phone' ? '手机号' : '微信'
    return fail({
      kind: 'badResponse',
      message: `当前网关没有第三方绑定端点（白名单里只有 auth/* 与 user/profile），${providerText}绑定暂不可用`,
    })
  }

  const sendVerifyCode = async (
    input: SendVerifyCodeInput,
    signal: CancelSignal
  ): Promise<GatewayOutcome<SendVerifyCodeResult>> => {
    const body: Record<string, unknown> = { email: input.email }
    if (input.purpose !== undefined) {
      body.purpose = input.purpose
    }
    const { result, cancelled } = await invoke<unknown>(
      { method: 'POST', path: '/api/v1/auth/send-verify-code', body, auth: false, retryOn401: false },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'verifyCode'))
    }
    return { kind: 'ok', value: { sentAtMs: now() } }
  }

  const loginWithTwoFactor = async (
    input: TwoFactorLoginInput,
    signal: CancelSignal
  ): Promise<GatewayOutcome<AuthTokens>> => {
    const body: Record<string, unknown> = { email: input.email, code: input.code }
    const challenge = normalizeCode(input.challengeToken)
    if (challenge !== null) {
      body.challenge_token = challenge
    }
    const { result, cancelled } = await invoke<unknown>(
      { method: 'POST', path: '/api/v1/auth/login/2fa', body, auth: false, retryOn401: false },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'twoFactor'))
    }
    return readTokens(result.data, identityFromEmail(input.email))
  }

  const forgotPassword = async (
    input: ForgotPasswordInput,
    signal: CancelSignal
  ): Promise<GatewayOutcome<PasswordResetAck>> => {
    const { result, cancelled } = await invoke<unknown>(
      { method: 'POST', path: '/api/v1/auth/forgot-password', body: { email: input.email }, auth: false, retryOn401: false },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      // 传输层失败一律归一化成中文文案，不把原始错误透给界面
      return fail(mapCallFailure(result, 'generic'))
    }
    // 成功时**服务端原文透传**（上游口径：防枚举的措辞由服务端决定，客户端不许改写）
    return { kind: 'ok', value: readAck(result.data, '若该邮箱已注册，重置邮件已发送') }
  }

  const resetPassword = async (
    input: ResetPasswordInput,
    signal: CancelSignal
  ): Promise<GatewayOutcome<PasswordResetAck>> => {
    const { result, cancelled } = await invoke<unknown>(
      {
        method: 'POST',
        path: '/api/v1/auth/reset-password',
        body: { token: input.token, password: input.password },
        auth: false,
        retryOn401: false,
      },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'reset'))
    }
    return { kind: 'ok', value: readAck(result.data, '密码已重置，请用新密码登录') }
  }

  const fetchPublicSettings = async (
    signal: CancelSignal
  ): Promise<GatewayOutcome<ConsumePublicSettings>> => {
    const { result, cancelled } = await invoke<unknown>(
      { method: 'GET', path: '/api/v1/settings/public', auth: false },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'generic'))
    }
    const record = asRecord(result.data)
    return {
      kind: 'ok',
      value: {
        registrationOpen:
          record === null
            ? null
            : readBoolean(record, ['registration_open', 'registrationOpen', 'register_open', 'allow_register']),
        twoFactorRequired:
          record === null
            ? null
            : readBoolean(record, ['two_factor_required', 'twoFactorRequired', '2fa_required']),
        emailVerificationRequired:
          record === null
            ? null
            : readBoolean(record, [
                'email_verification_required',
                'emailVerificationRequired',
                'require_email_verify',
              ]),
        raw: result.data,
      },
    }
  }

  /** **「当前用户」只走这里**：契约里没有 `/auth/me`，不要另找一个 */
  const fetchProfile = async (signal: CancelSignal): Promise<GatewayOutcome<ConsumeUser>> => {
    const { result, cancelled } = await invoke<unknown>(
      { method: 'GET', path: '/api/v1/user/profile' },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'generic'))
    }
    const record = asRecord(result.data)
    const scoped = record === null ? null : (asRecord(record.user) ?? asRecord(record.profile) ?? record)
    const user = toConsumeUser(scoped)
    if (user.accountId === '') {
      return fail({ kind: 'badResponse', message: '账号资料响应里没有账号 id' })
    }
    return { kind: 'ok', value: user }
  }

  const revokeAllSessions = async (
    signal: CancelSignal
  ): Promise<GatewayOutcome<RevokeSessionsAck>> => {
    const { result, cancelled } = await invoke<unknown>(
      { method: 'POST', path: '/api/v1/auth/revoke-all-sessions' },
      signal
    )
    if (cancelled) {
      return { kind: 'cancelled' }
    }
    if (!result.ok) {
      return fail(mapCallFailure(result, 'generic'))
    }
    const record = asRecord(result.data)
    const revoked = record === null ? null : readNumber(record, ['revoked', 'revoked_count', 'count', 'sessions'])
    return { kind: 'ok', value: { revoked: revoked === null ? 0 : revoked } }
  }

  return {
    login,
    register,
    refresh,
    bind,
    sendVerifyCode,
    loginWithTwoFactor,
    forgotPassword,
    resetPassword,
    fetchPublicSettings,
    fetchProfile,
    revokeAllSessions,
  }
}
