/**
 * 登录页 ViewModel（W14-02 子项 A1）：纯 `(state, event) -> state`。
 *
 * 三条硬要求，都落在这个文件里而不是 `.tsx` 里：
 *
 * 1. **提交中禁用防重复提交。** 「禁用」不能只是按钮变灰 —— 读屏用户可以触发同一个动作、
 *    快速双击也能穿过一次渲染。所以真正的守门在 `loginSubmission()`：只要 `submitting` 为真
 *    它一律返回 `null`，屏幕层拿不到提交载荷就发不出第二次请求。重复按下不计入静默忽略，
 *    而是累加 `duplicateSubmits`（诊断用：这个计数一直涨说明按钮的 disabled 没接上）。
 *
 * 2. **错误分四类显示，绝不统一成「账号或密码错误」。** 分类在 `authErrors.ts`，
 *    这里只保存 `errorCategory`，屏幕层用 `loginErrorCopyKey()` 取文案。
 *    `superseded`（结果因会话换代被丢弃）**不显示任何错误** —— 那是正常路径。
 *
 * 3. **密码明文只活在 `state.password` 里。** 本文件不 import 任何 i18n 值、不写日志、
 *    不把密码塞进错误对象；`passwordVisible` 只是「输入框是否显示明文」的开关，
 *    与是否记录无关（两件事被混在一起时，日志里出现明文只是时间问题）。
 */
import type { AccountErrorBody, LoginInput } from '../../../../../src/features/accounts/index.js'

import {
  classifyAuthError,
  errorCopyKey,
  isSilentError,
  readTwoFactorChallengeToken,
  type AuthErrorCategory,
} from './authErrors.js'
import { normalizeEmail, validateLoginForm } from './authValidation.js'

export interface LoginViewState {
  readonly email: string
  readonly password: string
  /** 行内校验：i18n 键，`null` = 通过 */
  readonly emailError: string | null
  readonly passwordError: string | null
  /** 提交中（此时 `loginSubmission()` 返回 null，请求发不出去） */
  readonly submitting: boolean
  /** 上一次提交失败的类别；`null` = 没有错误要显示 */
  readonly errorCategory: AuthErrorCategory | null
  /** 提交中的重复按下次数（诊断用；一直涨说明 disabled 没接上） */
  readonly duplicateSubmits: number
  /** 密码框是否显示明文 */
  readonly passwordVisible: boolean
  /** 服务端要求两步验证时带回的挑战票据；非 null 时界面应跳到 2FA 页 */
  readonly twoFactorChallenge: string | null
  /** 与 `twoFactorChallenge` 同步的票据别名（W15-01 子项 A 契约） */
  readonly challengeToken: string | null
}

export type LoginEvent =
  | { readonly type: 'emailChanged'; readonly value: string }
  | { readonly type: 'passwordChanged'; readonly value: string }
  /** 失焦才提示（边输边报错会让「还没输完」变成一片红） */
  | { readonly type: 'fieldBlurred'; readonly field: 'email' | 'password' }
  | { readonly type: 'passwordVisibilityToggled' }
  | { readonly type: 'submit' }
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null }
  | { readonly type: 'submitSucceeded' }
  | { readonly type: 'twoFactorRequested'; readonly challengeToken: string }
  | { readonly type: 'twoFactorCancelled' }
  | { readonly type: 'reset' }

export const createLoginState = (overrides: Partial<LoginViewState> = {}): LoginViewState => {
  const challenge = overrides.challengeToken ?? overrides.twoFactorChallenge ?? null
  return {
    email: '',
    password: '',
    emailError: null,
    passwordError: null,
    submitting: false,
    errorCategory: null,
    duplicateSubmits: 0,
    passwordVisible: false,
    twoFactorChallenge: challenge,
    challengeToken: challenge,
    ...overrides,
  }
}

/** 此刻能否提交：没在提交中且表单通过本地校验 */
export const canSubmitLogin = (state: LoginViewState): boolean => {
  if (state.submitting) {
    return false
  }
  return validateLoginForm(state).ok
}

/**
 * 提交载荷。返回 `null` 就是**不许发请求** —— 这是防重复提交的唯一开关，
 * 屏幕层必须用它而不是自己判断 `view.submitting`。
 */
export const loginSubmission = (state: LoginViewState): LoginInput | null => {
  if (!canSubmitLogin(state)) {
    return null
  }
  return { email: normalizeEmail(state.email), password: state.password }
}

/** 错误条文案键；空串 = 不显示（`superseded` 与「没错误」都是空串） */
export const loginErrorCopyKey = (state: LoginViewState): string =>
  isSilentError(state.errorCategory) ? '' : errorCopyKey(state.errorCategory)

/** 登录是否已进入「等 2FA」状态（屏幕层据此把路由推到两步验证页） */
export const awaitingTwoFactor = (state: LoginViewState): boolean =>
  state.twoFactorChallenge !== null || state.challengeToken !== null

/** 读取当前保存的 2FA 挑战票据 */
export const loginChallengeToken = (state: LoginViewState): string | null =>
  state.challengeToken ?? state.twoFactorChallenge

export const reduceLogin = (state: LoginViewState, event: LoginEvent): LoginViewState => {
  switch (event.type) {
    case 'emailChanged': {
      // 已经报过错的字段才边输边重算：没报过错的字段保持安静
      const emailError = state.emailError === null ? null : validateLoginForm({ email: event.value, password: state.password }).email
      return { ...state, email: event.value, emailError, errorCategory: null }
    }

    case 'passwordChanged':
      return {
        ...state,
        password: event.value,
        passwordError: state.passwordError === null ? null : validateLoginForm({ email: state.email, password: event.value }).password,
        errorCategory: null,
      }

    case 'fieldBlurred': {
      const issues = validateLoginForm(state)
      return event.field === 'email'
        ? { ...state, emailError: issues.email }
        : { ...state, passwordError: issues.password }
    }

    case 'passwordVisibilityToggled':
      return { ...state, passwordVisible: !state.passwordVisible }

    case 'submit': {
      if (state.submitting) {
        // 重复提交：不产生第二次请求，但留痕（按钮 disabled 没接上时这里会一直涨）
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const issues = validateLoginForm(state)
      if (!issues.ok) {
        return { ...state, emailError: issues.email, passwordError: issues.password, errorCategory: null }
      }
      return {
        ...state,
        submitting: true,
        emailError: null,
        passwordError: null,
        errorCategory: null,
        twoFactorChallenge: null,
        challengeToken: null,
      }
    }

    case 'submitFailed': {
      const challenge = readTwoFactorChallengeToken(event.error)
      if (challenge !== null) {
        return {
          ...state,
          submitting: false,
          errorCategory: null,
          twoFactorChallenge: challenge,
          challengeToken: challenge,
        }
      }
      return {
        ...state,
        submitting: false,
        errorCategory: classifyAuthError(event.error),
        twoFactorChallenge: null,
        challengeToken: null,
      }
    }

    case 'submitSucceeded':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        password: '',
        passwordVisible: false,
        twoFactorChallenge: null,
        challengeToken: null,
      }

    case 'twoFactorRequested':
      return {
        ...state,
        submitting: false,
        errorCategory: null,
        twoFactorChallenge: event.challengeToken,
        challengeToken: event.challengeToken,
      }

    case 'twoFactorCancelled':
      return { ...state, twoFactorChallenge: null, challengeToken: null }

    case 'reset':
      return createLoginState()

    default:
      return state
  }
}
