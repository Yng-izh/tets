/**
 * 五个账号页面的控制器（W14-02 子项 A/B 的接线层）。
 *
 * 职责边界很窄，但比「在路由里直接 useState」做了三件必要的事：
 *   1. **把 ViewModel 当唯一裁判**：能不能提交只问 `loginSubmission()` / `registerSubmission()`，
 *      控制器不自建 `if (submitting) return` 之外的第二套判断；
 *   2. **把异步结果翻译成事件**：`signIn` 回来不管成败都 `submitFailed` / `submitSucceeded`，
 *      `catch` 也翻成 `submitFailed({kind:'network'})` —— 异常不许穿到渲染层（那里只会白屏）；
 *   3. **持有真实的定时器**：倒计时的 `setInterval` 只在这里，且组件卸载/倒计时结束必须清掉
 *      （漏清的表现是「退出页面后每秒还在 dispatch」，在真机上是持续的耗电与内存增长）。
 *
 * 关于「能力缺失」：发码 / 2FA / 重置密码 / 吊销全部依赖网关扩展面（见 `accountsRuntime.ts`）。
 * 接不上时**不许假装成功**：控制器把 `{kind:'badResponse', message:'unsupported'}` 交给 ViewModel，
 * 由 `authErrors.ts` 归到 `unsupported`，界面显示「当前版本暂不支持」。这是失败关闭，不是没做完。
 */
import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import type { AccountErrorBody } from '../../../../../src/features/accounts/index.js'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import type { AccountScreenDeps } from './accountsRuntime.js'
import { readTwoFactorChallengeToken } from './authErrors.js'
import {
  createLoginState,
  loginSubmission,
  reduceLogin,
  type LoginViewState,
} from './loginViewModel.js'
import {
  createRegisterState,
  reduceRegister,
  registerSubmission,
  sendCodeButtonLabelKey,
  type RegisterViewState,
} from './registerViewModel.js'
import { createTwoFactorState, reduceTwoFactor, twoFactorSubmission, type TwoFactorViewState } from './twoFactorViewModel.js'
import {
  createPasswordResetState,
  reducePasswordReset,
  resetConfirmSubmission,
  resetRequestSubmission,
  type PasswordResetViewState,
} from './passwordResetViewModel.js'
import { selectAccountStatusView, selectProfileView, type AccountProfileSource } from './accountStatusViewModel.js'
import type { QuotaNotice } from './legacyQuotaClaimNotice.js'

const UNSUPPORTED: AccountErrorBody = { kind: 'badResponse', message: 'unsupported' }

const asErrorBody = (error: unknown): AccountErrorBody => {
  // 端口层约定「永不抛」，但真抛了也必须归成一类可显示的错误，而不是让界面白屏
  if (typeof error === 'object' && error !== null && 'kind' in error) {
    return error as AccountErrorBody
  }
  return { kind: 'network', message: '网络不可用' }
}

export interface AuthNavigation {
  readonly onSignedIn: () => void
  readonly onToRegister: () => void
  readonly onToLogin: () => void
  readonly onForgotPassword: () => void
  readonly onRequireTwoFactor: (input: { readonly email: string; readonly challengeToken?: string }) => void
}

export interface LoginController {
  readonly view: LoginViewState
  readonly handlers: {
    readonly onEmailChanged: (value: string) => void
    readonly onPasswordChanged: (value: string) => void
    readonly onFieldBlur: (field: 'email' | 'password') => void
    readonly onTogglePasswordVisible: () => void
    readonly onSubmit: () => void
    readonly onForgotPassword: () => void
    readonly onToRegister: () => void
  }
}

export const useLoginController = (deps: AccountScreenDeps | null, nav: AuthNavigation): LoginController => {
  const [view, dispatch] = useReducer(reduceLogin, createLoginState())
  const onSubmit = useCallback(() => {
    const payload = loginSubmission(view)
    if (payload === null) {
      dispatch({ type: 'submit' })
      return
    }
    dispatch({ type: 'submit' })
    if (deps === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.session
      .signIn(payload)
      .then((outcome) => {
        if (outcome.result.ok) {
          dispatch({ type: 'submitSucceeded' })
          nav.onSignedIn()
          return
        }
        const challengeToken = readTwoFactorChallengeToken(outcome.result.error)
        if (challengeToken !== null) {
          dispatch({ type: 'twoFactorRequested', challengeToken })
          nav.onRequireTwoFactor({ email: payload.email, challengeToken })
          return
        }
        dispatch({ type: 'submitFailed', error: outcome.result.error })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error) })
      })
  }, [deps, nav, view])

  return {
    view,
    handlers: {
      onEmailChanged: (value) => dispatch({ type: 'emailChanged', value }),
      onPasswordChanged: (value) => dispatch({ type: 'passwordChanged', value }),
      onFieldBlur: (field) => dispatch({ type: 'fieldBlurred', field }),
      onTogglePasswordVisible: () => dispatch({ type: 'passwordVisibilityToggled' }),
      onSubmit,
      onForgotPassword: nav.onForgotPassword,
      onToRegister: nav.onToRegister,
    },
  }
}

