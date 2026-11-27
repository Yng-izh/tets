// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7b：等待提示控制器（store.ts 的 armWaitHints / setWaitStage / clearWaitHints / setWaitHint）。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/p2-7b-wait-hint-controller.test.mjs
//
// 特征测试（先对旧 store 逻辑跑绿，搬运后必须仍绿）：
//   [A] 真实 store + 假时钟：定时器按点发送时刻挂（5s 前无、5s/30s/60s 到点才升档）
//   [B] 真实 store：重试期 retry 不归零 startedAt，重试后回到 connecting 仍同一 startedAt
//   [C] 真实 store：收到正文后 waitHints 不留空壳键，之后再快进也不会复活提示
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installChatEnv } from '../helpers/dom-env.mjs'

const { stub } = installChatEnv()

globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.INTERNAL_BUILD = false
globalThis.__INTERNAL_BUILD__ ??= true
globalThis.__log = { records: [], events: [], actions: [] }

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
globalThis.requestAnimationFrame = (cb) => realSetImmediate(cb)
globalThis.cancelAnimationFrame = (id) => realClearImmediate(id)
globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
}
globalThis.window = { addEventListener() {}, removeEventListener() {} }

const { setRequestTimeout, setStreamIdleTimeout } =
  await import('../../src/services/api/client.ts')
const { setApiKey } = await import('../../src/services/api/apiConfig.ts')
const { setDraftText } = await import('../../src/services/chat/drafts.ts')
const { useChatStore, initChat, sendMessage } = await import('../../src/services/chat/store.ts')

