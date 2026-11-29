/**
 * 消费服务网关（W13-03）：`/api/v1/keys` / `/api/v1/orders` / `/api/v1/redeem` / `/api/v1/usage`。
 *
 * 为什么这个文件是**自包含**的：`consumeHttp.ts` 属于另一个并行工作包（W13-02），
 * 本包不能 import 它（也不许建它）。所以 HTTP 调用的那层薄封装（拼地址、带令牌、
 * 60 秒预算、错误分类）就地内联在本文件里 —— 少一层共享，就少一处「两边各改一半」的漂移。
 *
 * 四条纪律：
 *
 * 1. **传输只走注入的 `NetworkPort`**（`src/services/net/port.ts`）：本文件不认识
 *    fetch / XHR / Capacitor，也不认识 store。测试因此可以拿内存桩跑满所有分支。
 * 2. **60 秒超时**写死成 `CONSUME_TIMEOUT_MS` 并逐请求带上。超时语义是**结果未知**
 *    （可能已经入账），所以 `timeout` 分类为 `retryable: false` —— 直接重试会变成第二笔。
 * 3. **错误分类只有 8 档**，每档带 `retryable`。分类只看 HTTP 状态与 NetworkError.kind，
 *    **不看响应正文**：正文是不可信输入，塞进 message 就是把服务端返回的东西原样搬进日志。
 * 4. **绝不落卡密原文**：本文件没有任何日志调用；错误 message 只带端点名（`redeem` 等），
 *    不带请求体。兑换的幂等键由调用方按订单号生成（见 wallet 的 `redeemRequestIdOf`），
 *    这样同一次兑换的重试天然带回同一个 `requestId`。
 */
import { isNetworkError } from '../../services/net/port.js'
import type { NetworkPort, NetworkRequest } from '../../services/net/port.js'

/** 消费服务单次调用的预算（毫秒）。超时 = 结果未知，不是失败 */
export const CONSUME_TIMEOUT_MS = 60_000

export const CONSUME_PATHS = {
  keys: '/api/v1/keys',
  orders: '/api/v1/orders',
  redeem: '/api/v1/redeem',
  redeemHistory: '/api/v1/redeem/history',
  usage: '/api/v1/usage',
} as const

/** 待兑现的订单状态（与订单域 `OrderStatus` 的口径一致，但本文件不 import 它：网关只认字符串） */
export const PENDING_REDEEM_ORDER_STATUS = 'paid'

export type ConsumeGatewayErrorKind =
  | 'unauthorized'
  | 'not-found'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'server'
  | 'rate-limited'
  | 'bad-response'

export type ConsumeGatewayError = {
  readonly kind: ConsumeGatewayErrorKind
  readonly message: string
  readonly status: number | null
  /** 是否值得原样重试。`timeout` 恒为 false（结果未知，要先查） */
  readonly retryable: boolean
}

export type ConsumeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ConsumeGatewayError }

/** 托管 Key 的读取结果。`secret` 只交给安全存储，**不进任何日志 / 诊断** */
export type ConsumeKeyView = {
  readonly secret: string
  /** 后 4 位（界面回显只允许这一截） */
  readonly tail: string
  readonly issuedAtMs: number | null
  /** `issued` = 本次新建；`existing` = 服务端已有、取回即生效 */
  readonly source: 'issued' | 'existing'
}

export type ConsumeOrderView = {
  readonly orderId: string
  readonly planId: string
  readonly status: string
  readonly amountYuan: number
  readonly createdAtMs: number | null
  readonly updatedAtMs: number | null
}

export type ConsumeOrderPage = {
  readonly items: readonly ConsumeOrderView[]
  readonly page: number
  readonly pageSize: number
  readonly total: number | null
  readonly hasMore: boolean
}

export type ConsumeUsageView = {
  /** 已用量（积分） */
  readonly points: number
  readonly requests: number | null
  readonly periodStartMs: number | null
  readonly periodEndMs: number | null
}

export type ConsumeRedeemResult = {
  /** 服务端是否受理（2xx） */
  readonly accepted: boolean
  /** 202 处理中且历史里还没查到结果 = true：**不是失败，也不是已到账** */
  readonly pending: boolean
  readonly points: number | null
  readonly requestId: string
  /** 202 时是否去核对了历史 */
  readonly reconciled: boolean
  /** 历史里是否查到了这一笔 */
  readonly historyFound: boolean
}

