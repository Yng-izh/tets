/**
 * 旧导出路径：回复 / 请求体的纯逻辑已移入 `pure/reply.ts`（P2-6 收口，W8-01），
 * 此处只做两件「接线」的事，保证 `store.ts` / `AssistantMessage.tsx` / 既有用例的 import 一条都不用改：
 *
 * 1. **默认端口**：纯层只给得出 `contextBudget.ts` 那三个；`normalizeReminder` 在
 *    `latestReminder.ts`（i18n 值导入 + 本地时区 + `new Date()`），只能在这一层绑一次；
 * 2. **默认参数**：`thinking` 缺省跟随 `prefix.thinking`，`ports` 缺省用上面那份默认端口。
 *
 * 于是纯层的依赖链里不再有 i18n，`ARCH-PURE-NONDET` 那条针对 `pureSessions.ts` 的豁免也不再需要。
 */
import type { MessageParam } from '../api/types.js'
import { normalizeReminder } from './latestReminder.js'
import {
  defaultEffectPorts,
  toRequestMessages as pureToRequestMessages,
  type PureRequestOptions,
  type ReplyEffectPorts,
} from './pure/reply.js'
import type { AssistantMessage, Message, UserMessage } from './types.js'

export {
  applyEvent,
  canContinueReply,
  foldReminders,
  getContextRounds,
  getReplyText,
  settleReply,
} from './pure/reply.js'
export type { PureRequestOptions, ReplyEffectPorts } from './pure/reply.js'

/** 生产端口：纯层那三个 + 真实的快照归一化（这条边按设计不进纯层） */
export const defaultReplyEffectPorts: ReplyEffectPorts = {
  ...defaultEffectPorts,
  normalizeReminder: (reminder) => normalizeReminder(reminder),
}

/** 单次请求的可选项：与纯层一致，只是 `ports` 可省略（省略即用上面的默认端口） */
export type RequestBudgetOptions = Omit<PureRequestOptions, 'ports'> & {
  ports?: ReplyEffectPorts
}

export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  prefix?: AssistantMessage,
  thinking = prefix?.thinking ?? false,
  latestReminder?: string,
  options?: RequestBudgetOptions
): MessageParam[] =>
  pureToRequestMessages(history, question, prefix, thinking, latestReminder, {
    ...options,
    ports: options?.ports ?? defaultReplyEffectPorts,
  })
