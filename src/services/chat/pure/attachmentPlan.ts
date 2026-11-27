import type { AssistantMessage, FileAttachment, Message, UserMessage } from '../types.js'

/**
 * 附件映射的纯数据变换（P2-7d）：消息列表 ↔ serverId 的改写与目标计算。
 * 不碰 IO、上传任务表、recoveringFiles、persist；这些副作用与 `epoch === historyEpoch`
 * 守卫都留在 store。
 */
export type AttachmentRequest = {
  history: Message[]
  question: UserMessage
  prefix?: AssistantMessage
}

/** 把补传得到的 serverId 写回所有引用同一 file.id 的消息；没有命中的消息保持原引用 */
export const applyServerIds = (
  messages: Message[],
  serverIds: ReadonlyMap<string, string>
): Message[] =>
  messages.map((message) =>
    message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
      ? {
          ...message,
          files: message.files.map((file) =>
            serverIds.has(file.id) ? { ...file, serverId: serverIds.get(file.id) ?? null } : file
          ),
        }
      : message
  )

/** 用会话里的最新消息替换请求快照（按消息 id 对应；找不到的保留快照里的） */
export const refreshRequest = <R extends AttachmentRequest>(
  messages: readonly Message[],
  request: R
): R => {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    ...request,
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 本次请求实际会用到的服务端 file_id：本轮提问 + 进入上下文的历史提问。
 * `contextUsers` 是 `getContextRounds(request.history)` 的提问侧，由调用方给出，
 * 这样本模块不必依赖 reply.ts（它会拖进 i18n）。
 */
export const collectServerFileIds = (
  request: Pick<AttachmentRequest, 'question'>,
  contextUsers: readonly UserMessage[]
): Set<string> => {
  const ids = new Set<string>()
  const add = (files: readonly FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const user of contextUsers) {
    add(user.files)
  }
  return ids
}

export type InvalidatedFiles = {
  messages: Message[]
  /** 被清掉 serverId 的附件本地 id（按消息顺序，可重复引用时会重复出现） */
  localIds: string[]
  /** 待重传登记：本地 id → 清掉 serverId 的附件副本 */
  recovering: Map<string, FileAttachment>
}

/** 清掉 serverId 命中 targets 的附件；没有命中时 messages 的各元素保持原引用 */
export const invalidateFiles = (
  messages: Message[],
  targets: ReadonlySet<string>
): InvalidatedFiles => {
  const localIds: string[] = []
  const recovering = new Map<string, FileAttachment>()
  const next = messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      recovering.set(file.id, { ...file, serverId: null })
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  return { messages: next, localIds, recovering }
}
