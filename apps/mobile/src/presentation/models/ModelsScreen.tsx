/**
 * ModelsScreen：三行手风琴（内置服务 / 第三方服务 / DeepSeek 官方服务）+ 子页，只做渲染。
 *
 * 三条结构上的保证（不是「渲染了但禁用」）：
 *   1. **内置服务子页没有 Key 区**：`subPage.showKeySection === false` 时渲染的是托管 Key 状态块，
 *      而 `CredentialFields`（唯一包含 Key 输入框的组件）**只在 `showKeySection` 为真时才被挂载** ——
 *      内置服务那一支里它根本不在组件树中。领域层 `managedKeyView().showKeyField` 恒 false，
 *      `accordionReducer` 对 builtin 行强制把 apiKey 置空，两处堵死。
 *   2. **协议不让用户二选一**：本文件没有任何「选择协议」的控件，只显示 `protocol.labelKey` 这一句结论。
 *   3. **对齐四态各有可做的事**：对齐中不可操作、已对齐给尾号 + 重新对齐、失败给原因 + 重试、未登录给登录提示。
 *
 * 端口未接线（`alignWired` / `probeWired` 为 false）时，按钮 disabled 并如实显示「未接线」——
 * 绝不伪造「已对齐 / 已探测」的成功态（WP 公约第 4 条）。
 */
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import type { SourceRowId } from '../../../../../src/features/models/index.js'
import { MODELS_IDS, modelsRowId } from './modelsTestIds.js'
import { protocolLabelKeyOf } from './modelsViewModel.js'
import type { ModelsHint, ModelsScreenView } from './modelsViewModel.js'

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
    <Text style={styles.label}>{props.t('models.fieldBaseUrl')}</Text>
    <TextInput
      testID={MODELS_IDS.fieldBaseUrl}
      style={styles.input}
      value={props.baseUrl}
      autoCapitalize="none"
      onChangeText={(value) => props.onEditDraft(props.row, { baseUrl: value })}
    />
    <Text style={styles.label}>{props.t('models.fieldModel')}</Text>
    <TextInput
      testID={MODELS_IDS.fieldModel}
      style={styles.input}
      value={props.model}
      autoCapitalize="none"
      onChangeText={(value) => props.onEditDraft(props.row, { model: value })}
    />
    <Text style={styles.label}>{props.t('models.fieldApiKey')}</Text>
    <TextInput
      testID={MODELS_IDS.fieldApiKey}
      style={styles.input}
      value={props.apiKey}
      autoCapitalize="none"
      secureTextEntry
      onChangeText={(value) => props.onEditDraft(props.row, { apiKey: value })}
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
  const alignment = props.view.alignment
  const aligning = alignment.status === 'aligning'
  const canAct = !aligning && props.alignWired
  return (
    <View testID={MODELS_IDS.managedKeyBlock} style={styles.block}>
      <Text style={styles.blockTitle}>{props.t('models.managedKeyIssuedBy')}</Text>
      <Text testID={MODELS_IDS.managedKeyStatus} style={styles.status}>
        {props.t(alignment.statusKey)}
      </Text>
      {/* 尾号只在「已对齐」时出现；其它状态没有可信尾号，显示出来就是误导 */}
      {alignment.tailText === null ? null : (
        <Text testID={MODELS_IDS.managedKeyTail} style={styles.tail}>
          {alignment.tailText}
        </Text>
      )}
      {alignment.notice === null ? null : (
        <Text testID={MODELS_IDS.managedKeyNotice} style={styles.warn} accessibilityRole="alert">
          {alignment.notice}
        </Text>
      )}
      {aligning ? (
        <Text style={styles.hint}>{props.t('models.managedKeyAligningHint')}</Text>
      ) : alignment.canRetry ? (
        <View>
          <Text style={styles.hint}>{alignment.reason}</Text>
          <Pressable
            testID={MODELS_IDS.managedKeyRetry}
            disabled={!canAct}
            accessibilityState={{ disabled: !canAct }}
            onPress={props.onRetryAlign}
            style={[styles.action, !canAct && styles.actionDisabled]}
          >
            <Text style={styles.actionText}>{props.t('models.managedKeyRetryAction')}</Text>
          </Pressable>
        </View>
      ) : alignment.status === 'signed-out' ? (
        <Text style={styles.hint}>{props.t('models.managedKeySignedOutHint')}</Text>
      ) : (
        <Pressable
          testID={MODELS_IDS.managedKeyRetry}
          disabled={!canAct}
          accessibilityState={{ disabled: !canAct }}
          onPress={props.onRealign}
          style={[styles.action, !canAct && styles.actionDisabled]}
        >
          <Text style={styles.actionText}>{props.t('models.managedKeyRealignAction')}</Text>
        </Pressable>
      )}
      {props.alignWired ? null : <Text style={styles.hint}>{props.t('models.alignUnwired')}</Text>}
    </View>
  )
}

