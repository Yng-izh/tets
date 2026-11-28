/**
 * SettingsScreen：只做渲染（13 个区块 + 存储状态 + 只读横幅 + 危险动作弹窗）。
 *
 * 三条不做的事（都有代价，所以写在这里）：
 *   1. **不判断哪个区块能用** —— 终态由 `settingsBlocks.resolveSettingsBlocks` 从「注入了哪些端口」
 *      推出来，屏幕只显示 `status` / `reasonKey`。把 `if (port === undefined)` 写进 UI，等于把
 *      「到底哪几块能用」这件事藏进 JSX，没人再能回答；
 *   2. **不渲染凭据全文** —— 凭据一律走 `credentialMask` 给的尾号串，屏幕拿不到原文；
 *   3. **不自己弹确认** —— 二次确认的状态在 `dangerousAction` 的门里，屏幕只是把
 *      「发起 / 勾选 / 确认 / 取消」四个手势转成事件，`confirmEnabled` 由门给出。
 */
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, Modal, itemTestId, pickTokens, testId } from '@jingluo/ui-native'

import type { DangerousActionId } from './dangerousAction.js'
import type { SettingsPanelBlock, SettingsPanelsView } from './settingsPanelsViewModel.js'

const base = pickTokens('light')

export interface SettingsScreenProps {
  readonly view: SettingsPanelsView
  readonly t: (key: string) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onCycleTheme: () => void
  readonly onOpenDataProtection: () => void
  readonly onOpenStorage: () => void
  readonly onArmDangerous: (id: DangerousActionId) => void
  readonly onAcknowledgeIrreversible: (acknowledged: boolean) => void
  readonly onConfirmDangerous: () => void
  readonly onCancelDangerous: () => void
}

/** 主题三态循环：system → light → dark → system（顺序固定，避免"点一次跳两格"）。 */
export type ThemeCycle = 'system' | 'light' | 'dark'

export const nextTheme = (theme: ThemeCycle): ThemeCycle => {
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

export function SettingsScreen(props: SettingsScreenProps) {
  const { view, t, insets } = props
  const dialog = view.dangerDialog

  return (
    <ScrollView
      testID={testId('settings', 'screen')}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + base.space.md, paddingBottom: insets.bottom + base.space.xl },
      ]}
    >
      <AppText variant="title" accessibilityRole="header">
        {t(view.titleKey)}
      </AppText>

      {/* 子项 C3：只读模式横幅必须在所有区块之前 —— 它是「现在能不能继续用」的第一条信息 */}
      {view.readOnlyBanner.visible ? (
        <View testID={testId('settings', 'readOnlyBanner')} style={styles.banner}>
          <AppText variant="bodyStrong" tone="warning" selectable>
            {t(view.readOnlyBanner.bannerKey)}
          </AppText>
          {view.readOnlyBanner.requiredVersionCode === null || view.readOnlyBanner.requiredVersionKey === null ? null : (
            <AppText variant="caption" tone="warning" selectable>
              {`${t(view.readOnlyBanner.requiredVersionKey)} ${String(view.readOnlyBanner.requiredVersionCode)}`}
            </AppText>
          )}
        </View>
      ) : null}

      {/* 存储被阻止 / 版本过新：可操作提示 + 「数据没有丢失」 */}
      {view.storage.block === null ? null : (
        <View testID={testId('settings', 'storageBlockHint')} style={styles.banner}>
          <AppText variant="bodyStrong" tone="danger" selectable>
            {t(view.storage.block.titleKey)}
          </AppText>
          <AppText variant="caption" tone="danger" selectable>
            {t(view.storage.block.bodyKey)}
          </AppText>
          <AppText variant="caption" tone="ok" selectable>
            {t(view.storage.block.dataNotLostKey)}
          </AppText>
        </View>
      )}

      <View style={styles.banner}>
        <AppText variant="caption" tone="secondary" selectable>
          {`${t('settings.badge.wired')} ${String(view.summary.wired)} / ${t('settings.badge.unsupported')} ${String(view.summary.unsupported)}`}
        </AppText>
        <AppText variant="caption" tone="secondary" selectable>
          {t(view.credentialNoticeKey)}
        </AppText>
      </View>

      {view.preferenceRows.map((row) => (
        <View key={row.id} style={styles.row}>
          <AppText variant="body" tone="secondary">
            {t(row.labelKey)}
          </AppText>
          <AppText variant="body" selectable>
            {row.valueText === null ? t(row.valueKey) : t(row.valueKey).replace('{ms}', row.valueText)}
          </AppText>
        </View>
      ))}

      {view.clampNoticeKey === null ? null : (
        <AppText variant="caption" tone="warning" selectable>
          {t(view.clampNoticeKey)}
        </AppText>
      )}

      <Button
        testID={testId('settings', 'themeOption')}
        label={t('settings.block.appearance.label')}
        variant="secondary"
        onPress={props.onCycleTheme}
      />

      {/* 13 个区块：每个都必须有终态；不支持的写原因，支持的直接给入口 */}
      {view.blocks.map((block) => (
        <BlockCard
          key={block.id}
          block={block}
          t={t}
          onOpenDataProtection={props.onOpenDataProtection}
          onOpenStorage={props.onOpenStorage}
          onArmDangerous={props.onArmDangerous}
        />
      ))}

      {/* 存储与迁移状态（子项 C1）：三行事实 */}
      <View testID={testId('settings', 'storageRows')} style={styles.section}>
        <AppText variant="bodyStrong">{t('settings.storage.title')}</AppText>
        {view.storage.rows.map((row) => (
          <View key={row.id} style={styles.row}>
            <AppText variant="body" tone="secondary">
              {t(row.labelKey)}
            </AppText>
            <AppText variant="body" tone={row.tone} selectable>
              {row.valueText === null ? t(row.valueKey) : row.valueText}
            </AppText>
          </View>
        ))}
      </View>

      <Modal
        visible={dialog.visible}
        title={t(dialog.titleKey)}
        confirmLabel={t(dialog.confirmLabelKey)}
        cancelLabel={t(dialog.cancelLabelKey)}
        onConfirm={props.onConfirmDangerous}
        onRequestClose={props.onCancelDangerous}
        dismissible={false}
        testID={testId('settings', 'dangerDialog')}
      >
        <AppText variant="body" tone="danger" selectable>
          {t(dialog.bodyKey)}
        </AppText>
        <AppText variant="caption" tone="danger" selectable>
          {t(dialog.irreversibleKey)}
        </AppText>
        {dialog.unavailableReasonKey === null ? null : (
          <AppText variant="caption" tone="warning" selectable>
            {t(dialog.unavailableReasonKey)}
          </AppText>
        )}
        <Button
          testID={testId('settings', 'dangerAcknowledge')}
          label={t(dialog.acknowledgeLabelKey)}
          variant={dialog.acknowledged ? 'secondary' : 'ghost'}
          onPress={() => props.onAcknowledgeIrreversible(!dialog.acknowledged)}
        />
      </Modal>
    </ScrollView>
  )
}

