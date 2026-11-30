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

import { AppText, Button, Input, contentColumnStyle, itemTestId, pickTokens, useTokens, testId } from '@jingluo/ui-native'

import { formatByteSize } from '../../../../../src/utils/formatBytes.js'
import type { BackupSpaceView, OperationSpaceView } from './backupSpace.js'
import { isOperationSpaceView } from './backupSpace.js'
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

/**
 * 加密归档面板（L4）的视图。字段全部来自 `portableArchive` / `useProtectionArchive` 的真实状态：
 * 接线与否、口径、预览、回执都不是屏幕自己编的。
 */
export interface ProtectionArchiveView {
  readonly exportHintKey: string
  readonly importHintKey: string
  /** 真实接线状态：false = 没接上（按钮禁用，并逐条说明缺什么，不摆一个点了必然失败的按钮） */
  readonly wired: boolean
  readonly missing: readonly string[]
  readonly busyText: string | null
  /** 口令阶段（导出/导入各用一次，口令不落盘）；null = 不在口令阶段 */
  readonly prompt: {
    readonly purpose: 'export' | 'import'
    readonly value: string
    readonly fileName: string | null
    readonly error: string | null
  } | null
  /** 待确认的导入预览（null = 没有）。文案本身写明「还没有写入任何数据」 */
  readonly previewText: string | null
  readonly previewWarnings: readonly string[]
  /** 导出回执（只记时间 / 文件名 / 范围 / 代次，不承诺「已保管」） */
  readonly receipt: string | null
  /** 一类结论 + 一条可执行建议（六类失败逐类给，不折叠成「导入失败」） */
  readonly notice: { readonly tone: 'ok' | 'error'; readonly text: string; readonly hint: string | null } | null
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
  /** 口令输入 */
  readonly onArchivePassphraseChange: (text: string) => void
  /** 提交口令（导出=开始加密；导入=开始校验并生成预览） */
  readonly onArchivePassphraseSubmit: () => void
  /** 看过预览后确认导入（未确认绝不写库） */
  readonly onArchiveConfirmImport: () => void
  /** 取消口令 / 取消预览 */
  readonly onArchiveCancel: () => void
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
 * 空间正文（S08）：预算视图自带 `detailText`（带真实数字、还差多少、缺哪几项）时优先用它 ——
 * 那是**这次真的算出来的**结论；i18n 模板只兜底「只有负载字节数」的旧入口。
 */
const spaceBodyText = (space: BackupSpaceView, t: (key: string) => string): string => {
  if (isOperationSpaceView(space) && space.detailText !== null) {
    return space.detailText
  }
  return fillSpaceText(t(space.bodyKey), space)
}

/**
 * 阻断原因是**互斥**的两条路（S08）：
 *   · `insufficient` → 引导清理（还差多少，数字写在正文里）；
 *   · `unknown`      → 引导确认 / 重试探测（说清「读不到的是什么」），**不许**写成「不足」。
 * 两者在给按钮的 `disabled` 上一致（都不许点），但在文案、色调与建议上必须分开。
 */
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

/** 预算分项明细：每一项都带「几份」，让用户看得懂「为什么需要这么多」。 */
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

      {/* L4 加密归档：导出（口令 → 加密 → 系统分享）/ 导入（选文件 → 口令 → 预览 → 确认 → 事务写库） */}
      <View testID={testId('dataProtection', 'w14Archive')} style={[styles.section, { backgroundColor: tokens.color.bgElevated }]}>
        <Button
          testID={testId('dataProtection', 'w14Export')}
          label={t('protection.archive.export')}
          variant="secondary"
          disabled={!archive.wired}
          busy={archive.busyText !== null && archive.prompt?.purpose === 'export'}
          onPress={props.onExport}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {t(archive.exportHintKey)}
        </AppText>
        <Button
          testID={testId('dataProtection', 'w14Import')}
          label={t('protection.archive.import')}
          variant="secondary"
          disabled={!archive.wired}
          busy={archive.busyText !== null && archive.prompt?.purpose === 'import'}
          onPress={props.onImport}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {t(archive.importHintKey)}
        </AppText>

