/**
 * 聊天流式增量的内存总线：传输层（`chatDeps.createMobileChatTransport`）每收到一段
 * **正文**增量就 `emit` 一次，聊天页（`chatScreenWiring` 返回的 `ChatRoundStreamPort`）订阅它。
 *
 * 为什么不是 `ChatPorts` 的一部分：`ChatPorts.transport.stream` 是 `AsyncIterable`，由 `runRound`
 * 在用例内部消费，屏幕拿不到这条迭代器；总线是传输层往外「旁路广播」的最小口子，
 * 只有 delta 文本，不带终态（终态以用例返回值为准，单一真源）。
 * 只有一个聊天工作台，所以一份全局实例就够；测试用 `createChatStreamBus()` 自建。
 */
export type ChatStreamBus = {
  emit(text: string): void
  subscribe(listener: (text: string) => void): () => void
}

export const createChatStreamBus = (): ChatStreamBus => {
  const listeners = new Set<(text: string) => void>()
  return {
    emit(text) {
      if (text === '') {
        return
      }
      for (const listener of [...listeners]) {
        listener(text)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export const chatStreamBus: ChatStreamBus = createChatStreamBus()
