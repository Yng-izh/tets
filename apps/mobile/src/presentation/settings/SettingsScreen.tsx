/**
 * SettingsScreen：只做渲染。
 *
 * 不做的三件事（都有代价，所以写在这里）：
 *   1. 不读本地存储、不发网络请求 —— 配置的读写是 infrastructure 的活，屏幕拿到的是快照；
 *   2. 不在 UI 里夹取 `streamFlushMs` 的范围 —— 夹取在 ViewModel（`clampFlushMs`），
 *      UI 只显示 `clampNoticeKey`：越界被静默改值，用户会以为设置没生效；
 *   3. 不自己做导航 —— 只把 `navigationIntent` 交给 shell（`onOpenDataProtection`）。
 */
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, TEST_IDS, pickTokens } from '@jingluo/ui-native'

import type { SettingsScreenView, ThemePreference } from './settingsViewModel.js'

const base = pickTokens('light')

export interface SettingsScreenProps {
  readonly view: SettingsScreenView
  readonly t: (key: string) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onSetTheme: (theme: ThemePreference) => void
  readonly onOpenDataProtection: () => void
  readonly onReset: () => void
}

const SECTION_TEST_IDS: Record<string, string> = {
  theme: TEST_IDS.settings.sectionAppearance,
  streamFlush: TEST_IDS.settings.sectionChat,
  dataProtection: TEST_IDS.settings.sectionDataProtection,
}

export function SettingsScreen(props: SettingsScreenProps) {
  const { view, t, insets } = props
  return (
    <ScrollView
      testID={TEST_IDS.settings.screen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + base.space.md, paddingBottom: insets.bottom + base.space.xl },
      ]}
    >
      {view.rows.map((row) => (
        <View key={row.id} testID={SECTION_TEST_IDS[row.id] ?? undefined} style={styles.row}>
          <AppText variant="body" tone="secondary">
            {t(row.labelKey)}
          </AppText>
          <AppText variant="body" tone={row.tone === 'ok' ? 'primary' : row.tone} selectable>
            {row.id === 'streamFlush' ? `${view.streamFlushMs}ms` : t(row.valueKey)}
          </AppText>
        </View>
      ))}

      {view.clampNoticeKey === null ? null : (
        <AppText variant="caption" tone="warning" selectable>
          {t(view.clampNoticeKey)}
        </AppText>
      )}

      <View style={styles.actions}>
        <Button
          testID={TEST_IDS.settings.themeOption}
          label={t('settings.action.cycleTheme')}
          variant="secondary"
          onPress={() => props.onSetTheme(nextTheme(view.theme))}
        />
        <Button
          testID={TEST_IDS.settings.sectionDataProtection}
          label={t('settings.action.openDataProtection')}
          onPress={props.onOpenDataProtection}
        />
        <Button testID={TEST_IDS.settings.resetButton} label={t('settings.action.reset')} variant="ghost" onPress={props.onReset} />
      </View>
    </ScrollView>
  )
}

/** 主题三态循环：system → light → dark → system（顺序固定，避免"点一次跳两格"） */
export const nextTheme = (theme: ThemePreference): ThemePreference => {
  switch (theme) {
    case 'system':
      return 'light'
    case 'light':
      return 'dark'
    case 'dark':
    default:
      return 'system'
  }
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: base.space.lg,
    gap: base.space.md,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: base.space.md,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: base.space.sm,
  },
})