/** 倒计时驱动：只在「倒计时进行中」挂定时器，到期立刻清掉 */
const useCooldownTicker = (active: boolean, tick: (nowMs: number) => void): void => {
  useEffect(() => {
    if (!active) {
      return
    }
    const handle = setInterval(() => {
      tick(Date.now())
    }, 1000)
    return () => {
      clearInterval(handle)
    }
  }, [active, tick])
}

export interface RegisterController {
  readonly view: RegisterViewState
  readonly handlers: {
    readonly onEmailChanged: (value: string) => void
    readonly onPasswordChanged: (value: string) => void
    readonly onVerifyCodeChanged: (value: string) => void
    readonly onFieldBlur: (field: 'email' | 'password' | 'verifyCode') => void
    readonly onTogglePasswordVisible: () => void
    readonly onSendCode: () => void
    readonly onSubmit: () => void
    readonly onToLogin: () => void
  }
}

export const useRegisterController = (deps: AccountScreenDeps | null, nav: AuthNavigation): RegisterController => {
  const [view, dispatch] = useReducer(reduceRegister, createRegisterState({ requireCode: true }))
  const active = view.sendingCode || view.cooldown.startedAtMs !== null
  const tick = useCallback((nowMs: number) => {
    dispatch({ type: 'tick', nowMs })
  }, [])
  useCooldownTicker(active, tick)

  const onSendCode = useCallback(() => {
    const nowMs = Date.now()
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'sendCodePressed', nowMs })
      dispatch({ type: 'sendCodeFailed', error: UNSUPPORTED, nowMs })
      return
    }
    dispatch({ type: 'sendCodePressed', nowMs })
    void deps.extras
      .sendVerifyCode(view.email, 'register')
      .then((result) => {
        if (result.ok) {
          dispatch({ type: 'sendCodeSucceeded', nowMs: Date.now(), email: view.email })
          return
        }
        dispatch({ type: 'sendCodeFailed', error: result.error ?? UNSUPPORTED, nowMs: Date.now() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'sendCodeFailed', error: asErrorBody(error), nowMs: Date.now() })
      })
  }, [deps, view.email])

  const onSubmit = useCallback(() => {
    const payload = registerSubmission(view)
    dispatch({ type: 'submit' })
    if (payload === null) {
      return
    }
    if (deps === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.session
      .signUp(payload)
      .then((outcome) => {
        if (outcome.result.ok) {
          dispatch({ type: 'submitSucceeded' })
          nav.onSignedIn()
          return
        }
        dispatch({ type: 'submitFailed', error: outcome.result.error })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error) })
      })
  }, [deps, nav, view])

  return {
    view,
    handlers: {
      onEmailChanged: (value) => dispatch({ type: 'emailChanged', value }),
      onPasswordChanged: (value) => dispatch({ type: 'passwordChanged', value }),
      onVerifyCodeChanged: (value) => dispatch({ type: 'verifyCodeChanged', value }),
      onFieldBlur: (field) => dispatch({ type: 'fieldBlurred', field }),
      onTogglePasswordVisible: () => dispatch({ type: 'passwordVisibilityToggled' }),
      onSendCode,
      onSubmit,
      onToLogin: nav.onToLogin,
    },
  }
}

export interface TwoFactorController {
  readonly view: TwoFactorViewState
  readonly sendCodeLabelKey: string
  readonly handlers: {
    readonly onCodeChanged: (value: string) => void
    readonly onCodeBlur: () => void
    readonly onSubmit: () => void
    readonly onBack: () => void
  }
}

