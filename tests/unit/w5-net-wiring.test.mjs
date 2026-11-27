// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W5-1（P3-i 网络层接线）：NetworkPort 已经接进 `api/client.ts` 的 request()，T4 集成测试查出的
// 三个接线缺口必须各有断言盯着 —— 「接上了、但把东西接丢了」在单测里最容易看不出来：
//
//   [G2] 401 → 「这把 Key 已失效」的记账：副作用只能在端口**外层**做（端口保持无副作用）
//   [G4] 响应体为 null 不能被归一成空流吞掉：端口回 hadBody，接线层据此把 body 还原成 null，
//        「200 但没正文」与「有正文但 0 帧」落两个不同结论（帧计数那条路也要有测试）
//   [G5] NetworkErrorKind ↔ ApiError.kind 的映射表必须穷尽 7 档，取消不进 ApiError
//
//   node tests/unit/w5-net-wiring.test.mjs
//
// 只 import 真实源码（client / keyRejection / net 的两个适配器），fetch 用桩，不碰 DOM / Capacitor / 真网络。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installChatEnv } from '../helpers/dom-env.mjs'

// 装配走公共入口（#408 收尾批）：原生桥 + 诊断入口的替身由 installChatEnv 一次装好
installChatEnv()

// 构建期注入的常量：单测没有 rspack 的 DefinePlugin，先挂到全局再 import。
globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.__INTERNAL_BUILD__ = false
globalThis.__log = { records: [], events: [], actions: [] }

// apiConfig 的读写落在 localStorage 上（Node 里没有，给个内存版）
const memory = new Map()
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
}

const apiConfig = await import('../../src/services/api/apiConfig.ts')
const { ApiError, NETWORK_ERROR_KINDS, UPPER_LAYER_API_KINDS, request, streamMessage } = await import(
  '../../src/services/api/client.ts'
)
const { clearKeyRejection, isKeyRejected, useKeyRejection } = await import(
  '../../src/services/api/keyRejection.ts'
)
const { createWebNetworkPort } = await import('../../src/services/net/web.ts')
const { createFakeNetworkPort } = await import('../../src/services/net/fake.ts')

// 「Key 审判」这条链要看得到 Key：markKeyRejected 在没配 Key 时直接返回（不记、不改状态）
apiConfig.setBaseUrl('https://api.test.invalid')
apiConfig.setApiKey('sk-w5-1')

const URL_CHAT = 'https://api.test.invalid/chat/completions'
const SSE_HEADERS = { 'Content-Type': 'text/event-stream' }
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** 把一个字节流读完（顺带证明它不是 null） */
const readAll = async (body) => {
  const reader = body.getReader()
  const parts = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    parts.push(value)
  }
  return decoder.decode(Uint8Array.from(parts.flatMap((part) => [...part])))
}

