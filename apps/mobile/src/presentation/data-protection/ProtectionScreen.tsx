/**
 * ProtectionScreen（W14-05 子项 B）：数据保护页 —— 保护状态卡 / 立即备份 / 恢复点 / 恢复流程 / 归档导入导出。
 *
 * 为什么这一屏在 Web 端没有、移动端必须有：Web 的「备份」就是下载一个文件，移动端没有「下载目录」，
 * 备份只能落进应用私有目录 —— 用户既看不见也摸不着。于是「有没有备份、是不是有效、空间够不够、
 * 恢复会不会把现状搞坏」这些问题必须由界面自己回答，否则用户只有两个选择：无条件相信，或不敢用。
 *
 * 屏幕只做渲染：状态卡字段、空间分级、恢复点标记、恢复结果三态全部由 ViewModel 给出
 * （`protectionStatusCard` / `backupSpace` / `recoveryPointsView` / `restoreFlow`），
 * 这里一条 `if` 判断都不写 —— 「空间不足」和「无法确认」错一个字，用户就会去删文件。
 */
import { ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, itemTestId, pickTokens, testId } from '@jingluo/ui-native'

import type { BackupSpaceView } from './backupSpace.js'
import type { ProtectionCardView } from './protectionStatusCard.js'
import type { RecoveryPointListView } from './recoveryPointsView.js'
import type { RestoreResultView, RestoreStepView } from './restoreFlow.js'

const base = pickTokens('light')

export interface ProtectionRestoreView {
  /** 已选中的恢复目标（null = 还没选） */
  readonly plan:
    | {
        readonly targetGeneration: number
        readonly steps: readonly RestoreStepView[]
        readonly safetyBackupLabelKey: string
        readonly safetyBackupRequired: boolean
      }
    | null
  readonly result: RestoreResultView | null
}

export interface ProtectionArchiveView {
  readonly exportHintKey: string
  readonly importHintKey: string
  /** 六类错误之一（已逐类翻译）；无错误为 null */
  readonly importError: { readonly titleKey: string; readonly hintKey: string } | null
  readonly importOkText: string | null
  readonly importOkKey: string | null
}

export interface ProtectionScreenProps {
  readonly card: ProtectionCardView
  readonly space: BackupSpaceView
  readonly points: RecoveryPointListView
  readonly restore: ProtectionRestoreView
  readonly archive: ProtectionArchiveView
  readonly t: (key: string) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onBackupNow: () => void
  readonly onExport: () => void
  readonly onImport: () => void
  readonly onSelectPoint: (id: string) => void
  readonly onConfirmRestore: () => void
  readonly onCancelRestore: () => void
  readonly onDismissResult: () => void
}

