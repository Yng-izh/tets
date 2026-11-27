// [layer: unit | 依赖: 无（纯 Node，零浏览器，不发真实网络） | 耗时: <1s]
// W13-02 子项 B：消费网关传输基座（`src/infrastructure/providers/consumeHttp.ts`）。
//
// 覆盖（逐条对应工作包要求）：
//   [B1] 成功：地址 = baseUrl + path、JWT 只进 header、缺省 60s 预算、body JSON 化
//   [B2] `auth: false` 不attach Authorization（登录 / 注册 / 刷新 / 忘记密码都是这条）
//   [B3] 错误按 kind 分类：timeout / parse(protocol) / network / http(带状态与 body)
//   [B4] 并发 3 个 401 **只刷新一次**，各自重放一次
//   [B5] 刷新失败 → 回 `session` 且 `onSessionLost` 只调一次（不静默重试）
//   [B6] 重放之后仍是 401 → 判会话真的没了
//   [B7] 凭据不透出：token 不出现在结果的任何字段里
//
// 运行：node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-consume-http.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { DEFAULT_CONSUME_TIMEOUT_MS, createConsumeTransport, joinConsumeUrl } = await loadTsModule(
  'src/infrastructure/providers/consumeHttp.ts'
)
const { NetworkError } = await loadTsModule('src/services/net/port.ts')

// 假主机：不是白名单里的线上地址（门禁 `check:endpoints` 会拦真地址字面量）
const BASE = 'https://consume.test.invalid'
// 假凭据：仅用于断言「不出现在结果里」，不是任何真实账号的 token
const ACCESS_TOKEN = 'access-token-fixture-not-a-real-jwt'

/** 构造一个 NetworkPort 风格的 http-status 错误（与 `src/services/net/` 的适配器同口径） */
const httpError = (status, body) =>
  new NetworkError('http-status', `HTTP ${status}`, {
    status,
    bodyText: body === undefined ? '' : JSON.stringify(body),
  })

/**
 * 注入式假 NetworkPort：记录每次请求，由 handler 决定回什么 / 抛什么。
 * 只实现 `fetchJson` —— 消费网关不该走流式那条路（走了就是接线错误）。
 */
const createFakeNetwork = (handler) => {
  const calls = []
  const port = {
    async fetchJson(request, options) {
      const call = {
        url: request.url,
        method: request.method,
        headers: { ...(request.headers ?? {}) },
        body: request.body,
        timeoutMs: request.timeoutMs,
        hadSignal: options?.signal !== undefined,
      }
      calls.push(call)
      if (options?.signal?.aborted === true) {
        throw new NetworkError('aborted', 'aborted before start')
      }
      return await handler(request, calls.length - 1)
    },
    async fetchStream() {
      throw new Error('消费网关不该走 fetchStream')
    },
  }
  return { port, calls }
}

const deferred = () => {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** 等终态（不写死 sleep）：等到 predicate 成立再往下走，避免快慢机器上结论漂移 */
const until = async (predicate, label) => {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`等待超时：${label}`)
}

