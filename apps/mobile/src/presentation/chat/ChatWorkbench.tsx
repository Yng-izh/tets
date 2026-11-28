/**
 * 主聊天工作台的**渲染层**（W11-06）：FlashList 消息流 + 气泡 + 分支切换器 + 输入区 + 两处横幅。
 *
 * 纪律（11-platform-chat §7.1「UI 不拥有另一套独立状态」）：本组件没有 `useState`，
 * 不判断「该不该显示」「能不能发送」—— 那些全是 `selectWorkbench()` 的产物。
 * 唯一的副作用是**跟随滚动**（`useEffect` + `listRef.scrollToEnd`）：它只读 ViewModel 给出的
 * `scroll.pinnedToBottom`，不产生任何状态；用户上滑后 `pinnedToBottom=false`，这里绝不抢滚动位置。
 *
 * 三块「必须如实说」的信息，全部来自纯逻辑层，不在这里拼结论：
 *   1. 装配未完成（端口没注入）→ 红色横幅 + 发送入口关闭，**不假装已保存**；
 *   2. 中断检查点（上次流式被打断）→ 横幅给未保存字数，逐条消息也标「盘上只存了 N 字」；
 *   3. 用例失败（会话读不出来 / 切版本被拒）→ ErrorState（错误码可复制、可重试）。
 */
