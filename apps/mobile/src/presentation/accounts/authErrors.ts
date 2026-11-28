/**
 * 账号界面的错误分类（W14-02 子项 A1）。
 *
 * 存在的理由只有一条：**不许把所有失败都说成「账号或密码错误」**。
 * 服务端 500 的时候告诉用户密码错，用户会做三件事：反复改密码、反复试旧密码、打电话给客服说
 * 「你们把我密码改了」。这三件事全都是被界面误导出来的。
 *
 * 所以这里把账号域返回的 `AccountErrorBody`（W13 的契约，kind + status + message）**重新分类**成
 * 「用户能据此采取行动」的类别，再由界面用类别挑文案。分类函数是纯函数：
 * 同一份错误体永远得到同一个类别，不读时钟、不发请求、不进日志。
 *
 * 细化程度：登录页只显示四类（凭据 / 网络 / 服务端维护 / 未知），但**分类本身更细** ——
 * 因为注册页要把「邮箱已注册」「注册通道关闭」「限流」这些单独说出来，两步验证页要把
 * 「验证码错」和「服务端维护」分开。粗四类是登录页的展示口径，不是分类器的能力上限。
 */
import type { AccountErrorBody } from '../../../../../src/features/accounts/index.js'

/** 用户可据以行动的失败类别 */
export type AuthErrorCategory =
  /** 邮箱或密码不对（服务端明确这么说时才算） */
  | 'credentials'
  /** 网络不可达 / 超时：本机到服务端这一段出了问题 */
  | 'network'
  /** 服务端不可用或正在维护（5xx / 无状态码的 server 类错误） */
  | 'maintenance'
  /** 限流（429）：与内容对错无关，重试太快 */
  | 'rateLimited'
  /** 验证码错 / 过期（只用于「提交验证码」这一步） */
  | 'verification'
  /** 邮箱已被注册 */
  | 'emailTaken'
  /** 注册通道关闭（403 的一种） */
  | 'registerClosed'
  /** 账号被停用（403 的一种） */
  | 'suspended'
  /** 会话失效，需要重新登录 */
  | 'sessionExpired'
  /** 客户端提交的内容不合要求（400 / 422） */
  | 'badInput'
  /** 功能未开放（例如绑定接口不在白名单里） */
  | 'unsupported'
  /** 结果因会话换代被丢弃：**不该弹给用户**，界面静默处理 */
  | 'superseded'
  /** 归不进以上任何一类的兜底 */
  | 'unknown'

/** 登录页只显示这四类（任务书口径） */
export type LoginErrorGroup = 'credentials' | 'network' | 'maintenance' | 'unknown'

const FORBIDDEN_COPY_HINTS = [
  { re: /注册通道已关闭|注册已关闭|注册关闭|不可注册|registration is closed/i, category: 'registerClosed' as const },
  { re: /停用|封禁|冻结|suspended|banned/i, category: 'suspended' as const },
]

/** 「本版本没有这个能力」的标记（控制器在网关联不上时喂的那一条；见 `authScreenControllers.ts`） */
const UNSUPPORTED_HINTS = /unsupported|not[\s-]?supported|暂不支持|不支持该|no endpoint/i

/** 服务端把「验证码错」写在 message 里时的识别（只在 400/422 这种「内容不合要求」分支里用） */
const VERIFY_CODE_HINTS = /验证码|verification\s*code|otp|one[\s-]?time\s*code/i

/**
 * 错误体 → 用户可行动的类别。**不看具体文案的措辞**，只看 `kind` + `status`，
 * 唯一的例外是 403（服务端只给了 message，`kind` 一律是 `server`）与 400/422 的验证码提示。
 */
