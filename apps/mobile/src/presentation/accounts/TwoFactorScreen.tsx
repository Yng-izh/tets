/**
 * 两步验证页渲染层（W14-02 子项 A3）。**只渲染**，判断在 `twoFactorViewModel.ts`。
 *
 * 「返回」是这一屏唯一的难点：ViewModel 只给一个 `backRequested` 意图位，
 * 真正跳转由路由层做，并且跳完必须调 `backHandled()` 清位 ——
 * 否则用户从登录页再进来时会被上一次的意图立刻弹回去。这个清位动作在本组件的返回按钮里注释写明，
 * 因为它一旦漏掉，表现出来是「返回按钮变成了单向门」，很难归因。
 */
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, Input, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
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
    <ScrollView
      testID={ACCOUNT_TEST_IDS.twoFactorScreen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: props.insets.top + tokens.space.xl, paddingBottom: props.insets.bottom + tokens.space.xl },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <AppText variant="title" accessibilityRole="header">
        {t('auth.twoFactor.title')}
      </AppText>
      <AppText variant="caption" tone="secondary">
        {t('auth.twoFactor.subtitle')}
      </AppText>

      <Input
        testID={ACCOUNT_TEST_IDS.twoFactorCode}
        label={t('auth.field.verifyCode')}
        placeholder={t('auth.field.verifyCodePlaceholder')}
        value={view.code}
        onChangeText={props.onCodeChanged}
        onBlur={props.onCodeBlur}
        editable={!view.submitting}
        maxLength={6}
        autoFocus
        errorText={view.codeError === null ? undefined : t(view.codeError)}
      />

      {errorKey === '' ? null : (
        <View testID={ACCOUNT_TEST_IDS.twoFactorError} style={[styles.errorBox, { backgroundColor: tokens.color.dangerBg }]}>
          <AppText variant="caption" tone="danger" selectable>
            {t(errorKey)}
          </AppText>
        </View>
      )}

      <Button
        testID={ACCOUNT_TEST_IDS.twoFactorSubmit}
        label={t('auth.twoFactor.submit')}
        busyLabel={t('auth.twoFactor.submitting')}
        busy={view.submitting}
        fullWidth
        onPress={props.onSubmit}
      />
      <Button testID={ACCOUNT_TEST_IDS.twoFactorBack} label={t('auth.twoFactor.back')} variant="ghost" onPress={props.onBack} />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 24, gap: 16 },
  errorBox: { padding: 12, borderRadius: 8 },
})
