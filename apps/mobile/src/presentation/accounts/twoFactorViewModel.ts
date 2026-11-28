/**
 * 两步验证页 ViewModel（W14-02 子项 A3）：纯 `(state, event) -> state`。
 *
 * 流程本体是 `challenge_token`：一步登录失败/要求二步验证时，服务端给一张挑战票据，
 * 客户端拿「邮箱 + 6 位码 + challenge_token」去 `/api/v1/auth/login/2fa` 换正式 token。
 *
 * 两条口径：
 *   1. **challenge_token 是可选的**。W13 的 `ConsumeAuthGateway.login()` 目前**不会**把
 *      challenge_token 透传到返回值里（它只在 `loginWithTwoFactor` 的入参方向上被读取），
 *      所以本状态机允许票据为空串：空票据时服务端按「邮箱 + 码」二步验证处理。
 *      这是如实反映上游现状，不是漏做 —— 见 `W14-02-REPORT.md` 的「未覆盖」一节。
 *   2. **支持返回**。返回是一个**显式的意图**（`backRequested`），由屏幕层消费并跳回登录页；
 *      本文件不执行导航（ViewModel 不该知道路由）。消费必须清掉意图位（`backHandled`），
 *      否则用户回到登录页后又被弹回 2FA 页，形成来回弹跳。
 */
import type { AccountErrorBody } from '../../../../../src/features/accounts/index.js'

import { classifyTwoFactorError, errorCopyKey, isSilentError, type AuthErrorCategory } from './authErrors.js'
import { VERIFY_CODE_LENGTH, filterVerifyCode, validateVerifyCode } from './authValidation.js'

export interface TwoFactorViewState {
  readonly email: string
  /** 服务端给的挑战票据；空串 = 没有票据（按邮箱 + 码提交） */
  readonly challengeToken: string
  readonly code: string
  readonly codeError: string | null
  readonly submitting: boolean
  readonly errorCategory: AuthErrorCategory | null
  readonly duplicateSubmits: number
  /** 「返回上一步」的意图位，由屏幕层消费 */
  readonly backRequested: boolean
}

export type TwoFactorEvent =
  | { readonly type: 'codeChanged'; readonly value: string }
  | { readonly type: 'codeBlurred' }
  | { readonly type: 'submit' }
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null }
  | { readonly type: 'submitSucceeded' }
  | { readonly type: 'back' }
  | { readonly type: 'backHandled' }
  | { readonly type: 'reset' }

export const createTwoFactorState = (
  overrides: Partial<Pick<TwoFactorViewState, 'email' | 'challengeToken'>> = {},
): TwoFactorViewState => ({
  email: overrides.email ?? '',
  challengeToken: overrides.challengeToken ?? '',
  code: '',
  codeError: null,
  submitting: false,
  errorCategory: null,
  duplicateSubmits: 0,
  backRequested: false,
})

/** 提交载荷；`null` = 不许发请求（码必须满 6 位且不在提交中） */
export const twoFactorSubmission = (
  state: TwoFactorViewState,
): { readonly email: string; readonly code: string; readonly challengeToken: string } | null => {
  if (state.submitting) {
    return null
  }
  if (state.code.length !== VERIFY_CODE_LENGTH) {
    return null
  }
  return { email: state.email, code: state.code, challengeToken: state.challengeToken }
}

/** 验证按钮能否点（屏幕层用它接 `disabled`） */
export const canSubmitTwoFactor = (state: TwoFactorViewState): boolean => twoFactorSubmission(state) !== null

/** 错误文案键；空串 = 不显示 */
export const twoFactorErrorCopyKey = (state: TwoFactorViewState): string =>
  isSilentError(state.errorCategory) ? '' : errorCopyKey(state.errorCategory)

export const reduceTwoFactor = (state: TwoFactorViewState, event: TwoFactorEvent): TwoFactorViewState => {
  switch (event.type) {
    case 'codeChanged': {
      const code = filterVerifyCode(event.value)
      // 只有已经报过错的码才边输边清错；否则用户每敲一位都会被「6 位数字」催一次
      return { ...state, code, codeError: state.codeError === null ? null : validateVerifyCode(code), errorCategory: null }
    }

    case 'codeBlurred':
      return { ...state, codeError: validateVerifyCode(state.code) }

    case 'submit': {
      if (state.submitting) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const codeError = validateVerifyCode(state.code)
      if (codeError !== null) {
        return { ...state, codeError, errorCategory: null }
      }
      return { ...state, submitting: true, codeError: null, errorCategory: null }
    }

    case 'submitFailed':
      return { ...state, submitting: false, errorCategory: classifyTwoFactorError(event.error) }

    case 'submitSucceeded':
      return { ...state, submitting: false, errorCategory: null, code: '' }

    case 'back':
      // 返回时把在途状态清干净：留在 submitting 上的话，跳回登录页再回来仍然是「正在验证」
      return { ...state, backRequested: true, submitting: false, errorCategory: null, codeError: null }

    case 'backHandled':
      return { ...state, backRequested: false }

    case 'reset':
      return createTwoFactorState({ email: state.email, challengeToken: state.challengeToken })

    default:
      return state
  }
}
