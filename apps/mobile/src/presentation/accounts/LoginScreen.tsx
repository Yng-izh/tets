/**
 * 登录页渲染层（W14-02 子项 A1）。**只渲染**：所有判断都在 `loginViewModel.ts`。
 *
 * 三件不许在这里做的事：
 *   1. 不判断「能不能提交」—— 用 `loginSubmission(view)` 拿到载荷就发，拿到 `null` 就是不许发。
 *      自己写 `if (!view.submitting)` 等于在界面里造第二份守门逻辑，两份迟早不一致。
 *   2. 不自己拼错误文案 —— 用 `loginErrorCopyKey(view)`，四类错误各有各的话（见 `authErrors.ts`）。
 *   3. 不自己跳转 —— 登录成功/需要 2FA 都通过回调交给路由层。
 */
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, Input, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import { PasswordField, LOGIN_PASSWORD_TEST_IDS } from './PasswordField.js'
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
    <ScrollView
      testID={ACCOUNT_TEST_IDS.loginScreen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: props.insets.top + tokens.space.xl, paddingBottom: props.insets.bottom + tokens.space.xl },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <AppText variant="title" accessibilityRole="header">
        {t('auth.login.title')}
      </AppText>
      <AppText variant="caption" tone="secondary">
        {t('auth.login.subtitle')}
      </AppText>

      <Input
        testID={ACCOUNT_TEST_IDS.loginEmail}
        label={t('auth.field.email')}
        placeholder={t('auth.field.emailPlaceholder')}
        value={view.email}
        onChangeText={props.onEmailChanged}
        onBlur={() => props.onFieldBlur('email')}
        editable={!view.submitting}
        errorText={view.emailError === null ? undefined : t(view.emailError)}
      />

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

      {errorKey === '' ? null : (
        <View testID={ACCOUNT_TEST_IDS.loginError} style={[styles.errorBox, { backgroundColor: tokens.color.dangerBg }]}>
          <AppText variant="caption" tone="danger" selectable>
            {t(errorKey)}
          </AppText>
        </View>
      )}

      <Button
        testID={ACCOUNT_TEST_IDS.loginSubmit}
        label={t('auth.login.submit')}
        busyLabel={t('auth.login.submitting')}
        busy={view.submitting}
        fullWidth
        onPress={props.onSubmit}
      />
      <Button
        testID={ACCOUNT_TEST_IDS.loginForgot}
        label={t('auth.login.forgotPassword')}
        variant="ghost"
        onPress={props.onForgotPassword}
      />
      <Button
        testID={ACCOUNT_TEST_IDS.loginToRegister}
        label={t('auth.login.toRegister')}
        variant="secondary"
        onPress={props.onToRegister}
      />
      <AppText variant="caption" tone="secondary">
        {t('auth.login.noEntryWired')}
      </AppText>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 24, gap: 16 },
  errorBox: { padding: 12, borderRadius: 8 },
})