export const useTwoFactorController = (
  deps: AccountScreenDeps | null,
  params: { readonly email: string; readonly challengeToken?: string },
  nav: { readonly onBack: () => void; readonly onSignedIn: () => void },
): TwoFactorController => {
  const [view, dispatch] = useReducer(reduceTwoFactor, createTwoFactorState({ email: params.email, challengeToken: params.challengeToken ?? '' }))
  const onSubmit = useCallback(() => {
    const payload = twoFactorSubmission(view)
    dispatch({ type: 'submit' })
    if (payload === null) {
      return
    }
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.extras
      .loginWithTwoFactor(payload)
      .then(() => {
        dispatch({ type: 'submitSucceeded' })
        nav.onSignedIn()
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error) })
      })
  }, [deps, nav, view])

  const onBack = useCallback(() => {
    dispatch({ type: 'back' })
    nav.onBack()
    // 意图位必须在跳转之后立刻消费：不清的话从登录页再进来会被上一次的意图弹回去
    dispatch({ type: 'backHandled' })
  }, [nav])

  return {
    view,
    sendCodeLabelKey: 'auth.twoFactor.submit',
    handlers: {
      onCodeChanged: (value) => dispatch({ type: 'codeChanged', value }),
      onCodeBlur: () => dispatch({ type: 'codeBlurred' }),
      onSubmit,
      onBack,
    },
  }
}

export interface PasswordResetController {
  readonly view: PasswordResetViewState
  readonly handlers: {
    readonly onEmailChanged: (value: string) => void
    readonly onCodeChanged: (value: string) => void
    readonly onNewPasswordChanged: (value: string) => void
    readonly onFieldBlur: (field: 'email' | 'code' | 'newPassword') => void
    readonly onTogglePasswordVisible: () => void
    readonly onSendCode: () => void
    readonly onSubmit: () => void
    readonly onBackToLogin: () => void
    readonly onBackToRequest: () => void
  }
}

export const usePasswordResetController = (
  deps: AccountScreenDeps | null,
  nav: { readonly onBackToLogin: () => void },
): PasswordResetController => {
  const [view, dispatch] = useReducer(reducePasswordReset, createPasswordResetState())
  const active = view.sendingCode || view.cooldown.startedAtMs !== null
  const tick = useCallback((nowMs: number) => {
    dispatch({ type: 'tick', nowMs })
  }, [])
  useCooldownTicker(active, tick)

  const onSendCode = useCallback(() => {
    const payload = resetRequestSubmission(view)
    const nowMs = Date.now()
    if (payload === null) {
      dispatch({ type: 'sendCodePressed', nowMs })
      return
    }
    dispatch({ type: 'sendCodePressed', nowMs })
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'sendCodeFailed', error: UNSUPPORTED, nowMs })
      return
    }
    void deps.extras
      .forgotPassword(payload.email)
      .then((result) => {
        if (result.ok) {
          dispatch({ type: 'sendCodeSucceeded', nowMs: Date.now(), email: payload.email })
          return
        }
        dispatch({ type: 'sendCodeFailed', error: result.error ?? UNSUPPORTED, nowMs: Date.now() })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'sendCodeFailed', error: asErrorBody(error), nowMs: Date.now() })
      })
  }, [deps, view])

  const onSubmit = useCallback(() => {
    const payload = resetConfirmSubmission(view)
    dispatch({ type: 'submitConfirm' })
    if (payload === null) {
      return
    }
    if (deps === null || deps.extras === null) {
      dispatch({ type: 'submitFailed', error: UNSUPPORTED })
      return
    }
    void deps.extras
      .resetPassword(payload.token, payload.password)
      .then((result) => {
        if (result.ok) {
          dispatch({ type: 'resetSucceeded' })
          return
        }
        dispatch({ type: 'submitFailed', error: result.error ?? UNSUPPORTED })
      })
      .catch((error: unknown) => {
        dispatch({ type: 'submitFailed', error: asErrorBody(error) })
      })
  }, [deps, view])

  return {
    view,
    handlers: {
      onEmailChanged: (value) => dispatch({ type: 'emailChanged', value }),
      onCodeChanged: (value) => dispatch({ type: 'codeChanged', value }),
      onNewPasswordChanged: (value) => dispatch({ type: 'newPasswordChanged', value }),
      onFieldBlur: (field) => dispatch({ type: 'fieldBlurred', field }),
      onTogglePasswordVisible: () => dispatch({ type: 'passwordVisibilityToggled' }),
      onSendCode,
      onSubmit,
      onBackToLogin: nav.onBackToLogin,
      onBackToRequest: () => dispatch({ type: 'backToRequest' }),
    },
  }
}

