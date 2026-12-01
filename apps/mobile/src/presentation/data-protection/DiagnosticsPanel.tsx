/**
 * 「查看技术与诊断信息」折叠区的**内容**（规格 §2：展开后才出现）。
 *
 * 这里是整个页面里**唯一允许出现工程词**的地方（密钥槽、PBKDF2 / AES-GCM、快照代数、空间预算明细、
 * 恢复点列表与恢复流程、最近一次原始错误、复制诊断信息）。
 * **手动「立即备份」与「从本机备份恢复」（恢复点列表）也只在这里**：自动备份由后台调度器静默运行，
 * 不再作为主界面卡片；点「立即备份」仍须拒绝明文备份（加密不可用时不降级，规格 I）。
 * 默认界面不渲染本组件；
 * `ux-page-no-jargon` 在扫默认可见字面量时会**排除本文件**，所以：
 *   · 默认可见的话一律放 `ProtectionScreen.tsx` / `userMessages.ts`，**不要**写进这里；
 *   · 这里也**不要**放需要让普通用户看到的提示（例如备份成功 / 失败的结论）。
 */
import { StyleSheet, View } from 'react-native'

import { AppText, Button, itemTestId, pickTokens, useTokens, testId } from '@jingluo/ui-native'

import { formatByteSize } from '../../../../../src/utils/formatBytes.js'
import type { BackupSpaceView, OperationSpaceView } from './backupSpace.js'
import { cardRowDetailText, cardRowValueText, formatDiagnosticsTimestamp } from './diagnosticsReport.js'
import { isOperationSpaceView } from './backupSpace.js'
import { BACKUP_COPY } from './backupCopy.js'
import type { ProtectionCardView, UserProtectionCard } from './protectionStatusCard.js'
import type { RecoveryPointListView } from './recoveryPointsView.js'
import type { RestoreResultView, RestoreStepView } from './restoreFlow.js'
import { COPY } from './userMessages.js'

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

export type CopyDiagnosticsState = 'idle' | 'done' | 'failed'

/** 折叠区里的手动备份：四态说明 + 唯一按钮「立即备份」 + 一句结论。 */
export interface DiagnosticsBackupView {
  readonly card: UserProtectionCard
  readonly busy: boolean
  /** 备份成功的一句「备份完成」（失败原因已体现在 card 的异常态里，不在这里重复） */
  readonly notice: { readonly ok: boolean; readonly text: string } | null
  readonly onBackupNow: () => void
}

export interface DiagnosticsPanelProps {
  readonly backup: DiagnosticsBackupView
  readonly card: ProtectionCardView
  readonly space: BackupSpaceView
  readonly points: RecoveryPointListView
  readonly restore: ProtectionRestoreView
  readonly restoreBusy: boolean
  /** 恢复动作的一句结论（人话；原始码已进 `rawError`） */
  readonly restoreNotice: { readonly ok: boolean; readonly text: string } | null
  /** 安全模式的明细（横幅里只有一句人话，明细在这里） */
  readonly safeMode: { readonly active: boolean; readonly message: string; readonly reasons: readonly string[] } | null
  /** 归档链路缺哪几项（接线状态） */
  readonly archiveMissing: readonly string[]
  /** 最近一次原始错误（备份 / 导入 / 导出 / 清理中最后一个） */
  readonly rawError: string | null
  readonly receipt: string | null
  readonly previewDetail: string | null
  /** 「复制诊断信息」：`available=false` 时按钮置灰并说明 */
  readonly copyAvailable: boolean
  readonly copyState: CopyDiagnosticsState
  readonly t: (key: string) => string
  readonly onCopy: () => void
  readonly onSelectPoint: (id: string) => void
  readonly onConfirmRestore: () => void
  readonly onCancelRestore: () => void
  readonly onDismissResult: () => void
}

/** 字节数 → 人类可读。`null` 表示「读不到」，显示破折号而不是编一个数字。 */
const formatBytes = (bytes: number | null): string => {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return '—'
  }
  return formatByteSize(bytes)
}

/** 空间文案里的 `{payload}` / `{free}` / `{required}`：`t()` 不接参数，只能在渲染侧填。 */
const fillSpaceText = (text: string, space: BackupSpaceView): string =>
  text
    .replace(/\{payload\}/g, formatBytes(space.payloadBytes))
    .replace(/\{free\}/g, formatBytes(space.freeBytes))
    .replace(/\{required\}/g, formatBytes(space.requiredBytes))

const spaceBodyText = (space: BackupSpaceView, t: (key: string) => string): string => {
  if (isOperationSpaceView(space) && space.detailText !== null) {
    return space.detailText
  }
  return fillSpaceText(t(space.bodyKey), space)
}

const spaceBlockedHint = (space: BackupSpaceView): string | null => {
  if (!isOperationSpaceView(space)) {
    return null
  }
  if (space.blockedBy === 'insufficient') {
    return space.deltaBytes === null
      ? '空间不足：请先清理可重建缓存与过期备份后重试。'
      : `空间不足：还差 ${formatBytes(Math.abs(space.deltaBytes))}，请先清理再重试。`
  }
  if (space.blockedBy === 'unknown') {
    return `无法确认空间是否足够（缺：${space.unknownParts.join('、') || '未知'}）。这不是「空间不足」——重新探测余量后再试。`
  }
  return null
}

