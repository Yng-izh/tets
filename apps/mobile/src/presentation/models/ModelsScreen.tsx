// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * ModelsScreen：服务配置（对照旧版 `src/components/settings/ApiConfigFields.tsx`），只做渲染。
 *
 * 旧版的形态是「渠道三选一 + 下面直接展开这一渠道的字段」，不是三行手风琴列表：用户先看到
 * 「内置服务 / DeepSeek 官方服务 / 第三方服务」三张卡，选中的那张下方就是它的表单。
 * 这里按同一顺序与同一信息层级还原：服务商卡片 → 展开的字段（地址 / 模型 / Key）→ 底部确认。
 *
 * 三条结构上的保证（不是「渲染了但禁用」）：
 *   1. **内置服务没有 Key 区**：`subPage.showKeySection === false` 时渲染的是托管 Key 状态块，
 *      而 `CredentialFields`（唯一包含 Key 输入框的组件）只在 `showKeySection` 为真时才被挂载 ——
 *      内置服务那一支里它根本不在组件树中；
 *   2. **协议不让用户二选一**：本文件没有任何「选择协议」的控件，只在服务商卡片下面显示
 *      `protocol.labelKey` 这一句结论（外加一句次要的「协议自动识别」说明）；
 *   3. **对齐四态各有可做的事**：对齐中不可操作、已对齐给尾号 + 重新对齐、失败给一行次要红字 + 重试、
 *      未登录给登录提示。
 *
 * 端口未接线（`alignWired` / `probeWired` 为 false）时，按钮 disabled 并如实显示「未接线」——
 * 绝不伪造「已对齐 / 已探测」的成功态。
 */
import { Fragment, type ReactNode } from 'react'
import { presentation } from '../../../../../packages/design-tokens/presentation.js'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import type { SourceRowId } from '../../../../../src/features/models/index.js'
import { AppText, contentColumnStyle, IconChevronDownOutline14, IconCheckOutline16, pickTokens, testId, useTokens } from '@jingluo/ui-native'

import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { MODELS_IDS, modelsRowId } from './modelsTestIds.js'
import { protocolLabelKeyOf } from './modelsViewModel.js'
import type { ModelsHint, ModelsScreenView } from './modelsViewModel.js'

/** 静态度量（间距 / 圆角与配色无关，两种外观下相同） */
const metrics = pickTokens('light')

/** 选中卡片的底色：与设置页同一套（token 里没有「选中底色」这一档） */

export interface ModelsScreenProps {
  readonly view: ModelsScreenView
  /** i18n 取值函数：文案真源在 `src/i18n/fragments/w14-03.ts`，组件里不出现中文句子 */
  readonly t: (key: string) => string
  readonly onOpenRow: (row: SourceRowId) => void
  readonly onBack: () => void
  readonly onEditDraft: (row: SourceRowId, patch: { baseUrl?: string; model?: string; apiKey?: string }) => void
  readonly onRetryAlign: () => void
  readonly onRealign: () => void
  /** 托管 Key 网关是否接线 */
  readonly alignWired: boolean
  /** 协议探测通道是否接线 */
  readonly probeWired: boolean
  /** 点「确认」：落库（来源 + Key）；未提供则退化为只收起表单 */
  readonly onConfirm?: () => void
  /** 确认的结果提示（已保存 / 未保存的原因）；null = 没有 */
  readonly confirmNote?: string | null
  /** 确认进行中（按钮不可重复点） */
  readonly confirming?: boolean
}

/** 轻提示 → 一句话（拼装只在这里，界面其余地方不自己造句） */
const hintTextOf = (hint: ModelsHint, t: (key: string) => string): string => {
  switch (hint.kind) {
    case 'aligning':
      return t('models.managedKeyAligningHint')
    case 'aligned':
      return hint.tailText === null ? t('models.managedKeyAligned') : `${t('models.managedKeyAligned')} ${hint.tailText}`
    case 'retry-needed':
      return `${t('models.managedKeyRetry')} · ${hint.reason}`
    case 'signed-out':
      return t('models.managedKeySignedOutHint')
    case 'probing':
      return t('models.protocolProbing')
    case 'protocol-detected':
      return t(protocolLabelKeyOf(hint.protocol))
    case 'protocol-changed':
      return t('models.protocolChanged')
    default:
      return ''
  }
}

