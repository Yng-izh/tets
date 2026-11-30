/**
 * ProtectionScreen：「聊天记录与备份」页（规格 FILE-STORAGE-UX-SPEC §2）。
 *
 * 原则（冰山模型）：底层安全机制全部拉满，表面只留最简单的人话和最少的选择。页面从上到下只有四块：
 *   卡片一「本机自动保护」→ 卡片二「换机与导入导出」→ 卡片三「存储空间」→ 折叠区「查看技术与诊断信息」。
 *
 * 屏幕只做渲染：四态文案、存储行、导入确认数字全部由上游纯函数给出
 * （`buildUserProtectionCard` / `buildStorageCardView` / `useProtectionArchive`）。
 * **本文件里的字符串字面量就是用户默认看到的话**：不得出现规格 §6 的禁用词
 * （`ux-page-no-jargon` 逐条扫）；工程信息一律放进 `DiagnosticsPanel`（折叠区内部）。
 */
import { useState } from 'react'
import { Modal, ScrollView, StyleSheet, View } from 'react-native'

import { AppText, Button, Input, contentColumnStyle, pickTokens, testId, useTokens } from '@jingluo/ui-native'

import type { DiagnosticsPanelProps } from './DiagnosticsPanel.js'
import { DiagnosticsPanel } from './DiagnosticsPanel.js'
import type { UserProtectionCard } from './protectionStatusCard.js'
import type { StorageCardView } from './storageCardView.js'
import { COPY } from './userMessages.js'

export type { ProtectionRestoreView } from './DiagnosticsPanel.js'

const base = pickTokens('light')

/** 一句带成败的提示（成功是绿色、失败是红色）。文案已经是人话。 */
export interface ScreenNotice {
  readonly ok: boolean
  readonly text: string
}

/** 卡片二的视图（`useProtectionArchive` 的状态子集）。 */
export interface TransferView {
  /** 导出链路是否接线；false = 导出按钮置灰 */
  readonly wired: boolean
  /** 导入入口是否可用；false = 导入按钮置灰 */
  readonly importWired: boolean
  readonly busyText: string | null
  readonly prompt: {
    readonly purpose: 'export' | 'import'
    readonly value: string
    readonly fileName: string | null
    readonly error: string | null
  } | null
  /** 非 null = 显示导入确认弹窗；数字来自真实 preview / inspect 结果 */
  readonly confirm: { readonly conversations: number; readonly attachments: number } | null
  readonly notice: { readonly tone: 'ok' | 'error'; readonly text: string; readonly hint: string | null } | null
}

export interface ProtectionScreenProps {
  readonly card: UserProtectionCard
  readonly backupBusy: boolean
  /** 备份成功的一句「备份完成」（失败原因已体现在卡片的异常态里，不在这里重复） */
  readonly backupNotice: ScreenNotice | null
  /** 应用处于安全模式（页面顶部一句话；明细在折叠区） */
  readonly safeModeActive: boolean
  readonly transfer: TransferView
  readonly storage: StorageCardView
  readonly storageNotice: ScreenNotice | null
  readonly diagnostics: DiagnosticsPanelProps
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly onBackupNow: () => void
  readonly onExport: () => void
  readonly onImport: () => void
  readonly onImportFromLink: (url: string) => void
  readonly onPassphraseChange: (text: string) => void
  readonly onPassphraseSubmit: () => void
  readonly onConfirmImport: () => void
  readonly onCancelImport: () => void
  readonly onClearCache: () => void
}

