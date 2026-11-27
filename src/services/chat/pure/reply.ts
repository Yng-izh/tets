import type {
  AssistantBlockParam,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
  OutputBlockStart,
  TextBlockParam,
} from '../../api/types.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
} from '../types.js'
import {
  estimateChars,
  estimateTokens,
  readRoundAnchor,
  rememberRoundAnchor,
  reportContextTrim,
  resolveContextBudget,
  selectRoundWindow,
  type ContextBudget,
  type ContextTrimReport,
} from './contextBudget.js'

/**
 * 回复 / 请求体的纯逻辑（P2-6 收口，W8-01）。
 *
 * 搬家前本文件在 `chat/reply.ts`，唯一让它「不纯」的东西不是它自己写了 Date，
 * 而是它 import 了 `latestReminder.ts` 的 `normalizeReminder` —— 那一层带 i18n 值导入、
 * 本地时区与 `new Date()`，于是整条依赖链都进不了 `pure/`。
 * 现在快照归一化按端口注入（`ReplyEffectPorts.normalizeReminder`），本文件因此只剩纯函数：
 * 时钟由入参 `now` 给，副作用（裁剪边界记忆 / 裁剪统计 / 快照归一化）由端口给。
 * 生产绑定见 `chat/reply.ts`（薄 re-export + 默认端口），与 `branches.ts` 的既有做法一致。
 */

/**
 * 文件按 Files API 的 file_id（附件的 serverId）引用：图片用 image 块，其余用 document 块。
 * 发送前 streamReply 会先补齐 serverId；仍为 null 的是本地没有原件的附件，不进入请求。
 */
const toFileBlocks = (files: FileAttachment[]): FileBlockParam[] =>
  files.flatMap(({ serverId, isImage }) =>
    serverId
      ? [
          {
            type: isImage ? 'image' : 'document',
            source: { type: 'file', file_id: serverId },
          },
        ]
      : []
  )

const toReplyBlock = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
      return block
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 跳过的块不占位；续写直接追加到已有内容之后，message_delta 更新结束原因与累计用量。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start':
      return { ...next, usage: event.message.usage ?? next.usage }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toReplyBlock(event.content_block, now)
      if (!block) {
        // 客户端工具内容不保存；未完成的工具往返也不能作为续写前缀。
        return event.content_block.type === 'tool_use' ? { ...next, prefix: false } : next
      }
      blockIndexes.set(event.index, next.blocks.length)
      return { ...next, blocks: [...next.blocks, block] }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      )
    }
    case 'message_delta':
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: event.usage ?? next.usage,
      }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文不能撤回，按协议要求由客户端丢弃，只保留工具块。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    return block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? [{ ...block, endedAt: now }]
      : [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/**
 * 只有正常达到输出上限或被停止的回复可续写，报错回复不能续写。
 * 末条限制由调用方判断，拒绝和客户端工具调用不能续写。
 * 本轮含服务端工具调用或结果（含 READ_LINK 和孤立结果块）的回复不能续写。
 * 服务端模板提示不能作为续写前缀。
 */
export const canContinueReply = (reply: AssistantMessage): boolean => {
  if (
    !reply.prefix ||
    reply.stopReason === 'refusal' ||
    reply.stopReason === 'tool_use' ||
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result' ||
        (block.type === 'text' && block.isTemplate)
    )
  ) {
    return false
  }
  return (
    reply.status === 'stopped' ||
    (reply.status === 'done' && reply.stopReason === 'max_tokens')
  )
}

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/** 有文件时用内容块数组：先文件后文本，文件按 Files API 的 file_id 引用 */
const toUserParam = ({ content, files }: UserMessage): MessageParam => {
  const blocks = toFileBlocks(files)
  return blocks.length === 0
    ? { role: 'user', content }
    : {
        role: 'user',
        content: [...blocks, ...(content ? [{ type: 'text' as const, text: content }] : [])],
      }
}

/**
 * assistant 的内容块按历史与续写场景转换：
 * - 历史思考及其签名不回传；开启思考时续写只保留本轮非空白思考及其签名；
 * - 文本块去掉 citations（服务端忽略）。相邻文本直接拼接，被思考或工具隔开的文本用空行连接；
 *   省略历史思考后仍保留其前后正文的空行；
 * - 工具调用和结果只保留 kind 为 read_link 的块，其他历史工具块不回传；
 * - 阅读链接结果原样回传，保留 signature：服务端解密后将页面拼回该轮提问末尾；
 */