/** 表单输入行：标签 + 输入框（输入框样式走 tokens，脚本靠 `fieldXxx` 这组既有 testID 定位） */
const Field = (props: {
  readonly label: string
  readonly value: string
  readonly placeholder?: string
  readonly secure?: boolean
  readonly testID: string
  readonly onChangeText: (value: string) => void
}): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={styles.field}>
      <AppText variant="caption" tone="secondary">
        {props.label}
      </AppText>
      <TextInput
        testID={props.testID}
        value={props.value}
        placeholder={props.placeholder}
        placeholderTextColor={tokens.color.textMuted}
        autoCapitalize="none"
        secureTextEntry={props.secure === true}
        accessibilityLabel={props.label}
        onChangeText={props.onChangeText}
        style={[
          styles.input,
          {
            minHeight: tokens.control.inputMinHeight,
            borderRadius: metrics.radius.pill,
            borderColor: 'transparent',
            backgroundColor: tokens.color.inputFill,
            color: tokens.color.text,
            fontSize: tokens.type.body.fontSize,
            lineHeight: tokens.type.body.lineHeight,
          },
        ]}
      />
    </View>
  )
}

/**
 * 用户自己维护的凭证字段（唯一包含 Key 输入框的组件）。
 * **只有 `showKeySection === true` 的行才会挂载它** —— 内置服务行结构上没有 Key 区。
 */
const CredentialFields = (props: {
  readonly row: SourceRowId
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly t: (key: string) => string
  readonly onEditDraft: ModelsScreenProps['onEditDraft']
}): ReactNode => (
  <View style={styles.fields}>
    <Field
      testID={MODELS_IDS.fieldBaseUrl}
      label={props.t('models.fieldBaseUrl')}
      placeholder={props.t('settingsBaseUrlPlaceholder')}
      value={props.baseUrl}
      onChangeText={(value) => props.onEditDraft(props.row, { baseUrl: value })}
    />
    <Field
      testID={MODELS_IDS.fieldApiKey}
      label={props.t('models.fieldApiKey')}
      value={props.apiKey}
      secure
      onChangeText={(value) => props.onEditDraft(props.row, { apiKey: value })}
    />
    <Field
      testID={MODELS_IDS.fieldModel}
      label={props.t('models.fieldModel')}
      placeholder={props.t('settingsModelPlaceholder')}
      value={props.model}
      onChangeText={(value) => props.onEditDraft(props.row, { model: value })}
    />
  </View>
)

