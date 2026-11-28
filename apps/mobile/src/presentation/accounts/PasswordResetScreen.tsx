/**
 * 忘记密码 / 重置密码渲染层（W14-02 子项 A4）。**只渲染**，判断在 `passwordResetViewModel.ts`。
 *
 * 一屏两态：`request`（填邮箱发码）→ `confirm`（输码 + 新密码）。
 * 两态共用一个路由（`app/(auth)/forgot-password.tsx`），因为用户心智是一条线；
 * 拆成两个路由之后「返回」要跨栈回退，反而更容易把已发出的验证码弄丢。
 *
 * 与注册页同一套倒计时文案（`auth.register.resendIn`）：发码限流是同一个 5/min，
 * 两处口径必须一致 —— 一边能重发、一边不能，用户只会认为界面坏了。
 */
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, Input, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import { PasswordField } from './PasswordField.js'
import {
  resetCooldownSeconds,
  resetErrorCopyKey,
  sendResetCodeErrorCopyKey,
  sendResetCodeLabelKey,
  type PasswordResetViewState,
} from './passwordResetViewModel.js'

export interface PasswordResetScreenProps {
  readonly view: PasswordResetViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onEmailChanged: (value: string) => void
  readonly onCodeChanged: (value: string) => void
  readonly onNewPasswordChanged: (value: string) => void
  readonly onFieldBlur: (field: 'email' | 'code' | 'newPassword') => void
  readonly onTogglePasswordVisible: () => void
  readonly onSendCode: () => void
  readonly onSubmit: () => void
  readonly onBackToLogin: () => void
  /** 已重置成功时回到「填邮箱」这一步（换一个邮箱再试） */
  readonly onBackToRequest: () => void
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function PasswordResetScreen(props: PasswordResetScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const errorKey = resetErrorCopyKey(view)
  const sendCodeErrorKey = sendResetCodeErrorCopyKey(view)
  const requesting = view.step === 'request'
  return (
    <ScrollView
      testID={requesting ? ACCOUNT_TEST_IDS.forgotScreen : ACCOUNT_TEST_IDS.resetScreen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: props.insets.top + tokens.space.xl, paddingBottom: props.insets.bottom + tokens.space.xl },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <AppText variant="title" accessibilityRole="header">
        {t(requesting ? 'auth.forgot.title' : 'auth.reset.title')}
      </AppText>
      <AppText variant="caption" tone="secondary">
        {t(requesting ? 'auth.forgot.subtitle' : 'auth.reset.subtitle')}
      </AppText>

      <Input
        testID={ACCOUNT_TEST_IDS.forgotEmail}
        label={t('auth.field.email')}
        placeholder={t('auth.field.emailPlaceholder')}
        value={view.email}
        onChangeText={props.onEmailChanged}
        onBlur={() => props.onFieldBlur('email')}
        editable={!view.submitting && !view.sendingCode}
        errorText={view.emailError === null ? undefined : t(view.emailError)}
      />

      {requesting ? null : (
        <>
          <Input
            testID={ACCOUNT_TEST_IDS.resetCode}
            label={t('auth.field.verifyCode')}
            placeholder={t('auth.field.verifyCodePlaceholder')}
            value={view.code}
            onChangeText={props.onCodeChanged}
            onBlur={() => props.onFieldBlur('code')}
            editable={!view.submitting}
            maxLength={6}
            errorText={view.codeError === null ? undefined : t(view.codeError)}
          />
          <PasswordField
            testID={ACCOUNT_TEST_IDS.resetPassword}
            toggleTestID={ACCOUNT_TEST_IDS.resetPasswordToggle}
            label={t('auth.field.newPassword')}
            placeholder={t('auth.field.newPasswordPlaceholder')}
            value={view.newPassword}
            onChangeText={props.onNewPasswordChanged}
            visible={view.passwordVisible}
            onToggleVisible={props.onTogglePasswordVisible}
            showLabel={t('auth.field.showPassword')}
            hideLabel={t('auth.field.hidePassword')}
            autoComplete="new-password"
            editable={!view.submitting}
            errorText={view.newPasswordError === null ? undefined : t(view.newPasswordError)}
          />
        </>
      )}

      {sendCodeErrorKey === '' ? null : (
        <View style={[styles.errorBox, { backgroundColor: tokens.color.warningBg }]}>
          <AppText variant="caption" tone="warning" selectable>
            {t(sendCodeErrorKey)}
          </AppText>
        </View>
      )}

      {errorKey === '' ? null : (
        <View testID={ACCOUNT_TEST_IDS.forgotError} style={[styles.errorBox, { backgroundColor: tokens.color.dangerBg }]}>
          <AppText variant="caption" tone="danger" selectable>
            {t(errorKey)}
          </AppText>
        </View>
      )}

      {view.done ? (
        <AppText variant="body" tone="ok">
          {t('auth.reset.done')}
        </AppText>
      ) : null}

      {requesting ? (
        <Button
          testID={ACCOUNT_TEST_IDS.forgotSubmit}
          label={t(sendResetCodeLabelKey(view), { seconds: String(resetCooldownSeconds(view)) })}
          busyLabel={t('auth.register.sendingCode')}
          busy={view.sendingCode}
          disabled={view.done}
          fullWidth
          onPress={props.onSendCode}
        />
      ) : (
        <Button
          testID={ACCOUNT_TEST_IDS.resetSubmit}
          label={t('auth.reset.submit')}
          busyLabel={t('auth.reset.submitting')}
          busy={view.submitting}
          fullWidth
          onPress={props.onSubmit}
        />
      )}

      <Button
        testID={ACCOUNT_TEST_IDS.resetBack}
        label={requesting ? t('auth.forgot.toLogin') : t('auth.reset.back')}
        variant="ghost"
        onPress={view.done ? props.onBackToRequest : props.onBackToLogin}
      />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 24, gap: 16 },
  errorBox: { padding: 12, borderRadius: 8 },
})