const spaceBudgetLines = (space: BackupSpaceView): readonly { id: string; text: string }[] => {
  if (!isOperationSpaceView(space)) {
    return []
  }
  const view: OperationSpaceView = space
  return view.lines.map((line) => ({
    id: line.id,
    text: `${line.id} · ${line.note} = ${formatBytes(line.bytes)}`,
  }))
}

const formatTimestamp = formatDiagnosticsTimestamp

const fillResultText = (text: string, view: RestoreResultView): string =>
  text
    .replace(/\{sessions\}/g, String(view.sessions ?? 0))
    .replace(/\{files\}/g, String(view.files ?? 0))
    .replace(/\{missing\}/g, String(view.missing ?? 0))
    .replace(/\{reason\}/g, view.detailText ?? '')

export function DiagnosticsPanel(props: DiagnosticsPanelProps) {
  const { card, space, points, restore, t } = props
  const tokens = useTokens()
  const section = { backgroundColor: tokens.color.bgElevated }

  return (
    <View testID={testId('dataProtection', 'uxDiagnostics')} style={styles.root}>
      {/* 手动备份（自动备份由后台静默运行）：加密不可用时拒绝，不降级成明文备份 */}
      <View testID={testId('dataProtection', 'uxBackupCard')} style={[styles.section, section]}>
        <AppText variant="bodyStrong" tone={props.backup.card.tone === 'secondary' ? 'secondary' : props.backup.card.tone} selectable>
          {props.backup.card.title}
        </AppText>
        <AppText variant="body" tone="secondary" selectable>
          {props.backup.card.subtitle}
        </AppText>
        <Button
          testID={testId('dataProtection', 'uxBackupNow')}
          label={BACKUP_COPY.backupButton}
          busyLabel={BACKUP_COPY.backingUpTitle}
          variant="secondary"
          disabled={props.backup.busy}
          busy={props.backup.busy}
          onPress={props.backup.onBackupNow}
        />
        {props.backup.notice === null ? null : (
          <AppText variant="caption" tone={props.backup.notice.ok ? 'ok' : 'danger'} selectable>
            {props.backup.notice.text}
          </AppText>
        )}
      </View>

      {/* 复制诊断信息 */}
      <View style={[styles.section, section]}>
        <Button
          testID={testId('dataProtection', 'uxCopyDiagnostics')}
          label={COPY.copyDiagnostics}
          variant="secondary"
          disabled={!props.copyAvailable}
          onPress={props.onCopy}
        />
        {props.copyAvailable ? null : (
          <AppText variant="caption" tone="muted" selectable>
            {COPY.copyDiagnosticsUnavailable}
          </AppText>
        )}
        {props.copyState === 'done' ? (
          <AppText variant="caption" tone="ok" selectable>
            {COPY.copyDiagnosticsDone}
          </AppText>
        ) : null}
        {props.copyState === 'failed' ? (
          <AppText variant="caption" tone="danger" selectable>
            {COPY.copyDiagnosticsFailed}
          </AppText>
        ) : null}
      </View>

      {/* 最近一次原始错误 */}
      <View style={[styles.section, section]}>
        <AppText variant="bodyStrong">最近一次原始错误</AppText>
        <AppText variant="caption" tone={props.rawError === null ? 'muted' : 'danger'} selectable>
          {props.rawError === null ? '（没有）' : props.rawError}
        </AppText>
        {props.receipt === null ? null : (
          <AppText variant="caption" tone="secondary" selectable>
            {props.receipt}
          </AppText>
        )}
        {props.previewDetail === null ? null : (
          <AppText variant="caption" tone="secondary" selectable>
            {props.previewDetail}
          </AppText>
        )}
        {props.archiveMissing.length === 0 ? null : (
          <>
            <AppText variant="caption" tone="warning" selectable>
              加密归档入口没有接上：
            </AppText>
            {props.archiveMissing.map((reason) => (
              <AppText variant="caption" tone="warning" selectable key={reason}>
                · {reason}
              </AppText>
            ))}
          </>
        )}
        {props.safeMode === null || !props.safeMode.active ? null : (
          <>
            <AppText variant="caption" tone="danger" selectable>
              {props.safeMode.message}
            </AppText>
            {props.safeMode.reasons.map((reason) => (
              <AppText variant="caption" tone="danger" selectable key={reason}>
                · {reason}
              </AppText>
            ))}
          </>
        )}
      </View>

      {/* 保护状态明细：密钥槽、加密算法、快照代数、剩余空间 */}
      <View testID={testId('dataProtection', 'uxStatusRows')} style={[styles.section, section]}>
        <AppText variant="bodyStrong">{t('protection.card.title')}</AppText>
        {card.rows.map((row) => {
          const value = cardRowValueText(row, t)
          const detail = cardRowDetailText(row, t)
          return (
            <View key={row.id} style={styles.rowBlock}>
              <View style={styles.row}>
                <View style={styles.rowText}>
                  <AppText variant="body" tone="secondary">
                    {t(row.labelKey)}
                  </AppText>
                </View>
                <View style={styles.rowValue}>
                  <AppText variant="body" tone={row.tone} selectable>
                    {value}
                  </AppText>
                </View>
              </View>
              {detail === null ? null : (
                <AppText variant="caption" tone="muted" selectable>
                  {detail}
                </AppText>
              )}
            </View>
          )
        })}
      </View>

      {/* 空间预算明细 */}
      <View style={[styles.section, section]}>
        <AppText variant="caption" tone={space.allow ? 'ok' : 'danger'} selectable>
          {t(space.titleKey)}
        </AppText>
        <AppText variant="caption" tone={space.allow ? 'secondary' : 'danger'} selectable>
          {spaceBodyText(space, t)}
        </AppText>
        {spaceBlockedHint(space) === null ? null : (
          <AppText variant="caption" tone="danger" selectable>
            {spaceBlockedHint(space)}
          </AppText>
        )}
        {spaceBudgetLines(space).length === 0 ? null : (
          <View style={styles.budget}>
            {spaceBudgetLines(space).map((line) => (
              <AppText variant="caption" tone="secondary" selectable key={line.id}>
                {line.text}
              </AppText>
            ))}
          </View>
        )}
      </View>

      {/* 恢复点列表（含受保护标记） */}
      <View testID={testId('dataProtection', 'uxPoints')} style={[styles.section, section]}>
        <AppText variant="bodyStrong">{BACKUP_COPY.restoreSectionTitle}</AppText>
        <AppText variant="caption" tone="secondary">
          {t(points.titleKey)}
        </AppText>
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
          <View key={item.id} testID={itemTestId('dataProtection', 'uxPoint', item.id)} style={styles.point}>
            <AppText variant="bodyStrong" selectable>
              {`#${String(item.generation)} · ${item.operationText}`}
            </AppText>
            <AppText variant="caption" tone="secondary" selectable>
              {`${formatTimestamp(item.createdAtMs)} · ${t(item.sessionsKey).replace('{sessions}', String(item.sessions))} · ${t(item.objectsKey)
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
              testID={itemTestId('dataProtection', 'uxSelect', item.id)}
              label={t(item.selectLabelKey)}
              variant="secondary"
              disabled={item.restoreBlockedKey !== null}
              onPress={() => props.onSelectPoint(item.id)}
            />
          </View>
        ))}
      </View>

      {/* 恢复流程 + 结果 */}
      {props.restoreNotice === null ? null : (
        <View style={[styles.section, section]}>
          <AppText variant="caption" tone={props.restoreNotice.ok ? 'ok' : 'danger'} selectable>
            {props.restoreNotice.text}
          </AppText>
        </View>
      )}

      {restore.plan === null ? null : (
        <View testID={testId('dataProtection', 'uxRestore')} style={[styles.section, section]}>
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
            testID={testId('dataProtection', 'uxRestoreConfirm')}
            label={props.restoreBusy ? t('protection.restore.running') : t('protection.restore.confirm')}
            variant="danger"
            disabled={props.restoreBusy}
            onPress={props.onConfirmRestore}
          />
          <Button
            testID={testId('dataProtection', 'uxRestoreCancel')}
            label={t('protection.restore.cancel')}
            variant="ghost"
            disabled={props.restoreBusy}
            onPress={props.onCancelRestore}
          />
        </View>
      )}

      {restore.result === null ? null : (
        <View testID={testId('dataProtection', 'uxRestoreResult')} style={[styles.section, section]}>
          <AppText
            variant="bodyStrong"
            tone={restore.result.status === 'failed' ? 'danger' : restore.result.status === 'partial' ? 'warning' : 'ok'}
            selectable
          >
            {fillResultText(t(restore.result.titleKey), restore.result)}
          </AppText>
          {restore.result.detailLabelKey === null || restore.result.detailText === null ? null : (
            <AppText variant="caption" tone="secondary" selectable>
              {t(restore.result.detailLabelKey).replace('{detail}', restore.result.detailText)}
            </AppText>
          )}
          <AppText variant="caption" tone={restore.result.targetKept ? 'ok' : 'danger'} selectable>
            {t(restore.result.targetKeptKey)}
          </AppText>
          <Button
            testID={testId('dataProtection', 'uxRestoreDismiss')}
            label={t('protection.restore.cancel')}
            variant="ghost"
            onPress={props.onDismissResult}
          />
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { gap: base.space.md },
  section: {
    gap: base.space.sm,
    padding: base.space.lg,
    borderRadius: base.radius.panel,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: base.space.md,
  },
  rowBlock: { gap: base.space.xxs },
  rowText: { flexShrink: 1, gap: base.space.xxs },
  rowValue: { flexShrink: 1, alignItems: 'flex-end' },
  point: { gap: base.space.xxs },
  budget: { gap: 2, marginTop: 2 },
})