/** 内置服务的托管 Key 状态块：只有状态 + 尾号 + 动作，没有任何输入框 */
const ManagedKeyBlock = (props: {
  readonly view: ModelsScreenView
  readonly t: (key: string) => string
  readonly alignWired: boolean
  readonly onRetryAlign: () => void
  readonly onRealign: () => void
}): ReactNode => {
  const tokens = useTokens()
  const alignment = props.view.alignment
  const aligning = alignment.status === 'aligning'
  const canAct = !aligning && props.alignWired
  return (
    <View testID={MODELS_IDS.managedKeyBlock} style={styles.fields}>
      {/* 「Key 由服务下发，无需填写」：与旧版一样先说明这一支不需要 Key */}
      <AppText variant="body" tone="secondary">
        {props.t('models.rowBuiltinDesc')}
      </AppText>
      <View style={styles.statusRow}>
        <AppText variant="body" tone="secondary">
          {props.t('models.managedKeyIssuedBy')}
        </AppText>
        <AppText testID={MODELS_IDS.managedKeyStatus} variant="bodyStrong">
          {props.t(alignment.statusKey)}
        </AppText>
      </View>
      {/* 尾号只在「已对齐」时出现；其它状态没有可信尾号，显示出来就是误导 */}
      {alignment.tailText === null ? null : (
        <AppText testID={MODELS_IDS.managedKeyTail} variant="mono" tone="secondary" selectable>
          {alignment.tailText}
        </AppText>
      )}
      {/* 失败原因只是一行次要红字（旧版也没有大红框） */}
      {alignment.notice === null ? null : (
        <AppText testID={MODELS_IDS.managedKeyNotice} variant="caption" tone="danger" selectable>
          {alignment.notice}
        </AppText>
      )}
      {aligning ? (
        <AppText variant="caption" tone="muted">
          {props.t('models.managedKeyAligningHint')}
        </AppText>
      ) : alignment.canRetry ? (
        <View style={styles.fields}>
          <AppText variant="caption" tone="danger" selectable>
            {alignment.reason}
          </AppText>
          <Pressable
            testID={MODELS_IDS.managedKeyRetry}
            disabled={!canAct}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canAct }}
            onPress={props.onRetryAlign}
            style={[
              styles.action,
              {
                borderRadius: metrics.radius.pill,
                borderColor: tokens.color.border,
                backgroundColor: tokens.color.bgElevated,
                opacity: canAct ? 1 : 0.55,
              },
            ]}
          >
            <AppText variant="bodyStrong">{props.t('models.managedKeyRetryAction')}</AppText>
          </Pressable>
        </View>
      ) : alignment.status === 'signed-out' ? (
        <AppText variant="caption" tone="muted">
          {props.t('models.managedKeySignedOutHint')}
        </AppText>
      ) : (
        <Pressable
          testID={MODELS_IDS.managedKeyRetry}
          disabled={!canAct}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canAct }}
          onPress={props.onRealign}
          style={[
            styles.action,
            {
              borderRadius: metrics.radius.pill,
              borderColor: tokens.color.border,
              backgroundColor: tokens.color.bgElevated,
              opacity: canAct ? 1 : 0.55,
            },
          ]}
        >
          <AppText variant="bodyStrong">{props.t('models.managedKeyRealignAction')}</AppText>
        </Pressable>
      )}
      {props.alignWired ? null : (
        <AppText variant="caption" tone="muted">
          {props.t('models.alignUnwired')}
        </AppText>
      )}
    </View>
  )
}

