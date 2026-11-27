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
//   [D-G] 控制器 + 假 ports：剩余时间挂表/不双挂/clear/阶段不归零/重试可见
//   [H] applyWaitHint 与 hintSignature：同签名不换引用、清掉删键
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

// ---------------------------------------------------------------------------
// 控制器本体（假 ports，不依赖 store / DOM）
// ---------------------------------------------------------------------------
const { createWaitHintController } = await import('../../src/services/chat/waitHintController.ts')
const { applyWaitHint, hintSignature } =
  await import('../../src/services/chat/pure/hintSignature.ts')

const fakePorts = (startNow = 1_000_000) => {
  let now = startNow
  let nextId = 1
  const timers = new Map()
  const published = []
  const ports = {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.set(id, { fn, at: now + ms, ms })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    publish: (sessionId, hint) => published.push({ sessionId, hint }),
  }
  const advance = (ms) => {
    const target = now + ms
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = Math.max(now, due[1].at)
      due[1].fn()
    }
    now = target
  }
  return { ports, timers, published, advance, now: () => now }
}

test('[D] 控制器：arm 按「离 startedAt 还剩多久」挂定时器（已过去的时间要扣掉）', () => {
  const f = fakePorts()
  const c = createWaitHintController(f.ports)
  c.arm('s1', f.now() - 2_000)
  assert.deepEqual(
    [...f.timers.values()].map((t) => t.ms),
    [3_000, 28_000, 58_000],
    '点发送已过去 2s：剩 3s / 28s / 58s'
  )
  c.arm('s2', f.now() - 70_000)
  const s2 = [...f.timers.values()].slice(-3).map((t) => t.ms)
  assert.deepEqual(s2, [0, 0, 0], '已超过全部档位：延时钳到 0，不出现负数')
})

test('[E] 控制器：重复 arm 同一会话先清旧表不双挂；clear 清空定时器并撤下提示', () => {
  const f = fakePorts()
  const c = createWaitHintController(f.ports)
  c.arm('s1', f.now())
  c.arm('s1', f.now())
  assert.equal(f.timers.size, 3, '只剩一套三个定时器')
  c.clear('s1')
  assert.equal(f.timers.size, 0)
  assert.deepEqual(f.published.at(-1), { sessionId: 's1', hint: undefined }, 'clear 发布撤下')
  const before = f.published.length
  f.advance(120_000)
  assert.equal(f.published.length, before, 'clear 之后定时器不会再发布')
})

test('[F] 控制器：阶段切换不归零 startedAt；未 arm 时 setStage 是 no-op；重试立刻可见', () => {
  const f = fakePorts()
  const c = createWaitHintController(f.ports)
  c.setStage('ghost', 'connecting')
  assert.equal(f.published.length, 0, '未 arm 不发布、不造提示')
  const startedAt = f.now()
  c.arm('s1', startedAt)
  f.advance(6_000)
  assert.equal(f.published.at(-1).hint.startedAt, startedAt)
  c.setStage('s1', 'retrying', { attempt: 1, limit: 2 })
  let hint = f.published.at(-1).hint
  assert.equal(hint.stage, 'retrying')
  assert.deepEqual(hint.params, { attempt: 1, limit: 2 })
  assert.equal(hint.startedAt, startedAt, '重试不归零')
  c.setStage('s1', 'connecting')
  hint = f.published.at(-1).hint
  assert.equal(hint.stage, 'connecting')
  assert.equal(hint.startedAt, startedAt)
  assert.equal(hint.params, undefined, '离开重试后 retry 信息被清掉')
})

test('[G] 控制器：不足 5s 的阶段切换发布 undefined（由发布端口决定不造空壳）', () => {
  const f = fakePorts()
  const c = createWaitHintController(f.ports)
  c.arm('s1', f.now())
  c.setStage('s1', 'connecting')
  assert.deepEqual(f.published.at(-1), { sessionId: 's1', hint: undefined })
})

test('[H] applyWaitHint：同签名不换引用；清掉删键；无此键不变；换档换引用', () => {
  const mk = (afterMs, stage = 'connecting', params) => ({
    key: 'waitStageConnecting',
    params,
    stage,
    startedAt: 1,
    tier: { afterMs, key: 'replyWaitingFirstToken', actions: false },
    actions: false,
  })
  const base = { a: mk(5_000) }
  assert.equal(applyWaitHint(base, 'a', mk(5_000)), base, '同签名返回同一对象')
  assert.equal(applyWaitHint(base, 'b', undefined), base, '无此键清除不变')
  assert.notEqual(applyWaitHint(base, 'a', mk(30_000)), base, '换档要换引用')
  assert.notEqual(applyWaitHint(base, 'a', mk(5_000, 'thinking')), base, '换阶段要换引用')
  assert.notEqual(hintSignature(mk(5_000, 'retrying', { attempt: 1 })), hintSignature(mk(5_000, 'retrying', { attempt: 2 })))
  const cleared = applyWaitHint({ a: mk(5_000), b: mk(5_000) }, 'a', undefined)
  assert.deepEqual(Object.keys(cleared), ['b'])
  assert.equal(Object.hasOwn(cleared, 'a'), false, '不留 undefined 空壳')
})
