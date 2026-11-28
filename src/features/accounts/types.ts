/**
 * 账号域（F05）的类型契约。
 *
 * 为什么把 token 与模型 Key 拆成两个槽（`token` / `modelKey`）：
 * token 是**服务端签发**的会话凭据，退出登录 / 切账号那一刻起就必须失效；
 * 模型 Key 是**用户自己填**的第三方凭据，生命周期跟着「它属于哪个账号」走。
 * 两者合成一个槽会同时踩两个坑：退出登录顺手清掉用户填的模型 Key，或者切号之后
 * 仍拿着上一个账号的 Key 发请求（串号）。所以这里在类型层面就把两个槽分开，
 * 任何一处写入都只能命中其中一个槽（见 `pure/sessionMachine.ts` 的 apply* 函数）。
 */

/** 会话相位。`authenticating` 同时覆盖登录、注册与切账号（三者都会换代）。 */
export type AccountPhase = 'signedOut' | 'authenticating' | 'signedIn' | 'refreshing'

export interface AccountIdentity {
  readonly accountId: string
  readonly email: string
  readonly displayName: string
}

/** 认证 token 槽：只放服务端签发的凭据 */
export interface TokenSlot {
  readonly accessToken: string
  readonly refreshToken: string | null
  /** 绝对过期时刻（毫秒）；由服务端 expires_in 与注入时钟共同算出，不在这里读时钟 */
  readonly expiresAtMs: number
}

/** 模型 Key 槽：只放用户自己的模型 Key，且必须写明归属账号 */
export interface ModelKeySlot {
  readonly ownerAccountId: string | null
  readonly key: string | null
}

/** 认证网关成功时回来的那一坨（服务端原始语义） */
export interface AuthTokens {
  readonly identity: AccountIdentity
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAtMs: number
}

/** 已落库的会话（token 槽 + 身份），用于切账号时把目标账号接回来 */
export interface StoredSession {
  readonly identity: AccountIdentity
  readonly token: TokenSlot
}

export interface SessionSnapshot {
  /** 会话代数：任何一次「换人」都 +1，在途请求靠它判断自己是不是旧代 */
  readonly epoch: number
  readonly phase: AccountPhase
  readonly identity: AccountIdentity | null
  readonly token: TokenSlot | null
  readonly modelKey: ModelKeySlot
  readonly lastError: AccountErrorBody | null
}

export type AccountErrorKind =
  | 'network'
  | 'invalidCredentials'
  | 'emailTaken'
  | 'rateLimited'
  | 'server'
  | 'badResponse'
  /** 结果回来时会话已经换代（退出 / 切号），该结果必须丢弃 */
  | 'staleResult'
  /** 本地没有该账号的会话，需要重新走登录 */
  | 'notStored'
  /** 当前没有可用会话 */
  | 'noSession'

export interface AccountErrorBody {
  readonly kind: AccountErrorKind
  readonly message: string
  readonly status?: number
  readonly challengeToken?: string
  readonly twoFactorRequired?: boolean
}

/** 账号域统一返回：**失败不抛**，一律显式 `ok: false`，让调用方决定文案与重试 */
export type AccountResult =
  | { readonly ok: true; readonly snapshot: SessionSnapshot }
  | { readonly ok: false; readonly error: AccountErrorBody }

export class AccountError extends Error {
  readonly kind: AccountErrorKind
  readonly status: number | null
  readonly challengeToken: string | undefined
  readonly twoFactorRequired: boolean | undefined

  constructor(body: AccountErrorBody) {
    super(body.message)
    this.name = 'AccountError'
    this.kind = body.kind
    this.status = body.status === undefined ? null : body.status
    this.challengeToken = body.challengeToken
    this.twoFactorRequired = body.twoFactorRequired
  }
}

export interface LoginInput {
  readonly email: string
  readonly password: string
}

export interface RegisterInput extends LoginInput {
  readonly displayName: string
}

/** 绑定第三方身份（手机号 / 微信）：绑定只影响身份，不动 token 槽 */
export interface BindInput {
  readonly provider: 'phone' | 'wechat'
  readonly assertion: string
}
