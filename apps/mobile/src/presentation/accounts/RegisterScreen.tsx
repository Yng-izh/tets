/**
 * 注册页渲染层（W14-02 子项 A2）。**只渲染**，判断全在 `registerViewModel.ts`。
 *
 * 两条必须在这一层体现的东西（否则逻辑对了用户也看不懂）：
 *   1. **发码错误显示在发码按钮旁边**，不是显示在验证码输入框下面。服务端 429 是「你点太快」，
 *      把它放在「验证码」那一格会让用户以为码填错了、然后继续点发送。
 *   2. **倒计时是可见的**：按钮文案走 `sendCodeButtonLabelKey`（「N 秒后可重发」），
 *      用户能看见「还差几秒」，就不会反复点。
 *
 * 每秒一次的 `tick(nowMs)` 由路由层（`app/(auth)/register.tsx`）的 `setInterval` 驱动：
 * 屏幕组件本身不持有时钟，`nowMs` 一律从外面进来。
 *
 * 结构照旧版 `src/components/auth/RegisterPage.tsx:201-380` 复刻：
 * `.page > .card > (.title, .banner?, .hint?, .form > (field…, .actions), .switchRow)`，
 * 其中验证码那一格是 `.field > (.label, .codeRow > (.input, .codeButton), .hint)`
 * （`AuthPages.module.css:144-159`）。
 */
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { Button } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import { AuthBanner, AuthFieldFrame, AuthInput, AuthLinkButton, AuthPage, AuthTitle, PasswordField } from './PasswordField.js'
import {
  cooldownSeconds,
  registerErrorCopyKey,
  sendCodeButtonLabelKey,
  sendCodeButtonParams,
  sendCodeErrorCopyKey,
  type RegisterViewState,
} from './registerViewModel.js'

