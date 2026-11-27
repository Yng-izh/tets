// [layer: unit | 依赖: 无（纯 Node，零浏览器，不发真实网络） | 耗时: <1s]
// W13-02 子项 C：`createConsumeAuthGateway` —— 消费网关 HTTP → 账号域 `AccountGateway`。
//
// 覆盖（逐条对应工作包要求）：
//   [C1] 登录成功：身份从响应体归一化、有效期由注入时钟换算、JWT 只走 header
//   [C2] 登录 401 → `invalidCredentials`（不是 `noSession`：登录本来就没带 token）
//   [C3] 注册：非法 deviceId **不发**这个字段，合法才发
//   [C4] 403 三种文案：注册关闭 / 账号停用 / 无权限
//   [C5] 忘记密码：成功时服务端原文透传；传输失败归一化成中文文案
//   [C6] 「当前用户」只走 /api/v1/user/profile，余额按**元**原样读出
//   [C7] 带 token 的调用 401（刷新也救不回来）→ `noSession` + 清态一次
//   [C8] 切号清缓存：A → B 之后 A 的会话级缓存必须清空
//
// 运行：node --import ./tests/helpers/injected.mjs --test tests/unit/w13-02-account-gateway.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const gatewayModule = await loadTsModule('src/infrastructure/providers/consumeAuthGateway.ts')
const transportModule = await loadTsModule('src/infrastructure/providers/consumeHttp.ts')
const { NetworkError } = await loadTsModule('src/services/net/port.ts')
const { createAccountsService } = await loadTsModule('src/features/accounts/service.ts')
const { createAccountCache } = await loadTsModule('src/features/accounts/accountCache.ts')

const { createConsumeAuthGateway, normalizeDeviceId, toConsumeUser, FORBIDDEN_COPY } = gatewayModule
const { createConsumeTransport } = transportModule

// 假主机 / 假凭据：都不是线上地址，也不是任何真实账号（门禁会拦真地址字面量）
const BASE = 'https://consume.test.invalid'
const ACCESS_TOKEN = 'access-token-fixture-not-a-real-jwt'
// 假密码：只用来断言「不出现在 URL / 结果里」，不是任何真实账号的口令
const FAKE_PASSWORD = 'pw-fixture-not-a-real-password'

const NOW = 1_700_000_000_000

/** 注入式假 NetworkPort：按 `handlers` 队列回放（用完最后一个就一直用它） */
const createFakeNetwork = (handlers) => {
  const calls = []
  const list = Array.isArray(handlers) ? handlers : [handlers]
  const port = {
    async fetchJson(request) {
      const index = calls.length
      calls.push({
        url: request.url,
        method: request.method,
        headers: { ...(request.headers ?? {}) },
        body: request.body,
      })
      const handler = list[Math.min(index, list.length - 1)]
      return await handler(request, index)
    },
    async fetchStream() {
      throw new Error('消费网关不该走 fetchStream')
    },
  }
  return { port, calls }
}

const httpError = (status, body) =>
  new NetworkError('http-status', `HTTP ${status}`, {
    status,
    bodyText: body === undefined ? '' : JSON.stringify(body),
  })

/** 组装「真传输 + 假网络 + 真网关」这一整条链路 */
const buildGateway = (handlers, overrides = {}) => {
  const { port, calls } = createFakeNetwork(handlers)
  const sessionLost = []
  const refreshCalls = []
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => (overrides.accessToken === undefined ? ACCESS_TOKEN : overrides.accessToken),
    refreshOnce: async () => {
      refreshCalls.push(1)
      return overrides.refreshResult === undefined ? null : overrides.refreshResult
    },
    onSessionLost: () => sessionLost.push(1),
  })
  const gateway = createConsumeAuthGateway({
    transport,
    nowMs: () => NOW,
    ...(overrides.gatewayDeps ?? {}),
  })
  return { gateway, calls, sessionLost, refreshCalls }
}

/** 只是一个「已取消 / 未取消」的取消信号替身 */
const cancelSignal = (cancelled = false) => ({
  cancelled,
  onCancel: () => () => undefined,
})