const toAssistantParam = (
  { blocks }: AssistantMessage,
  prefix = false,
  thinking = false
): Extract<MessageParam, { role: 'assistant' }> => {
  const content: AssistantBlockParam[] = []
  // 成功阅读的网页靠签名恢复正文；缺少有效签名时，调用与结果都不回传。
  const unsignedReadLinks = new Set(
    blocks.flatMap((block) =>
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      block.content.type === 'web_fetch_result' &&
      !block.signature?.trim()
        ? [block.tool_use_id]
        : []
    )
  )
  /** 正在拼接的文本块；遇到任何非文本块（含不回传的思考块）就结束 */
  let text: TextBlockParam | null = null
  for (const block of blocks) {
    // 空思考不改变续写位置，也不应把两段正文隔开，导致后端额外插入空行。
    if (prefix && block.type === 'thinking' && !block.thinking.trim()) {
      continue
    }
    if (block.type === 'text') {
      if (text) {
        text.text += block.text
      } else {
        const previous = content.at(-1)
        text = {
          type: 'text',
          text: `${previous?.type === 'text' ? '\n\n' : ''}${block.text}`,
        }
        content.push(text)
      }
      continue
    }
    text = null
    if (prefix && thinking && block.type === 'thinking') {
      // 续写保留本轮思考，历史轮次的思考省略。
      const { type, thinking, signature } = block
      content.push({ type, thinking, signature: signature ?? '' })
    } else if (
      block.type === 'server_tool_use' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.id)
    ) {
      const { type, id, name, input, kind } = block
      content.push({ type, id, name, input, kind })
    } else if (
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.tool_use_id)
    ) {
      content.push(block)
    }
  }
  return {
    role: 'assistant',
    content: content.filter((block) => block.type !== 'text' || block.text !== ''),
  }
}

/** 历史中会进入请求上下文的轮次：提问后紧跟可用回答的才保留 */
export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {
  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i++) {
    const [user, reply] = [history[i], history[i + 1]]
    if (user.role === 'user' && isUsableReply(reply)) {
      rounds.push([user, reply])
      i++
    }
  }
  return rounds
}

/**
 * 把 `role:'latest_reminder'` 快照从 messages 里摘出来（相邻重复只留一条）。
 * 不支持该扩展角色的协议（Anthropic）把内容折进 system 前缀，信息不丢。
 */
export const foldReminders = (
  messages: MessageParam[]
): { messages: MessageParam[]; reminders: string[] } => {
  const reminders: string[] = []
  const rest: MessageParam[] = []
  for (const message of messages) {
    if (message.role !== 'latest_reminder') {
      rest.push(message)
      continue
    }
    if (reminders[reminders.length - 1] !== message.content) {
      reminders.push(message.content)
    }
  }
  return { messages: rest, reminders }
}

export type PureRequestOptions = {
  /** 单次覆盖预算（缺省用全局默认 getContextBudget()） */
  budget?: Partial<ContextBudget>
  /** 发生裁剪时回调一次，供诊断层记录「本轮裁掉多少条」 */
  onTrim?: (report: ContextTrimReport) => void
  /**
   * 会话身份（#345）：同一个 key 的连续几轮会**沿用同一个裁剪边界**，
   * 这样历史只在尾部增长、请求前缀逐字节稳定，上游上下文缓存才能命中。
   * 不传 = 不记边界（无状态重算），只有 `store.ts` 有会话 id，别处不用管。
   */
  anchorKey?: string
  /**
   * 副作用出口（P2 口径的端口注入）。**必填**：`normalizeReminder` 的实现带 i18n 值导入，
   * 纯层拿不到，缺端口就没有可用的默认值 —— 与其偷偷降级成「不归一化」，不如让类型挡住。
   */
  ports: ReplyEffectPorts
}

/**
 * `toRequestMessages` 的三类副作用，收成端口（P2-6 遗留项，W5-2 起分批收口，W8-01 补齐第四个）。
 *
 * 之前这几件事是在函数体里直接调模块级函数 / 直接 import：
 *   - `readRoundAnchor` / `rememberRoundAnchor` 读写**模块级 Map**（裁剪边界记忆，跨轮共享状态）；
 *   - `reportContextTrim` 写**模块级 last**（诊断看「本轮裁了多少」）；
 *   - `normalizeReminder` 来自 `latestReminder.ts`（i18n 值导入 + 本地时区），是把本文件拽出纯层的那条边。
 * 现在它们都是端口的默认实现：默认等价于旧行为，注入即替换。
 */
export type ReplyEffectPorts = {
  /** 读取上一轮记下的裁剪边界（第一个被保留轮次的提问 id）；没有返回 undefined。 */
  readRoundAnchor: (key: string, budget: ContextBudget) => string | undefined
  /** 记下本轮裁剪边界；token/轮次预算变了由实现方自己决定是否作废。 */
  rememberRoundAnchor: (key: string, firstKeptId: string, budget: ContextBudget) => void
  /** 上报本轮裁剪统计（诊断 / 日志）。 */
  reportTrim: (report: ContextTrimReport) => void
  /**
   * 历史快照归一化（#324）：把修复前写下的四段快照补成五段。
   * 实现在 `chat/latestReminder.ts`，由装配层注入；纯层只按契约调用。
   */
  normalizeReminder: (reminder: string) => string
}

/**
 * 纯层能自己给的三个端口：都是 `contextBudget.ts` 的现有模块级实现（不复制逻辑，只做适配）。
 * 第四个 `normalizeReminder` 只能由装配层补上，所以这里的类型是 Omit。
 */
export const defaultEffectPorts: Omit<ReplyEffectPorts, 'normalizeReminder'> = {
  readRoundAnchor: (key, budget) => readRoundAnchor(key, budget),
  rememberRoundAnchor: (key, firstKeptId, budget) => rememberRoundAnchor(key, firstKeptId, budget),
  reportTrim: (report) => reportContextTrim(report),
}

