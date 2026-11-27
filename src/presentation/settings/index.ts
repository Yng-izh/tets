/**
 * W11-07 —— 移动端「会话抽屉 + 设置屏」展示层的唯一公开入口。
 *
 * 和 `src/features/<模块>/index.ts` 同一个口径：屏幕（`apps/mobile/app/(main)/*.tsx`）只 import
 * 这个文件，不深入各 hook 的内部文件 —— 否则「哪个 hook 负责什么」会从一处变成三处。
 *
 * 这一层零平台依赖：没有 idb / @capacitor / expo-* / 任何网络客户端。所有真实现都由
 * `apps/mobile/src/shell/**` 注入；缺端口就是「未接线」，由界面如实显示并禁用操作。
 */
export {
  blockAvailability,
  describeError,
  errorKind,
  screenOk,
  screenRefuse,
  SIGNATURE_FAILURE_KINDS,
  UNWIRED_LABEL,
  UNWIRED_PREFIX,
  UPDATE_DISABLED_LABEL,
  unwiredDetail,
  type AccountScopePort,
  type AttachmentReclaimPort,
  type BlockAvailability,
  type ClearHistoryPort,
  type ScreenOutcome,
  type ScreenRefusalCode,
  type SessionAttachmentRefsPort,
  type SessionSearchPort,
  type TombstoneWritePort,
} from './ports.js'

export {
  createSessionsScreen,
  SESSIONS_BLOCK_IDS,
  useSessionsScreen,
  type BlockView,
  type SearchView,
  type SessionDeletionReport,
  type SessionsBlockId,
  type SessionsScreen,
  type SessionsScreenPorts,
  type SessionsScreenState,
} from './useSessionsScreen.js'

export {
  classifyUpdateFailure,
  createSettingsScreen,
  SETTINGS_BLOCK_IDS,
  useSettingsScreen,
  type FeedbackView,
  type OpView,
  type ProbeView,
  type RedeemView,
  type SettingsBlockId,
  type SettingsBlockView,
  type SettingsScreen,
  type SettingsScreenPorts,
  type SettingsScreenState,
  type UpdateView,
} from './useSettingsScreen.js'
