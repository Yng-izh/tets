/**
 * 忘记密码 / 重置密码 ViewModel（W14-02 子项 A4）：纯 `(state, event) -> state`。
 *
 * 两步合一屏两态（`request` → `confirm`），因为服务端的两个端点本来就分开：
 *   - `POST /api/v1/auth/forgot-password { email }` —— 发码，服务端回一句人类可读的 message；
 *   - `POST /api/v1/auth/reset-password { token, password }` —— 用码 + 新密码换掉旧密码。
 * 把它们拆成两个独立路由也能做，但用户心智是一条线（填邮箱 → 收码 → 设新密码），
 * 拆开之后「返回」就要跨两个路由栈回退，反而更容易丢状态。
 *
 * 与注册页共享倒计时（`verifyCodeCooldown.ts`）：发码限流是同一个 5/min，
 * 本地倒计时的口径必须一致，否则用户会觉得「注册页能重发、找回密码页不能」。
 *
 * **重置密码这一步不保留旧密码**：状态里没有 `oldPassword` 字段。既没有必填它，
 * 也不该为了「新旧不同」的校验而让用户再输一次旧密码（他正是因为忘了才来的）。
 * `reset-password` 的 `token` 就是重置凭据本身。
 */
import type { AccountErrorBody } from '../../../../../src/features/accounts/index.js'

import { classifyAuthError, classifyVerifyCodeError, errorCopyKey, isSilentError, type AuthErrorCategory } from './authErrors.js'
import { filterVerifyCode, normalizeEmail, validateEmail, validatePasswordChange, validateVerifyCode } from './authValidation.js'
import {
  cooldownRemainingSeconds,
  idleCooldown,
  isCooldownActive,
  startCooldown,
  tickCooldown,
  type CooldownState,
} from './verifyCodeCooldown.js'

export type PasswordResetStep = 'request' | 'confirm'

export interface PasswordResetViewState {
  readonly step: PasswordResetStep
  readonly email: string
  readonly code: string
  readonly newPassword: string
  readonly emailError: string | null
  readonly codeError: string | null
  readonly newPasswordError: string | null
  readonly submitting: boolean
  readonly sendingCode: boolean
  readonly errorCategory: AuthErrorCategory | null
  readonly sendCodeErrorCategory: AuthErrorCategory | null
  readonly codeSentTo: string | null
  /** 重置成功（屏幕层据此提示「请用新密码登录」并跳回登录页） */
  readonly done: boolean
  readonly cooldown: CooldownState
  readonly passwordVisible: boolean
  readonly duplicateSubmits: number
}

export type PasswordResetEvent =
  | { readonly type: 'emailChanged'; readonly value: string }
  | { readonly type: 'codeChanged'; readonly value: string }
  | { readonly type: 'newPasswordChanged'; readonly value: string }
  | { readonly type: 'passwordVisibilityToggled' }
  | { readonly type: 'fieldBlurred'; readonly field: 'email' | 'code' | 'newPassword' }
  | { readonly type: 'sendCodePressed'; readonly nowMs: number }
  | { readonly type: 'sendCodeSucceeded'; readonly nowMs: number; readonly email: string }
  | { readonly type: 'sendCodeFailed'; readonly error: AccountErrorBody | null; readonly nowMs: number }
  | { readonly type: 'tick'; readonly nowMs: number }
  | { readonly type: 'submitRequest' }
  | { readonly type: 'submitConfirm' }
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null }
  | { readonly type: 'resetSucceeded' }
  | { readonly type: 'backToRequest' }

export const createPasswordResetState = (overrides: Partial<PasswordResetViewState> = {}): PasswordResetViewState => ({
  step: 'request',
  email: '',
  code: '',
  newPassword: '',
  emailError: null,
  codeError: null,
  newPasswordError: null,
  submitting: false,
  sendingCode: false,
  errorCategory: null,
  sendCodeErrorCategory: null,
  codeSentTo: null,
  done: false,
  cooldown: idleCooldown(0),
  passwordVisible: false,
  duplicateSubmits: 0,
  ...overrides,
})

export const resetCooldownSeconds = (state: PasswordResetViewState): number => cooldownRemainingSeconds(state.cooldown)

export const canSendResetCode = (state: PasswordResetViewState): boolean =>
  !state.sendingCode && !isCooldownActive(state.cooldown) && validateEmail(state.email) === null

export const sendResetCodeLabelKey = (state: PasswordResetViewState): string =>
  state.sendingCode
    ? 'auth.register.sendingCode'
    : isCooldownActive(state.cooldown)
      ? 'auth.register.resendIn'
      : 'auth.forgot.submit'