/**
 * 把会话转成请求的 messages：只保留「提问 + 有回答的回复」成对的轮次，最后接上本轮提问。
 * 失败或没有回答的轮次不进上下文。续写时末尾再带上本轮 assistant。
 *
 * 请求前过一遍上下文预算（#122）：token 估算 + 轮次双闸，超了就成对丢弃最旧的轮次。
 * 裁掉的永远是老历史 —— 系统前缀由请求侧单独拼、本轮提问与续写前缀始终保留。
 * 裁剪统计通过 `reportTrim` / `options.onTrim` 暴露，诊断里能看到本轮裁了多少条。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  prefix: AssistantMessage | undefined,
  thinking: boolean,
  latestReminder: string | undefined,
  options: PureRequestOptions
): MessageParam[] => {
  const budget = resolveContextBudget(options.budget)
  const questionParam = toUserParam(question)
  // 历史提问没有文字、附件也都没有 serverId 时，提问为空，连同回答一起省略（原有行为）。
  const rounds = getContextRounds(history).filter(
    ([user]) => user.content !== '' || toFileBlocks(user.files).length > 0
  )
  // 每轮先转成请求里的那几条消息：裁剪以「轮」为单位，成对进出，不会只留一半。
  const units = rounds.map(([user, reply]) => {
    const params: MessageParam[] = []
    if (reply.latestReminder) {
      // 修复前写下的快照可能是四段（#324）：原样重发会让官方端点继续 400
      params.push({
        role: 'latest_reminder',
        content: options.ports.normalizeReminder(reply.latestReminder),
      })
    }
    params.push(toUserParam(user), toAssistantParam(reply))
    return params
  })
  const sizes = units.map((params) => estimateChars(params))
  // 本轮提问与系统快照永远保留，但占预算
  const fixedChars = estimateChars(questionParam) + (latestReminder?.length ?? 0)
  /**
   * 上一轮定下的裁剪边界（#345）：按「第一个被保留的轮次」的提问 id 找回它的下标。
   * 找不到（会话被改过 / 预算变了）就当没有锚点，重新算一次。
   */
  const anchorKey = options.anchorKey
  const effects = options.ports
  const anchorFromId = anchorKey ? effects.readRoundAnchor(anchorKey, budget) : undefined
  const anchorIndex = anchorFromId ? rounds.findIndex(([user]) => user.id === anchorFromId) : -1
  // 名字不能叫 window：纯层的 ARCH-PURE-GLOBAL 把裸 window 视为平台全局，改名不改语义
  const roundWindow = selectRoundWindow(
    sizes,
    budget,
    fixedChars,
    anchorIndex >= 0 ? rounds.length - anchorIndex : undefined
  )
  if (anchorKey) {
    // 记下本轮边界：第一个被保留的轮次的提问 id（下一轮靠它找回同一个边界）
    const firstKept = rounds[rounds.length - roundWindow.kept]?.[0]
    if (firstKept?.id) {
      effects.rememberRoundAnchor(anchorKey, firstKept.id, budget)
    }
  }
  const kept = units.slice(units.length - roundWindow.kept)
  if (kept.length < units.length) {
    const report: ContextTrimReport = {
      roundsTotal: units.length,
      roundsKept: kept.length,
      roundsDropped: units.length - kept.length,
      charsBefore: sizes.reduce<number>((sum, size) => sum + size, 0) + fixedChars,
      charsAfter: roundWindow.chars,
      tokensBefore: estimateTokens(
        sizes.reduce<number>((sum, size) => sum + size, 0) + fixedChars
      ),
      tokensAfter: estimateTokens(roundWindow.chars),
      maxTokens: budget.maxTokens,
      maxRounds: budget.maxRounds,
      reason: roundWindow.reason,
    }
    effects.reportTrim(report)
    try {
      options.onTrim?.(report)
    } catch {
      // 观测失败不影响请求
    }
  }
  const messages: MessageParam[] = []
  let previousReminder: string | undefined
  const appendReminder = (reminder: string | undefined) => {
    // 仅在当前分支首次出现或内容变化时插入快照；缺少快照的消息保持原有内容。
    if (reminder && reminder !== previousReminder) {
      messages.push({ role: 'latest_reminder', content: effects.normalizeReminder(reminder) })
      previousReminder = reminder
    }
  }
  for (const params of kept) {
    for (const param of params) {
      if (param.role === 'latest_reminder') {
        appendReminder(param.content)
      } else {
        messages.push(param)
      }
    }
  }
  appendReminder(latestReminder)
  messages.push(questionParam)
  if (prefix?.prefix) {
    const assistant = toAssistantParam(prefix, true, thinking)
    // 没有非空白正文或有效思考时直接重发原问题，避免服务端拒绝空 Prefill。
    if (
      assistant.content.some(
        (block) =>
          (block.type === 'text' && block.text.trim()) ||
          (block.type === 'thinking' && block.thinking.trim())
      )
    ) {
      messages.push(assistant)
    }
  }
  return messages
}
