/**
 * ProtectionScreen：「聊天记录与备份」页（规格 FILE-STORAGE-UX-SPEC §2）。
 *
 * 面向小白用户的极简版，风格与应用里其它设置页一致（参考 DeepSeek 官方「数据管理」页）：
 * 浅灰底、一行一个白色大圆角卡片，行内左侧标题、右侧灰色箭头，行下方灰色小字说明。
 * 外壳由路由的 `SettingsPageFrame` 提供（返回 + 关闭圆钮 + 居中标题）；**行与卡片复用设置页的
 * `SettingsGroup` / `SettingsRow`**，不再自造按钮 / 卡片风格（`ux-page-v2-structure` 钉住）。
 *
 * 从上到下：
 *   「导出所有聊天记录」→「导入聊天记录」→「从链接导入」→「已使用 X」+「清理缓存」→ 最底部一行小字「遇到问题？查看诊断信息」。
 * 自动备份由后台调度器静默运行；手动「立即备份」与「从本机备份恢复」只放在折叠区（`DiagnosticsPanel`）里。
 *
 * 屏幕只做渲染：文案与数字全部由上游纯函数给出（`COPY` / `buildStorageCardView` / `useProtectionArchive`）。
 * **本文件里的字符串字面量就是用户默认看到的话**：不得出现规格 §6 的禁用词，
 * 也不得出现「口令 / 加密 / 密钥 / 恢复点 / 快照 / 备份集 / 本机保护」（`ux-page-v2-no-jargon` 逐条扫）；
 * 工程信息一律放进 `DiagnosticsPanel`（折叠区内部）。
 */
import type { ReactNode } from 'react'
import { useState } from 'react'
import { Keyboard, Pressable, ScrollView, StyleSheet, Text as RNText, TextInput, View } from 'react-native'

import { AppText, Modal, contentColumnStyle, pickTokens, testId, useTokens } from '@jingluo/ui-native'
import type { TextTone } from '@jingluo/ui-native'

import { SETTINGS_PAGE_PADDING_H, SettingsGroup, SettingsRow } from '../settings/SettingsScreen.js'
import type { DiagnosticsPanelProps } from './DiagnosticsPanel.js'
import { DiagnosticsPanel } from './DiagnosticsPanel.js'
import { noticeShownAt } from './noticePlacement.js'
import type { StorageCardView } from './storageCardView.js'
import { COPY } from './userMessages.js'

export type { ProtectionRestoreView } from './DiagnosticsPanel.js'

const base = pickTokens('light')

/** 一句带成败的提示（成功是绿色、失败是红色）。文案已经是人话。 */
export interface ScreenNotice {
  readonly ok: boolean
  readonly text: string
}

/** 导出 / 导入 / 链接导入的视图（`useProtectionArchive` 的状态子集）。 */
export interface TransferView {
  /** 导出链路是否接线；false = 导出行不可点 */
  readonly wired: boolean
  /** 导入入口是否可用；false = 导入行不可点 */
  readonly importWired: boolean
  readonly busyText: string | null
  /** 最近一次动作来自哪一行（忙碌文字与提示都挂在那一行） */
  readonly origin: 'export' | 'import' | 'link'
  /** 非 null = 显示「请输入密码」（只有带密码的旧文件才会出现） */
  readonly prompt: {
    readonly purpose: 'import'
    readonly value: string
    readonly fileName: string | null
    readonly error: string | null
  } | null
  /** 非 null = 显示导入确认弹窗；数字来自真实 preview / inspect 结果 */
  readonly confirm: { readonly conversations: number; readonly attachments: number } | null
  readonly notice: {
    readonly tone: 'ok' | 'error'
    readonly text: string
    readonly hint: string | null
    readonly origin: 'export' | 'import' | 'link'
    readonly viewChats: boolean
  } | null
}

export interface ProtectionScreenProps {
  /** 应用处于安全模式（页面顶部一句话；明细在折叠区） */
  readonly safeModeActive: boolean
  readonly transfer: TransferView
  readonly storage: StorageCardView
  readonly storageNotice: ScreenNotice | null
  readonly diagnostics: DiagnosticsPanelProps
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onExport: () => void
  readonly onImport: () => void
  readonly onImportFromLink: (url: string) => void
  readonly onPassphraseChange: (text: string) => void
  readonly onPassphraseSubmit: () => void
  readonly onConfirmImport: () => void
  readonly onCancelImport: () => void
  readonly onClearCache: () => void
  /** 「去查看」：回聊天页（路由里沿用设置页外壳的关闭行为） */
  readonly onViewChats: () => void
}

/** 卡片下方的灰色小字说明（卡片与说明之间 8，说明与下一块之间补足到 22） */
function Note(props: { readonly children: string; readonly tone?: TextTone; readonly testID?: string }): ReactNode {
  return (
    <View testID={props.testID} style={styles.note}>
      <AppText variant="caption" tone={props.tone ?? 'muted'} selectable>
        {props.children}
      </AppText>
    </View>
  )
}

