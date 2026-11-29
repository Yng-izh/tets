/**
 * F15 wallet 的真实端口接线（W15-02 子项 A）。
 *
 * 三块依赖：
 *   · `gateway: WalletGateway` —— 基于 `createConsumeCommercialGateway` + `createConsumeTransport`：
 *     - `fetchBalance()` 走 `/api/v1/user/profile` 读取服务端权威额度（1 元 = 1 额度）；
 *     - `fetchUsage()` 走 `commercialGateway.fetchUsage()`；
 *     - `redeem()` 走 `commercialGateway.redeem()`；
 *     - `claim()` 走 `/api/v1/legacy/claim`；
 *   · `store: BalanceProjectionStore` —— 落在 SQLite `wallet_cache` 表上（按 `account_id` 隔离）；
 *   · `clock: ClockPort` (`{ nowMs(): number }`)。
 */
import type {
  BalanceProjectionStore,
  ClaimOutcome,
   ClockPort,
  RedeemOutcome,
  UsagePage,
  WalletCallOutcome,
  WalletDeps,
  WalletErrorBody,
  WalletGateway,
} from '../../../../../src/features/wallet/index.js'
import type { WalletBalance } from '../../../../../src/features/wallet/types.js'
import {
  createConsumeCommercialGateway,
  type ConsumeCommercialGateway,
  type ConsumeGatewayError,
} from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import {
  createConsumeTransport,
  DEFAULT_CLAIM_PATH,
  toConsumeUser,
  type ConsumeCallResult,
  type ConsumeTransport,
} from '../../../../../src/infrastructure/providers/index.js'
import type { SqliteDriverPort } from '../../../../../src/infrastructure/storage/sqlite/driver.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import { createSqlExecutor } from './sql.js'

const WALLET_CACHE_SCHEMA_VERSION = 1
export const DEFAULT_WALLET_ACCOUNT_ID = 'default'