function BlockCard(props: {
  readonly block: SettingsPanelBlock
  readonly t: (key: string) => string
  readonly onOpenDataProtection: () => void
  readonly onOpenStorage: () => void
  readonly onArmDangerous: (id: DangerousActionId) => void
}) {
  const { block, t } = props
  const danger = block.danger
  const openAction =
    block.actionKind === 'openDataProtection'
      ? props.onOpenDataProtection
      : block.actionKind === 'openStorage'
        ? props.onOpenStorage
        : null
  return (
    <View testID={itemTestId('settings', 'block', block.id)} style={styles.section}>
      <View style={styles.row}>
        <AppText variant="bodyStrong">{t(block.labelKey)}</AppText>
        <AppText variant="caption" tone={block.wired ? 'ok' : 'warning'} selectable>
          {t(block.badgeKey)}
        </AppText>
      </View>

      {block.reasonKey === null ? null : (
        <AppText variant="caption" tone="warning" selectable>
          {t(block.reasonKey)}
        </AppText>
      )}
      {block.missingLabelKey === null ? null : (
        <AppText variant="caption" tone="muted" selectable>
          {`${t(block.missingLabelKey)} ${block.missingCapabilities.join(' / ')}`}
        </AppText>
      )}

      {block.credential === null ? null : (
        <AppText variant="mono" tone="secondary" selectable testID={itemTestId('settings', 'credential', block.id)}>
          {block.credential.hasValue
            ? t(block.credential.labelKey).replace('{tail}', block.credential.tail)
            : t(block.credential.labelKey)}
        </AppText>
      )}

      {openAction === null || block.actionLabelKey === null ? null : (
        <Button
          testID={itemTestId('settings', 'open', block.id)}
          label={t(block.actionLabelKey)}
          variant="secondary"
          onPress={openAction}
        />
      )}

      {danger === null ? null : (
        <>
          <Button
            testID={itemTestId('settings', 'danger', block.id)}
            label={t(danger.labelKey)}
            variant="danger"
            disabled={!danger.enabled}
            accessibilityHint={danger.reasonKey === null ? undefined : t(danger.reasonKey)}
            onPress={() => props.onArmDangerous(danger.id)}
          />
          {danger.reasonKey === null ? null : (
            <AppText variant="caption" tone="warning" selectable>
              {t(danger.reasonKey)}
            </AppText>
          )}
        </>
      )}
    </View>
  )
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
  banner: {
    gap: base.space.xs,
    paddingVertical: base.space.sm,
  },
  section: {
    gap: base.space.sm,
    paddingVertical: base.space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: base.color.border,
  },
})