const SIGN_IN_BODY = {
  access_token: ACCESS_TOKEN,
  refresh_token: 'refresh-token-fixture-not-a-real-jwt',
  expires_in: 7200,
  user: { id: 4242, email: 'someone@example.test', nickname: '小明', email_verified: true },
}

test('[C1] 登录成功：身份归一化 + 有效期换算 + JWT 只走 header', async () => {
  const { gateway, calls } = buildGateway(() => ({ status: 200, data: SIGN_IN_BODY }))
  const outcome = await gateway.login(
    { email: 'someone@example.test', password: FAKE_PASSWORD },
    cancelSignal()
  )

  assert.equal(outcome.kind, 'ok')
  assert.deepEqual(outcome.value.identity, {
    accountId: '4242',
    email: 'someone@example.test',
    displayName: '小明',
  })
  assert.equal(outcome.value.accessToken, ACCESS_TOKEN)
  assert.equal(outcome.value.expiresAtMs, NOW + 7200 * 1000)
  assert.equal(calls[0].url, `${BASE}/api/v1/auth/login`)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers.Authorization, undefined, '登录不该带 token')
  assert.equal(calls[0].url.includes(FAKE_PASSWORD), false, '密码不许出现在 URL 上')
  const body = JSON.parse(calls[0].body)
  assert.equal(body.email, 'someone@example.test')
  assert.equal(body.password, FAKE_PASSWORD)
  assert.equal(JSON.stringify(outcome).includes(FAKE_PASSWORD), false, '结果里不许回显密码')
})

test('[C1b] 登录：响应体没包 user 时用规范化邮箱当账号键（不臆造昵称）', async () => {
  const { gateway } = buildGateway(() => ({
    status: 200,
    data: { access_token: ACCESS_TOKEN, refresh_token: 'r', expires_in: 60 },
  }))
  const outcome = await gateway.login({ email: '  Someone@Example.TEST ', password: FAKE_PASSWORD }, cancelSignal())
  assert.equal(outcome.kind, 'ok')
  assert.deepEqual(outcome.value.identity, {
    accountId: 'someone@example.test',
    email: 'someone@example.test',
    displayName: 'someone@example.test',
  })
  assert.equal(outcome.value.expiresAtMs, NOW + 60_000)
})

test('[C2] 登录 401 → invalidCredentials（不是 noSession，也不是网络错）', async () => {
  const { gateway, sessionLost, refreshCalls } = buildGateway(() => {
    throw httpError(401, { error: 'invalid_credentials' })
  })
  const outcome = await gateway.login({ email: 'someone@example.test', password: FAKE_PASSWORD }, cancelSignal())
  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.error.kind, 'invalidCredentials')
  assert.equal(outcome.error.status, 401)
  assert.equal(JSON.stringify(outcome).includes(FAKE_PASSWORD), false)
  assert.equal(refreshCalls.length, 0, '登录 401 不该触发刷新')
  assert.equal(sessionLost.length, 0, '登录 401 不该当成「会话失效」')
})