const mapCommercialError = (error: ConsumeGatewayError): WalletCallOutcome<never> => {
  if (error.kind === 'timeout') {
    return { kind: 'timeout' }
  }
  const kindMap: Record<ConsumeGatewayError['kind'], WalletErrorBody['kind']> = {
    unauthorized: 'unauthorized',
    'not-found': 'badResponse',
    network: 'network',
    timeout: 'timeout',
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

const mapTransportError = (result: Exclude<ConsumeCallResult<unknown>, { ok: true }>): WalletCallOutcome<never> => {
  if (result.kind === 'timeout') {
    return { kind: 'timeout' }
  }
  const kind: WalletErrorBody['kind'] =
    result.kind === 'session'
      ? 'unauthorized'
      : result.kind === 'parse'
        ? 'badResponse'
        : result.kind === 'http'
          ? result.status === 429
            ? 'rateLimited'
            : result.status !== null && result.status >= 500
              ? 'server'
              : 'badResponse'
          : 'network'
  return {
    kind: 'failed',
    error: {
      kind,
      message: result.message,
      ...(result.status === null ? {} : { status: result.status }),
    },
  }
}

export type MobileWalletGatewayInput = {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly readAccessToken?: () => string | null
  readonly refreshOnce?: () => Promise<{ readonly accessToken: string } | null>
  readonly onSessionLost?: () => void
  readonly nowMs?: () => number
  readonly commercial?: ConsumeCommercialGateway
  readonly transport?: ConsumeTransport
}

export const createMobileWalletGateway = (input: MobileWalletGatewayInput): WalletGateway => {
  const nowMs = input.nowMs ?? Date.now
  const readAccessToken = input.readAccessToken ?? (() => null)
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
    fetchBalance: async (): Promise<WalletCallOutcome<WalletBalance>> => {
      const token = readAccessToken()
      if (token === null || token.trim() === '') {
        return {
          kind: 'failed',
          error: { kind: 'unauthorized', message: '未登录，无法读取服务端账本余额' },
        }
      }
      const res = await transport.call<unknown>({
        method: 'GET',
        path: '/api/v1/user/profile',
      })
      if (!res.ok) {
        return mapTransportError(res)
      }
      const user = toConsumeUser(res.data)
      const fetchedAtMs = nowMs()
      const points = user?.balanceYuan ?? 0
      return {
        kind: 'ok',
        value: {
          points,
          serverRevision: `rev-${fetchedAtMs}`,
          fetchedAtMs,
        },
      }
    },

    fetchUsage: async (params): Promise<WalletCallOutcome<UsagePage>> => {
      const res = await commercial.fetchUsage()
      if (!res.ok) {
        return mapCommercialError(res.error)
      }
      const atMs = res.value.periodEndMs ?? nowMs()
      return {
        kind: 'ok',
        value: {
          records:
            params.limit <= 0
              ? []
              : [
                  {
                    id: `usage-${atMs}`,
                    atMs,
                    pointsDelta: -Math.abs(res.value.points),
                    reason: 'consume-usage',
                    orderId: null,
                  },
                ],
          nextCursor: null,
        },
      }
    },

    redeem: async ({ cardNo, requestId }): Promise<WalletCallOutcome<RedeemOutcome>> => {
      const res = await commercial.redeem({ cardNo, requestId })
      if (!res.ok) {
        return mapCommercialError(res.error)
      }
      const points = res.value.points ?? 0
      return {
        kind: 'ok',
        value: {
          points,
          pending: res.value.pending,
          balance: null,
          requestId: res.value.requestId,
        },
      }
    },

    claim: async ({ requestId }): Promise<WalletCallOutcome<ClaimOutcome>> => {
      const token = readAccessToken()
      if (token === null || token.trim() === '') {
        return {
          kind: 'failed',
          error: { kind: 'unauthorized', message: '未登录，无法认领历史额度' },
        }
      }
      const res = await transport.call<Record<string, unknown>>({
        method: 'POST',
        path: DEFAULT_CLAIM_PATH,
        body: { requestId },
      })
      if (!res.ok) {
        return mapTransportError(res)
      }
      const rawPoints =
        typeof res.data === 'object' && res.data !== null
          ? (res.data as Record<string, unknown>).points ?? (res.data as Record<string, unknown>).quota ?? 0
          : 0
      const points = typeof rawPoints === 'number' && Number.isFinite(rawPoints) ? rawPoints : 0
      return {
        kind: 'ok',
        value: {
          points,
          balance: null,
          requestId,
        },
      }
    },
  }
}

export const createSqlBalanceProjectionStore = (
  driver: SqliteDriverPort,
  readAccountId: () => string = () => DEFAULT_WALLET_ACCOUNT_ID,
  now: () => number = Date.now,
): BalanceProjectionStore => {
  const executor = createSqlExecutor(driver)
  const accountKey = (): string => {
    const id = readAccountId().trim()
    return id === '' ? DEFAULT_WALLET_ACCOUNT_ID : id
  }

  return {
    read: async (): Promise<WalletBalance | null> => {
      const rows = await executor.query<{ payload: string }>(
        'SELECT payload FROM wallet_cache WHERE account_id = ?',
        [accountKey()],
      )
      const raw = rows[0]?.payload
      if (raw === undefined) {
        return null
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return null
        }
        const record = parsed as Record<string, unknown>
        if (
          typeof record.points === 'number' &&
          Number.isFinite(record.points) &&
          typeof record.serverRevision === 'string' &&
          typeof record.fetchedAtMs === 'number' &&
          Number.isFinite(record.fetchedAtMs)
        ) {
          return {
            points: record.points,
            serverRevision: record.serverRevision,
            fetchedAtMs: record.fetchedAtMs,
          }
        }
        return null
      } catch {
        return null
      }
    },
    write: async (balance: WalletBalance): Promise<void> => {
      await executor.exec(
        'INSERT OR REPLACE INTO wallet_cache (account_id, payload, fetched_at, schema_version) VALUES (?, ?, ?, ?)',
        [accountKey(), JSON.stringify(balance), now(), WALLET_CACHE_SCHEMA_VERSION],
      )
    },
    clear: async (): Promise<void> => {
      await executor.exec('DELETE FROM wallet_cache WHERE account_id = ?', [accountKey()])
    },
  }
}

export type MobileWalletDepsInput = MobileWalletGatewayInput & {
  readonly driver: SqliteDriverPort
  readonly clock?: ClockPort
  readonly readAccountId?: () => string
}

export const createMobileWalletDeps = (input: MobileWalletDepsInput): WalletDeps => {
  const inputClock = input.clock
  const nowMs = inputClock ? () => inputClock.nowMs() : (input.nowMs ?? Date.now)
  const clock: ClockPort = inputClock ?? { nowMs }
  return {
    gateway: createMobileWalletGateway({ ...input, nowMs }),
    store: createSqlBalanceProjectionStore(input.driver, input.readAccountId, nowMs),
    clock,
  }
}