export const ModelsScreen = (props: ModelsScreenProps): ReactNode => {
  const { view, t } = props
  const tokens = useTokens()
  const sub = view.subPage
  const hint = view.hint === null ? null : hintTextOf(view.hint, t)

  return (
    <SettingsPageFrame title={t('models.title')} onLocalBack={sub.visible ? props.onBack : undefined} backTestID={MODELS_IDS.back}>
      <ScrollView testID={MODELS_IDS.screen} style={{ flex: 1 }}
        contentContainerStyle={[styles.container, contentColumnStyle]} keyboardShouldPersistTaps="handled">
        <View testID={MODELS_IDS.rowList} style={[styles.cards, { backgroundColor: tokens.color.bgElevated }]}>
          {view.rows.map((row, index) => (
            <Fragment key={row.id}>
              {index === 0 ? null : <View style={[styles.divider, { backgroundColor: tokens.color.borderSoft }]} />}
              <Pressable testID={modelsRowId(row.id)} accessibilityRole="button"
                accessibilityState={{ expanded: sub.visible && sub.row === row.id, selected: row.isActive }}
                onPress={() => sub.visible && sub.row === row.id ? props.onBack() : props.onOpenRow(row.id)}
                style={({ pressed }) => [styles.card, pressed && { backgroundColor: tokens.color.interactiveHover }]}>
                <Text style={[styles.rowTitle, { color: tokens.color.text }]}>{t(row.titleKey)}</Text>
                <View style={styles.rowStatus}>
                  {row.isActive ? <IconCheckOutline16 size={14} color={tokens.color.text} /> : null}
                  <Text style={[styles.statusText, { color: row.isActive ? tokens.color.text : tokens.color.textSecondary }]}>
                    {t(row.isActive ? 'models.rowCurrent' : row.hasDraft ? 'models.rowConfigured' : 'models.rowUnconfigured')}
                  </Text>
                </View>
                <View style={sub.visible && sub.row === row.id ? { transform: [{ rotate: '180deg' }] } : undefined}>
                  <IconChevronDownOutline14 size={16} color={tokens.color.textSecondary} />
                </View>
              </Pressable>
      {/* 展开区：选中的那一支的字段。内置服务这一支里没有 Key 输入框（结构上不存在） */}
      {sub.visible && sub.row === row.id ? (
        <View
          testID={MODELS_IDS.subPage}
          style={styles.panel}
        >
          {sub.row === 'thirdparty' ? (
            <View style={styles.fields}>
              {/* 协议结论只有一句（没有选择控件）；「自动识别」是次要说明 */}
              <AppText testID={MODELS_IDS.protocolLine} variant="caption" tone="secondary">
                {t(view.protocol.labelKey)}
              </AppText>
              {view.protocol.probeHintKey === null ? null : (
                <AppText testID={MODELS_IDS.probeHint} variant="caption" tone="muted">
                  {t(view.protocol.probeHintKey)}
                </AppText>
              )}
              {props.probeWired ? null : (
                <AppText variant="caption" tone="muted">
                  {t('models.probeUnwired')}
                </AppText>
              )}
            </View>
          ) : null}

          {sub.showKeySection ? (
            <CredentialFields
              row={sub.row ?? 'thirdparty'}
              baseUrl={sub.draft === null ? '' : sub.draft.baseUrl}
              model={sub.draft === null ? '' : sub.draft.model}
              apiKey={sub.draft === null ? '' : sub.draft.apiKey}
              t={t}
              onEditDraft={props.onEditDraft}
            />
          ) : (
            <ManagedKeyBlock
              view={view}
              t={t}
              alignWired={props.alignWired}
              onRetryAlign={props.onRetryAlign}
              onRealign={props.onRealign}
            />
          )}

          {props.confirmNote === undefined || props.confirmNote === null ? null : (
            <AppText testID={testId('models', 'confirmNote')} variant="caption" tone="secondary" selectable>
              {props.confirmNote}
            </AppText>
          )}
          {/* 底部确认：把当前行的地址 / 模型 / Key 写进来源配置（`onConfirm`）；聊天按它发送 */}
          <Pressable
            testID={testId('models', 'save')}
            accessibilityRole="button"
            accessibilityState={{ disabled: props.confirming === true }}
            disabled={props.confirming === true}
            onPress={props.onConfirm ?? props.onBack}
            style={[
              styles.saveButton,
              { borderRadius: metrics.radius.pill, backgroundColor: tokens.color.accent, borderColor: tokens.color.accent },
            ]}
          >
            <AppText variant="bodyStrong" tone="onAccent">
              {t('models.confirmUse')}
            </AppText>
          </Pressable>
        </View>
      ) : null}
            </Fragment>
          ))}
        </View>
        {hint === null || (!sub.visible && view.hint?.kind !== 'retry-needed') ? null : <AppText testID={MODELS_IDS.hint} variant="caption" tone="secondary" selectable>{hint}</AppText>}
      </ScrollView>
    </SettingsPageFrame>
  )
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: presentation.sheetModelGutter, paddingBottom: 24, gap: 12 },
  cards: { borderRadius: presentation.cardRadius, overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth, marginHorizontal: 16 },
  card: { minHeight: presentation.settingsRowHeight, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 10 },
  rowTitle: { flex: 1, fontSize: 16, lineHeight: 22 },
  rowStatus: { flex: 0.9, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, minWidth: 0 },
  statusText: { fontSize: 15, lineHeight: 20, flexShrink: 1 },
  panel: { gap: metrics.space.md, paddingHorizontal: 24, paddingBottom: 16 },
  fields: { gap: metrics.space.sm },
  field: { gap: metrics.space.xxs },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: metrics.space.sm },
  input: { minHeight: presentation.fieldHeight, borderWidth: 1, paddingHorizontal: metrics.space.md, paddingVertical: metrics.space.sm },
  action: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: metrics.space.lg,
    borderWidth: 1,
  },
  saveButton: {
    alignSelf: 'flex-start',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: 18,
    borderWidth: 1,
  },
})