export interface RegisterScreenProps {
  readonly view: RegisterViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onEmailChanged: (value: string) => void
  readonly onPasswordChanged: (value: string) => void
  readonly onVerifyCodeChanged: (value: string) => void
  readonly onFieldBlur: (field: 'email' | 'password' | 'verifyCode') => void
  readonly onTogglePasswordVisible: () => void
  readonly onSendCode: () => void
  readonly onSubmit: () => void
  readonly onToLogin: () => void
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function RegisterScreen(props: RegisterScreenProps): ReactNode {
  const { view, t } = props
  const errorKey = registerErrorCopyKey(view)
  const sendCodeErrorKey = sendCodeErrorCopyKey(view)
  return (
    <AuthPage testID={ACCOUNT_TEST_IDS.registerScreen} insets={props.insets}>
      <AuthTitle>{t('auth.register.title')}</AuthTitle>

      {/* 旧版 `.banner`（`AuthPages.module.css:40-56`） */}
      {errorKey === '' ? null : <AuthBanner testID={ACCOUNT_TEST_IDS.registerError} tone="error" text={t(errorKey)} />}

      {/* 旧版 `.form`（`AuthPages.module.css:69-73`）：列排 + gap 14 */}
      <View style={styles.form}>
        <AuthFieldFrame
          label={t('auth.field.email')}
          errorText={view.emailError === null ? undefined : t(view.emailError)}
        >
          <AuthInput
            testID={ACCOUNT_TEST_IDS.registerEmail}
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
          testID={ACCOUNT_TEST_IDS.registerPassword}
          toggleTestID={ACCOUNT_TEST_IDS.registerPasswordToggle}
          label={t('auth.field.password')}
          placeholder={t('auth.field.newPasswordPlaceholder')}
          value={view.password}
          onChangeText={props.onPasswordChanged}
          visible={view.passwordVisible}
          onToggleVisible={props.onTogglePasswordVisible}
          showLabel={t('auth.field.showPassword')}
          hideLabel={t('auth.field.hidePassword')}
          autoComplete="new-password"
          editable={!view.submitting}
          errorText={view.passwordError === null ? undefined : t(view.passwordError)}
        />

        {/*
         * 验证码那一格（旧版 `RegisterPage.tsx:245-289`）：
         * `.field > .label + .codeRow(.input flex:1 + .codeButton flex-shrink:0) + .hint`。
         * `.codeRow`（`AuthPages.module.css:145-149`）是 `align-items: stretch; gap: 8px`，
         * 输入框 `flex: 1; min-width: 0`（`:151-154`），按钮 `flex-shrink: 0; white-space: nowrap`（`:156-159`）。
         */}
        <AuthFieldFrame
          label={t('auth.field.verifyCode')}
          errorText={view.verifyCodeError === null ? undefined : t(view.verifyCodeError)}
          hint={
            view.codeSentTo === null ? undefined : t('auth.register.codeSentHint', { email: view.codeSentTo })
          }
        >
          <View style={styles.codeRow}>
            <AuthInput
              testID={ACCOUNT_TEST_IDS.registerVerifyCode}
              label={t('auth.field.verifyCode')}
              placeholder={t('auth.field.verifyCodePlaceholder')}
              value={view.verifyCode}
              onChangeText={props.onVerifyCodeChanged}
              onBlur={() => props.onFieldBlur('verifyCode')}
              invalid={view.verifyCodeError !== null}
              editable={!view.submitting}
              keyboardType="number-pad"
              autoComplete="one-time-code"
              maxLength={6}
              containerStyle={styles.codeInput}
            />
            {/* 旧版发码按钮：`variant="outlined" size="l"`（`RegisterPage.tsx:258-262`）= RN 的 secondary + l */}
            <Button
              testID={ACCOUNT_TEST_IDS.registerSendCode}
              label={t(sendCodeButtonLabelKey(view), sendCodeButtonParams(view))}
              busyLabel={t('auth.register.sendingCode')}
              busy={view.sendingCode}
              variant="secondary"
              size="l"
              disabled={view.sendingCode || cooldownSeconds(view) > 0}
              onPress={props.onSendCode}
            />
          </View>
        </AuthFieldFrame>

        {/* 发码那一路的错误紧贴发码按钮（旧版 `.banner` 语义）：不能让用户以为是码填错了 */}
        {sendCodeErrorKey === '' ? null : (
          <AuthBanner testID={ACCOUNT_TEST_IDS.registerSendCodeError} tone="error" text={t(sendCodeErrorKey)} />
        )}

        {/* 旧版 `.actions`（`AuthPages.module.css:161-166`）+ 主按钮 `primary/l/block` */}
        <View style={styles.actions}>
          <Button
            testID={ACCOUNT_TEST_IDS.registerSubmit}
            label={t('auth.register.submit')}
            busyLabel={t('auth.register.submitting')}
            busy={view.submitting}
            fullWidth
            onPress={props.onSubmit}
          />
        </View>
      </View>

      {/* 旧版 `.switchRow`（`AuthPages.module.css:186-196`） */}
      <View style={styles.switchRow}>
        <AuthLinkButton
          testID={ACCOUNT_TEST_IDS.registerToLogin}
          label={t('auth.register.toLogin')}
          onPress={props.onToLogin}
          disabled={view.submitting}
        />
      </View>
    </AuthPage>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `AuthPages.module.css:69-73` `.form`（`flex-direction: column; gap: 14px`） */
  form: { flexDirection: 'column', gap: 14 },
  /** 对应旧版 `AuthPages.module.css:145-149` `.codeRow`（`align-items: stretch; gap: 8px`） */
  codeRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  /** 对应旧版 `AuthPages.module.css:151-154` `.codeRow .input`（`flex: 1; min-width: 0`） */
  codeInput: { flex: 1, minWidth: 0 },
  /** 对应旧版 `AuthPages.module.css:161-166` `.actions`（`gap: 4px; margin-top: 2px`） */
  actions: { flexDirection: 'column', gap: 4, marginTop: 2 },
  /** 对应旧版 `AuthPages.module.css:186-196` `.switchRow` */
  switchRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    rowGap: 6,
    columnGap: 14,
    marginTop: 6,
  },
})
