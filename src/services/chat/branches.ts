/**
 * 旧导出路径：实现已移入 `pureMessages.ts`（P2-4 messages 切片），此处仅 re-export，
 * 保持 MessageList / BranchSwitcher / store / 测试的导入不变。
 */
export {
  appendBranch,
  buildMessageVersions,
  getVisibleMessages,
  normalizeSession,
  selectVersion,
} from './pureMessages.js'
export type { MessageVersions, SessionDamage, SessionDamageReporter } from './pureMessages.js'
