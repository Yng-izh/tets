/**
 * 账号域（F05）的注入端口。
 *
 * 为什么全是端口而不是直接 `fetch` / `localStorage`：
 * 1. 用例要能在 Node 里断言「切号之后旧请求回来会不会写回」——这要求请求可被挂起、取消，
 *    只有把网关做成注入端口，测试才能拿着 deferred 手动决定谁先回来；
 * 2. 取消必须真的传到传输层（AbortSignal / CapacitorHttp 的 cancel），端口上的 `CancelSignal`
 *    就是那条线；账号域不自己起定时器、不自己读时钟，时间一律由 `ClockPort` 给。
 */
import type {
  AccountErrorBody,
  AccountIdentity,
  AuthTokens,
  BindInput,
  LoginInput,
  RegisterInput,
  StoredSession,
} from './types.js'

/** 可被取消的信号：传输层每读一次 `cancelled` 就知道要不要放弃这次请求 */
export interface CancelSignal {
  readonly cancelled: boolean
  onCancel(listener: () => void): () => void
}

export interface CancelScope extends CancelSignal {
  cancel(): void
}

/**
 * 一次可取消操作的作用域。
 * `cancel()` 只生效一次；注册顺序即回调顺序（后注册的监听器在取消时也会被调用）。
 */
export const createCancelScope = (): CancelScope => {
  const listeners: (() => void)[] = []
  let cancelled = false
  return {
    get cancelled(): boolean {
      return cancelled
    },
    onCancel(listener: () => void): () => void {
      if (cancelled) {
        listener()
        return () => undefined
      }
      listeners.push(listener)
      return (): void => {
        const at = listeners.indexOf(listener)
        if (at >= 0) {
          listeners.splice(at, 1)
        }
      }
    },
    cancel(): void {
      if (cancelled) {
        return
      }
      cancelled = true
      const pending = listeners.splice(0, listeners.length)
      for (const listener of pending) {
        listener()
      }
    },
  }
}

/**
 * 网关结果三态：成功 / 业务失败 / 被取消。
 * 「被取消」与「失败」必须分开：取消是**正常路径**（用户切号了），不该弹错误，也不该重试。
 */
export type GatewayOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly error: AccountErrorBody }
  | { readonly kind: 'cancelled' }

export interface AccountGateway {
  login(input: LoginInput, signal: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  register(input: RegisterInput, signal: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  refresh(refreshToken: string, signal: CancelSignal): Promise<GatewayOutcome<AuthTokens>>
  bind(input: BindInput, signal: CancelSignal): Promise<GatewayOutcome<AccountIdentity>>
}

/**
 * 会话持久化：token 槽与模型 Key 槽是**两个独立命名空间**。
 * 刻意不提供「按账号整块清空」之外的批量操作，避免有人写一个 `clearAll()` 把别的账号的 Key 一起抹掉。
 */
export interface SessionStorePort {
  readSession(accountId: string): Promise<StoredSession | null>
  writeSession(session: StoredSession): Promise<void>
  dropSession(accountId: string): Promise<void>
  readModelKey(accountId: string): Promise<string | null>
  writeModelKey(accountId: string, key: string | null): Promise<void>
  listAccountIds(): Promise<readonly string[]>
}

/**
 * 账号缓存（会话列表 / 草稿索引 / 首屏数据这类派生物）。
 * 切号与退出必须清掉上一个账号的缓存，否则下一个人登录会看到上一个人的会话。
 */
export interface AccountCachePort {
  /** 返回实际清掉的条目数，便于诊断「切号到底清干净了没有」 */
  clearAccount(accountId: string): Promise<number>
  clearAll(): Promise<number>
}

// 账号域刻意**没有**时钟端口：会话过期只由 `pure/selectors.ts` 的 `selectNeedsRefresh(snapshot, nowMs, skew)`
// 判断，nowMs 由调用方传入。少一个端口，就少一处「谁在偷偷读 Date.now」的可能。
