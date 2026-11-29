/**
 * 登录页渲染层（W14-02 子项 A1）。**只渲染**：所有判断都在 `loginViewModel.ts`。
 *
 * 三件不许在这里做的事：
 *   1. 不判断「能不能提交」—— 用 `loginSubmission(view)` 拿到载荷就发，拿到 `null` 就是不许发。
 *      自己写 `if (!view.submitting)` 等于在界面里造第二份守门逻辑，两份迟早不一致。
 *   2. 不自己拼错误文案 —— 用 `loginErrorCopyKey(view)`，四类错误各有各的话（见 `authErrors.ts`）。
 *   3. 不自己跳转 —— 登录成功/需要 2FA 都通过回调交给路由层。
 *
 * 结构照旧版 `src/components/auth/LoginPage.tsx:130-249` 的 DOM 层级复刻：
 * `.page > .card > (.title, .notice?, .banner?, .hint?, .form > (field…, .actions), .switchRow, .forgotRow)`。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { Button, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import {
  AuthBanner,
  AuthFieldFrame,
  AuthInput,
  AuthLinkButton,
  AuthPage,
  AuthTitle,
  PasswordField,
  LOGIN_PASSWORD_TEST_IDS,
} from './PasswordField.js'
import { loginErrorCopyKey, type LoginViewState } from './loginViewModel.js'

export interface LoginScreenProps {
  readonly view: LoginViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onEmailChanged: (value: string) => void
  readonly onPasswordChanged: (value: string) => void
  readonly onFieldBlur: (field: 'email' | 'password') => void
  readonly onTogglePasswordVisible: () => void
  readonly onSubmit: () => void
  readonly onForgotPassword: () => void
  readonly onToRegister: () => void
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function LoginScreen(props: LoginScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const errorKey = loginErrorCopyKey(view)
  return (
    <AuthPage testID={ACCOUNT_TEST_IDS.loginScreen} insets={props.insets}>
      <AuthTitle>{t('auth.login.title')}</AuthTitle>

      {/* 旧版 `.hint`（`AuthPages.module.css:138-142`）：12px/18px、`--dsw-alias-label-tertiary` */}
      <Text style={[tokens.type.caption, { color: tokens.color.textMuted }]}>{t('auth.login.subtitle')}</Text>

      {/* 旧版 `.banner`（`AuthPages.module.css:40-56`）：红字 + hover-danger 底 + 图标 */}
      {errorKey === '' ? null : <AuthBanner testID={ACCOUNT_TEST_IDS.loginError} tone="error" text={t(errorKey)} />}

      {/* 旧版 `.form`（`AuthPages.module.css:69-73`）：列排 + gap 14 */}
      <View style={styles.form}>
        <AuthFieldFrame
          label={t('auth.field.email')}
          errorText={view.emailError === null ? undefined : t(view.emailError)}
        >
          <AuthInput
            testID={ACCOUNT_TEST_IDS.loginEmail}
            label={t('auth.field.email')}
            placeholder={t('auth.field.emailPlaceholder')}
            value={view.email}
            onChangeText={props.onEmailChanged}
            onBlur={() => props.onFieldBlur('email')}
            invalid={view.emailError !== null}
            editable={!view.submitting}
            keyboardType="email-address"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="next"
          />
        </AuthFieldFrame>

        <PasswordField
          testID={LOGIN_PASSWORD_TEST_IDS.field}
          toggleTestID={LOGIN_PASSWORD_TEST_IDS.toggle}
          label={t('auth.field.password')}
          placeholder={t('auth.field.passwordPlaceholder')}
          value={view.password}
          onChangeText={props.onPasswordChanged}
          visible={view.passwordVisible}
          onToggleVisible={props.onTogglePasswordVisible}
          showLabel={t('auth.field.showPassword')}
          hideLabel={t('auth.field.hidePassword')}
          autoComplete="current-password"
          editable={!view.submitting}
          onSubmitEditing={props.onSubmit}
          errorText={view.passwordError === null ? undefined : t(view.passwordError)}
        />

        {/*
         * 旧版 `.actions`（`AuthPages.module.css:161-166`）：列排 + gap 4 + margin-top 2；
         * 里面是 `.submit`（`:168-173`）包着的主按钮 —— 主按钮档位 `primary` + `size="l"` + `block`
         * （`LoginPage.tsx:216-219`），即 40 高 / 胶囊圆角 / 14-22-500 字，由 `Button` 落地。
         */}
        <View style={styles.actions}>
          <Button
            testID={ACCOUNT_TEST_IDS.loginSubmit}
            label={t('auth.login.submit')}
            busyLabel={t('auth.login.submitting')}
            busy={view.submitting}
            fullWidth
            onPress={props.onSubmit}
          />
        </View>
      </View>

      {/* 旧版 `.switchRow`（`AuthPages.module.css:186-196`）：换行居中，行内 6 / 列间 14，margin-top 6 */}
      <View style={styles.switchRow}>
        <AuthLinkButton
          testID={ACCOUNT_TEST_IDS.loginToRegister}
          label={t('auth.login.toRegister')}
          onPress={props.onToRegister}
          disabled={view.submitting}
        />
      </View>

      {/* 旧版 `.forgotRow`（`AuthPages.module.css:321-327`）：居中、margin-top 2、13/20 */}
      <View style={styles.forgotRow}>
        <AuthLinkButton
          testID={ACCOUNT_TEST_IDS.loginForgot}
          label={t('auth.login.forgotPassword')}
          onPress={props.onForgotPassword}
          disabled={view.submitting}
        />
      </View>
    </AuthPage>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `AuthPages.module.css:69-73` `.form`（`flex-direction: column; gap: 14px`） */
  form: { flexDirection: 'column', gap: 14 },
  /** 对应旧版 `AuthPages.module.css:161-166` `.actions`（`gap: 4px; margin-top: 2px`） */
  actions: { flexDirection: 'column', gap: 4, marginTop: 2 },
  /**
   * 对应旧版 `AuthPages.module.css:186-196` `.switchRow`
   * （`flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px 14px; margin-top: 6px`）
   */
  switchRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    rowGap: 6,
    columnGap: 14,
    marginTop: 6,
  },
  /** 对应旧版 `AuthPages.module.css:321-327` `.forgotRow`（居中 + `margin-top: 2px`） */
  forgotRow: { marginTop: 2, alignItems: 'center' },
})
