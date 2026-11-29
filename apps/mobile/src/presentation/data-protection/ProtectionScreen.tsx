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

import { AppText, Button, contentColumnStyle, itemTestId, pickTokens, useTokens, testId } from '@jingluo/ui-native'

import { formatByteSize } from '../../../../../src/utils/formatBytes.js'
import type { BackupSpaceView } from './backupSpace.js'
import type { ProtectionCardRow, ProtectionCardView } from './protectionStatusCard.js'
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
  /** 恢复进行中：确认/取消按钮置灰，避免重复点出两轮写回 */
  readonly restoreBusy?: boolean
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

/**
 * 字节数 → 人类可读。`null` 表示「读不到」，显示破折号而不是编一个数字。
 * 分档规则在 `src/utils/formatBytes.ts`：保护页和状态卡（走 writeSpaceJudge）此前各写一套，
 * 同一屏上同一个数会显示成「512 MB」和「512.0 MB」，现在两处同源。
 */
const formatBytes = (bytes: number | null): string => {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return '—'
  }
  return formatByteSize(bytes)
}

/**
 * 空间提示文案要填三个占位符：`{payload}` / `{free}` / `{required}`。
 *
 * `t()` 的签名是 `(key: string) => string`，不接参数，所以填充只能在渲染侧做。
 * 漏填的后果不是「少一句话」，而是用户界面上原样印着 `{payload}` —— 看起来像程序坏了。
 * 三个值都来自 `BackupSpaceView`，读不到就是 `null`（渲染成 `—`），绝不猜。
 */
const fillSpaceText = (text: string, space: BackupSpaceView): string =>
  text
    .replace(/\{payload\}/g, formatBytes(space.payloadBytes))
    .replace(/\{free\}/g, formatBytes(space.freeBytes))
    .replace(/\{required\}/g, formatBytes(space.requiredBytes))

/**
 * 毫秒时间戳 → 本地可读时间 `YYYY-MM-DD HH:mm`。
 *
 * 为什么不能直接把时间戳印出来：恢复点那一行原来是 `${String(item.createdAtMs)}`，
 * 界面上是 `1764345600000 · 会话 3 个 · 对象 12 个（缺失 0）` —— 13 位数字读不出「多久以前」。
 * 为什么不用 `toISOString()`：那是 UTC。`apps/mobile/app/(main)/wallet.tsx` 里那份
 * `formatTimestamp` 就是按 UTC 切的，照抄会让东八区把 17:20 显示成 09:20；
 * 这里用 `getFullYear/getMonth/getDate/getHours/getMinutes`，取的是**设备本地时区**。
 * 缺失 / 非法（null、NaN、负数）时返回 `'—'`：读不到就说读不到，不编一个时间。
 */