export function ProtectionScreen(props: ProtectionScreenProps) {
  const { card, transfer, storage, insets } = props
  const tokens = useTokens()
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState('')
  const section = { backgroundColor: tokens.color.bgElevated }
  const transferBusy = transfer.busyText !== null

  return (
    <ScrollView
      testID={testId('dataProtection', 'uxScreen')}
      style={{ flex: 1, backgroundColor: tokens.color.sidebarFill }}
      contentContainerStyle={[
        styles.content,
        contentColumnStyle,
        { paddingTop: insets.top + base.space.md, paddingBottom: insets.bottom + base.space.xl },
      ]}
    >
      {props.safeModeActive ? (
        <View style={[styles.section, { backgroundColor: tokens.color.dangerBg, borderColor: tokens.color.danger, borderWidth: 1 }]}>
          <AppText variant="caption" tone="danger" selectable>
            {COPY.safeModeBanner}
          </AppText>
        </View>
      ) : null}

      {/* 卡片一：本机自动保护（四态：正常 / 未备份 / 备份中 / 异常；唯一按钮「立即备份」） */}
      <View testID={testId('dataProtection', 'uxBackupCard')} style={[styles.section, section]}>
        <AppText variant="bodyStrong" tone={card.tone === 'secondary' ? 'secondary' : card.tone} selectable>
          {card.title}
        </AppText>
        <AppText variant="body" tone="secondary" selectable>
          {card.subtitle}
        </AppText>
        <Button
          testID={testId('dataProtection', 'uxBackupNow')}
          label={COPY.backupButton}
          busyLabel={COPY.backingUpTitle}
          disabled={props.backupBusy}
          busy={props.backupBusy}
          onPress={props.onBackupNow}
        />
        {props.backupNotice === null ? null : (
          <AppText variant="caption" tone={props.backupNotice.ok ? 'ok' : 'danger'} selectable>
            {props.backupNotice.text}
          </AppText>
        )}
        <AppText variant="caption" tone="muted" selectable>
          {COPY.backupFootnote}
        </AppText>
      </View>

      {/* 卡片二：换机与导入导出 */}
      <View testID={testId('dataProtection', 'uxTransferCard')} style={[styles.section, section]}>
        <AppText variant="bodyStrong">{COPY.transferTitle}</AppText>

        <Button
          testID={testId('dataProtection', 'uxExport')}
          label={COPY.exportButton}
          variant="secondary"
          disabled={!transfer.wired || transferBusy}
          busy={transferBusy && transfer.prompt?.purpose === 'export'}
          onPress={props.onExport}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {transfer.wired ? COPY.exportHint : COPY.unavailable}
        </AppText>

        <Button
          testID={testId('dataProtection', 'uxImport')}
          label={COPY.importButton}
          variant="secondary"
          disabled={!transfer.importWired || transferBusy}
          onPress={props.onImport}
        />
        <AppText variant="caption" tone="secondary" selectable>
          {transfer.importWired ? COPY.importHint : COPY.unavailable}
        </AppText>

        {/* 次级入口：从链接导入（下载后走同一条自动识别链路） */}
        <Button
          testID={testId('dataProtection', 'uxLinkToggle')}
          label={COPY.linkImportButton}
          variant="ghost"
          disabled={!transfer.importWired || transferBusy}
          onPress={() => setLinkOpen((open) => !open)}
        />
        {linkOpen ? (
          <View style={styles.block}>
            <AppText variant="caption" tone="secondary" selectable>
              {COPY.linkImportNote}
            </AppText>
            <Input
              testID={testId('dataProtection', 'uxLinkUrl')}
              label={COPY.linkImportLabel}
              value={linkUrl}
              onChangeText={setLinkUrl}
              placeholder={COPY.linkImportPlaceholder}
              maxLength={2048}
            />
            <Button
              testID={testId('dataProtection', 'uxLinkSubmit')}
              label={COPY.linkImportSubmit}
              variant="primary"
              disabled={transferBusy || linkUrl.trim() === ''}
              onPress={() => props.onImportFromLink(linkUrl)}
            />
          </View>
        ) : null}

        {transfer.busyText === null ? null : (
          <AppText variant="caption" tone="secondary" selectable>
            {transfer.busyText}
          </AppText>
        )}

        {/* 口令阶段：导出要设口令（至少 6 位）；导入鲸落备份文件要输入口令。口令只在内存里当场用一次 */}
        {transfer.prompt === null ? null : (
          <View style={styles.block}>
            <AppText variant="caption" tone="secondary" selectable>
              {transfer.prompt.purpose === 'export'
                ? COPY.exportPassphraseNote
                : COPY.importPassphraseNote(transfer.prompt.fileName)}
            </AppText>
            <Input
              testID={testId('dataProtection', 'uxPassphrase')}
              label={transfer.prompt.purpose === 'export' ? COPY.exportPassphraseLabel : COPY.importPassphraseLabel}
              value={transfer.prompt.value}
              onChangeText={props.onPassphraseChange}
              placeholder={
                transfer.prompt.purpose === 'export' ? COPY.exportPassphrasePlaceholder : COPY.importPassphrasePlaceholder
              }
              maxLength={1024}
              {...(transfer.prompt.error === null ? {} : { errorText: transfer.prompt.error })}
            />
            <View style={styles.row}>
              <Button
                testID={testId('dataProtection', 'uxPassphraseSubmit')}
                label={transfer.prompt.purpose === 'export' ? COPY.exportSubmit : COPY.importSubmit}
                variant="primary"
                disabled={transferBusy}
                onPress={props.onPassphraseSubmit}
              />
              <Button
                testID={testId('dataProtection', 'uxPassphraseCancel')}
                label={COPY.cancel}
                variant="ghost"
                onPress={props.onCancelImport}
              />
            </View>
          </View>
        )}

        {transfer.notice === null ? null : (
          <>
            <AppText variant="caption" tone={transfer.notice.tone === 'ok' ? 'ok' : 'danger'} selectable>
              {transfer.notice.text}
            </AppText>
            {transfer.notice.hint === null ? null : (
              <AppText variant="caption" tone="warning" selectable>
                {transfer.notice.hint}
              </AppText>
            )}
          </>
        )}
      </View>

      {/* 卡片三：存储空间 */}
      <View testID={testId('dataProtection', 'uxStorageCard')} style={[styles.section, section]}>
        <AppText variant="bodyStrong">{COPY.storageTitle}</AppText>
        {storage.usedText === null ? null : (
          <AppText variant="body" tone="secondary" selectable>
            {storage.usedText}
          </AppText>
        )}
        {storage.statusText === null ? null : (
          <AppText variant="body" tone="muted" selectable>
            {storage.statusText}
          </AppText>
        )}
        {storage.dedupeText === null ? null : (
          <AppText variant="caption" tone="ok" selectable>
            {storage.dedupeText}
          </AppText>
        )}
        <Button
          testID={testId('dataProtection', 'uxClearCache')}
          label={storage.clearLabel}
          variant="secondary"
          disabled={storage.clearDisabled}
          onPress={props.onClearCache}
        />
        <AppText variant="caption" tone="muted" selectable>
          {storage.promise}
        </AppText>
        {props.storageNotice === null ? null : (
          <AppText variant="caption" tone={props.storageNotice.ok ? 'ok' : 'danger'} selectable>
            {props.storageNotice.text}
          </AppText>
        )}
      </View>

      {/* 折叠区：默认收起，展开后才渲染工程信息 */}
      <Button
        testID={testId('dataProtection', 'uxDiagnosticsToggle')}
        label={diagnosticsOpen ? COPY.diagnosticsToggleClose : COPY.diagnosticsToggleOpen}
        variant="ghost"
        onPress={() => setDiagnosticsOpen((open) => !open)}
      />
      {diagnosticsOpen ? <DiagnosticsPanel {...props.diagnostics} /> : null}

      {/* 导入确认弹窗：数字来自真实预览；点确认前一个字节都没写 */}
      <Modal
        visible={transfer.confirm !== null}
        transparent
        animationType="fade"
        onRequestClose={props.onCancelImport}
      >
        <View style={styles.overlay}>
          <View testID={testId('dataProtection', 'uxConfirmDialog')} style={[styles.dialog, section]}>
            <AppText variant="bodyStrong">{COPY.confirmImportTitle}</AppText>
            {transfer.confirm === null ? null : (
              <AppText variant="body" tone="secondary" selectable>
                {COPY.confirmImportBody(transfer.confirm.conversations, transfer.confirm.attachments)}
              </AppText>
            )}
            <View style={styles.row}>
              <Button
                testID={testId('dataProtection', 'uxConfirmImport')}
                label={COPY.confirmImport}
                variant="primary"
                disabled={transferBusy}
                busy={transferBusy}
                onPress={props.onConfirmImport}
              />
              <Button
                testID={testId('dataProtection', 'uxCancelImport')}
                label={COPY.cancel}
                variant="ghost"
                disabled={transferBusy}
                onPress={props.onCancelImport}
              />
            </View>
          </View>
        </View>
      </Modal>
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
  block: {
    gap: base.space.xxs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: base.space.md,
  },
  overlay: {
    flex: 1,
    justifyContent: 'center',
    padding: base.space.lg,
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  dialog: {
    gap: base.space.md,
    padding: base.space.lg,
    borderRadius: base.radius.panel,
  },
})