export const ModelsScreen = (props: ModelsScreenProps): ReactNode => {
  const { view, t } = props
  const sub = view.subPage
  const hint = view.hint === null ? null : hintTextOf(view.hint, t)

  return (
    <ScrollView testID={MODELS_IDS.screen} contentContainerStyle={styles.container}>
      <Text style={styles.title}>{t('models.title')}</Text>
      {hint === null ? null : (
        <Text testID={MODELS_IDS.hint} style={styles.hint} accessibilityRole="alert">
          {hint}
        </Text>
      )}

      {sub.visible ? (
        <View testID={MODELS_IDS.subPage} style={styles.block}>
          <Pressable testID={MODELS_IDS.back} onPress={props.onBack} style={styles.action}>
            <Text style={styles.actionText}>{t('models.back')}</Text>
          </Pressable>
          <Text style={styles.subtitle}>{view.subPageTitleKey === null ? '' : t(view.subPageTitleKey)}</Text>
          {sub.row === 'thirdparty' ? (
            <View>
              <Text testID={MODELS_IDS.protocolLine} style={styles.status}>
                {t(view.protocol.labelKey)}
              </Text>
              {view.protocol.probeHintKey === null ? null : (
                <Text testID={MODELS_IDS.probeHint} style={styles.hint}>
                  {t(view.protocol.probeHintKey)}
                </Text>
              )}
              {props.probeWired ? null : <Text style={styles.hint}>{t('models.probeUnwired')}</Text>}
            </View>
          ) : null}
          {/*
            结构上的分叉：内置服务行（showKeySection === false）拿到的是托管 Key 状态块；
            凭证字段（含 Key 输入框）只在 showKeySection 为真时才被挂载 —— 内置服务那一支里它不在树中。
          */}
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
        </View>
      ) : (
        <View testID={MODELS_IDS.rowList} style={styles.rows}>
          {view.rows.map((row) => (
            <Pressable
              key={row.id}
              testID={modelsRowId(row.id)}
              onPress={() => props.onOpenRow(row.id)}
              style={[styles.row, row.isActive && styles.rowActive]}
            >
              <View style={styles.rowText}>
                <Text style={styles.rowTitle}>{t(row.titleKey)}</Text>
                <Text style={styles.hint}>{t(row.subtitleKey)}</Text>
              </View>
              {row.hasDraft ? <Text style={styles.badge}>{t('models.rowConfigured')}</Text> : null}
            </Pressable>
          ))}
        </View>
      )}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 16, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  subtitle: { fontSize: 16, fontWeight: '600' },
  block: { gap: 8, padding: 12, borderWidth: 1, borderColor: '#e5e5e5', borderRadius: 8 },
  blockTitle: { fontSize: 14, fontWeight: '600' },
  rows: { gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderWidth: 1, borderColor: '#e5e5e5', borderRadius: 8 },
  rowActive: { borderColor: '#1f6feb' },
  rowText: { flex: 1, gap: 4 },
  rowTitle: { fontSize: 15, fontWeight: '600' },
  badge: { fontSize: 12, color: '#1f6feb' },
  status: { fontSize: 14 },
  tail: { fontSize: 16, letterSpacing: 2 },
  label: { fontSize: 13, color: '#666' },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14 },
  fields: { gap: 6 },
  hint: { fontSize: 12, color: '#666' },
  warn: { fontSize: 12, color: '#b42318' },
  action: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 6, borderWidth: 1, borderColor: '#ccc' },
  actionDisabled: { opacity: 0.5 },
  actionText: { fontSize: 14 },
})