/** 「发码」这一步的载荷；`null` = 不许发请求 */
export const resetRequestSubmission = (state: PasswordResetViewState): { readonly email: string } | null => {
  if (state.submitting || state.sendingCode || !canSendResetCode(state)) {
    return null
  }
  return { email: normalizeEmail(state.email) }
}

/** 「用码换新密码」的载荷；`null` = 不许发请求 */
export const resetConfirmSubmission = (
  state: PasswordResetViewState,
): { readonly token: string; readonly password: string } | null => {
  if (state.submitting || state.step !== 'confirm') {
    return null
  }
  if (validateVerifyCode(state.code) !== null || validatePasswordChange(state.newPassword, null) !== null) {
    return null
  }
  return { token: state.code, password: state.newPassword }
}

export const canSubmitResetRequest = (state: PasswordResetViewState): boolean => resetRequestSubmission(state) !== null

export const canSubmitResetConfirm = (state: PasswordResetViewState): boolean => resetConfirmSubmission(state) !== null

export const resetErrorCopyKey = (state: PasswordResetViewState): string =>
  isSilentError(state.errorCategory) ? '' : errorCopyKey(state.errorCategory)

export const sendResetCodeErrorCopyKey = (state: PasswordResetViewState): string =>
  isSilentError(state.sendCodeErrorCategory) ? '' : errorCopyKey(state.sendCodeErrorCategory)

export const reducePasswordReset = (
  state: PasswordResetViewState,
  event: PasswordResetEvent,
): PasswordResetViewState => {
  switch (event.type) {
    case 'emailChanged':
      return { ...state, email: event.value, emailError: state.emailError === null ? null : validateEmail(event.value), errorCategory: null }

    case 'codeChanged':
      return {
        ...state,
        code: filterVerifyCode(event.value),
        codeError: state.codeError === null ? null : validateVerifyCode(event.value),
        errorCategory: null,
      }

    case 'newPasswordChanged':
      return {
        ...state,
        newPassword: event.value,
        newPasswordError:
          state.newPasswordError === null ? null : validatePasswordChange(event.value, null),
        errorCategory: null,
      }

    case 'passwordVisibilityToggled':
      return { ...state, passwordVisible: !state.passwordVisible }

    case 'fieldBlurred':
      switch (event.field) {
        case 'email':
          return { ...state, emailError: validateEmail(state.email) }
        case 'code':
          return { ...state, codeError: validateVerifyCode(state.code) }
        case 'newPassword':
        default:
          return { ...state, newPasswordError: validatePasswordChange(state.newPassword, null) }
      }

    case 'sendCodePressed': {
      if (state.sendingCode || isCooldownActive(state.cooldown)) {
        return state
      }
      if (validateEmail(state.email) !== null) {
        return { ...state, emailError: validateEmail(state.email) }
      }
      return { ...state, sendingCode: true, sendCodeErrorCategory: null, cooldown: tickCooldown(state.cooldown, event.nowMs) }
    }

    case 'sendCodeSucceeded':
      // 发码成功即进入第二步：留在第一步让用户自己再按一次「下一步」纯属多余
      return {
        ...state,
        step: 'confirm',
        sendingCode: false,
        sendCodeErrorCategory: null,
        codeSentTo: normalizeEmail(event.email),
        cooldown: startCooldown(event.nowMs),
      }

    case 'sendCodeFailed':
      return {
        ...state,
        sendingCode: false,
        sendCodeErrorCategory: classifyAuthError(event.error),
        cooldown: tickCooldown(state.cooldown, event.nowMs),
      }

    case 'tick':
      return { ...state, cooldown: tickCooldown(state.cooldown, event.nowMs) }

    case 'submitRequest': {
      if (state.submitting || state.sendingCode) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const emailError = validateEmail(state.email)
      if (emailError !== null) {
        return { ...state, emailError, errorCategory: null }
      }
      return { ...state, submitting: true, emailError: null, errorCategory: null }
    }

    case 'submitConfirm': {
      if (state.submitting) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const codeError = validateVerifyCode(state.code)
      const newPasswordError = validatePasswordChange(state.newPassword, null)
      if (codeError !== null || newPasswordError !== null) {
        return { ...state, codeError, newPasswordError, errorCategory: null }
      }
      return { ...state, submitting: true, codeError: null, newPasswordError: null, errorCategory: null }
    }

    case 'submitFailed':
      return { ...state, submitting: false, errorCategory: classifyVerifyCodeError(event.error) }

    case 'resetSucceeded':
      return { ...state, submitting: false, errorCategory: null, done: true, code: '', newPassword: '', passwordVisible: false }

    case 'backToRequest':
      return { ...state, step: 'request', code: '', codeError: null, errorCategory: null, newPassword: '', newPasswordError: null }

    default:
      return state
  }
}
