/**
 * DataProtectionScreen：F15 的**最小入口**，只做渲染。
 *
 * 屏幕必须能回答五个问题（缺一个就不算最小入口）：
 *   1. 最近保存 / 最近快照是什么时候？（row.lastSaved / row.snapshot）
 *   2. 还有多少数据没被保护？（row.pending）
 *   3. 上一次失败了没有、能不能重试？（row.failure* + 重试按钮）
 *   4. 设备内保护有什么局限？（row.limitation —— 明确写"设备内不等于异地备份"）
 *   5. 现在能做什么？（立即备份 / 加密导出 / 恢复入口，不可用的必须给原因）
 *
 * 颜色语义由 ViewModel 给（tone: danger/warning/ok），组件不自己判断"绿不绿" ——
 * 「看起来已保护但实际没有」这类事故都必须被 S1 那条判定挡住，而不是靠某个 if 分支放在 UI 里。
 */
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, ErrorState, Modal, TEST_IDS, pickTokens } from '@jingluo/ui-native'
import type { Tokens } from '@jingluo/ui-native'

import type {
  DataProtectionScreenView,
  ProtectionTone,
  RestoreDialogView,
  StatusRowView,
} from './dataProtectionViewModel.js'

/** token 里与配色方案无关的那几档（间距/圆角），在模块级读一次即可 */
const base = pickTokens('light')

export interface DataProtectionScreenProps {
  readonly view: DataProtectionScreenView
  readonly dialog: RestoreDialogView
  /** i18n 取值函数（文案由共享 i18n 包提供，组件里不出现任何中文句子） */
  readonly t: (key: string) => string
  readonly toneColor: (tone: ProtectionTone) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onBackupNow: () => void
  readonly onExportEncrypted: () => void
  readonly onOpenRestore: () => void
  readonly onConfirmRestore: () => void
  readonly onCancelRestore: () => void
  readonly onDismissFailure: () => void
}

const ROW_TEST_IDS: Record<StatusRowView['id'], string> = {
  lastSaved: TEST_IDS.dataProtection.lastSavedRow,
  snapshot: TEST_IDS.dataProtection.snapshotRow,
  pending: TEST_IDS.dataProtection.pendingRow,
  limitation: TEST_IDS.dataProtection.limitationRow,
  failure: TEST_IDS.dataProtection.failureRow,
}

/** tone → 背景色的映射收在屏幕层（ui-native 的 palette 只服务于它自己的组件） */
export const toneBackground = (tokens: Tokens, tone: ProtectionTone): string => {
  switch (tone) {
    case 'ok':
      return tokens.color.okBg
    case 'warning':
      return tokens.color.warningBg
    case 'danger':
    default:
      return tokens.color.dangerBg
  }
}

export function DataProtectionScreen(props: DataProtectionScreenProps) {
  const { view, t, insets } = props
  return (
    <ScrollView
      testID={TEST_IDS.dataProtection.screen}
      contentContainerStyle={[styles.content, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
    >
      <View
        testID={TEST_IDS.dataProtection.statusBadge}
        accessibilityRole="summary"
        style={[styles.badge, { backgroundColor: props.toneColor(view.tone) }]}
      >
        <AppText variant="title" tone={view.tone === 'danger' ? 'danger' : view.tone === 'warning' ? 'warning' : 'ok'} selectable>
          {t(view.badgeKey)}
        </AppText>
      </View>

      {view.showClaimWarning ? (
        <AppText variant="body" tone="warning" testID={TEST_IDS.dataProtection.claimWarning} selectable>
          {t('dataProtection.claim.unverified')}
        </AppText>
      ) : null}

      {view.rows.map((row) => (
        <View key={row.id} testID={ROW_TEST_IDS[row.id]} style={styles.row}>
          <AppText variant="body" tone="secondary">
            {t(row.labelKey)}
          </AppText>
          <AppText variant="body" tone={row.tone === 'ok' ? 'primary' : row.tone} selectable>
            {row.count > 0 ? `${t(row.valueKey)} (${row.count})` : t(row.valueKey)}
          </AppText>
        </View>
      ))}

      {view.failure !== null ? (
        <ErrorState
          testID={TEST_IDS.dataProtection.failureDetail}
          title={t('dataProtection.failure.title')}
          description={view.failure.message}
          code={view.failure.code}
          retryable={view.failure.retryable}
          retryLabel={t('dataProtection.action.retry')}
          onRetry={props.onBackupNow}
        />
      ) : null}

      <Button
        testID={TEST_IDS.dataProtection.backupNow}
        label={t(view.actions.backup.labelKey)}
        disabled={!view.actions.backup.enabled}
        busy={view.actions.backup.busy}
        onPress={props.onBackupNow}
        accessibilityHint={
          view.actions.backup.disabledReasonKey === null ? undefined : t(view.actions.backup.disabledReasonKey)
        }
      />
      <Button
        testID={TEST_IDS.dataProtection.exportEncrypted}
        label={t(view.actions.exportEncrypted.labelKey)}
        variant="secondary"
        disabled={!view.actions.exportEncrypted.enabled}
        busy={view.actions.exportEncrypted.busy}
        onPress={props.onExportEncrypted}
        accessibilityHint={
          view.actions.exportEncrypted.disabledReasonKey === null
            ? undefined
            : t(view.actions.exportEncrypted.disabledReasonKey)
        }
      />
      <Button
        testID={TEST_IDS.dataProtection.restoreEntry}
        label={t(view.actions.restore.labelKey)}
        variant="secondary"
        disabled={!view.actions.restore.enabled}
        busy={view.actions.restore.busy}
        onPress={props.onOpenRestore}
        accessibilityHint={
          view.actions.restore.disabledReasonKey === null ? undefined : t(view.actions.restore.disabledReasonKey)
        }
      />

      <Modal
        visible={props.dialog.visible}
        title={t('dataProtection.restore.title')}
        confirmLabel={t('dataProtection.restore.confirm')}
        cancelLabel={t('dataProtection.restore.cancel')}
        onConfirm={props.onConfirmRestore}
        onRequestClose={props.onCancelRestore}
        testID={TEST_IDS.dataProtection.restorePreview}
      >
        <AppText variant="body" tone="secondary" selectable>
          {t(props.dialog.summaryKey)}
        </AppText>
        {props.dialog.needsTruncationAck ? (
          <AppText variant="body" tone="danger" testID={TEST_IDS.dataProtection.restoreConfirm} selectable>
            {t('dataProtection.restore.truncatedAck')}
          </AppText>
        ) : null}
      </Modal>

      {view.failure !== null ? (
        <Button
          testID={TEST_IDS.dataProtection.dismissFailure}
          label={t('dataProtection.action.dismiss')}
          variant="ghost"
          onPress={props.onDismissFailure}
        />
      ) : null}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: base.space.lg,
    gap: base.space.md,
  },
  badge: {
    borderRadius: base.radius.md,
    paddingVertical: base.space.sm,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: base.space.md,
  },
})