        {/* 没接线就说清缺哪几项：用户看到的是「等什么」，不是一句「不支持」 */}
        {archive.wired ? null : (
          <>
            <AppText variant="caption" tone="warning" selectable>
              加密归档入口还没接上，按钮先禁用：
            </AppText>
            {archive.missing.map((reason) => (
              <AppText variant="caption" tone="warning" selectable key={reason}>
                · {reason}
              </AppText>
            ))}
          </>
        )}

        {archive.busyText === null ? null : (
          <AppText variant="caption" tone="secondary" selectable>
            {archive.busyText}
          </AppText>
        )}

        {/* 口令阶段：口令只用于当场加解密，不进任何存储 */}
        {archive.prompt === null ? null : (
          <View style={styles.point}>
            <AppText variant="caption" tone="secondary" selectable>
              {archive.prompt.purpose === 'export'
                ? '口令用于加密这份归档，本 App 不保存口令；丢了口令这份归档就打不开。'
                : `口令用于解密${archive.prompt.fileName === null ? '这个文件' : `「${archive.prompt.fileName}」`}，本 App 不保存口令。`}
            </AppText>
            <Input
              testID={testId('dataProtection', 'w14ArchivePassphrase')}
              label="归档口令"
              value={archive.prompt.value}
              onChangeText={props.onArchivePassphraseChange}
              placeholder="输入口令"
              maxLength={1024}
              {...(archive.prompt.error === null ? {} : { errorText: archive.prompt.error })}
            />
            <View style={styles.row}>
              <Button
                testID={testId('dataProtection', 'w14ArchivePassphraseSubmit')}
                label={archive.prompt.purpose === 'export' ? '开始导出' : '开始校验'}
                variant="primary"
                onPress={props.onArchivePassphraseSubmit}
              />
              <Button
                testID={testId('dataProtection', 'w14ArchivePassphraseCancel')}
                label="取消"
                variant="ghost"
                onPress={props.onArchiveCancel}
              />
            </View>
          </View>
        )}

        {/* 导入预览：看过并点确认才写库（这一块出现时，本机还一个字节都没写） */}
        {archive.previewText === null ? null : (
          <View style={styles.point}>
            <AppText variant="caption" tone="warning" selectable>
              导入预览（还没有写入任何数据）
            </AppText>
            <AppText variant="caption" tone="secondary" selectable>
              {archive.previewText}
            </AppText>
            {archive.previewWarnings.map((warning) => (
              <AppText variant="caption" tone="warning" selectable key={warning}>
                · {warning}
              </AppText>
            ))}
            <View style={styles.row}>
              <Button
                testID={testId('dataProtection', 'w14ArchiveConfirmImport')}
                label="确认导入"
                variant="primary"
                onPress={props.onArchiveConfirmImport}
              />
              <Button
                testID={testId('dataProtection', 'w14ArchiveCancelImport')}
                label="取消"
                variant="ghost"
                onPress={props.onArchiveCancel}
              />
            </View>
          </View>
        )}

        {/* 导出回执：只说「交给了系统分享面板」，不说「已安全保管」 */}
        {archive.receipt === null ? null : (
          <AppText variant="caption" tone="secondary" selectable>
            {archive.receipt}
          </AppText>
        )}

        {archive.notice === null ? null : (
          <>
            <AppText variant="caption" tone={archive.notice.tone === 'ok' ? 'ok' : 'danger'} selectable>
              {archive.notice.text}
            </AppText>
            {archive.notice.hint === null ? null : (
              <AppText variant="caption" tone="warning" selectable>
                {archive.notice.hint}
              </AppText>
            )}
          </>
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
  budget: { gap: 2, marginTop: 2 },
})
