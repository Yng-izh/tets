/**
 * 资料页 / 账号状态页渲染层（W14-02 子项 C1/C2/C3）。**只渲染**，判断在 `accountStatusViewModel.ts`。
 *
 * 三个「不许软化」的点，直接对应任务书：
 *   1. **三态各说各的话**：过期态显式出现「登录状态已过期，请重新登录」与「重新登录」按钮，
 *      绝不显示成「未登录」让人以为是账号被踢。
 *   2. **余额只写「元 + 一位小数」**：文案来自 `formatYuan`，界面里没有任何「额度」字样；
 *      读不到就显示「余额读取失败」，不显示 0。
 *   3. **绑定按钮置灰 + 写明原因**（`auth.profile.bindingUnsupported`）：
 *      W13-02 的 `bind()` 在白名单里没有端点、调用必然失败，所以这里**不留可点的死按钮**；
 *      用户点不动时至少知道「是版本不支持」，而不是「网卡了」。
 *
 * 认领提示（`auth.quota.claimed`）放在状态块下面，带一个「知道了」关闭按钮：
 * 它必须能关，因为认领是后台顺手做的事，不该占着屏幕。
 */
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'
import type { AccountStatusView, ProfileView, ProfileRow } from './accountStatusViewModel.js'
import type { QuotaNotice } from './legacyQuotaClaimNotice.js'

export interface ProfileScreenProps {
  readonly status: AccountStatusView
  readonly profile: ProfileView
  readonly quotaNotice: QuotaNotice
  readonly t: (key: string, params?: Record<string, string | number>) => string
  readonly onDismissQuotaNotice: () => void
  readonly onRelogin: () => void
  readonly onLogout: () => void
  readonly onLogoutAll: () => void
  readonly loggingOut: boolean
  /** 「退出所有设备」服务端没吊销成功时的提示键；null = 没问题 */
  readonly logoutAllErrorKey: string | null
  readonly insets: { readonly top: number; readonly bottom: number }
}

const ROW_TEST_IDS: Record<ProfileRow['id'], string> = {
  email: ACCOUNT_TEST_IDS.profileEmail,
  binding: ACCOUNT_TEST_IDS.profileBinding,
  balance: ACCOUNT_TEST_IDS.profileBalance,
}

export function ProfileScreen(props: ProfileScreenProps): ReactNode {
  const tokens = useTokens()
  const { status, profile, quotaNotice, t } = props
  const signedIn = status.state === 'signedIn'
  return (
    <ScrollView
      testID={ACCOUNT_TEST_IDS.profileScreen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: props.insets.top + tokens.space.xl, paddingBottom: props.insets.bottom + tokens.space.xl },
      ]}
    >
      <AppText variant="title" accessibilityRole="header">
        {t(profile.titleKey)}
      </AppText>

      <View testID={ACCOUNT_TEST_IDS.profileStatus} style={[styles.card, { backgroundColor: tokens.color.bgSunken }]}>
        <AppText variant="bodyStrong" tone={signedIn ? 'ok' : 'warning'}>
          {t(status.titleKey)}
        </AppText>
        <AppText variant="caption" tone="secondary" selectable>
          {t(status.detailKey)}
        </AppText>
      </View>

      {profile.rows.map((row) => (
        <View key={row.id} testID={ROW_TEST_IDS[row.id]} style={styles.row}>
          <AppText variant="caption" tone="secondary">
            {t(row.labelKey)}
          </AppText>
          <AppText
            variant={row.tone === 'primary' ? 'body' : 'caption'}
            tone={row.tone === 'primary' ? 'primary' : row.tone}
            selectable
          >
            {row.value ?? (row.valueKey === null ? '' : t(row.valueKey))}
          </AppText>
        </View>
      ))}

      {quotaNotice.visible ? (
        <View testID={ACCOUNT_TEST_IDS.quotaNotice} style={[styles.card, { backgroundColor: tokens.color.okBg }]}>
          <AppText variant="caption" tone="ok">
            {t(quotaNotice.messageKey, quotaNotice.params)}
          </AppText>
          <Button
            testID={ACCOUNT_TEST_IDS.quotaNoticeDismiss}
            label={t(quotaNotice.dismissKey)}
            variant="ghost"
            onPress={props.onDismissQuotaNotice}
          />
        </View>
      ) : null}

      {signedIn ? (
        <>
          <Button
            testID={ACCOUNT_TEST_IDS.profileBindingButton}
            label={t(profile.bindingAction.labelKey)}
            variant="secondary"
            fullWidth
            disabled={!profile.bindingAction.enabled}
            onPress={() => {
              /* 绑定端点不在白名单里（W13-02 的 bind() 必然失败）：按钮置灰，不接任何动作 */
            }}
          />
          <AppText variant="caption" tone="muted">
            {t(profile.bindingAction.disabledReasonKey)}
          </AppText>
        </>
      ) : null}

      {status.actionKey === null ? null : (
        <Button
          testID={ACCOUNT_TEST_IDS.profileLogout}
          label={t(status.actionKey)}
          fullWidth
          onPress={props.onRelogin}
        />
      )}

      {signedIn ? (
        <>
          <Button
            testID={ACCOUNT_TEST_IDS.profileLogout}
            label={t('auth.profile.logout')}
            variant="secondary"
            fullWidth
            busy={props.loggingOut}
            onPress={props.onLogout}
          />
          <Button
            testID={ACCOUNT_TEST_IDS.profileLogoutAll}
            label={t('auth.profile.logoutAll')}
            variant="ghost"
            fullWidth
            busy={props.loggingOut}
            onPress={props.onLogoutAll}
          />
          <AppText variant="caption" tone="muted">
            {t('auth.profile.logoutAllHint')}
          </AppText>
          {props.logoutAllErrorKey === null ? null : (
            <AppText variant="caption" tone="danger" selectable>
              {t(props.logoutAllErrorKey)}
            </AppText>
          )}
        </>
      ) : null}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 24, gap: 12 },
  card: { padding: 12, borderRadius: 8, gap: 6 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 6 },
})
