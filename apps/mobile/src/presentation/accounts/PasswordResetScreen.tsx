/**
 * 忘记密码 / 重置密码渲染层（W14-02 子项 A4）。**只渲染**，判断在 `passwordResetViewModel.ts`。
 *
 * 一屏两态：`request`（填邮箱发码）→ `confirm`（输码 + 新密码）。
 * 两态共用一个路由（`app/(auth)/forgot-password.tsx`），因为用户心智是一条线；
 * 拆成两个路由之后「返回」要跨栈回退，反而更容易把已发出的验证码弄丢。
 *
 * 与注册页同一套倒计时文案（`auth.register.resendIn`）：发码限流是同一个 5/min，
 * 两处口径必须一致 —— 一边能重发、一边不能，用户只会认为界面坏了。
 *
 * 结构照旧版 `src/components/auth/ResetPasswordPage.tsx:299-470` 复刻：
 * `.page > .card > (.backRow, .title, .banner?, .form > (field…, .actions))`。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { Button, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import { AuthBanner, AuthFieldFrame, AuthInput, AuthLinkButton, AuthPage, AuthTitle, PasswordField } from './PasswordField.js'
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
    <AuthPage testID={requesting ? ACCOUNT_TEST_IDS.forgotScreen : ACCOUNT_TEST_IDS.resetScreen} insets={props.insets}>
      {/* 旧版 `.backRow`（`AuthPages.module.css:333-336`）：`display:block; text-align:left`，内含 `.linkButton` */}
      <View style={styles.backRow}>
        <AuthLinkButton
          testID={ACCOUNT_TEST_IDS.resetBack}
          label={requesting ? t('auth.forgot.toLogin') : t('auth.reset.back')}
          onPress={view.done ? props.onBackToRequest : props.onBackToLogin}
          chevron
          alignSelf="flex-start"
        />
      </View>

      <AuthTitle>{t(requesting ? 'auth.forgot.title' : 'auth.reset.title')}</AuthTitle>

      {/* 旧版 `.hint`（`AuthPages.module.css:138-142`）：12px/18px + label-tertiary */}
      <Text style={[tokens.type.caption, { color: tokens.color.textMuted }]}>
        {t(requesting ? 'auth.forgot.subtitle' : 'auth.reset.subtitle')}
      </Text>

      {/* 旧版 `.banner`（`AuthPages.module.css:40-56`） */}
      {errorKey === '' ? null : (
        <AuthBanner testID={ACCOUNT_TEST_IDS.forgotError} tone="error" text={t(errorKey)} />
      )}

      {/* 旧版 `.form`（`AuthPages.module.css:69-73`）：列排 + gap 14 */}
      <View style={styles.form}>
        <AuthFieldFrame
          label={t('auth.field.email')}
          errorText={view.emailError === null ? undefined : t(view.emailError)}
        >
          <AuthInput
            testID={ACCOUNT_TEST_IDS.forgotEmail}
            label={t('auth.field.email')}
            placeholder={t('auth.field.emailPlaceholder')}
            value={view.email}
            onChangeText={props.onEmailChanged}
            onBlur={() => props.onFieldBlur('email')}
            invalid={view.emailError !== null}
            editable={!view.submitting && !view.sendingCode}
            keyboardType="email-address"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="next"
          />
        </AuthFieldFrame>

        {requesting ? null : (
          <>
            {/*
             * 验证码那一格（旧版 `ResetPasswordPage.tsx:404-460`）：
             * `.field > .label + .codeRow(.input flex:1 + 发码按钮)`，
             * `.codeRow` = `align-items: stretch; gap: 8px`（`AuthPages.module.css:145-149`）。
             */}
            <AuthFieldFrame
              label={t('auth.field.verifyCode')}
              errorText={view.codeError === null ? undefined : t(view.codeError)}
            >
              <View style={styles.codeRow}>
                <AuthInput
                  testID={ACCOUNT_TEST_IDS.resetCode}
                  label={t('auth.field.verifyCode')}
                  placeholder={t('auth.field.verifyCodePlaceholder')}
                  value={view.code}
                  onChangeText={props.onCodeChanged}
                  onBlur={() => props.onFieldBlur('code')}
                  invalid={view.codeError !== null}
                  editable={!view.submitting}
                  keyboardType="number-pad"
                  autoComplete="one-time-code"
                  maxLength={6}
                  containerStyle={styles.codeInput}
                />
                {/* 旧版发码按钮：`variant="outlined" size="l"`（同注册页口径） */}
                <Button
                  testID={ACCOUNT_TEST_IDS.forgotSubmit}
                  label={t(sendResetCodeLabelKey(view), { seconds: String(resetCooldownSeconds(view)) })}
                  busyLabel={t('auth.register.sendingCode')}
                  busy={view.sendingCode}
                  variant="secondary"
                  size="l"
                  disabled={view.sendingCode || resetCooldownSeconds(view) > 0}
                  onPress={props.onSendCode}
                />
              </View>
            </AuthFieldFrame>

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

        {/* 发码那一路的错误紧贴发码按钮（旧版 `.banner` 语义） */}
        {sendCodeErrorKey === '' ? null : (
          <AuthBanner tone="error" text={t(sendCodeErrorKey)} />
        )}

        {/* 旧版 `.actions`（`AuthPages.module.css:161-166`）+ 主按钮 `primary/l/block` */}
        <View style={styles.actions}>
          {requesting ? (
            <Button
              testID={ACCOUNT_TEST_IDS.forgotSubmit}
              label={t(sendResetCodeLabelKey(view), { seconds: String(resetCooldownSeconds(view)) })}
              busyLabel={t('auth.register.sendingCode')}
              busy={view.sendingCode}
              disabled={view.done || resetCooldownSeconds(view) > 0}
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
        </View>
      </View>

      {/* 旧版重置成功提示（`ResetPasswordPage.tsx` 的终态文案），按 `.hint` 档位但走成功色 */}
      {view.done ? (
        <Text style={[tokens.type.caption, { color: tokens.color.ok }]}>{t('auth.reset.done')}</Text>
      ) : null}
    </AuthPage>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `AuthPages.module.css:333-336` `.backRow`（`display:block; text-align:left`） */
  backRow: { alignItems: 'flex-start' },
  /** 对应旧版 `AuthPages.module.css:69-73` `.form`（`flex-direction: column; gap: 14px`） */
  form: { flexDirection: 'column', gap: 14 },
  /** 对应旧版 `AuthPages.module.css:145-149` `.codeRow`（`align-items: stretch; gap: 8px`） */
  codeRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  /** 对应旧版 `AuthPages.module.css:151-154` `.codeRow .input`（`flex: 1; min-width: 0`） */
  codeInput: { flex: 1, minWidth: 0 },
  /** 对应旧版 `AuthPages.module.css:161-166` `.actions`（`gap: 4px; margin-top: 2px`） */
  actions: { flexDirection: 'column', gap: 4, marginTop: 2 },
})