const encoder = new TextEncoder()
const chunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`
const START = 1_700_000_000_000

const isStreamRequest = (init) => {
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

const flush = async (times = 12) => {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => realSetImmediate(resolve))
  }
}

/** 每个流请求都停在闸门上，由用例决定它什么时候、以什么结果返回 */
let calls = []
globalThis.fetch = async (_url, init) => {
  if (!isStreamRequest(init)) {
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const call = {}
  calls.push(call)
  const respond = await new Promise((resolve) => {
    call.respond = resolve
  })
  return respond()
}

const busy = () =>
  new Response(JSON.stringify({ error: { message: 'server is busy' } }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  })

/** 返回 { response, push, close }：响应头先到，内容由 push 分批喂 */
const heldStream = () => {
  let controller
  const response = () =>
    new Response(
      new ReadableStream({
        start(c) {
          controller = c
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    )
  const push = (payload) => controller.enqueue(encoder.encode(chunk(payload)))
  return { response, push, close: () => controller.close() }
}

const delta = (d, extra = {}) => ({
  id: 'chatcmpl-7b',
  model: 'deepseek-v4.1-flash',
  choices: [{ index: 0, delta: d, ...extra }],
})

const startRound = async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: START })
  t.after(() => t.mock.timers.reset())
  setRequestTimeout(600_000)
  setStreamIdleTimeout(600_000)
  await initChat()
  setApiKey('sk-test-7b')
  setDraftText(null, '你好')
  calls = []
  const before = Date.now()
  assert.equal(sendMessage(null), true)
  const sessionId = useChatStore.getState().activeId
  const hintOf = () => useChatStore.getState().waitHints[sessionId]
  const hasKey = () => Object.hasOwn(useChatStore.getState().waitHints, sessionId)
  const waitCall = async (n) => {
    for (let i = 0; i < 60 && calls.length <= n; i += 1) {
      await flush(2)
    }
    assert.ok(calls.length > n, `第 ${n + 1} 个流请求应已发出`)
  }
  const tick = async (ms) => {
    t.mock.timers.tick(ms)
    await flush()
  }
  const settled = async () => {
    for (let i = 0; i < 60 && Object.hasOwn(useChatStore.getState().streaming, sessionId); i += 1) {
      await flush(2)
    }
  }
  return { before, sessionId, hintOf, hasKey, waitCall, tick, settled }
}

test('[A] 定时器按点发送时刻挂：5s 前无提示，5s/30s/60s 到点才升档', async (t) => {
  const r = await startRound(t)
  await r.waitCall(0)
  assert.equal(r.hasKey(), false, '刚发出不提示')
  await r.tick(4_999)
  assert.equal(r.hasKey(), false, '4999ms 仍不提示')
  await r.tick(1)
  assert.equal(r.hintOf()?.tier?.afterMs, 5_000, '恰好 5s 升到第一档')
  assert.equal(r.hintOf().startedAt, r.before)
  await r.tick(24_999)
  assert.equal(r.hintOf().tier.afterMs, 5_000, '29999ms 仍是第一档')
  await r.tick(1)
  assert.equal(r.hintOf().tier.afterMs, 30_000, '恰好 30s 第二档')
  await r.tick(29_999)
  assert.equal(r.hintOf().tier.afterMs, 30_000)
  await r.tick(1)
  assert.equal(r.hintOf().tier.afterMs, 60_000, '恰好 60s 第三档')
  assert.equal(r.hintOf().actions, true)
  assert.equal(r.hintOf().startedAt, r.before, '升档不换起点')

  const held = heldStream()
  calls[0].respond(held.response)
  await flush()
  held.push(delta({ role: 'assistant' }))
  held.push(delta({ content: '好' }))
  held.push(delta({}, { finish_reason: 'stop' }))
  held.close()
  await r.settled()
  assert.equal(r.hasKey(), false, '收尾后无提示')
})

test('[B] 重试期 retry 不归零 startedAt，重试后回到 connecting 仍是同一起点', async (t) => {
  const r = await startRound(t)
  await r.waitCall(0)
  await r.tick(6_000)
  assert.equal(r.hintOf().stage, 'connecting')
  calls[0].respond(busy)
  for (let i = 0; i < 60 && r.hintOf()?.stage !== 'retrying'; i += 1) {
    await flush(2)
  }
  const retrying = r.hintOf()
  assert.equal(retrying.stage, 'retrying')
  assert.equal(retrying.key, 'chatRetrying')
  assert.deepEqual(retrying.params, { attempt: 1, limit: 2 })
  assert.equal(retrying.startedAt, r.before, '重试不归零 startedAt')
  await r.tick(1_000)
  await r.waitCall(1)
  const again = r.hintOf()
  assert.equal(again.stage, 'connecting', '重试发出请求后回到 connecting')
  assert.equal(again.startedAt, r.before, '起点仍是点发送那一刻')
  const held = heldStream()
  calls[1].respond(held.response)
  await flush()
  held.push(delta({ role: 'assistant' }))
  held.push(delta({ content: '好' }))
  held.push(delta({}, { finish_reason: 'stop' }))
  held.close()
  await r.settled()
  assert.equal(r.hasKey(), false)
})

test('[C] clear 后不留空壳键，之后再快进也不会复活提示；不足 5s 的阶段切换不造空壳', async (t) => {
  const r = await startRound(t)
  await r.waitCall(0)
  await r.tick(2_000)
  const held = heldStream()
  calls[0].respond(held.response)
  await flush()
  assert.equal(r.hasKey(), false, '5s 前切到等首字阶段也不写提示（没有空壳键）')
  await r.tick(3_000)
  assert.equal(r.hintOf()?.stage, 'awaitingFirstToken', '5s 到点后才出现，阶段是等首字')
  held.push(delta({ role: 'assistant' }))
  held.push(delta({ content: '好' }))
  for (let i = 0; i < 60 && r.hasKey(); i += 1) {
    await flush(2)
  }
  assert.equal(r.hasKey(), false, '收到正文即撤下，键本身被删除而不是留 undefined')
  await r.tick(120_000)
  assert.equal(r.hasKey(), false, '没到点的 30s/60s 定时器已被清掉，不会复活提示')
  held.push(delta({}, { finish_reason: 'stop' }))
  held.close()
  await r.settled()
  assert.equal(r.hasKey(), false)
})
