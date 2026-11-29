/**
 * 两步验证页渲染层（W14-02 子项 A3）。**只渲染**，判断在 `twoFactorViewModel.ts`。
 *
 * 「返回」是这一屏唯一的难点：ViewModel 只给一个 `backRequested` 意图位，
 * 真正跳转由路由层做，并且跳完必须调 `backHandled()` 清位 ——
 * 否则用户从登录页再进来时会被上一次的意图立刻弹回去。这个清位动作在本组件的返回按钮里注释写明，
 * 因为它一旦漏掉，表现出来是「返回按钮变成了单向门」，很难归因。
 *
 * 旧版没有独立的 2FA 页（它是登录流程里的验证码一格），所以这里只复用 auth 家族已复刻的
 * 同一份选择器：`.page / .card / .title / .field / .label / .input / .banner / .actions / .linkButton`
 * （`src/components/auth/AuthPages.module.css`，逐条出处见 `PasswordField.tsx` 的零件注释）。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { Button, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import { AuthBanner, AuthFieldFrame, AuthInput, AuthLinkButton, AuthPage, AuthTitle } from './PasswordField.js'
import { twoFactorErrorCopyKey, type TwoFactorViewState } from './twoFactorViewModel.js'

export interface TwoFactorScreenProps {
  readonly view: TwoFactorViewState
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onCodeChanged: (value: string) => void
  readonly onCodeBlur: () => void
  readonly onSubmit: () => void
  /** 路由层：先 `dispatch({type:'back'})` 再跳登录页，跳完 `dispatch({type:'backHandled'})` */
  readonly onBack: () => void
  readonly insets: { readonly top: number; readonly bottom: number }
}

export function TwoFactorScreen(props: TwoFactorScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const errorKey = twoFactorErrorCopyKey(view)
  return (
    <AuthPage testID={ACCOUNT_TEST_IDS.twoFactorScreen} insets={props.insets}>
      <AuthTitle>{t('auth.twoFactor.title')}</AuthTitle>

      {/* 旧版 `.hint`（`AuthPages.module.css:138-142`）：12px/18px + label-tertiary */}
      <Text style={[tokens.type.caption, { color: tokens.color.textMuted }]}>{t('auth.twoFactor.subtitle')}</Text>

      {/* 旧版 `.banner`（`AuthPages.module.css:40-56`） */}
      {errorKey === '' ? null : <AuthBanner testID={ACCOUNT_TEST_IDS.twoFactorError} tone="error" text={t(errorKey)} />}

      {/* 旧版 `.form`（`AuthPages.module.css:69-73`）：列排 + gap 14 */}
      <View style={styles.form}>
        <AuthFieldFrame
          label={t('auth.field.verifyCode')}
          errorText={view.codeError === null ? undefined : t(view.codeError)}
        >
          <AuthInput
            testID={ACCOUNT_TEST_IDS.twoFactorCode}
            label={t('auth.field.verifyCode')}
            placeholder={t('auth.field.verifyCodePlaceholder')}
            value={view.code}
            onChangeText={props.onCodeChanged}
            onBlur={props.onCodeBlur}
            invalid={view.codeError !== null}
            editable={!view.submitting}
            keyboardType="number-pad"
            autoComplete="one-time-code"
            maxLength={6}
            autoFocus
          />
        </AuthFieldFrame>

        {/* 旧版 `.actions`（`AuthPages.module.css:161-166`）+ 主按钮 `primary/l/block` */}
        <View style={styles.actions}>
          <Button
            testID={ACCOUNT_TEST_IDS.twoFactorSubmit}
            label={t('auth.twoFactor.submit')}
            busyLabel={t('auth.twoFactor.submitting')}
            busy={view.submitting}
            fullWidth
            onPress={props.onSubmit}
          />
        </View>
      </View>

      {/* 旧版 `.switchRow`（`AuthPages.module.css:186-196`）：居中文字链接一行 */}
      <View style={styles.switchRow}>
        <AuthLinkButton
          testID={ACCOUNT_TEST_IDS.twoFactorBack}
          label={t('auth.twoFactor.back')}
          onPress={props.onBack}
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