test('[C3] 注册：非法 deviceId 不发该字段，合法值才发', async () => {
  const illegal = [
    'short', // 太短
    'has space in it', // 空格
    'symbols$$$$$$', // 字符集越界
    '0000000000000000', // 全零常量
    'AAAAAAAA', // 单一字符常量
    'undefined', // 字面占位
    '',
    null,
    undefined,
    12345678901,
  ]
  for (const value of illegal) {
    assert.equal(normalizeDeviceId(value), null, `非法值应被丢弃：${String(value)}`)
  }
  assert.equal(normalizeDeviceId('device-fp-7c1d9a44'), 'device-fp-7c1d9a44', '正常设备码要能过')
  assert.equal(normalizeDeviceId('0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef')

  const { gateway, calls } = buildGateway(() => ({ status: 200, data: SIGN_IN_BODY }))
  const outcome = await gateway.register(
    { email: 'someone@example.test', password: FAKE_PASSWORD, deviceId: 'short' },
    cancelSignal()
  )
  assert.equal(outcome.kind, 'ok')
  const body = JSON.parse(calls[0].body)
  assert.equal('deviceId' in body, false, '非法 deviceId 不该出现在请求体里')
  assert.equal(body.email, 'someone@example.test')

  const second = buildGateway(() => ({ status: 200, data: SIGN_IN_BODY }))
  await second.gateway.register(
    { email: 'someone@example.test', password: FAKE_PASSWORD, deviceId: 'device-fp-7c1d9a44', verifyCode: '123456' },
    cancelSignal()
  )
  const legalBody = JSON.parse(second.calls[0].body)
  assert.equal(legalBody.deviceId, 'device-fp-7c1d9a44')
  assert.equal(legalBody.verify_code, '123456')
  assert.equal(second.calls[0].url, `${BASE}/api/v1/auth/register`)
})

test('[C4] 403 三种文案：注册关闭 / 账号停用 / 无权限', async () => {
  const cases = [
    { body: { code: 'register_closed', message: 'registration is not open' }, copy: FORBIDDEN_COPY.registerClosed },
    { body: { code: 'account_suspended', message: 'user banned' }, copy: FORBIDDEN_COPY.accountSuspended },
    { body: { code: 'forbidden', message: 'insufficient privilege' }, copy: FORBIDDEN_COPY.noPermission },
  ]
  for (const item of cases) {
    const { gateway } = buildGateway(() => {
      throw httpError(403, item.body)
    })
    const outcome = await gateway.register(
      { email: 'someone@example.test', password: FAKE_PASSWORD },
      cancelSignal()
    )
    assert.equal(outcome.kind, 'failed')
    assert.equal(outcome.error.status, 403)
    assert.equal(outcome.error.message, item.copy, `403 文案分类出错：${item.body.code}`)
  }
  // 三种文案必须互不相同：都归成一句话等于没分类
  const copies = new Set(Object.values(FORBIDDEN_COPY))
  assert.equal(copies.size, 3)
})

test('[C5] 忘记密码：成功透传服务端原文；传输失败归一化成中文文案', async () => {
  const ok = buildGateway(() => ({ status: 200, data: { message: '如果账号存在，重置邮件已发出' } }))
  const okOutcome = await ok.gateway.forgotPassword({ email: 'someone@example.test' }, cancelSignal())
  assert.equal(okOutcome.kind, 'ok')
  assert.equal(okOutcome.value.message, '如果账号存在，重置邮件已发出', '成功文案由服务端决定，客户端不改写')
  assert.equal(ok.calls[0].url, `${BASE}/api/v1/auth/forgot-password`)
  assert.equal(ok.calls[0].headers.Authorization, undefined)

  const failed = buildGateway(() => {
    throw new NetworkError('timeout', 'no response within 60000ms')
  })
  const failedOutcome = await failed.gateway.forgotPassword({ email: 'someone@example.test' }, cancelSignal())
  assert.equal(failedOutcome.kind, 'failed')
  assert.equal(failedOutcome.error.kind, 'network')
  assert.equal(failedOutcome.error.message, '请求超时，请检查网络后重试')
  assert.equal(failedOutcome.error.message.includes('60000ms'), false, '原始错误文本不透给界面')
})

test('[C6] 当前用户只走 /api/v1/user/profile，余额按元原样读出', async () => {
  const { gateway, calls } = buildGateway(() => ({
    status: 200,
    data: {
      id: 'acc-9',
      email: 'someone@example.test',
      display_name: '小明',
      email_verified: true,
      balance: 12.5,
    },
  }))
  const outcome = await gateway.fetchProfile(cancelSignal())
  assert.equal(outcome.kind, 'ok')
  assert.deepEqual(outcome.value, {
    accountId: 'acc-9',
    email: 'someone@example.test',
    displayName: '小明',
    emailVerified: true,
    balanceYuan: 12.5,
  })
  assert.equal(calls[0].url, `${BASE}/api/v1/user/profile`, '「当前用户」只有这一个来源')
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].headers.Authorization, `Bearer ${ACCESS_TOKEN}`)
  assert.equal(calls.some((call) => call.url.includes('/auth/me')), false, '契约里没有 /auth/me，不许发明')
})

