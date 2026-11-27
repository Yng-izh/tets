/**
 * ChatScreen **只做渲染**：入参是 `selectChatScreen(state)` 的结果 + 一组回调，
 * 组件内没有任何 `useState` / `useEffect` / 定时器 / 判断分支逻辑。
 *
 * 为什么这么严：11-platform-chat §7.1「UI 不拥有另一套独立状态」。只要这里有 useState，
 * 就会出现"界面显示 A、VM 里是 B"的双状态，停止/切会话时两边必然分叉。
 *
 * 键盘避让（§6.1）：KeyboardAvoidingView 包在最外层，iOS 用 padding、Android 用 height ——
 * 这是 RN 两端行为差异的**已知差异**，不是产品差异。安全区由 shell 注入 insets。
 */
import { KeyboardAvoidingView, Platform, StyleSheet, View } from 'react-native'

import { Composer, ErrorState, MessageList, Modal, TEST_IDS } from '@jingluo/ui-native'

import type { ChatScreenView } from './chatViewModel.js'

export interface ChatScreenLabels {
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
  readonly errorTitle: string
  readonly retry: string
  readonly restoreTitle: string
  readonly restoreConfirm: string
  readonly restoreCancel: string
  readonly restoreTruncatedWarn: string
}

export interface ChatScreenProps {
  readonly view: ChatScreenView
  readonly labels: ChatScreenLabels
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly restoring: boolean
  readonly onDraftChange: (text: string, composing: boolean) => void
  readonly onSubmit: () => void
  readonly onStop: () => void
  readonly onScrollOffsets: (offsets: { offsetY: number; contentHeight: number; viewportHeight: number }) => void
  readonly onJumpToBottom: () => void
  readonly onRetry: () => void
  readonly onConfirmRestore: () => void
  readonly onCancelRestore: () => void
}

const blockedLabelOf = (view: ChatScreenView, labels: ChatScreenLabels): string | undefined => {
  switch (view.composer.blockedReason) {
    case 'ime-composing':
      return labels.blockedIme
    case 'streaming':
      return labels.blockedStreaming
    case 'empty':
      return labels.blockedEmpty
    default:
      return undefined
  }
}

export function ChatScreen(props: ChatScreenProps) {
  const { view, labels, insets } = props
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={styles.wrap}
      testID={TEST_IDS.chat.screen}
    >
      <View style={styles.wrap}>
        <MessageList
          items={view.messages}
          streamingLabel={labels.streaming}
          emptyTitle={labels.empty}
          emptyDescription={labels.emptyHint}
          jumpLabel={labels.jumpToBottom}
          pinnedToBottom={view.scroll.pinnedToBottom}
          showJumpToBottom={view.scroll.showJumpToBottom}
          onJumpToBottom={props.onJumpToBottom}
          onScrollOffsets={props.onScrollOffsets}
          insets={insets}
        />
        {view.error !== null ? (
          <View style={styles.errorWrap}>
            <ErrorState
              testID={TEST_IDS.chat.errorBanner}
              title={labels.errorTitle}
              description={view.error.message}
              code={view.error.code}
              retryable={view.error.retryable}
              retryLabel={labels.retry}
              onRetry={props.onRetry}
            />
          </View>
        ) : null}
        <Composer
          draft={view.composer.draft}
          onChangeDraft={(text) => props.onDraftChange(text, view.composer.composing)}
          composing={view.composer.composing}
          streaming={view.composer.streaming}
          canSend={view.composer.canSend}
          blockedReason={view.composer.blockedReason}
          blockedLabel={blockedLabelOf(view, labels)}
          placeholder={labels.placeholder}
          sendLabel={labels.send}
          stopLabel={labels.stop}
          maxLength={view.composer.maxLength}
          insetsBottom={insets.bottom}
          onSubmit={props.onSubmit}
          onStop={props.onStop}
        />
      </View>
      <Modal
        visible={view.restore.phase === 'confirming' || view.restore.phase === 'applying'}
        title={labels.restoreTitle}
        confirmLabel={labels.restoreConfirm}
        cancelLabel={labels.restoreCancel}
        onConfirm={props.onConfirmRestore}
        onRequestClose={props.onCancelRestore}
        busy={props.restoring}
        testID={TEST_IDS.chat.restorePreview}
      >
        {view.restore.preview === null ? null : (
          <View>
            <ErrorState
              title={labels.restoreTruncatedWarn}
              retryable={false}
              testID={TEST_IDS.chat.restoreTruncatedWarn}
              description={`${view.restore.preview.messageCount} msgs / ${view.restore.preview.bytesApprox} B`}
            />
          </View>
        )}
      </Modal>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  errorWrap: { paddingHorizontal: 12, paddingBottom: 8 },
})