import type { ReactElement, ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { KeyboardAvoidingView, Platform, StyleSheet, View } from 'react-native'

import { FlashList, type FlashListRef } from '@shopify/flash-list'
import { AppText, Button, EmptyState, ErrorState, MessageBubble, TEST_IDS, useTokens } from '@jingluo/ui-native'

import { BranchSwitcher } from './BranchSwitcher.js'
import {
  BranchFromHereDialog,
  BranchFromHereEntry,
  type BranchCreationResult,
} from './BranchFromHereDialog.js'
import { ChatComposer } from './ChatComposer.js'
import type { AttachmentTrayProps } from './AttachmentTray.js'
import { RichMessageBody, type RichCopyPayload } from './RichMessageBody.js'
import type { ChatScreenActions } from './chatScreenCore.js'
import { branchChipOf, type ChatSession, type ComposerBlockedReason, type WorkbenchView } from './chatScreenModel.js'
import { CHAT_WORKBENCH_IDS, chatInterruptedRowId } from './chatTestIds.js'
import { interruptedCharsOf, recoveryBanner, type RecoveryTone } from './checkpointRecovery.js'
import type { MessageItemView } from './chatViewModel.js'

export interface ChatWorkbenchLabels {
  readonly placeholder: string
  readonly send: string
  readonly stop: string
  readonly streaming: string
  readonly empty: string
  readonly emptyHint: string
  readonly jumpToBottom: string
  readonly blockedIme: string
  readonly blockedStreaming: string
  readonly blockedEmpty: string
  readonly blockedAssembly: string
  readonly blockedSession: string
  readonly errorTitle: string
  readonly retry: string
  readonly branchPrev: string
  readonly branchNext: string
  readonly stopped: string
  readonly failed: string
  /** 中断行的前后缀：`${前}${字数}${后}` */
  readonly interruptedPrefix: string
  readonly interruptedSuffix: string
}

export interface ChatWorkbenchBranchDialogProps {
  readonly visible: boolean
  readonly session: ChatSession
  readonly atMessageId: string
  readonly createBranch: (input: {
    readonly sessionId: string
    readonly atMessageId: string
  }) => Promise<BranchCreationResult>
  readonly onCreated: (sessionId: string) => void
  readonly onCancel: () => void
}

export interface ChatWorkbenchProps {
  readonly view: WorkbenchView
  readonly labels: ChatWorkbenchLabels
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly actions: ChatScreenActions
  /**
   * W15-04：启用富文本正文渲染（代码块行号/换行/复制/下载、公式 TeX 复制、表格 GFM 复制）。
   * 提供 `onCopyText` 或 `onDownloadCode` 或 `richText={true}` 时自动用 `RichMessageBody` 注入 `MessageBubble.renderText`。
   */
  readonly richText?: boolean
  readonly onCopyText?: (payload: RichCopyPayload) => void
  readonly onDownloadCode?: (payload: { readonly fileName: string; readonly text: string }) => void
  /** W15-04：在每条消息下方（与 `BranchSwitcher` 并列）提供「从这里分支」入口 */
  readonly onRequestBranchFromHere?: (messageId: string) => void
  /** W15-04：「从这里分支」确认弹层（受控，不引入内部 useState） */
  readonly branchDialog?: ChatWorkbenchBranchDialogProps | null
  /** W15-04：输入区文档附件托盘配置（透传给 `ChatComposer`） */
  readonly attachmentTray?: AttachmentTrayProps
}

const blockedLabelOf = (view: WorkbenchView, labels: ChatWorkbenchLabels): string | undefined => {
  const reason: ComposerBlockedReason | null = view.blockedReason
  switch (reason) {
    case 'ime-composing':
      return labels.blockedIme
    case 'streaming':
      return labels.blockedStreaming
    case 'empty':
      return labels.blockedEmpty
    case 'assembly-missing':
      return labels.blockedAssembly
    case 'session-missing':
      return labels.blockedSession
    default:
      return undefined
  }
}

const statusLabelOf = (item: MessageItemView, labels: ChatWorkbenchLabels): string | null => {
  // ViewModel 给的是文案 key（i18n 归 presentation），这里折成这一屏的标签
  if (item.statusLabel === null) {
    return null
  }
  return item.status === 'stopped' ? labels.stopped : item.status === 'error' ? labels.failed : null
}

const toneColors = (
  tone: RecoveryTone,
  tokens: ReturnType<typeof useTokens>
): { background: string; border: string; text: 'primary' | 'secondary' | 'muted' | 'danger' | 'warning' | 'ok' } => {
  switch (tone) {
    case 'danger':
      return { background: tokens.color.dangerBg, border: tokens.color.danger, text: 'danger' }
    case 'warning':
      return { background: tokens.color.warningBg, border: tokens.color.warning, text: 'warning' }
    case 'success':
      return { background: tokens.color.okBg, border: tokens.color.ok, text: 'ok' }
    case 'info':
    default:
      return { background: tokens.color.bgElevated, border: tokens.color.border, text: 'secondary' }
  }
}

export function ChatWorkbench(props: ChatWorkbenchProps): ReactNode {
  const tokens = useTokens()
  const view = props.view
  const labels = props.labels
  const listRef = useRef<FlashListRef<MessageItemView> | null>(null)
  const pinned = view.scroll.pinnedToBottom
  const messageCount = view.messages.length

  // 跟随底部：只在「用户就在底部」时把新内容顶上来。上滑后 pinned=false，这里不再动滚动位置
  // （锚点判定的结果完全由 ViewModel 的 scroll 事件决定，见 chatViewModel I4）。
  useEffect(() => {
    if (pinned) {
      listRef.current?.scrollToEnd({ animated: false })
    }
  }, [pinned, messageCount])

  const recovery = recoveryBanner(view.recovery)
  const recoveryColors = toneColors(recovery.tone, tokens)

  const useRichBody =
    props.richText === true || props.onCopyText !== undefined || props.onDownloadCode !== undefined

  const renderItem = (info: { readonly item: MessageItemView; readonly index: number }): ReactElement => {
    const item = info.item
    const chip = branchChipOf(view, item.id)
    const savedChars = interruptedCharsOf(view.recovery, item.id)
    const showBranchFromHere = props.onRequestBranchFromHere !== undefined
    return (
      <View>
        <MessageBubble
          id={item.id}
          role={item.role}
          text={item.text}
          status={item.status}
          statusLabel={statusLabelOf(item, labels)}
          streamingLabel={labels.streaming}
          renderText={
            useRichBody
              ? (markdown: string) => (
                  <RichMessageBody
                    text={markdown}
                    onCopy={(payload) => props.onCopyText?.(payload)}
                    onDownloadCode={(payload) => props.onDownloadCode?.(payload)}
                  />
                )
              : undefined
          }
        />
        {savedChars === null ? null : (
          <View style={[styles.meta, { paddingHorizontal: tokens.space.lg }]}>
            <AppText variant="caption" tone="warning" testID={chatInterruptedRowId(item.id)}>
              {`${labels.interruptedPrefix}${savedChars}${labels.interruptedSuffix}`}
            </AppText>
          </View>
        )}
        {chip === null && !showBranchFromHere ? null : (
          <View style={[styles.meta, styles.branchRow, { paddingHorizontal: tokens.space.lg, gap: tokens.space.sm }]}>
            {chip === null ? null : (
              <BranchSwitcher
                chip={chip}
                previousLabel={labels.branchPrev}
                nextLabel={labels.branchNext}
                disabled={view.streaming}
                onSelect={props.actions.switchVersion}
              />
            )}
            {showBranchFromHere ? (
              <BranchFromHereEntry
                disabled={view.streaming}
                onPress={() => props.onRequestBranchFromHere?.(item.id)}
              />
            ) : null}
          </View>
        )}
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      testID={TEST_IDS.chat.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.wrap, { backgroundColor: tokens.color.bg }]}
    >
      {view.assembly.ready ? null : (
        <View
          testID={CHAT_WORKBENCH_IDS.assemblyBanner}
          style={[styles.banner, { backgroundColor: tokens.color.dangerBg, borderColor: tokens.color.danger }]}
        >
          <AppText variant="bodyStrong" tone="danger" accessibilityRole="header">
            本机装配未完成
          </AppText>
          <AppText variant="caption" tone="secondary" selectable testID={CHAT_WORKBENCH_IDS.recoveryDetail}>
            {view.assembly.reason ?? '聊天工作台的端口没有注入。'}
          </AppText>
        </View>
      )}

      <View
        testID={CHAT_WORKBENCH_IDS.recoveryBanner}
        style={[styles.banner, { backgroundColor: recoveryColors.background, borderColor: recoveryColors.border }]}
      >
        <AppText variant="caption" tone={recoveryColors.text}>
          {recovery.title}
        </AppText>
        <AppText variant="caption" tone="muted">
          {recovery.detail}
        </AppText>
      </View>

      {view.error === null ? null : (
        <View style={[styles.banner, { borderColor: tokens.color.border }]}>
          <ErrorState
            testID={TEST_IDS.chat.errorBanner}
            title={labels.errorTitle}
            description={view.error.message}
            code={view.error.code}
            retryable={view.error.retryable}
            retryLabel={labels.retry}
            onRetry={() => props.actions.retry()}
          />
        </View>
      )}

      <View style={styles.listWrap}>
        <FlashList
          ref={listRef}
          testID={TEST_IDS.chat.messageList}
          data={view.messages}
          keyExtractor={(item: MessageItemView) => item.id}
          renderItem={renderItem}
          extraData={view}
          // 上滑后不再让新内容顶走视野（与 ViewModel 的锚点判定同一口径）。
          // FlashList v2 这颗开关叫 `disabled`（2.3.3 `dist/FlashListProps.d.ts:292`），不是 RN FlatList 的
          // `minIndexForVisible`；不传即默认开启（保住锚点），所以「用户没上滑」那一支交给 undefined。
          maintainVisibleContentPosition={pinned ? { disabled: true } : undefined}
          ListEmptyComponent={
            view.empty ? <EmptyState testID={CHAT_WORKBENCH_IDS.emptyState} title={labels.empty} description={labels.emptyHint} /> : null
          }
          contentContainerStyle={{
            paddingTop: props.insets.top + tokens.space.xs,
            paddingBottom: props.insets.bottom + tokens.space.xs,
          }}
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={(event) => {
            props.actions.scroll({
              offsetY: event.nativeEvent.contentOffset.y,
              contentHeight: event.nativeEvent.contentSize.height,
              viewportHeight: event.nativeEvent.layoutMeasurement.height,
            })
          }}
        />
        {view.scroll.showJumpToBottom ? (
          <View style={styles.jumpWrap}>
            <Button
              testID={TEST_IDS.chat.jumpToBottom}
              label={labels.jumpToBottom}
              variant="secondary"
              onPress={props.actions.jumpToBottom}
              accessibilityHint={labels.jumpToBottom}
            />
          </View>
        ) : null}
      </View>

      <ChatComposer
        draft={view.composer.draft}
        composing={view.composer.composing}
        streaming={view.streaming}
        blockedReason={view.blockedReason}
        blockedLabel={blockedLabelOf(view, labels)}
        placeholder={labels.placeholder}
        sendLabel={labels.send}
        stopLabel={labels.stop}
        maxLength={view.composer.maxLength}
        insetsBottom={props.insets.bottom}
        onSubmit={props.actions.submit}
        onStop={props.actions.stop}
        onChangeDraft={props.actions.draftChange}
        onCompositionStart={props.actions.compositionStart}
        onCompositionEnd={props.actions.compositionEnd}
        attachmentTray={props.attachmentTray}
      />

      {props.branchDialog == null ? null : (
        <BranchFromHereDialog
          visible={props.branchDialog.visible}
          session={props.branchDialog.session}
          atMessageId={props.branchDialog.atMessageId}
          createBranch={props.branchDialog.createBranch}
          onCreated={props.branchDialog.onCreated}
          onCancel={props.branchDialog.onCancel}
        />
      )}
    </KeyboardAvoidingView>
  )
}

/** 「回到底部」浮钮在列表内的定位容器（贴底居中） */
const jumpAnchorStyle = { position: 'absolute' as const, alignSelf: 'center' as const, bottom: 12 }

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  banner: { borderWidth: 1, borderRadius: 10, marginHorizontal: 12, marginTop: 8, padding: 10, gap: 4 },
  listWrap: { flex: 1 },
  meta: { paddingBottom: 4 },
  branchRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  jumpWrap: jumpAnchorStyle,
})

/** 供屏幕层复用的默认安全区（壳没注入时用 0，不用常数冒充真实 inset） */
export const ZERO_INSETS = Object.freeze({ top: 0, bottom: 0 })