test('[C6b] toConsumeUser 能吃 profile 与 login 体两种形状', () => {
  const fromProfile = toConsumeUser({ account_id: 'a-1', email: 'x@example.test', display_name: '甲' })
  assert.equal(fromProfile.accountId, 'a-1')
  assert.equal(fromProfile.displayName, '甲')
  assert.equal(fromProfile.balanceYuan, null)

  const fromLogin = toConsumeUser({ userId: 7, mail: 'y@example.test', nickname: '乙', credits: '3.5' })
  assert.equal(fromLogin.accountId, '7', '数字 id 也要归一成字符串')
  assert.equal(fromLogin.email, 'y@example.test')
  assert.equal(fromLogin.displayName, '乙')
  assert.equal(fromLogin.balanceYuan, 3.5)

  const empty = toConsumeUser(null)
  assert.deepEqual(empty, { accountId: '', email: '', displayName: '', emailVerified: null, balanceYuan: null })
})

test('[C7] 带 token 的调用 401 且刷新失败 → noSession + 清态一次', async () => {
  const { gateway, sessionLost, refreshCalls } = buildGateway(
    () => {
      throw httpError(401, { error: 'token_expired' })
    },
    { refreshResult: null }
  )
  const outcome = await gateway.fetchProfile(cancelSignal())
  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.error.kind, 'noSession')
  assert.equal(refreshCalls.length, 1, '401 先尝试刷新一次')
  assert.equal(sessionLost.length, 1, '刷新失败 → 清登录态（不静默重试）')
})

test('[C8] 切号清缓存：A → B 之后 A 的会话级缓存必须清空', async () => {
  // 账号域服务 + 真网关 + 假网络：登录 A，塞两条会话级缓存，再切到 B
  const { port } = createFakeNetwork(() => ({
    status: 200,
    data: {
      access_token: ACCESS_TOKEN,
      refresh_token: 'refresh-fixture',
      expires_in: 3600,
      user: { id: 'acc-a', email: 'a@example.test', nickname: 'A' },
    },
  }))
  const transport = createConsumeTransport({
    network: port,
    baseUrl: BASE,
    readAccessToken: () => ACCESS_TOKEN,
    refreshOnce: async () => null,
    onSessionLost: () => undefined,
  })
  const gateway = createConsumeAuthGateway({ transport, nowMs: () => NOW })

  const sessions = new Map([
    ['acc-b', {
      identity: { accountId: 'acc-b', email: 'b@example.test', displayName: 'B' },
      token: { accessToken: 'b-access', refreshToken: 'b-refresh', expiresAtMs: NOW + 3600_000 },
    }],
  ])
  const store = {
    async readSession(accountId) {
      return sessions.get(accountId) ?? null
    },
    async writeSession(session) {
      sessions.set(session.identity.accountId, session)
    },
    async dropSession(accountId) {
      sessions.delete(accountId)
    },
    async readModelKey() {
      return null
    },
    async writeModelKey() {},
  }
  const cache = createAccountCache()
  const service = createAccountsService({ gateway, store, cache })

  const signedIn = await service.login({ email: 'a@example.test', password: FAKE_PASSWORD })
  assert.equal(signedIn.ok, true, 'A 登录成功')
  assert.equal(service.getSnapshot().identity.accountId, 'acc-a')

  cache.put('balance', 'acc-a', 99, NOW)
  cache.put('model-list', 'acc-a', ['m1'], NOW)
  // owner = null 的共享条目（「上次打开的会话」）也必须跟着清
  cache.put('last-conversation', null, 'conv-1', NOW)
  assert.equal(cache.read('balance'), 99, '缓存写进去了')

  const switched = await service.switchAccount('acc-b')
  assert.equal(switched.ok, true, '切到 B 成功')
  assert.equal(service.getSnapshot().identity.accountId, 'acc-b')
  assert.equal(cache.read('balance'), null, 'A 的缓存必须清掉')
  assert.equal(cache.read('model-list'), null, 'A 的缓存必须清掉（列表类）')
  assert.equal(cache.read('last-conversation'), null, 'owner=null 的共享条目也要清（防串号）')

  // 退出同样清：会话级缓存不许留给下一个账号
  cache.put('balance', 'acc-b', 5, NOW)
  await service.logout()
  assert.equal(cache.read('balance'), null, '退出后 B 的缓存也要清掉')
})