export type ConsumeOrderQuery = {
  readonly status?: string | null
  readonly page?: number
  readonly pageSize?: number
}

export interface ConsumeCommercialGateway {
  /** 领取托管 Key（`POST /api/v1/keys`） */
  claimManagedKey(): Promise<ConsumeResult<ConsumeKeyView>>
  /** 查询已有托管 Key（`GET /api/v1/keys`）；服务端没有时返回 `not-found` */
  fetchManagedKey(): Promise<ConsumeResult<ConsumeKeyView>>
  createOrder(input: {
    readonly planId: string
    readonly amountYuan: number
    readonly requestId: string
  }): Promise<ConsumeResult<ConsumeOrderView>>
  fetchOrder(orderId: string): Promise<ConsumeResult<ConsumeOrderView>>
  /** 订单列表：分页 + 状态筛选（`GET /api/v1/orders?status=paid&page=1&pageSize=20`） */
  listOrders(query?: ConsumeOrderQuery): Promise<ConsumeResult<ConsumeOrderPage>>
  /** 付款回来要用的那一笔：最新一条待兑现订单；没有就 `{ ok: true, value: null }` */
  fetchLatestPendingOrder(): Promise<ConsumeResult<ConsumeOrderView | null>>
  /** 兑换；服务端 202 时会去核对历史（`/api/v1/redeem/history`）再下结论 */
  redeem(input: {
    readonly cardNo: string
    readonly requestId: string
    readonly orderId?: string | null
  }): Promise<ConsumeResult<ConsumeRedeemResult>>
  /** 已用量（`GET /api/v1/usage`） */
  fetchUsage(): Promise<ConsumeResult<ConsumeUsageView>>
}

export type ConsumeGatewayDeps = {
  readonly network: NetworkPort
  /** 消费服务 baseUrl（推理地址从这里**同源派生**，不另配一份） */
  readonly baseUrl: string
  /** 登录态访问令牌；返回 null / 空白表示未登录 —— 那就不发请求，直接 `unauthorized` */
  readonly accessToken: () => string | null
}

// ───────────────────────────── 内联的 HTTP 薄封装 ─────────────────────────────

const err = (
  kind: ConsumeGatewayErrorKind,
  message: string,
  status: number | null,
  retryable: boolean
): ConsumeGatewayError => ({ kind, message, status, retryable })

/**
 * 错误分类。**只用状态码与 NetworkError.kind**，绝不把 `bodyText` 拼进 message：
 * 那是服务端返回的不可信正文（可能回显卡密 / 令牌）。
 */
const classify = (error: unknown, endpoint: string): ConsumeGatewayError => {
  if (!isNetworkError(error)) {
    return err('network', `${endpoint} 调用失败`, null, true)
  }
  switch (error.kind) {
    case 'http-status': {
      const status = typeof error.status === 'number' ? error.status : null
      if (status === 401 || status === 403) {
        return err('unauthorized', `${endpoint} 未授权`, status, false)
      }
      if (status === 404) {
        return err('not-found', `${endpoint} 不存在`, status, false)
      }
      if (status === 429) {
        return err('rate-limited', `${endpoint} 被限流`, status, true)
      }
      if (status !== null && status >= 500) {
        return err('server', `${endpoint} 服务端错误`, status, true)
      }
      return err('bad-response', `${endpoint} 请求被拒绝`, status, false)
    }
    case 'timeout':
      return err('timeout', `${endpoint} 超过 ${CONSUME_TIMEOUT_MS}ms 未返回，结果未知`, null, false)
    case 'aborted':
      return err('aborted', `${endpoint} 已取消`, null, false)
    case 'protocol':
      return err('bad-response', `${endpoint} 响应不是约定格式`, null, false)
    default:
      return err('network', `${endpoint} 网络失败`, null, true)
  }
}

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '')