test('[B1] 成功：地址 = baseUrl + path、JWT 只进 header、缺省 60s 预算', async () => {
  const { port, calls } = createFakeNetwork(() => ({ status: 200, data: { ok: true } }))
  const transport = createConsumeTransport({
    network: port,
    baseUrl: `${BASE}/`,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => {
      throw new Error('成功路径不该刷新')
    },
    onSessionLost: () => {
      throw new Error('成功路径不该清态')
    },
  })

  const result = await transport.call({
    method: 'POST',
    path: '/api/v1/auth/login',
    body: { email: 'someone@example.test' },
  })

  assert.equal(result.ok, true, '200 应当 ok')
  assert.equal(result.status, 200)
  assert.deepEqual(result.data, { ok: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${BASE}/api/v1/auth/login`, 'baseUrl 尾部斜杠不该拼成 //')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers.Authorization, `Bearer ${ACCESS_TOKEN}`, 'JWT 只进 header')
  assert.equal(calls[0].headers['Content-Type'], 'application/json')
  assert.equal(calls[0].timeoutMs, DEFAULT_CONSUME_TIMEOUT_MS)
  assert.equal(DEFAULT_CONSUME_TIMEOUT_MS, 60000, '缺省预算 60 秒')
  assert.equal(JSON.parse(calls[0].body).email, 'someone@example.test')
  assert.equal(calls[0].url.includes('token'), false, 'token 不许出现在 URL 上')
})

test('[B2] auth:false → 不带 Authorization；显式 timeoutMs 透传', async () => {
  const { port, calls } = createFakeNetwork(() => ({ status: 200, data: null }))
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => null,
    onSessionLost: () => undefined,
  })

  await transport.call({ method: 'POST', path: '/api/v1/auth/login', body: {}, auth: false, timeoutMs: 1234 })
  assert.equal(calls[0].headers.Authorization, undefined, '登录这类调用不该带旧 token')
  assert.equal(calls[0].timeoutMs, 1234)
})

test('[B3] 错误分类：timeout / parse / network / http 各自归一', async () => {
  const cases = [
    {
      label: 'timeout',
      throw_: new NetworkError('timeout', 'no response within 60000ms'),
      expect: { kind: 'timeout', status: null },
    },
    {
      label: 'protocol → parse',
      throw_: new NetworkError('protocol', 'body is not json'),
      expect: { kind: 'parse', status: null },
    },
    {
      label: 'network',
      throw_: new NetworkError('network', 'ECONNREFUSED'),
      expect: { kind: 'network', status: null },
    },
    {
      label: 'http 403',
      throw_: httpError(403, { code: 'forbidden' }),
      expect: { kind: 'http', status: 403 },
    },
  ]
  for (const item of cases) {
    const { port } = createFakeNetwork(() => {
      throw item.throw_
    })
    const transport = createConsumeTransport({
      network: port,
      baseUrl: BASE,
      readAccessToken: () => ACCESS_TOKEN,
      refreshOnce: async () => null,
      onSessionLost: () => undefined,
    })
    const result = await transport.call({ path: '/api/v1/user/profile' })
    assert.equal(result.ok, false, `${item.label} 应当失败`)
    assert.equal(result.kind, item.expect.kind, `${item.label} 的 kind`)
    assert.equal(result.status, item.expect.status, `${item.label} 的 status`)
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0, '失败必须有可展示的文案')
    assert.equal(result.message.includes(ACCESS_TOKEN), false, '文案里不许出现 token')
  }

  const { port } = createFakeNetwork(() => {
    throw httpError(403, { code: 'forbidden' })
  })
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => null,
    refreshOnce: async () => null,
    onSessionLost: () => undefined,
  })
  const forbidden = await transport.call({ path: '/api/v1/user/profile' })
  assert.deepEqual(forbidden.body, { code: 'forbidden' }, 'http 错误要把响应体带给调用方做文案分类')
})

test('[B4] 并发 3 个 401：只刷新一次，各自重放一次', async () => {
  const gate = deferred()
  let refreshCalls = 0
  let lost = 0
  const { port, calls } = createFakeNetwork((request) => {
    if (request.headers?.Authorization === 'Bearer refreshed-token') {
      return { status: 200, data: { authorized: true } }
    }
    throw httpError(401, { error: 'token_expired' })
  })
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => {
      refreshCalls += 1
      await gate.promise
      return { accessToken: 'refreshed-token' }
    },
    onSessionLost: () => {
      lost += 1
    },
  })

  const pending = [
    transport.call({ path: '/api/v1/user/profile' }),
    transport.call({ path: '/api/v1/user/profile' }),
    transport.call({ path: '/api/v1/user/profile' }),
  ]
  // 三个原始请求都发出去、并且都撞上 401 之后才放行刷新
  await until(() => calls.length === 3, '三个原始 401 请求发出')
  await until(() => refreshCalls === 1, '刷新起飞')
  gate.resolve()
  const results = await Promise.all(pending)

  assert.equal(refreshCalls, 1, '并发 401 只允许刷新一次（单飞）')
  assert.equal(lost, 0, '刷新成功不该清态')
  for (const result of results) {
    assert.equal(result.ok, true, '重放后应当成功')
    assert.deepEqual(result.data, { authorized: true })
  }
  assert.equal(calls.length, 6, '3 次原始 + 3 次重放')
  const replays = calls.filter((call) => call.headers.Authorization === 'Bearer refreshed-token')
  assert.equal(replays.length, 3, '重放用的是刷新后的新 token')
})

test('[B5] 刷新失败：全部回 session，onSessionLost 只调一次，不静默重试', async () => {
  let refreshCalls = 0
  let lost = 0
  const { port, calls } = createFakeNetwork(() => {
    throw httpError(401, { error: 'token_expired' })
  })
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => {
      refreshCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return null
    },
    onSessionLost: () => {
      lost += 1
    },
  })

  const results = await Promise.all([
    transport.call({ path: '/api/v1/user/profile' }),
    transport.call({ path: '/api/v1/user/profile' }),
    transport.call({ path: '/api/v1/user/profile' }),
  ])

  assert.equal(refreshCalls, 1, '刷新失败也只刷一次')
  assert.equal(lost, 1, '清态只调一次（并发 401 不该弹三次「登录已失效」）')
  for (const result of results) {
    assert.equal(result.ok, false)
    assert.equal(result.kind, 'session', '刷新失败 → session（不许静默重试）')
    assert.equal(result.status, 401)
  }
  assert.equal(calls.length, 3, '刷新失败后不再重放')
})

test('[B6] 重放之后仍是 401 → 会话真的没了', async () => {
  let lost = 0
  const { port } = createFakeNetwork(() => {
    throw httpError(401, { error: 'token_revoked' })
  })
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => ({ accessToken: 'fresh-but-rejected' }),
    onSessionLost: () => {
      lost += 1
    },
  })
  const result = await transport.call({ path: '/api/v1/user/profile' })
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'session')
  assert.equal(lost, 1, '重放仍 401 = token 被拒，必须清态')
})

test('[B7] auth:false 的 401 不触发刷新（登录本来就没 token 可刷）', async () => {
  let refreshCalls = 0
  const { port, calls } = createFakeNetwork(() => {
    throw httpError(401, { error: 'invalid_credentials' })
  })
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => {
      refreshCalls += 1
      return { accessToken: 'nope' }
    },
    onSessionLost: () => undefined,
  })
  const result = await transport.call({ method: 'POST', path: '/api/v1/auth/login', auth: false, body: {} })
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'session')
  assert.equal(refreshCalls, 0, '登录的 401 不是「会话过期」，不能去刷新')
  assert.equal(calls.length, 1)
})

test('[B8] joinConsumeUrl：只补斜杠，不做 URL 相对解析', () => {
  assert.equal(joinConsumeUrl('https://x.test', '/api/v1/a'), 'https://x.test/api/v1/a')
  assert.equal(joinConsumeUrl('https://x.test///', '/api/v1/a'), 'https://x.test/api/v1/a')
  assert.equal(joinConsumeUrl('https://x.test', 'api/v1/a'), 'https://x.test/api/v1/a')
  assert.equal(joinConsumeUrl('https://x.test', ''), 'https://x.test')
})