export const classifyAuthError = (body: AccountErrorBody | null | undefined): AuthErrorCategory => {
  if (body === null || body === undefined) {
    return 'unknown'
  }
  const status = body.status
  switch (body.kind) {
    case 'network':
      return 'network'
    case 'invalidCredentials':
      return 'credentials'
    case 'emailTaken':
      return 'emailTaken'
    case 'rateLimited':
      return 'rateLimited'
    case 'noSession':
    case 'notStored':
      return 'sessionExpired'
    case 'staleResult':
      // 会话换代把结果丢了：这不是用户造成的，界面不许弹错
      return 'superseded'
    case 'server': {
      // 403 只会来自「注册关闭 / 停用 / 无权限」，靠服务端给的那句话再分一次
      if (status === 403) {
        for (const hint of FORBIDDEN_COPY_HINTS) {
          if (hint.re.test(body.message)) {
            return hint.category
          }
        }
        return 'unknown'
      }
      // 5xx 与「没给状态码的服务端错误」都算维护：宁可说服务端暂时不可用，也不能说用户凭据错
      if (status === undefined || status >= 500) {
        return 'maintenance'
      }
      return 'unknown'
    }
    case 'badResponse': {
      // 「这个能力本版本没有」必须能被单独说出来：控制器在网关扩展面接不上时喂的正是
      // `{kind:'badResponse', message:'unsupported'}`，落到 badInput 会被显示成「输入有误」，
      // 用户就会去改邮箱改密码，而实际问题跟他的输入毫无关系。
      if (UNSUPPORTED_HINTS.test(body.message)) {
        return 'unsupported'
      }
      if (status === 400 || status === 422) {
        return VERIFY_CODE_HINTS.test(body.message) ? 'verification' : 'badInput'
      }
      // 401 落在 badResponse 的极少数情况：登录类调用里它就是凭据问题
      if (status === 401) {
        return 'credentials'
      }
      return 'badInput'
    }
    default:
      return 'unknown'
  }
}

/**
 * 「提交验证码」这一步的错误分类。
 *
 * 为什么单独一层：服务端对「验证码错」和「密码错」常常回同一个 400/401，在**这一步**里
 * 两者都只能是「验证码错」（此时密码早就通过了）。但限流、网络、维护、注册关闭、停用
 * **必须原样保留** —— 把 429 显示成「验证码错误」会让用户一直重发，一直被限，永远出不来。
 */
export const classifyVerifyCodeError = (body: AccountErrorBody | null | undefined): AuthErrorCategory => {
  const base = classifyAuthError(body)
  switch (base) {
    case 'credentials':
    case 'badInput':
    case 'verification':
      return 'verification'
    default:
      return base
  }
}

/** 两步验证页的错误分类：与验证码同一套口径（密码在第一步已经过了） */
export const classifyTwoFactorError = classifyVerifyCodeError

/**
 * 登录页的展示分组：把细分类别压成任务书要求的四类。
 * `rateLimited` / `registerClosed` / `suspended` / `sessionExpired` / `superseded` 这些
 * 在登录页不会凭空出现；真出现了也归到「未知」，但它们的**文案键**必须走自己的类别
 * （见 `errorCopyKey`），否则用户看到的是「未知」而不是「注册已关闭」。
 */
export const groupLoginError = (category: AuthErrorCategory): LoginErrorGroup => {
  switch (category) {
    case 'credentials':
      return 'credentials'
    case 'network':
      return 'network'
    case 'maintenance':
      return 'maintenance'
    default:
      return 'unknown'
  }
}

/** 类别 → i18n 键（`src/i18n/fragments/w14-02.ts`） */
const COPY_KEY: Record<AuthErrorCategory, string> = {
  credentials: 'auth.error.credentials',
  network: 'auth.error.network',
  maintenance: 'auth.error.maintenance',
  rateLimited: 'auth.error.rateLimited',
  verification: 'auth.error.verification',
  emailTaken: 'auth.error.emailTaken',
  registerClosed: 'auth.error.registerClosed',
  suspended: 'auth.error.suspended',
  sessionExpired: 'auth.error.sessionExpired',
  badInput: 'auth.error.badInput',
  unsupported: 'auth.error.unsupported',
  superseded: '',
  unknown: 'auth.error.unknown',
}

/** 类别对应的文案键；`superseded` 返回空串（界面据此**不显示**任何错误）。 */
export const errorCopyKey = (category: AuthErrorCategory | null): string =>
  category === null ? '' : COPY_KEY[category]

/** 服务端要求进入 2FA 挑战（这不是错误，而是下一步流程的信号） */
export const isTwoFactorChallenge = (
  body: AccountErrorBody | null | undefined,
): body is AccountErrorBody & { readonly twoFactorRequired?: boolean; readonly challengeToken?: string } => {
  if (body === null || body === undefined) {
    return false
  }
  if (body.twoFactorRequired === true) {
    return true
  }
  return typeof body.challengeToken === 'string' && body.challengeToken.trim() !== ''
}

/** 从 2FA 挑战响应体中读取挑战票据（无票据但标记了 twoFactorRequired 时返回空串） */
export const readTwoFactorChallengeToken = (body: AccountErrorBody | null | undefined): string | null => {
  if (!isTwoFactorChallenge(body)) {
    return null
  }
  return typeof body.challengeToken === 'string' ? body.challengeToken.trim() : ''
}

/** 该类别是否必须静默（不弹错、不写错误条） */
export const isSilentError = (category: AuthErrorCategory | null): boolean => category === 'superseded'