test('[G2] 401 经端口之后仍然记一次「Key 已失效」，stage=request', async () => {
  clearKeyRejection()
  globalThis.__log.records.length = 0
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), signal: init?.signal })
    return new Response(JSON.stringify({ error: { message: 'Invalid API Key', type: 'authentication_error' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const error = await request(URL_CHAT, { method: 'POST', body: '{}' }).catch((caught) => caught)

  // 映射表 http-status → http，上游文案原样带出来（这是「非 ApiError 裸抛」之外的可读提示来源）
  assert.ok(error instanceof ApiError, '非 2xx 必须收成 ApiError')
  assert.equal(error.kind, 'http')
  assert.equal(error.status, 401)
  assert.equal(error.message, 'Invalid API Key')

  // G2 的正题：端口的 401 到了外层必须仍然触发记账，否则「Key 判死 → 停止自动探测」整条链失效
  assert.equal(isKeyRejected(), true, '401 之后必须记成「Key 已失效」')
  assert.equal(useKeyRejection.getState().rejection.stage, 'request', '记账的 stage 是 request')
  const records = globalThis.__log.records.filter((entry) => entry.message === 'api key rejected')
  assert.equal(records.length, 1, '同一次失效只记一条诊断')
  assert.equal(records[0].fields['http.status'], 401)

  // 同一把失效 Key 再打一次：状态不变、诊断不刷屏（指纹去重）
  await request(URL_CHAT, { method: 'POST', body: '{}' }).catch(() => {})
  assert.equal(
    globalThis.__log.records.filter((entry) => entry.message === 'api key rejected').length,
    1,
    '重复 401 不再记第二条'
  )
  clearKeyRejection()
})

test('[G4] 端口照实回 hadBody：200 但没有响应体 ≠ 空流', async () => {
  // 前提：真 fetch 下「没有正文」的形态就是 Response.body === null，端口把它归一成空流
  assert.equal(new Response(null, { status: 200 }).body, null, '前提：无正文的 Response.body 是 null')

  const noBody = createWebNetworkPort({ fetch: async () => new Response(null, { status: 200 }) })
  const hollow = await noBody.fetchStream({ url: URL_CHAT })
  assert.equal(hollow.hadBody, false, '底层没有正文时 hadBody 必须是 false')
  assert.notEqual(hollow.body, null, '契约要求 body 永远非空（空流兜底）')
  assert.equal(await readAll(hollow.body), '', '兜底的空流读到 0 字节')

  const empty = createWebNetworkPort({
    fetch: async () => new Response('', { status: 200, headers: SSE_HEADERS }),
  })
  const real = await empty.fetchStream({ url: URL_CHAT })
  assert.equal(real.hadBody, true, '有响应体但内容为空时 hadBody 是 true')
  assert.equal(await readAll(real.body), '')
})

test('[G4] fake 适配器也能复现「200 + 没有正文」，不再只有真 fetch 能造这个现场', async () => {
  const { port } = createFakeNetworkPort(() => ({ status: 200, hadBody: false }))
  const hollow = await port.fetchStream({ url: 'https://fake.test/hollow' })
  assert.equal(hollow.hadBody, false)
  assert.equal(await readAll(hollow.body), '')

  const { port: scripted } = createFakeNetworkPort(() => ({ status: 200, steps: ['data: {}\n\n'] }))
  const normal = await scripted.fetchStream({ url: 'https://fake.test/normal' })
  assert.equal(normal.hadBody, true, '缺省就是有正文')
  assert.equal(await readAll(normal.body), 'data: {}\n\n')
})

test('[G4] 200 + 响应体为 null 的流式请求落 protocol，不会被当成「空回答」', async () => {
  globalThis.fetch = async () => new Response(null, { status: 200, headers: SSE_HEADERS })
  const signal = new AbortController().signal

  const error = await (async () => {
    try {
      for await (const _event of streamMessage('sk-w5-1', { model: 'm', messages: [] }, signal)) {
        assert.fail('没有正文的响应不该产出任何事件')
      }
      return null
    } catch (caught) {
      return caught
    }
  })()

  assert.ok(error instanceof ApiError, '没有正文必须显式失败')
  assert.equal(error.kind, 'protocol', '「上游没给正文」是协议问题，不是断流')
  assert.notEqual(error.code, 'stream_empty', '不能与「有正文但 0 帧」混成一个结论')
})

test('[G4] 200 + 空正文（有响应体、0 帧）走帧计数，落 stream_empty', async () => {
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      { status: 200, headers: SSE_HEADERS }
    )
  const signal = new AbortController().signal

  const error = await (async () => {
    try {
      for await (const _event of streamMessage('sk-w5-1', { model: 'm', messages: [] }, signal)) {
        assert.fail('空流不该产出任何事件')
      }
      return null
    } catch (caught) {
      return caught
    }
  })()

  assert.ok(error instanceof ApiError)
  assert.equal(error.kind, 'interrupted', '空流仍属「流没有正常收尾」')
  assert.equal(error.code, 'stream_empty', '帧计数为 0 → 空流专属错误码')
})

test('[G5] 映射表穷尽：5 档端口错误 + 3 个上层 kind 正好覆盖 7 个 ApiError.kind', () => {
  const portKinds = ['aborted', 'http-status', 'network', 'protocol', 'timeout']
  assert.deepEqual(Object.keys(NETWORK_ERROR_KINDS).sort(), portKinds, '每个 NetworkErrorKind 都要有落点')

  assert.equal(NETWORK_ERROR_KINDS.aborted, null, '取消不进 ApiError')
  assert.deepEqual([...UPPER_LAYER_API_KINDS].sort(), ['idle', 'interrupted', 'stream'], 'SSE 语义的三个 kind')

  const apiKinds = [
    'http',
    'idle',
    'interrupted',
    'network',
    'protocol',
    'stream',
    'timeout',
  ]
  const landed = Object.values(NETWORK_ERROR_KINDS).filter((kind) => kind !== null)
  for (const kind of landed) {
    assert.ok(apiKinds.includes(kind), `${kind} 必须是真实的 ApiError.kind`)
  }
  for (const kind of UPPER_LAYER_API_KINDS) {
    assert.ok(apiKinds.includes(kind), `${kind} 必须是真实的 ApiError.kind`)
  }
  assert.deepEqual(
    [...new Set([...landed, ...UPPER_LAYER_API_KINDS])].sort(),
    apiKinds,
    '7 个 kind 一个不多一个不少：漏掉的会变成「没人产的 kind」，多出的会变成「没人接的错误」'
  )
  assert.equal(new Set(landed).size, landed.length, '映射表内不许一码多投')
})

test('[G5] network 行：连不上是 network，不是 timeout、也不改 Key 状态', async () => {
  clearKeyRejection()
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch')
  }

  const error = await request(URL_CHAT, { method: 'POST', body: '{}' }).catch((caught) => caught)

  assert.ok(error instanceof ApiError)
  assert.equal(error.kind, 'network', '端口 network 档落到 ApiError network 档')
  assert.equal(error.message, 'Failed to fetch', '原始原因留在 message 里')
  assert.equal(error.status, undefined, '连接阶段失败没有状态码')
  assert.equal(isKeyRejected(), false, '连不上不代表 Key 无效')
})

test('[G5] aborted 行：取消把调用方自己的原因原样抛回，不包装成 ApiError', async () => {
  const reason = new Error('用户点了停止')
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })

  const controller = new AbortController()
  const pending = request(URL_CHAT, { method: 'POST', body: '{}', signal: controller.signal }).catch(
    (caught) => caught
  )
  setTimeout(() => controller.abort(reason), 5)
  const error = await pending

  assert.equal(error, reason, '取消必须原样抛回调用方给的原因')
  assert.equal(error instanceof ApiError, false, '用户主动停止不是接口失败')
})