export function ProtectionScreen(props: ProtectionScreenProps) {
  const { card, space, points, restore, archive, t, insets } = props
  return (
    <ScrollView
      testID={testId('dataProtection', 'w14Screen')}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + base.space.md, paddingBottom: insets.bottom + base.space.xl },
      ]}
    >
      <AppText variant="title" accessibilityRole="header">
        {t('protection.title')}
      </AppText>

      {/* B1 保护状态卡 */}
      <View testID={testId('dataProtection', 'w14StatusCard')} style={styles.section}>
        <AppText variant="bodyStrong">{t('protection.card.title')}</AppText>
        {card.rows.map((row) => (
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

      {/* B2 立即备份 + 空间分级（三级，「无法确认」是独立一级） */}
      <View testID={testId('dataProtection', 'w14Backup')} style={styles.section}>
        <Button
          testID={testId('dataProtection', 'w14BackupNow')}
          label={t('protection.backup.now')}
          busyLabel={t('protection.backup.busy')}
          disabled={!space.allow}
          onPress={props.onBackupNow}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {t('protection.backup.toPrivateDir')}
        </AppText>
        <AppText variant="caption" tone={space.allow ? 'ok' : 'danger'} selectable>
          {t(space.titleKey)}
        </AppText>
        <AppText variant="caption" tone={space.allow ? 'secondary' : 'danger'} selectable>
          {t(space.bodyKey)}
        </AppText>
      </View>

      {/* B3 恢复点列表（含受保护标记） */}
      <View testID={testId('dataProtection', 'w14Points')} style={styles.section}>
        <AppText variant="bodyStrong">{t(points.titleKey)}</AppText>
        {points.status === 'unreadable' && points.unreadableKey !== null ? (
          <AppText variant="caption" tone="danger" selectable>
            {t(points.unreadableKey)}
          </AppText>
        ) : null}
        {points.status === 'empty' && points.emptyKey !== null ? (
          <AppText variant="caption" tone="secondary" selectable>
            {t(points.emptyKey)}
          </AppText>
        ) : null}
        {points.items.map((item) => (
          <View key={item.id} testID={itemTestId('dataProtection', 'w14Point', item.id)} style={styles.point}>
            <AppText variant="bodyStrong" selectable>
              {`#${String(item.generation)} · ${item.operationText}`}
            </AppText>
            <AppText variant="caption" tone="secondary" selectable>
              {`${String(item.createdAtMs)} · ${t(item.sessionsKey).replace('{sessions}', String(item.sessions))} · ${t(item.objectsKey)
                .replace('{objects}', String(item.objects))
                .replace('{missing}', String(item.missing))}`}
            </AppText>
            <AppText variant="caption" tone={item.valid ? 'ok' : 'danger'} selectable>
              {item.invalidDetail === null ? t(item.validKey) : t(item.validKey).replace('{reasons}', item.invalidDetail)}
            </AppText>
            <AppText variant="caption" tone={item.protected ? 'ok' : 'muted'} selectable>
              {t(item.protectKey)}
            </AppText>
            <Button
              testID={itemTestId('dataProtection', 'w14Select', item.id)}
              label={t(item.selectLabelKey)}
              variant="secondary"
              disabled={item.restoreBlockedKey !== null}
              onPress={() => props.onSelectPoint(item.id)}
            />
          </View>
        ))}
      </View>

      {/* B4 恢复流程 + 结果页 */}
      {restore.plan === null ? null : (
        <View testID={testId('dataProtection', 'w14Restore')} style={styles.section}>
          <AppText variant="bodyStrong">{`${t('protection.restore.confirm')} · ${String(restore.plan.targetGeneration)}`}</AppText>
          {restore.plan.steps.map((step) => (
            <AppText key={step.id} variant="caption" tone="secondary" selectable>
              {`· ${t(step.labelKey)}`}
            </AppText>
          ))}
          <AppText variant="caption" tone="warning" selectable>
            {t(restore.plan.safetyBackupLabelKey)}
          </AppText>
          <Button
            testID={testId('dataProtection', 'w14RestoreConfirm')}
            label={t('protection.restore.confirm')}
            variant="danger"
            onPress={props.onConfirmRestore}
          />
          <Button
            testID={testId('dataProtection', 'w14RestoreCancel')}
            label={t('protection.restore.cancel')}
            variant="ghost"
            onPress={props.onCancelRestore}
          />
        </View>
      )}

      {restore.result === null ? null : (
        <View testID={testId('dataProtection', 'w14RestoreResult')} style={styles.section}>
          <AppText
            variant="bodyStrong"
            tone={restore.result.status === 'failed' ? 'danger' : restore.result.status === 'partial' ? 'warning' : 'ok'}

            selectable
          >
            {t(restore.result.titleKey)}
          </AppText>
          {restore.result.detailText === null ? null : (
            <AppText variant="caption" tone="secondary" selectable>
              {restore.result.detailLabelKey === null
                ? restore.result.detailText
                : `${t(restore.result.detailLabelKey)} ${restore.result.detailText}`}
            </AppText>
          )}
          <AppText variant="caption" tone={restore.result.targetKept ? 'ok' : 'danger'} selectable>
            {t(restore.result.targetKeptKey)}
          </AppText>
          <Button
            testID={testId('dataProtection', 'w14RestoreDismiss')}
            label={t('protection.restore.cancel')}
            variant="ghost"
            onPress={props.onDismissResult}
          />
        </View>
      )}

      {/* B5 导出 / 导入归档（六类错误逐类提示） */}
      <View testID={testId('dataProtection', 'w14Archive')} style={styles.section}>
        <Button
          testID={testId('dataProtection', 'w14Export')}
          label={t('protection.archive.export')}
          variant="secondary"
          onPress={props.onExport}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {t(archive.exportHintKey)}
        </AppText>
        <Button
          testID={testId('dataProtection', 'w14Import')}
          label={t('protection.archive.import')}
          variant="secondary"
          onPress={props.onImport}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {t(archive.importHintKey)}
        </AppText>
        {archive.importError === null ? null : (
          <>
            <AppText variant="caption" tone="danger" selectable>
              {t(archive.importError.titleKey)}
            </AppText>
            <AppText variant="caption" tone="warning" selectable>
              {t(archive.importError.hintKey)}
            </AppText>
          </>
        )}
        {archive.importOkKey === null ? null : (
          <AppText variant="caption" tone="ok" selectable>
            {t(archive.importOkKey).replace('{entries}', archive.importOkText ?? '0')}
          </AppText>
        )}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: base.space.lg,
    gap: base.space.md,
  },
  section: {
    gap: base.space.sm,
    paddingVertical: base.space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: base.color.border,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: base.space.md,
  },
  point: {
    gap: base.space.xxs,
  },
})
