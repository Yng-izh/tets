// 「真 store + 假时钟 + 假 fetch」这一档 chat 用例的公共装配（只给测试用，不含断言）。
//
// 为什么抽出来：`chat-wait-stage` / `w10-01-log-coverage` 等首字等待类用例，装配是同一套 ——
// installChatEnv（原生桥 + 诊断写入口 + chat/store.ts 的假库）+ 打包期全局 + localStorage 替身 +
// 「requestAnimationFrame 用真 setImmediate」（假时钟下还要能画帧）+ 四个模块的动态导入 +
// 流请求判定 + 微任务冲洗。这些逐字相同（check:test-duplication R1 抓到 23 行块），
// 而**每个用例真正的差异**在 fetch 替身的回放策略与时间推进上 —— 那些留在各自文件里。
//
// 用法（顶层 await，import 必须在替身装好之后）：
//
//   const { setApiKey, useChatStore, initChat, sendMessage, flush, chunk, encoder } = await installChatHarness()
//
// 本模块**不**装 fetch：`globalThis.fetch` 的行为（什么时候给响应头、往流里塞什么）是本档用例
// 唯一的自由度，谁用谁写，见各文件的「假 fetch」段。

import { installChatEnv } from './dom-env.mjs'

/** 只有本轮的流式回答算数：自动标题也是流请求，按输出预算区分（同 chat-retry-retryable）。 */
export const isStreamRequest = (init) => {
  try {
    const body = JSON.parse(init?.body ?? '{}')
    if (typeof body.max_tokens === 'number' && body.max_tokens <= 64) {
      return false
    }
    return body.stream === true
  } catch {
    return false
  }
}

const encoder = new TextEncoder()

/** 一条 SSE 事件的线上文本（`data: {...}\n\n`），用例自己 `encoder.encode(...)` */
export const chunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`

/**
 * 装好 chat 一族的装配，返回用例要用的模块与工具。
 *
 * 返回项都是在**替身装好之后**才 import 的模块（顺序不能换：resolve 钩子要先生效）；
 * `flush` 用的是**真** setImmediate —— 假时钟（`t.mock.timers`）拦不到它，所以推进 Promise 链
 * 与推进时间互不干扰。`log` 就是 `globalThis.__log`（诊断写入口替身 push 的那一份）。
 */
export const installChatHarness = async ({ db } = {}) => {
  const { stub } = installChatEnv(db === undefined ? {} : { db })

  globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
  globalThis.INTERNAL_BUILD = false
  globalThis.__INTERNAL_BUILD__ ??= true
  /** 诊断写入口替身的落地位置（`tests/fixtures/chat-stubs/collector.mjs` 往这里 push） */
  const log = { records: [], events: [], actions: [] }
  globalThis.__log = log

  // store.ts 的检查点默认依赖是 Web Storage；这一档用例整体换成注入的假 store，
  // 这里只需要「被 import 时不炸」
  const memory = new Map()
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => {
      memory.set(key, String(value))
    },
    removeItem: (key) => {
      memory.delete(key)
    },
  }

  const realSetImmediate = globalThis.setImmediate
  const realClearImmediate = globalThis.clearImmediate
  /** 假时钟下也要能推进「画帧」：用真 setImmediate，避免和 mock 的 setTimeout 纠缠 */
  globalThis.requestAnimationFrame = (cb) => realSetImmediate(cb)
  globalThis.cancelAnimationFrame = (id) => realClearImmediate(id)
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  globalThis.window = { addEventListener() {}, removeEventListener() {} }

  const { setRequestTimeout, setStreamIdleTimeout } = await import('../../src/services/api/client.ts')
  const { setApiKey } = await import('../../src/services/api/apiConfig.ts')
  const { setDraftText } = await import('../../src/services/chat/drafts.ts')
  const { useChatStore, initChat, sendMessage } = await import('../../src/services/chat/store.ts')

  /** 让出微任务 + 真 macrotask，让 tick 触发的 Promise 链继续跑 */
  const flush = async (times = 12) => {
    for (let i = 0; i < times; i += 1) {
      await new Promise((resolve) => realSetImmediate(resolve))
    }
  }

  return {
    stub,
    log,
    encoder,
    chunk,
    isStreamRequest,
    flush,
    realSetImmediate,
    realClearImmediate,
    setRequestTimeout,
    setStreamIdleTimeout,
    setApiKey,
    setDraftText,
    useChatStore,
    initChat,
    sendMessage,
  }
}
