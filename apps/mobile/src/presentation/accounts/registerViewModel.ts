/**
 * 注册页 ViewModel（W14-02 子项 A2）：纯 `(state, event) -> state`。
 *
 * 额外要守住的一条：**发码失败与注册失败是两条独立的错误通道**。
 * 后端发码接口 5/min 限流，用户在第 6 次点「发送验证码」时会拿到 429。如果把这条 429 写进
 * 「验证码错误」那一格，用户会以为自己填错了码、然后继续点发送 —— 越点越限。
 * 所以状态里有两个槽：`sendCodeErrorCategory`（发码这一步）与 `errorCategory`（提交注册这一步），
 * 两者的分类器也不同（后者用 `classifyVerifyCodeError`，把「验证码错」与「限流」分开）。
 *
 * 倒计时由 `verifyCodeCooldown.ts` 的小状态机承担，`tick(nowMs)` 只推进时间、不读时钟；
 * 每秒一次的重绘在屏幕层用 `setInterval` 驱动（本文件里没有定时器，纯性用例会扫）。
 */
import type { AccountErrorBody, RegisterInput } from '../../../../../src/features/accounts/index.js'

import {
  classifyAuthError,
  classifyVerifyCodeError,
  errorCopyKey,
  isSilentError,
  type AuthErrorCategory,
} from './authErrors.js'
import { filterVerifyCode, normalizeEmail, validateRegisterForm } from './authValidation.js'
import {
  cooldownRemainingSeconds,
  idleCooldown,
  isCooldownActive,
  startCooldown,
  tickCooldown,
  type CooldownState,
} from './verifyCodeCooldown.js'

export interface RegisterViewState {
  readonly email: string
  readonly password: string
  readonly verifyCode: string
  readonly emailError: string | null
  readonly passwordError: string | null
  readonly verifyCodeError: string | null
  /** 提交注册中 */
  readonly submitting: boolean
  /** 正在发送验证码 */
  readonly sendingCode: boolean
  /** 提交注册失败（验证码错 / 邮箱已注册 / 维护 …） */
  readonly errorCategory: AuthErrorCategory | null
  /** 发码失败（**限流单独走这一格**，不会被显示成「验证码错误」） */
  readonly sendCodeErrorCategory: AuthErrorCategory | null
  /** 发码成功后的提示邮箱（`null` = 还没发成功过） */
  readonly codeSentTo: string | null
  readonly cooldown: CooldownState
  readonly passwordVisible: boolean
  /** 服务端是否要求邮箱验证码（不需要时验证码不参与本地校验） */
  readonly requireCode: boolean
  readonly duplicateSubmits: number
  /** 倒计时中仍被按下的次数（诊断用：按钮 disabled 没接上时这里会涨） */
  readonly blockedSendCodeRequests: number
}

export type RegisterEvent =
  | { readonly type: 'emailChanged'; readonly value: string }
  | { readonly type: 'passwordChanged'; readonly value: string }
  | { readonly type: 'verifyCodeChanged'; readonly value: string }
  | { readonly type: 'passwordVisibilityToggled' }
  | { readonly type: 'fieldBlurred'; readonly field: 'email' | 'password' | 'verifyCode' }
  | { readonly type: 'sendCodePressed'; readonly nowMs: number }
  | { readonly type: 'sendCodeSucceeded'; readonly nowMs: number; readonly email: string }
  | { readonly type: 'sendCodeFailed'; readonly error: AccountErrorBody | null; readonly nowMs: number }
  | { readonly type: 'tick'; readonly nowMs: number }
  | { readonly type: 'submit' }
  | { readonly type: 'submitFailed'; readonly error: AccountErrorBody | null }
  | { readonly type: 'submitSucceeded' }
  | { readonly type: 'reset'; readonly nowMs: number }

export const createRegisterState = (overrides: Partial<RegisterViewState> = {}): RegisterViewState => ({
  email: '',
  password: '',
  verifyCode: '',
  emailError: null,
  passwordError: null,
  verifyCodeError: null,
  submitting: false,
  sendingCode: false,
  errorCategory: null,
  sendCodeErrorCategory: null,
  codeSentTo: null,
  cooldown: idleCooldown(0),
  passwordVisible: false,
  requireCode: true,
  duplicateSubmits: 0,
  blockedSendCodeRequests: 0,
  ...overrides,
})

/** 倒计时剩余秒数（屏幕层每秒 `tick` 之后重算） */
export const cooldownSeconds = (state: RegisterViewState): number => cooldownRemainingSeconds(state.cooldown)

/** 发码按钮此刻能不能点：没在发、不在倒计时、邮箱通过本地校验 */
export const canSendCode = (state: RegisterViewState): boolean => {
  if (state.sendingCode || isCooldownActive(state.cooldown)) {
    return false
  }
  return validateRegisterForm(
    { email: state.email, password: state.password, verifyCode: state.verifyCode },
    { requireCode: false },
  ).email === null
}

