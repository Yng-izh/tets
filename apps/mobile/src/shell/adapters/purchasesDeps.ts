/**
 * F11 purchases 的真实端口接线（W15-02 子项 A）。
 *
 * 四块依赖：
 *   · `gateway: OrderGateway` —— 基于 `createConsumeCommercialGateway` + `createConsumeTransport`，
 *     并在 `orders_cache` 表里做服务端订单投影缓存；
 *   · `ledger: Ledger` —— `createLedger()` 幂等键台账；
 *   · `clock: ClockPort` (`{ nowMs(): number }`)；
 *   · `wallet: BalanceRefreshPort` —— 支付/对账/恢复后只发信号通知钱包刷新余额，不直接加分。
 */
import {
  ALL_ORDER_STATUSES,
  createLedger,
  type BalanceRefreshPort,
  type ClockPort,
  type Ledger,
  type OrderCallOutcome,
  type OrderGateway,
  type OrderStatus,
  type PurchaseErrorBody,
  type PurchasesDeps,
  type ServerOrder,
} from '../../../../../src/features/purchases/index.js'
import {
  createConsumeCommercialGateway,
  type ConsumeCommercialGateway,
  type ConsumeGatewayError,
  type ConsumeOrderView,
} from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import {
  createConsumeTransport,
  type ConsumeTransport,
} from '../../../../../src/infrastructure/providers/index.js'
import type { SqliteDriverPort } from '../../../../../src/infrastructure/storage/sqlite/driver.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import { createSqlExecutor } from './sql.js'
import { DEFAULT_WALLET_ACCOUNT_ID } from './walletDeps.js'

const ORDERS_CACHE_SCHEMA_VERSION = 1

const toOrderStatus = (raw: string): OrderStatus =>
  (ALL_ORDER_STATUSES as readonly string[]).includes(raw) ? (raw as OrderStatus) : 'created'

const toServerOrder = (view: ConsumeOrderView): ServerOrder => ({
  orderId: view.orderId,
  planId: view.planId,
  status: toOrderStatus(view.status),
  amountYuan: view.amountYuan,
  updatedAtMs: view.updatedAtMs ?? view.createdAtMs,
})

const mapCommercialOrderError = (error: ConsumeGatewayError): OrderCallOutcome<never> => {
  if (error.kind === 'timeout') {
    return { kind: 'timeout' }
  }
  const kindMap: Record<ConsumeGatewayError['kind'], PurchaseErrorBody['kind']> = {
    unauthorized: 'server',
    'not-found': 'unknownOrder',
    network: 'network',
    timeout: 'timeoutUnknown',
    aborted: 'network',
    server: 'server',
    'rate-limited': 'rateLimited',
    'bad-response': 'badResponse',
  }
  return {
    kind: 'failed',
    error: {
      kind: kindMap[error.kind] ?? 'network',
      message: error.message,
      ...(error.status === null ? {} : { status: error.status }),
    },
  }
}

export type MobileOrderGatewayInput = {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly driver?: SqliteDriverPort
  readonly readAccessToken?: () => string | null
  readonly refreshOnce?: () => Promise<{ readonly accessToken: string } | null>
  readonly onSessionLost?: () => void
  readonly readAccountId?: () => string
  readonly nowMs?: () => number
  readonly commercial?: ConsumeCommercialGateway
  readonly transport?: ConsumeTransport
}