const joinUrl = (baseUrl: string, path: string, query?: Readonly<Record<string, string>>): string => {
  const base = trimTrailingSlash(baseUrl.trim())
  const withPath = `${base}${path.startsWith('/') ? path : `/${path}`}`
  if (query === undefined) {
    return withPath
  }
  const parts: string[] = []
  for (const [key, value] of Object.entries(query)) {
    if (value === '') {
      continue
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  }
  return parts.length === 0 ? withPath : `${withPath}?${parts.join('&')}`
}

type JsonCall = { readonly status: number; readonly data: unknown }

type RequestInit_ = {
  readonly method?: 'GET' | 'POST'
  readonly body?: unknown
}

const requestJson = async (
  deps: ConsumeGatewayDeps,
  endpoint: string,
  path: string,
  init: RequestInit_ = {},
  query?: Readonly<Record<string, string>>
): Promise<ConsumeResult<JsonCall>> => {
  const token = deps.accessToken()
  if (token === null || token.trim() === '') {
    return { ok: false, error: err('unauthorized', `未登录，未发起 ${endpoint} 请求`, null, false) }
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token.trim()}`,
  }
  const request: NetworkRequest = {
    url: joinUrl(deps.baseUrl, path, query),
    method: init.method ?? 'GET',
    headers,
    timeoutMs: CONSUME_TIMEOUT_MS,
  }
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    request.body = JSON.stringify(init.body)
  }
  try {
    const response = await deps.network.fetchJson(request)
    return { ok: true, value: { status: response.status, data: response.data } }
  } catch (error) {
    return { ok: false, error: classify(error, endpoint) }
  }
}

// ───────────────────────────── 响应归一化 ─────────────────────────────

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const pickString = (record: Record<string, unknown> | null, keys: readonly string[]): string | null => {
  if (record === null) {
    return null
  }
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return null
}

const pickNumber = (record: Record<string, unknown> | null, keys: readonly string[]): number | null => {
  if (record === null) {
    return null
  }
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number.parseFloat(value)
      if (Number.isFinite(parsed)) {
        return parsed
      }
    }
  }
  return null
}

const pickTimestamp = (record: Record<string, unknown> | null, keys: readonly string[]): number | null => {
  const value = pickNumber(record, keys)
  if (value === null) {
    return null
  }
  // 秒级时间戳（10 位）统一抬到毫秒：服务端两种都有，别让它显示成 1970
  return value > 0 && value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

const pickList = (value: unknown): readonly unknown[] | null => (Array.isArray(value) ? value : null)

/** 金额：优先按「元」的字段，其次按「分」的字段换算。**单位假设写在名字上**，不靠猜 */
const pickAmountYuan = (record: Record<string, unknown> | null): number | null => {
  const yuan = pickNumber(record, ['amountYuan', 'amount_yuan', 'amount', 'price'])
  if (yuan !== null) {
    return yuan
  }
  const fen = pickNumber(record, ['amountFen', 'amount_fen', 'total_fee', 'totalFee'])
  return fen === null ? null : fen / 100
}

const badResponse = <T>(endpoint: string, detail: string): ConsumeResult<T> => ({
  ok: false,
  error: err('bad-response', `${endpoint} 响应缺字段：${detail}`, null, false),
})

/**
 * 服务端响应信封解包（服务端实测形态：扁平 `{ code, message, data }`）。
 *
 * 三种形态都要兼容：
 *   1. `{ code: 0, message: 'success', data: {...} }` → 取 `data`（`/api/v1/keys` 的真实返回）；
 *   2. 顶层直出（现有单测 fixture：`{ key }` / `{ items }`）→ 原样返回；
 *   3. `{ code: <非 0>, message: '...' }` → 业务错误。
 *
 * `message` **不进错误文案**：那是服务端返回的不可信正文（可能回显卡密 / 令牌），
 * 只把数字 `code` 记进 message，便于排查又不夹带正文。
 */
type UnwrappedPayload =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: ConsumeGatewayError }

const unwrapEnvelope = (data: unknown, endpoint: string): UnwrappedPayload => {
  const record = asRecord(data)
  const code = record === null ? null : record['code']
  if (record === null || typeof code !== 'number' || !Number.isFinite(code)) {
    return { ok: true, value: data }
  }
  if (code !== 0) {
    return {
      ok: false,
      error: err('bad-response', `${endpoint} 业务错误（code=${Math.round(code)}）`, null, false),
    }
  }
  // `code === 0` 但没有 `data` 字段：把整个对象当载荷（扁平形态兼容）
  return { ok: true, value: 'data' in record ? record['data'] : record }
}

/** 单条 Key 条目的字段提取（信封解包之后调用） */
const keyViewOf = (entry: Record<string, unknown>, source: 'issued' | 'existing'): ConsumeResult<ConsumeKeyView> => {
  const secret = pickString(entry, ['key', 'secret', 'apiKey', 'api_key'])
  if (secret === null) {
    return badResponse<ConsumeKeyView>('keys', 'key')
  }
  const declaredTail = pickString(entry, ['tail', 'keyTail', 'key_tail'])
  const tail = declaredTail === null ? secret.slice(-4) : declaredTail.slice(-4)
  return {
    ok: true,
    value: {
      secret,
      tail,
      issuedAtMs: pickTimestamp(entry, ['issuedAtMs', 'issued_at_ms', 'issuedAt', 'createdAtMs', 'created_at']),
      source,
    },
  }
}

/** 「服务端还没有可用 Key」= `not-found`（不是响应损坏）：调用方据此去领取新建 */
const keyNotFound = (): ConsumeResult<ConsumeKeyView> => ({
  ok: false,
  error: err('not-found', 'keys 服务端没有可用的托管 Key', null, false),
})

/**
 * 归一化托管 Key。
 *
 * 服务端 `GET /api/v1/keys` 的真实形态是 `{ code: 0, data: { items: [...] } }` ——
 * Key 在 `data.items[]` 里，**不在顶层**；同时保留对「顶层直接有 key」的兼容（单测 fixture）。
 * 列表里优先取 `status === 'active'` 的第一条，没有 active 就取第一条；
 * 列表为空或拿不到任何条目 = 还没领过，返回 `not-found`（接口注释一直这么承诺）。
 */
const normalizeKey = (data: unknown, source: 'issued' | 'existing'): ConsumeResult<ConsumeKeyView> => {
  const unwrapped = unwrapEnvelope(data, 'keys')
  if (!unwrapped.ok) {
    return { ok: false, error: unwrapped.error }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list = pickList(payload) ?? pickList(record === null ? null : record['items'])

  if (list !== null) {
    const entries: Record<string, unknown>[] = []
    for (const item of list) {
      const entry = asRecord(item)
      if (entry !== null) {
        entries.push(entry)
      }
    }
    if (entries.length === 0) {
      return keyNotFound()
    }
    const active = entries.find((entry) => pickString(entry, ['status', 'state']) === 'active')
    return keyViewOf(active ?? entries[0], source)
  }

  if (record === null || pickString(record, ['key', 'secret', 'apiKey', 'api_key']) === null) {
    return keyNotFound()
  }
  return keyViewOf(record, source)
}

const normalizeOrder = (data: unknown): ConsumeOrderView | null => {
  // 同一份信封口径：`{ code, data }` 与顶层直出都能认；业务错误当作「拿不到条目」
  const unwrapped = unwrapEnvelope(data, 'orders')
  const record = unwrapped.ok ? asRecord(unwrapped.value) : null
  const orderId = pickString(record, ['orderId', 'order_id', 'id'])
  if (orderId === null) {
    return null
  }
  return {
    orderId,
    planId: pickString(record, ['planId', 'plan_id']) ?? '',
    status: pickString(record, ['status', 'state']) ?? 'unknown',
    amountYuan: pickAmountYuan(record) ?? 0,
    createdAtMs: pickTimestamp(record, ['createdAtMs', 'created_at_ms', 'createdAt', 'created_at']),
    updatedAtMs: pickTimestamp(record, ['updatedAtMs', 'updated_at_ms', 'updatedAt', 'updated_at', 'paidAt']),
  }
}

const normalizeOrderPage = (
  data: unknown,
  query: Required<Pick<ConsumeOrderQuery, 'page' | 'pageSize'>>
): ConsumeResult<ConsumeOrderPage> => {
  const unwrapped = unwrapEnvelope(data, 'orders')
  if (!unwrapped.ok) {
    return { ok: false, error: unwrapped.error }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list = pickList(payload) ?? pickList(record === null ? null : record.items) ?? pickList(record === null ? null : record.list) ?? pickList(record === null ? null : record.orders) ?? pickList(record === null ? null : record.data)
  if (list === null) {
    return badResponse<ConsumeOrderPage>('orders', 'items')
  }
  const items: ConsumeOrderView[] = []
  for (const entry of list) {
    const order = normalizeOrder(entry)
    if (order !== null) {
      items.push(order)
    }
  }
  const total = pickNumber(record, ['total', 'count', 'totalCount'])
  const page = pickNumber(record, ['page', 'current']) ?? query.page
  const pageSize = pickNumber(record, ['pageSize', 'page_size', 'size', 'limit']) ?? query.pageSize
  return {
    ok: true,
    value: {
      items,
      page: Math.round(page),
      pageSize: Math.round(pageSize),
      total: total === null ? null : Math.round(total),
      hasMore: total === null ? items.length >= pageSize : Math.round(page) * Math.round(pageSize) < Math.round(total),
    },
  }
}

const normalizeUsage = (data: unknown): ConsumeResult<ConsumeUsageView> => {
  const unwrapped = unwrapEnvelope(data, 'usage')
  if (!unwrapped.ok) {
    return { ok: false, error: unwrapped.error }
  }
  const record = asRecord(unwrapped.value)
  const points = pickNumber(record, ['points', 'usedPoints', 'used_points', 'used'])
  if (points === null) {
    return badResponse<ConsumeUsageView>('usage', 'points')
  }
  return {
    ok: true,
    value: {
      points,
      requests: pickNumber(record, ['requests', 'requestCount', 'request_count']),
      periodStartMs: pickTimestamp(record, ['periodStartMs', 'period_start', 'since']),
      periodEndMs: pickTimestamp(record, ['periodEndMs', 'period_end', 'until']),
    },
  }
}

const normalizeHistory = (
  data: unknown
): { readonly found: boolean; readonly points: number | null; readonly orderId: string | null } => {
  const unwrapped = unwrapEnvelope(data, 'redeem-history')
  if (!unwrapped.ok) {
    // 业务错误 = 查不到这一笔：保守落「未到账」，交给 `pending` 语义（绝不当成已到账）
    return { found: false, points: null, orderId: null }
  }
  const payload = unwrapped.value
  const record = asRecord(payload)
  const list = pickList(payload) ?? pickList(record === null ? null : record.items) ?? pickList(record === null ? null : record.records) ?? pickList(record === null ? null : record.history)
  const first = list !== null && list.length > 0 ? list[0] : record
  const entry = asRecord(first)
  if (entry === null) {
    return { found: false, points: null, orderId: null }
  }
  const points = pickNumber(entry, ['points', 'creditPoints', 'credit_points', 'amount'])
  const orderId = pickString(entry, ['orderId', 'order_id'])
  const status = pickString(entry, ['status', 'state'])
  const found =
    points !== null ||
    orderId !== null ||
    status === 'credited' ||
    status === 'fulfilled' ||
    status === 'succeeded'
  return { found, points, orderId }
}

// ───────────────────────────── 工厂 ─────────────────────────────

/**
 * 新建托管 Key 的请求体（`POST /api/v1/keys`）**必须带 `name`**：
 * 服务端 `CreateAPIKeyRequest.Name` 是 required，传 `{}` 会被 400 拒掉
 * （实测：`Field validation for 'Name' failed on the 'required' tag`）。
 * 带随机后缀是避免服务端按名字重名；不引入依赖，用 `Date.now()` + `Math.random()`。
 */
const managedKeyName = (): string => {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 10)}`
  return suffix === '' ? 'jingluo-mobile' : `jingluo-mobile-${suffix}`
}

export const createConsumeCommercialGateway = (deps: ConsumeGatewayDeps): ConsumeCommercialGateway => {
  const fetchHistory = async (
    requestId: string
  ): Promise<ConsumeResult<{ readonly found: boolean; readonly points: number | null; readonly orderId: string | null }>> => {
    const call = await requestJson(deps, 'redeem-history', CONSUME_PATHS.redeemHistory, {}, { requestId })
    if (!call.ok) {
      return call
    }
    return { ok: true, value: normalizeHistory(call.value.data) }
  }

  const listOrders = async (query: ConsumeOrderQuery = {}): Promise<ConsumeResult<ConsumeOrderPage>> => {
    const page = query.page !== undefined && query.page > 0 ? Math.floor(query.page) : 1
    const pageSize =
      query.pageSize !== undefined && query.pageSize > 0 ? Math.min(Math.floor(query.pageSize), 100) : 20
    const params: Record<string, string> = { page: String(page), pageSize: String(pageSize) }
    if (typeof query.status === 'string' && query.status.trim() !== '') {
      params.status = query.status.trim()
    }
    const call = await requestJson(deps, 'orders', CONSUME_PATHS.orders, {}, params)
    if (!call.ok) {
      return call
    }
    return normalizeOrderPage(call.value.data, { page, pageSize })
  }

  return {
    async claimManagedKey() {
      const call = await requestJson(deps, 'keys', CONSUME_PATHS.keys, {
        method: 'POST',
        body: { name: managedKeyName() },
      })
      if (!call.ok) {
        return call
      }
      return normalizeKey(call.value.data, 'issued')
    },

    async fetchManagedKey() {
      const call = await requestJson(deps, 'keys', CONSUME_PATHS.keys)
      if (!call.ok) {
        return call
      }
      return normalizeKey(call.value.data, 'existing')
    },

    async createOrder(input) {
      const call = await requestJson(deps, 'orders', CONSUME_PATHS.orders, {
        method: 'POST',
        body: { planId: input.planId, amountYuan: input.amountYuan, requestId: input.requestId },
      })
      if (!call.ok) {
        return call
      }
      const order = normalizeOrder(call.value.data)
      return order === null ? badResponse<ConsumeOrderView>('orders', 'orderId') : { ok: true, value: order }
    },

    async fetchOrder(orderId) {
      const call = await requestJson(deps, 'orders', `${CONSUME_PATHS.orders}/${encodeURIComponent(orderId)}`)
      if (!call.ok) {
        return call
      }
      const order = normalizeOrder(call.value.data)
      return order === null ? badResponse<ConsumeOrderView>('orders', 'orderId') : { ok: true, value: order }
    },

    listOrders,

    async fetchLatestPendingOrder() {
      const page = await listOrders({ status: PENDING_REDEEM_ORDER_STATUS, page: 1, pageSize: 1 })
      if (!page.ok) {
        return page
      }
      const first = page.value.items.length > 0 ? page.value.items[0] : null
      return { ok: true, value: first === null ? null : first }
    },

    async redeem(input) {
      const body: Record<string, unknown> = {
        cardNo: input.cardNo.trim(),
        requestId: input.requestId,
      }
      if (typeof input.orderId === 'string' && input.orderId.trim() !== '') {
        body.orderId = input.orderId.trim()
      }
      const call = await requestJson(deps, 'redeem', CONSUME_PATHS.redeem, { method: 'POST', body })
      if (!call.ok) {
        return call
      }

      const record = asRecord(call.value.data)
      const points = pickNumber(record, ['points', 'creditPoints', 'credit_points'])
      const accepted = call.value.status !== 202
      if (accepted) {
        return {
          ok: true,
          value: {
            accepted: true,
            pending: false,
            points,
            requestId: input.requestId,
            reconciled: false,
            historyFound: false,
          },
        }
      }

      // 202：处理中。**不重试**，先核对历史再下结论 —— 重试会把同一笔兑换打成两笔
      const history = await fetchHistory(input.requestId)
      const found = history.ok ? history.value : { found: false, points: null, orderId: null }
      return {
        ok: true,
        value: {
          accepted: true,
          pending: !found.found,
          points: found.points,
          requestId: input.requestId,
          reconciled: true,
          historyFound: found.found,
        },
      }
    },

    async fetchUsage() {
      const call = await requestJson(deps, 'usage', CONSUME_PATHS.usage)
      if (!call.ok) {
        return call
      }
      return normalizeUsage(call.value.data)
    },
  }
}

/** 推理地址**同源派生**：内置服务的 baseUrl 与消费服务同一主机 + 同一前缀，不另配一份 */
export const deriveInferenceBaseUrl = (consumeBaseUrl: string): string => {
  const base = trimTrailingSlash(consumeBaseUrl.trim())
  return base === '' ? '' : `${base}/v1`
}
