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
 */
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, Input, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import { PasswordField } from './PasswordField.js'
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
  const tokens = useTokens()
  const { view, t } = props
  const errorKey = registerErrorCopyKey(view)
  const sendCodeErrorKey = sendCodeErrorCopyKey(view)
  return (
    <ScrollView
      testID={ACCOUNT_TEST_IDS.registerScreen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: props.insets.top + tokens.space.xl, paddingBottom: props.insets.bottom + tokens.space.xl },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <AppText variant="title" accessibilityRole="header">
        {t('auth.register.title')}
      </AppText>

      <Input
        testID={ACCOUNT_TEST_IDS.registerEmail}
        label={t('auth.field.email')}
        placeholder={t('auth.field.emailPlaceholder')}
        value={view.email}
        onChangeText={props.onEmailChanged}
        onBlur={() => props.onFieldBlur('email')}
        editable={!view.submitting}
        errorText={view.emailError === null ? undefined : t(view.emailError)}
      />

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

      <View style={styles.codeRow}>
        <View style={styles.codeField}>
          <Input
            testID={ACCOUNT_TEST_IDS.registerVerifyCode}
            label={t('auth.field.verifyCode')}
            placeholder={t('auth.field.verifyCodePlaceholder')}
            value={view.verifyCode}
            onChangeText={props.onVerifyCodeChanged}
            onBlur={() => props.onFieldBlur('verifyCode')}
            editable={!view.submitting}
            maxLength={6}
            errorText={view.verifyCodeError === null ? undefined : t(view.verifyCodeError)}
          />
        </View>
        <Button
          testID={ACCOUNT_TEST_IDS.registerSendCode}
          label={t(sendCodeButtonLabelKey(view), sendCodeButtonParams(view))}
          busyLabel={t('auth.register.sendingCode')}
          busy={view.sendingCode}
          variant="secondary"
          disabled={view.sendingCode || cooldownSeconds(view) > 0}
          onPress={props.onSendCode}
        />
      </View>

      {sendCodeErrorKey === '' ? null : (
        <View testID={ACCOUNT_TEST_IDS.registerSendCodeError} style={[styles.errorBox, { backgroundColor: tokens.color.warningBg }]}>
          <AppText variant="caption" tone="warning" selectable>
            {t(sendCodeErrorKey)}
          </AppText>
        </View>
      )}

      {view.codeSentTo === null ? null : (
        <AppText variant="caption" tone="secondary">
          {t('auth.register.codeSentHint', { email: view.codeSentTo })}
        </AppText>
      )}

      {errorKey === '' ? null : (
        <View testID={ACCOUNT_TEST_IDS.registerError} style={[styles.errorBox, { backgroundColor: tokens.color.dangerBg }]}>
          <AppText variant="caption" tone="danger" selectable>
            {t(errorKey)}
          </AppText>
        </View>
      )}

      <Button
        testID={ACCOUNT_TEST_IDS.registerSubmit}
        label={t('auth.register.submit')}
        busyLabel={t('auth.register.submitting')}
        busy={view.submitting}
        fullWidth
        onPress={props.onSubmit}
      />
      <Button
        testID={ACCOUNT_TEST_IDS.registerToLogin}
        label={t('auth.register.toLogin')}
        variant="ghost"
        onPress={props.onToLogin}
      />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 24, gap: 16 },
  codeRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  codeField: { flex: 1 },
  errorBox: { padding: 12, borderRadius: 8 },
})
