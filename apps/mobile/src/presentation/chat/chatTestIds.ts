/**
 * testID 的**工作台局部表**（W11-06）。
 *
 * 为什么不往 `packages/ui-native/src/testIDs.ts` 的 `TEST_IDS` 里加：那是 W11-05 的文件，
 * 本 WP 的写入范围只有 `app/index.tsx` 与 `src/presentation/chat/**`（WP-BRIEF 铁律 1）。
 * 但「testID 必须唯一、必须由 `testId()` 派生、不许内联字面量」这三条不能因为跨范围就松掉：
 *   · 全部经 ui-native 的 `testId()/itemTestId()` 生成（形状由它校验，非法直接抛）；
 *   · 经 `@jingluo/ui-native/testIDs` 子路径 import（Phase 5 起不再用相对路径；tsc 走 paths，
 *     node 侧由 tests/helpers/dom-env.mjs 的 resolveWorkspacePackage 映射）。**不要**改成包根
 *     `@jingluo/ui-native`：包根会拖进 .tsx 组件，而这张表要在用例里被加载（断言不与管理表撞号）。
 *   · 与 `TEST_IDS` 的**不撞号**由 tests/unit/w11-06 断言，不是靠自觉。
 */
// 走 exports 的 `./testIDs` 子路径而不是包根：包根 re-export 了 .tsx 组件，node --test 加载这张表时会被拖进 RN 组件树。
import { itemTestId, testId } from '@jingluo/ui-native/testIDs'

export const CHAT_WORKBENCH_IDS = Object.freeze({
  /** 分支切换器整行（一行一个位置） */
  branchSwitcher: testId('chat', 'branchSwitcher'),
  /** 上一次 / 下一次 版本的按钮 */
  branchPrev: testId('chat', 'branchPrev'),
  branchNext: testId('chat', 'branchNext'),
  /** 中断检查点横幅（未保存字数就写在这条上） */
  recoveryBanner: testId('chat', 'recoveryBanner'),
  recoveryDetail: testId('chat', 'recoveryDetail'),
  /** 装配未完成横幅 */
  assemblyBanner: testId('chat', 'assemblyBanner'),
  /** 「回到底部」浮钮（与 ui-native 的 TEST_IDS.chat.jumpToBottom 同用途，但那是列表组件的） */
  scrollAnchor: testId('chat', 'scrollAnchor'),
  emptyState: testId('chat', 'emptyState'),
})

/** 某条消息的「中断态：盘上只存了 N 字」行 */
export const chatInterruptedRowId = (messageId: string): string => itemTestId('chat', 'interruptedRow', messageId)

/** 某条消息的版本序号牌（「2/5」） */
export const chatVersionLabelId = (messageId: string): string => itemTestId('chat', 'versionLabel', messageId)