/** 没有说明的卡片后面补一段间距，让每块之间都是 22 */
function Gap(): ReactNode {
  return <View style={styles.gap} />
}

export function ProtectionScreen(props: ProtectionScreenProps) {
  const { transfer, storage, insets } = props
  const tokens = useTokens()
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState('')
  const transferBusy = transfer.busyText !== null
  const busyOn = (origin: TransferView['origin']): string | null =>
    transferBusy && transfer.origin === origin ? transfer.busyText : null
  const noticeFor = (origin: TransferView['origin']): ReactNode => {
    const notice = noticeShownAt(transfer.notice, origin)
    if (notice === null) {
      return null
    }
    return (
      <View style={styles.noticeRow}>
        <AppText variant="caption" tone={notice.tone === 'ok' ? 'ok' : 'danger'} selectable>
          {notice.text}
        </AppText>
        {notice.hint === null ? null : (
          <AppText variant="caption" tone="warning" selectable>
            {notice.hint}
          </AppText>
        )}
        {notice.viewChats ? (
          <Pressable
            testID={testId('dataProtection', 'uxViewChats')}
            accessibilityRole="link"
            hitSlop={8}
            onPress={props.onViewChats}
          >
            <RNText style={[styles.link, { color: tokens.color.accent }]}>{COPY.viewChats}</RNText>
          </Pressable>
        ) : null}
      </View>
    )
  }

  const exportEnabled = transfer.wired && !transferBusy
  const importEnabled = transfer.importWired && !transferBusy

  return (
    <ScrollView
      testID={testId('dataProtection', 'uxScreen')}
      style={{ flex: 1, backgroundColor: tokens.color.sidebarFill }}
      contentContainerStyle={[
        styles.content,
        contentColumnStyle,
        { paddingHorizontal: SETTINGS_PAGE_PADDING_H, paddingTop: insets.top, paddingBottom: insets.bottom + base.space.xl },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      {props.safeModeActive ? <Note tone="danger">{COPY.safeModeBanner}</Note> : null}

      {/* 导出：不设密码，点一下直接生成文件并拉起系统分享 */}
      <SettingsGroup last>
        <SettingsRow
          testID={testId('dataProtection', 'uxExport')}
          label={COPY.exportButton}
          value={transfer.wired ? busyOn('export') : COPY.unavailable}
          chevron
          {...(exportEnabled ? { onPress: props.onExport } : {})}
        />
      </SettingsGroup>
      {noticeFor('export')}
      <Note testID={testId('dataProtection', 'uxExportHint')}>{COPY.exportHint}</Note>

      {/* 导入：选文件 → 按文件头自动识别；只有带密码的旧文件才问密码 */}
      <SettingsGroup last>
        <SettingsRow
          testID={testId('dataProtection', 'uxImport')}
          label={COPY.importButton}
          value={transfer.importWired ? busyOn('import') : COPY.unavailable}
          chevron
          {...(importEnabled ? { onPress: props.onImport } : {})}
        />
      </SettingsGroup>
      {noticeFor('import')}
      <Gap />

      {/* 从链接导入：只收 https:// */}
      <SettingsGroup last>
        <SettingsRow
          testID={testId('dataProtection', 'uxLinkToggle')}
          label={COPY.linkImportButton}
          value={transfer.importWired ? busyOn('link') : COPY.unavailable}
          chevron
          {...(importEnabled ? { onPress: () => setLinkOpen((open) => !open) } : {})}
        />
        {linkOpen ? (
          <>
            <TextInput
              testID={testId('dataProtection', 'uxLinkUrl')}
              accessibilityLabel={COPY.linkImportLabel}
              value={linkUrl}
              onChangeText={setLinkUrl}
              placeholder={COPY.linkImportPlaceholder}
              placeholderTextColor={tokens.color.textMuted}
              maxLength={2048}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={[styles.input, { color: tokens.color.text, borderColor: tokens.color.border }]}
            />
            {/* 链接区的提示（https:// 校验失败 / 下载失败 / 成功 + 去查看）就画在输入框正下方、提交行之上：
                同一张卡片里，软键盘收起后与输入框同屏，不会落到卡片外面被键盘盖住 */}
            {noticeFor('link')}
            <SettingsRow
              testID={testId('dataProtection', 'uxLinkSubmit')}
              label={COPY.linkImportSubmit}
              chevron
              dividerBefore
              {...(importEnabled
                ? {
                    onPress: () => {
                      // 先收键盘，提示才不会被盖住；空链接也照常提交，由 hook 给出「请使用以 https:// 开头的链接」
                      Keyboard.dismiss()
                      props.onImportFromLink(linkUrl)
                    },
                  }
                : {})}
            />
          </>
        ) : null}
      </SettingsGroup>
      {linkOpen ? (
        <View style={styles.noticeRow}>
          <AppText variant="caption" tone="muted" selectable>
            {COPY.linkImportNote}
          </AppText>
        </View>
      ) : (
        // 输入区收起时（比如导入成功后用户收起了它）提示仍要看得见：回退到卡片下面
        noticeFor('link')
      )}
      <Gap />

      {/* 存储：「已使用 X」是右侧值行，不可点；读不到时显示说明，不显示 0 */}
      <SettingsGroup last testID={testId('dataProtection', 'uxStorageCard')}>
        <SettingsRow
          testID={testId('dataProtection', 'uxStorageUsed')}
          label={storage.usedValue === null ? (storage.statusText ?? COPY.storageUsedLabel) : COPY.storageUsedLabel}
          value={storage.usedValue}
        />
        <SettingsRow
          testID={testId('dataProtection', 'uxClearCache')}
          label={storage.clearLabel}
          chevron
          dividerBefore
          {...(storage.clearDisabled ? {} : { onPress: props.onClearCache })}
        />
      </SettingsGroup>
      <Note>{storage.promise}</Note>
      {props.storageNotice === null ? null : (
        <Note tone={props.storageNotice.ok ? 'ok' : 'danger'}>{props.storageNotice.text}</Note>
      )}

      {/* 折叠区：页面最底部一行很小的灰字，默认收起，展开后才渲染工程信息与「立即备份」 */}
      <Pressable
        testID={testId('dataProtection', 'uxDiagnosticsToggle')}
        accessibilityRole="link"
        hitSlop={8}
        style={styles.toggle}
        onPress={() => setDiagnosticsOpen((open) => !open)}
      >
        <RNText style={[styles.toggleText, { color: tokens.color.textMuted }]}>
          {diagnosticsOpen ? COPY.diagnosticsToggleClose : COPY.diagnosticsToggleOpen}
        </RNText>
      </Pressable>
      {diagnosticsOpen ? <DiagnosticsPanel {...props.diagnostics} /> : null}

      {/* 带密码的旧文件才会走到这里；普通 ZIP 不问密码 */}
      <Modal
        visible={transfer.prompt !== null}
        title={COPY.importPassphraseTitle}
        confirmLabel={COPY.importSubmit}
        cancelLabel={COPY.cancel}
        onConfirm={props.onPassphraseSubmit}
        onRequestClose={props.onCancelImport}
        dismissible={false}
        busy={transferBusy}
        testID={testId('dataProtection', 'uxPassphraseDialog')}
      >
        {transfer.prompt === null ? null : (
          <>
            <AppText variant="body" tone="secondary" selectable>
              {COPY.importPassphraseNote(transfer.prompt.fileName)}
            </AppText>
            <TextInput
              testID={testId('dataProtection', 'uxPassphrase')}
              accessibilityLabel={COPY.importPassphraseLabel}
              value={transfer.prompt.value}
              onChangeText={props.onPassphraseChange}
              placeholder={COPY.importPassphrasePlaceholder}
              placeholderTextColor={tokens.color.textMuted}
              maxLength={1024}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.dialogInput, { color: tokens.color.text, borderColor: tokens.color.border }]}
            />
            {transfer.prompt.error === null ? null : (
              <AppText variant="caption" tone="danger" selectable>
                {transfer.prompt.error}
              </AppText>
            )}
          </>
        )}
      </Modal>

      {/* 导入确认弹窗：数字来自真实预览；点确认前一个字节都没写 */}
      <Modal
        visible={transfer.confirm !== null}
        title={COPY.confirmImportTitle}
        confirmLabel={COPY.confirmImport}
        cancelLabel={COPY.cancel}
        onConfirm={props.onConfirmImport}
        onRequestClose={props.onCancelImport}
        dismissible={false}
        busy={transferBusy}
        testID={testId('dataProtection', 'uxConfirmDialog')}
      >
        {transfer.confirm === null ? null : (
          <AppText variant="body" tone="secondary" selectable>
            {COPY.confirmImportBody(transfer.confirm.conversations, transfer.confirm.attachments)}
          </AppText>
        )}
      </Modal>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: base.space.xl,
  },
  /** 卡片下方说明：与卡片隔 8（`SettingsGroup last` 自带 4），与下一块之间补到 22 */
  note: {
    marginTop: 4,
    marginBottom: 18,
    paddingHorizontal: 16,
  },
  gap: { height: 18 },
  noticeRow: {
    marginTop: 4,
    paddingHorizontal: 16,
    gap: 4,
  },
  link: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
  },
  input: {
    marginHorizontal: 16,
    marginTop: 10,
    marginBottom: 10,
    height: 44,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  dialogInput: {
    height: 44,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  toggle: {
    alignSelf: 'center',
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  toggleText: {
    fontSize: 12,
    lineHeight: 16,
  },
})