const formatTimestamp = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return '—'
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    return '—'
  }
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`
}

/**
 * 恢复结果标题要填 4 个占位符：`{sessions}` / `{files}` / `{missing}` / `{reason}`。
 *
 * 为什么必须在这里手填：`t()` 的签名是 `(key: string) => string`，不接参数。
 * 不填的后果是界面上**原样印着** `{sessions}` 这种大括号字符 —— 每次恢复必现，看着像程序坏了。
 * 数值来源：`RestoreResultView.sessions / files / missing`（`buildRestoreResult` 已算好）；
 * 失败态**没有** `reason` 字段，原因在 `detailText`（形如 `apply/E_IO: detail`）里，
 * 所以 `{reason}` 用 `detailText` 兜底时给空串（失败行下面也不再重复渲染这段明细）。
 */
const fillResultText = (text: string, view: RestoreResultView): string =>
  text
    .replace(/\{sessions\}/g, String(view.sessions ?? 0))
    .replace(/\{files\}/g, String(view.files ?? 0))
    .replace(/\{missing\}/g, String(view.missing ?? 0))
    .replace(/\{reason\}/g, view.detailText ?? '')

/**
 * 把 `params` 里的占位符填进文案。
 *
 * 为什么不用模板字符串：key 与值都是运行时给的，而 `t()` 只返回带 `{name}` 的原文；
 * 不填就会在状态卡里印出 `第 {generation} 代（共 {points} 个恢复点）` 这种半成品。
 * 用 `split/join` 而不是 `RegExp`：占位符名来自数据，进正则要转义，转漏了就是运行时错误。
 */
const fillPlaceholders = (text: string, params: Readonly<Record<string, string>> | null | undefined): string => {
  if (params === null || params === undefined) {
    return text
  }
  return Object.entries(params).reduce((acc, [name, value]) => acc.split(`{${name}}`).join(value), text)
}

/** 状态卡一行的值：数字/串 → 时间戳 → i18n 文案（填完占位符）；都没有就是破折号。 */
const rowValueText = (row: ProtectionCardRow, t: (key: string) => string): string => {
  if (row.valueText !== null) {
    return row.valueText
  }
  if (typeof row.valueMs === 'number') {
    return formatTimestamp(row.valueMs)
  }
  return row.valueKey === null ? '—' : fillPlaceholders(t(row.valueKey), row.params)
}

/** 状态卡一行的附带说明（弱化小字）：已格式化的 detailText 优先，其次是填完占位符的 detailKey 文案。 */
const rowDetailText = (row: ProtectionCardRow, t: (key: string) => string): string | null => {
  if (row.detailText !== null) {
    return row.detailText
  }
  return row.detailKey === null || row.detailKey === undefined
    ? null
    : fillPlaceholders(t(row.detailKey), row.params)
}

export function ProtectionScreen(props: ProtectionScreenProps) {
  const { card, space, points, restore, archive, t, insets } = props
  const tokens = useTokens()
  return (
    <ScrollView
      testID={testId('dataProtection', 'w14Screen')}
      style={{ flex: 1, backgroundColor: tokens.color.sidebarFill }}
      contentContainerStyle={[
        styles.content,
        contentColumnStyle,
        { paddingTop: insets.top + base.space.md, paddingBottom: insets.bottom + base.space.xl },
      ]}
    >

      {/* B1 保护状态卡 */}
      <View testID={testId('dataProtection', 'w14StatusCard')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
        <AppText variant="bodyStrong">{t('protection.card.title')}</AppText>
        {card.rows.map((row) => {
          const value = rowValueText(row, t)
          const detail = rowDetailText(row, t)
          return (
            <View key={row.id} style={styles.row}>
              <View style={styles.rowText}>
                <AppText variant="body" tone="secondary">
                  {t(row.labelKey)}
                </AppText>
                {/* 附带说明（「其中 X 需要留作余量」这类）原本算好了却从不渲染，信息整条丢掉 */}
                {detail === null ? null : (
                  <AppText variant="caption" tone="muted" selectable>
                    {detail}
                  </AppText>
                )}
              </View>
              <AppText variant="body" tone={row.tone} selectable>
                {value}
              </AppText>
            </View>
          )
        })}
      </View>

      {/* B2 立即备份 + 空间分级（三级，「无法确认」是独立一级） */}
      <View testID={testId('dataProtection', 'w14Backup')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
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
          {fillSpaceText(t(space.bodyKey), space)}
        </AppText>
      </View>

      {/* B3 恢复点列表（含受保护标记） */}
      <View testID={testId('dataProtection', 'w14Points')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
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
        <View testID={testId('dataProtection', 'w14Restore')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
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
            label={props.restoreBusy === true ? t('protection.restore.running') : t('protection.restore.confirm')}
            variant="danger"
            disabled={props.restoreBusy === true}
            onPress={props.onConfirmRestore}
          />
          <Button
            testID={testId('dataProtection', 'w14RestoreCancel')}
            label={t('protection.restore.cancel')}
            variant="ghost"
            disabled={props.restoreBusy === true}
            onPress={props.onCancelRestore}
          />
        </View>
      )}

      {restore.result === null ? null : (
        <View testID={testId('dataProtection', 'w14RestoreResult')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
          <AppText
            variant="bodyStrong"
            tone={restore.result.status === 'failed' ? 'danger' : restore.result.status === 'partial' ? 'warning' : 'ok'}

            selectable
          >
            {fillResultText(t(restore.result.titleKey), restore.result)}
          </AppText>
          {/* 部分成功：走 `protection.restore.result.partialDetail`（「缺失明细：{detail}」）模板。
              原来写的是 `${t(key)} ${detailText}` —— 模板里的 `{detail}` 没人填，
              界面上是「缺失明细：{detail} 3」。失败态的原因已作为 {reason} 填进标题，这里不再重复。 */}
          {restore.result.detailLabelKey === null || restore.result.detailText === null ? null : (
            <AppText variant="caption" tone="secondary" selectable>
              {t(restore.result.detailLabelKey).replace('{detail}', restore.result.detailText)}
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
      <View testID={testId('dataProtection', 'w14Archive')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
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
    padding: base.space.lg,
    borderRadius: base.radius.panel,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: base.space.md,
  },
  /** 左侧「标签 + 弱化小字说明」列：说明折行时不能把值列挤爆（`flex: 1` 让出剩余宽度） */
  rowText: {
    flex: 1,
    gap: base.space.xxs,
  },
  point: {
    gap: base.space.xxs,
  },
})