export const createMobileOrderGateway = (input: MobileOrderGatewayInput): OrderGateway => {
  const nowMs = input.nowMs ?? Date.now
  const readAccessToken = input.readAccessToken ?? (() => null)
  const readAccountId = input.readAccountId ?? (() => DEFAULT_WALLET_ACCOUNT_ID)
  const executor = input.driver !== undefined ? createSqlExecutor(input.driver) : null

  const cacheOrder = async (order: ServerOrder): Promise<void> => {
    if (executor === null) {
      return
    }
    const accountId = readAccountId().trim() || DEFAULT_WALLET_ACCOUNT_ID
    await executor.exec(
      'INSERT OR REPLACE INTO orders_cache (account_id, order_id, payload, fetched_at, schema_version) VALUES (?, ?, ?, ?, ?)',
      [accountId, order.orderId, JSON.stringify(order), nowMs(), ORDERS_CACHE_SCHEMA_VERSION],
    )
  }

  const commercial =
    input.commercial ??
    createConsumeCommercialGateway({
      network: input.network,
      baseUrl: input.baseUrl,
      accessToken: readAccessToken,
    })

  const transport =
    input.transport ??
    createConsumeTransport({
      network: input.network,
      baseUrl: input.baseUrl,
      readAccessToken,
      refreshOnce: input.refreshOnce ?? (async () => null),
      onSessionLost: input.onSessionLost ?? (() => undefined),
    })

  return {
    createOrder: async (req): Promise<OrderCallOutcome<ServerOrder>> => {
      const res = await commercial.createOrder(req)
      if (!res.ok) {
        return mapCommercialOrderError(res.error)
      }
      const order = toServerOrder(res.value)
      await cacheOrder(order)
      return { kind: 'ok', value: order }
    },
    fetchOrder: async (orderId): Promise<OrderCallOutcome<ServerOrder>> => {
      const res = await commercial.fetchOrder(orderId)
      if (!res.ok) {
        return mapCommercialOrderError(res.error)
      }
      const order = toServerOrder(res.value)
      await cacheOrder(order)
      return { kind: 'ok', value: order }
    },
    requestPay: async (orderId, requestId): Promise<OrderCallOutcome<{ payUrl: string; status: OrderStatus }>> => {
      const token = readAccessToken()
      if (token === null || token.trim() === '') {
        return {
          kind: 'failed',
          error: { kind: 'server', message: '未登录，无法发起支付请求' },
        }
      }
      const res = await transport.call<Record<string, unknown>>({
        method: 'POST',
        path: `/api/v1/orders/${encodeURIComponent(orderId)}/pay`,
        body: { requestId },
      })
      if (!res.ok) {
        if (res.kind === 'timeout') {
          return { kind: 'timeout' }
        }
        return {
          kind: 'failed',
          error: {
            kind: res.kind === 'parse' ? 'badResponse' : res.kind === 'http' ? 'server' : 'network',
            message: res.message,
            ...(res.status === null ? {} : { status: res.status }),
          },
        }
      }
      const record = typeof res.data === 'object' && res.data !== null ? (res.data as Record<string, unknown>) : {}
      const payUrl =
        typeof record.payUrl === 'string' && record.payUrl.trim() !== ''
          ? record.payUrl.trim()
          : typeof record.pay_url === 'string' && record.pay_url.trim() !== ''
            ? record.pay_url.trim()
            : ''
      if (payUrl === '') {
        return {
          kind: 'failed',
          error: { kind: 'badResponse', message: '服务端支付响应缺少 payUrl' },
        }
      }
      const rawStatus = typeof record.status === 'string' ? record.status : 'paying'
      return {
        kind: 'ok',
        value: {
          payUrl,
          status: toOrderStatus(rawStatus),
        },
      }
    },
  }
}

export type MobilePurchasesDepsInput = MobileOrderGatewayInput & {
  readonly clock?: ClockPort
  readonly ledger?: Ledger
  readonly wallet?: BalanceRefreshPort
  readonly onBalanceRefreshRequested?: (reason: 'paymentCallback' | 'reconcile' | 'restore') => void
}

export const createMobilePurchasesDeps = (input: MobilePurchasesDepsInput): PurchasesDeps => {
  const inputClock = input.clock
  const nowMs = inputClock ? () => inputClock.nowMs() : (input.nowMs ?? Date.now)
  const clock: ClockPort = inputClock ?? { nowMs }
  const ledger = input.ledger ?? createLedger()
  const wallet: BalanceRefreshPort = input.wallet ?? {
    requestBalanceRefresh: (reason) => {
      input.onBalanceRefreshRequested?.(reason)
    },
  }
  return {
    gateway: createMobileOrderGateway({ ...input, nowMs }),
    ledger,
    clock,
    wallet,
  }
}
