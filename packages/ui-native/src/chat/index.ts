export { MessageList, type MessageListProps, type MessageListItem, type MessageScrollState } from './MessageList.js'
export { MessageBubble, type MessageBubbleProps, type MessageRole, type MessageStatus } from './MessageBubble.js'
export { StreamCursor, type StreamCursorProps } from './StreamCursor.js'
export { Composer, type ComposerProps } from './Composer.js'
export {
  JUMP_TO_BOTTOM_THRESHOLD_PX,
  distanceFromBottom,
  isAnchoredToBottom,
  readScrollMetrics,
  type ScrollEventLike,
  type ScrollMetrics,
} from './scrollLock.js'
// W14-04：聊天富内容的工具条与入口（代码块行号 / 换行 / 复制 / 下载、公式复制、附件三态、分支确认弹层）。
// 这些组件全部**受控**：状态在 `apps/mobile/src/presentation/chat/chatRichViewModel.ts` 里算，
// 组件只画，避免「界面显示开、实际按关渲染」的错位。
export { CopyChip, type CopyChipProps } from './CopyChip.js'
export {
  CodeBlockCard,
  type CodeBlockCardProps,
  type CodeBlockLabels,
  type CodeBlockLine,
} from './CodeBlockCard.js'
export { InlineMathText, type InlineMathTextProps } from './InlineMathText.js'
export { AttachmentChip, type AttachmentChipPhase, type AttachmentChipProps } from './AttachmentChip.js'
export { BranchFromHereSheet, type BranchFromHereSheetProps } from './BranchFromHereSheet.js'
export { CHAT_TOOL_IDS, codeGutterId, codeLineId } from './chatToolIds.js'