/** 发码按钮的文案键（倒计时中给「N 秒后可重发」） */
export const sendCodeButtonLabelKey = (state: RegisterViewState): string =>
  state.sendingCode
    ? 'auth.register.sendingCode'
    : isCooldownActive(state.cooldown)
      ? 'auth.register.resendIn'
      : 'auth.register.sendCode'

/** 发码按钮的 i18n 参数（只有倒计时文案用到 `{seconds}`） */
export const sendCodeButtonParams = (state: RegisterViewState): Record<string, string | number> =>
  isCooldownActive(state.cooldown) ? { seconds: String(cooldownSeconds(state)) } : {}

export const canSubmitRegister = (state: RegisterViewState): boolean => {
  if (state.submitting) {
    return false
  }
  return validateRegisterForm(state, { requireCode: state.requireCode }).ok
}

/** 提交载荷；`null` = 不许发请求（防重复提交的唯一开关） */
export const registerSubmission = (state: RegisterViewState): RegisterInput | null => {
  if (!canSubmitRegister(state)) {
    return null
  }
  return {
    email: normalizeEmail(state.email),
    password: state.password,
    // 账号域的 RegisterInput 只要求 displayName；验证码走网关的超集字段，
    // 屏幕层在调用前把它拼进 `ConsumeRegisterInput`（见 RegisterScreen 的 onSubmit 注释）。
    displayName: normalizeEmail(state.email).split('@')[0] ?? '',
  }
}

/** 提交注册这一步的错误文案键；空串 = 不显示 */
export const registerErrorCopyKey = (state: RegisterViewState): string =>
  isSilentError(state.errorCategory) ? '' : errorCopyKey(state.errorCategory)

/** 发码这一步的错误文案键；空串 = 不显示（限流会走 `auth.error.rateLimited`） */
export const sendCodeErrorCopyKey = (state: RegisterViewState): string =>
  isSilentError(state.sendCodeErrorCategory) ? '' : errorCopyKey(state.sendCodeErrorCategory)

/** 发码失败是否是限流（界面据此把「稍后再试」放在倒计时旁边，而不是放在验证码输入框下面） */
export const sendCodeRateLimited = (state: RegisterViewState): boolean => state.sendCodeErrorCategory === 'rateLimited'

export const reduceRegister = (state: RegisterViewState, event: RegisterEvent): RegisterViewState => {
  switch (event.type) {
    case 'emailChanged':
      return {
        ...state,
        email: event.value,
        emailError:
          state.emailError === null
            ? null
            : validateRegisterForm(
                { email: event.value, password: state.password, verifyCode: state.verifyCode },
                { requireCode: false },
              ).email,
        errorCategory: null,
      }

    case 'passwordChanged':
      return { ...state, password: event.value, passwordVisible: state.passwordVisible, errorCategory: null }

    case 'verifyCodeChanged':
      return { ...state, verifyCode: filterVerifyCode(event.value), verifyCodeError: null, errorCategory: null }

    case 'passwordVisibilityToggled':
      return { ...state, passwordVisible: !state.passwordVisible }

    case 'fieldBlurred': {
      const issues = validateRegisterForm(state, { requireCode: state.requireCode })
      switch (event.field) {
        case 'email':
          return { ...state, emailError: issues.email }
        case 'password':
          return { ...state, passwordError: issues.password }
        case 'verifyCode':
        default:
          return { ...state, verifyCodeError: issues.verifyCode }
      }
    }

    case 'sendCodePressed': {
      if (state.sendingCode || isCooldownActive(state.cooldown)) {
        return { ...state, blockedSendCodeRequests: state.blockedSendCodeRequests + 1 }
      }
      if (!canSendCode(state)) {
        return { ...state, emailError: validateRegisterForm(state, { requireCode: false }).email }
      }
      return { ...state, sendingCode: true, sendCodeErrorCategory: null, cooldown: tickCooldown(state.cooldown, event.nowMs) }
    }

    case 'sendCodeSucceeded':
      // 成功才起跳 60 秒：失败时锁 60 秒等于「服务端已经限流、本地再罚一次」
      return {
        ...state,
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

    case 'submit': {
      if (state.submitting) {
        return { ...state, duplicateSubmits: state.duplicateSubmits + 1 }
      }
      const issues = validateRegisterForm(state, { requireCode: state.requireCode })
      if (!issues.ok) {
        return {
          ...state,
          emailError: issues.email,
          passwordError: issues.password,
          verifyCodeError: issues.verifyCode,
          errorCategory: null,
        }
      }
      return {
        ...state,
        submitting: true,
        emailError: null,
        passwordError: null,
        verifyCodeError: null,
        errorCategory: null,
      }
    }

    case 'submitFailed':
      return { ...state, submitting: false, errorCategory: classifyVerifyCodeError(event.error) }

    case 'submitSucceeded':
      return { ...state, submitting: false, errorCategory: null, password: '', passwordVisible: false }

    case 'reset':
      return createRegisterState({ cooldown: idleCooldown(event.nowMs) })

    default:
      return state
  }
}