export interface ProfileController {
  readonly loggingOut: boolean
  readonly quotaNotice: QuotaNotice
  readonly logoutAllErrorKey: string | null
  readonly handlers: {
    readonly onDismissQuotaNotice: () => void
    readonly onLogout: () => void
    readonly onLogoutAll: () => void
  }
}

export const useProfileController = (
  deps: AccountScreenDeps | null,
  nav: { readonly onSignedOut: () => void },
): ProfileController => {
  const [loggingOut, setLoggingOut] = useState(false)
  const [quotaNotice, setQuotaNotice] = useState<QuotaNotice>(() =>
    deps === null
      ? {
          visible: false,
          amountYuan: null,
          messageKey: '',
          params: {},
          dismissKey: 'auth.quota.dismiss',
        }
      : deps.session.getQuotaNotice(),
  )
  const [logoutAllErrorKey, setLogoutAllErrorKey] = useState<string | null>(null)

  useEffect(() => {
    if (deps !== null) {
      setQuotaNotice(deps.session.getQuotaNotice())
    }
  }, [deps])

  const onLogout = useCallback(() => {
    if (deps === null) {
      return
    }
    setLoggingOut(true)
    void deps.session
      .signOut()
      .catch(() => undefined)
      .finally(() => {
        setLoggingOut(false)
        nav.onSignedOut()
      })
  }, [deps, nav])

  const onLogoutAll = useCallback(() => {
    if (deps === null) {
      return
    }
    setLoggingOut(true)
    void deps.session
      .signOutAllDevices()
      .then((outcome) => {
        setLogoutAllErrorKey(outcome.remoteRevoked ? null : 'auth.profile.logoutAllFailed')
      })
      .catch(() => {
        setLogoutAllErrorKey('auth.profile.logoutAllFailed')
      })
      .finally(() => {
        setLoggingOut(false)
        nav.onSignedOut()
      })
  }, [deps, nav])

  return {
    loggingOut,
    quotaNotice,
    logoutAllErrorKey,
    handlers: {
      onDismissQuotaNotice: () => {
        deps?.session.dismissQuotaNotice()
        setQuotaNotice({ visible: false, amountYuan: null, messageKey: '', params: {}, dismissKey: 'auth.quota.dismiss' })
      },
      onLogout,
      onLogoutAll,
    },
  }
}

/** 资料页的视图选择器（把快照 + 资料 + 时刻拼成两个纯视图；若传入的 profile 为 null 且网关提供了 fetchProfile，则自动拉取） */
export const useProfileView = (
  deps: AccountScreenDeps | null,
  profile: AccountProfileSource | null,
  nowMs: number,
): { readonly status: ReturnType<typeof selectAccountStatusView>; readonly profile: ReturnType<typeof selectProfileView> } => {
  const [remoteProfile, setRemoteProfile] = useState<AccountProfileSource | null>(null)

  useEffect(() => {
    if (profile !== null || deps === null) {
      return
    }
    let cancelled = false
    const loadProfile =
      deps.fetchProfile !== undefined && deps.fetchProfile !== null
        ? deps.fetchProfile()
        : deps.extras !== null
          ? deps.extras.fetchProfile().then((res) => (res.ok ? res.profile : null))
          : null
    if (loadProfile === null) {
      return
    }
    void loadProfile
      .then((loaded) => {
        if (!cancelled && loaded !== null) {
          setRemoteProfile(loaded)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [deps, profile])

  const effectiveProfile = profile ?? remoteProfile

  return useMemo(() => {
    const snapshot = deps === null ? null : deps.session.getSnapshot()
    const fallback = {
      epoch: 0,
      phase: 'signedOut' as const,
      identity: null,
      token: null,
      modelKey: { ownerAccountId: null, key: null },
      lastError: null,
    }
    const safeSnapshot = snapshot ?? fallback
    return {
      status: selectAccountStatusView(safeSnapshot, nowMs),
      profile: selectProfileView(safeSnapshot, effectiveProfile, nowMs),
    }
  }, [deps, effectiveProfile, nowMs])
}

export const AUTH_SCREEN_TEST_IDS = ACCOUNT_TEST_IDS
export { sendCodeButtonLabelKey }
