// [layer: unit | 依赖: 无（node:test + 注入端口，无网络 / 无 DOM） | 耗时: <5s]
// W8-08 / F05+F06+F07 的门禁用例：账号 · 账本 · 订单三域。
//
// 证据等级 **L0**：网关 / 存储 / 时钟 / 幂等台账全是本文件里的内存桩，
// 没有一次真实网络请求，也没有真实支付网关与真机。**这不等于线上行为已验证。**
//
// 任务点名的三条（每条都带「去掉防护就变红」的对照）：
//   A14/A15 重复回调只入账一次  —— 负向对照：把幂等台账换成「无记忆」实现后同一回调会入账两次；
//   A13/B14 切账号后旧请求结果被丢弃 —— 对照：同一刷新在不换代时会写回 token 槽，
//            证明丢弃来自「代数校验」而不是「刷新根本没生效」；
//   B19     余额不因本地恢复而回写 —— 恢复只产出非权威投影，本地改账被显式拒绝。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-08-feat-commerce-account.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const accounts = await loadTsModule('src/features/accounts/index.ts')
const walletFeature = await loadTsModule('src/features/wallet/index.ts')
const purchases = await loadTsModule('src/features/purchases/index.ts')

// ───────────────────────────── 通用桩 ─────────────────────────────

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const identityOf = (accountId) => ({ accountId, email: `${accountId}@example.com`, displayName: accountId })
const tokenOf = (accountId, suffix = '') => ({
  accessToken: `at-${accountId}${suffix}`,
  refreshToken: `rt-${accountId}`,
  expiresAtMs: 9_000_000,
})
const tokensFor = (accountId, suffix = '') => ({
  identity: identityOf(accountId),
  accessToken: `at-${accountId}${suffix}`,
  refreshToken: `rt-${accountId}`,
  expiresAtMs: 9_000_000,
})
const sessionOf = (accountId) => ({ identity: identityOf(accountId), token: tokenOf(accountId) })

/** 会话库桩：token 槽与模型 Key 槽是两个独立的 Map（正好对应实现里的分槽要求） */
const createSessionStore = ({ sessions = {}, modelKeys = {} } = {}) => {
  const sessionMap = new Map(Object.entries(sessions))
  const keyMap = new Map(Object.entries(modelKeys))
  const writes = []
  return {
    writes,
    sessionMap,
    keyMap,
    store: {
      async readSession(accountId) {
        return sessionMap.has(accountId) ? sessionMap.get(accountId) : null
      },
      async writeSession(session) {
        writes.push({ op: 'writeSession', accountId: session.identity.accountId })
        sessionMap.set(session.identity.accountId, session)
      },
      async dropSession(accountId) {
        writes.push({ op: 'dropSession', accountId })
        sessionMap.delete(accountId)
      },
      async readModelKey(accountId) {
        return keyMap.has(accountId) ? keyMap.get(accountId) : null
      },
      async writeModelKey(accountId, key) {
        writes.push({ op: 'writeModelKey', accountId, key })
        if (key === null) {
          keyMap.delete(accountId)
        } else {
          keyMap.set(accountId, key)
        }
      },
      async listAccountIds() {
        return [...sessionMap.keys()]
      },
    },
  }
}

const stubAccountsGateway = (handlers = {}) => {
  const calls = []
  const fallback = () => ({ kind: 'failed', error: { kind: 'server', message: '该用例没有接这条分支' } })
  const gateway = {
    async login(input, signal) {
      calls.push({ op: 'login' })
      return handlers.login === undefined ? fallback() : handlers.login(input, signal)
    },
    async register(input, signal) {
      calls.push({ op: 'register' })
      return handlers.register === undefined ? fallback() : handlers.register(input, signal)
    },
    async refresh(token, signal) {
      calls.push({ op: 'refresh', token })
      return handlers.refresh === undefined ? fallback() : handlers.refresh(token, signal)
    },
    async bind(input, signal) {
      calls.push({ op: 'bind' })
      return handlers.bind === undefined ? fallback() : handlers.bind(input, signal)
    },
  }
  return { calls, gateway }
}

/** acct-a 已登录、acct-b 有本地会话、缓存里有 a 的派生数据；refresh 请求挂在 pending 上 */
const setupSignedInA = async () => {
  const pending = deferred()
  const { gateway, calls } = stubAccountsGateway({ refresh: () => pending.promise })
  const { store, writes } = createSessionStore({
    sessions: { 'acct-a': sessionOf('acct-a'), 'acct-b': sessionOf('acct-b') },
    modelKeys: { 'acct-a': 'sk-stored-a' },
  })
  const cache = accounts.createAccountCache()
  const service = accounts.createAccountsService({ gateway, store, cache })
  await service.switchAccount('acct-a')
  cache.put('sessions:acct-a', 'acct-a', ['s1'], 1)
  cache.put('lastOpenedSession', null, 's1', 1)
  cache.put('sessions:acct-b', 'acct-b', ['s2'], 1)
  return { pending, gateway, calls, store, writes, cache, service }
}

// ───────────────────────────── F05 账号 ─────────────────────────────

test('A13：退出登录时在途刷新结果被丢弃，token 槽与账号缓存一起清空', async () => {
  const { pending, service, writes, cache } = await setupSignedInA()
  assert.equal(service.getSnapshot().identity.accountId, 'acct-a')

  const refreshRun = service.refresh()
  assert.equal(service.inFlightCount(), 1, '刷新应在途，作为「旧任务」的前提')

  const loggedOut = await service.logout()
  assert.equal(loggedOut.ok, true)

  // 旧请求在退出之后才回来
  pending.resolve({ kind: 'ok', value: tokensFor('acct-a', '-refreshed') })
  const outcome = await refreshRun

  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.kind, 'staleResult')
  assert.deepEqual(writes.filter((write) => write.op === 'writeSession'), [], '旧代结果不得把 token 写回库')
  assert.equal(service.getSnapshot().token, null)
  assert.equal(service.getSnapshot().identity, null)
  assert.equal(service.getSnapshot().phase, 'signedOut')
  assert.equal(service.getSnapshot().modelKey.key, null)
  assert.equal(cache.read('sessions:acct-a'), null)
  assert.equal(cache.read('lastOpenedSession'), null, 'owner=null 的共享条目也要清，否则串号')
  assert.deepEqual(cache.keys(), ['sessions:acct-b'], '不能误清别的账号的缓存')
  assert.equal(service.inFlightCount(), 0)
})

test('B14：切账号时在途刷新结果被丢弃，目标账号的 token 槽不被覆盖', async () => {
  const { pending, service, writes } = await setupSignedInA()
  const refreshRun = service.refresh()

  const switched = await service.switchAccount('acct-b')
  assert.equal(switched.ok, true)

  pending.resolve({ kind: 'ok', value: tokensFor('acct-a', '-refreshed') })
  const outcome = await refreshRun

  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.kind, 'staleResult')
  const snapshot = service.getSnapshot()
  assert.equal(snapshot.identity.accountId, 'acct-b')
  assert.equal(snapshot.token.accessToken, 'at-acct-b', 'acct-b 的槽里不能出现 acct-a 的 token')
  assert.deepEqual(writes.filter((write) => write.op === 'writeSession'), [])
})

test('对照：不换代时同一刷新会写回 token 槽（证明丢弃来自代数校验，而非刷新失效）', async () => {
  const { pending, service } = await setupSignedInA()
  const refreshRun = service.refresh()
  pending.resolve({ kind: 'ok', value: tokensFor('acct-a', '-refreshed') })
  const outcome = await refreshRun

  assert.equal(outcome.ok, true)
  assert.equal(service.getSnapshot().token.accessToken, 'at-acct-a-refreshed')
})

test('token 与模型 Key 分槽：改 Key 不动 token；退出清两槽；未登录写 Key 失败关闭', async () => {
  const { service, writes } = await setupSignedInA()
  const tokenBefore = service.getSnapshot().token

  await service.setModelKey('sk-user')
  assert.deepEqual(service.getSnapshot().token, tokenBefore, '写模型 Key 不能碰到 token 槽')
  assert.equal(accounts.selectModelKey(service.getSnapshot()), 'sk-user')
  assert.equal(service.getSnapshot().modelKey.ownerAccountId, 'acct-a')
  assert.deepEqual(
    writes.filter((write) => write.op === 'writeModelKey'),
    [{ op: 'writeModelKey', accountId: 'acct-a', key: 'sk-user' }],
  )

  await service.logout()
  assert.equal(service.getSnapshot().token, null)
  assert.equal(service.getSnapshot().modelKey.ownerAccountId, null)
  assert.equal(service.getSnapshot().modelKey.key, null)

  await assert.rejects(
    service.setModelKey('sk-again'),
    (error) => error instanceof accounts.AccountError && error.kind === 'noSession',
  )
})

// ───────────────────────────── F07 订单 ─────────────────────────────

const createOrderGateway = (handlers) => {
  const calls = []
  const gateway = {
    async createOrder(input) {
      calls.push({ op: 'createOrder', requestId: input.requestId })
      return handlers.createOrder(input)
    },
    async fetchOrder(orderId) {
      calls.push({ op: 'fetchOrder', orderId })
      return handlers.fetchOrder(orderId)
    },
    async requestPay(orderId, requestId) {
      calls.push({ op: 'requestPay', orderId, requestId })
      return handlers.requestPay(orderId, requestId)
    },
  }
  return { calls, gateway }
}

const serverOrder = (status, overrides = {}) => ({
  orderId: 'ord-1',
  planId: 'plan-1',
  status,
  amountYuan: 30,
  updatedAtMs: 1_000,
  ...overrides,
})

/** 「无记忆」台账：模拟「把幂等键去掉」，用作负向对照 */
const memorylessLedger = () => ({
  has: () => false,
  get: () => null,
  record: () => ({ kind: 'recorded' }),
  size: () => 0,
  entries: () => [],
})

const setupPurchases = ({ ledger, handlers }) => {
  const clock = { now: 1_000 }
  const refreshes = []
  const { gateway, calls } = createOrderGateway(handlers)
  const service = purchases.createPurchasesService({
    gateway,
    ledger,
    clock: { nowMs: () => clock.now },
    // 只记录「为什么」：如果订单域想偷传金额，这里的记录会是对象/数字，用例立刻看得见
    wallet: { requestBalanceRefresh: (reason) => refreshes.push(reason) },
  })
  return { service, calls, refreshes, clock }
}

const happyHandlers = () => ({
  createOrder: (input) => ({ kind: 'ok', value: serverOrder('created', { planId: input.planId }) }),
  fetchOrder: () => ({ kind: 'ok', value: serverOrder('paying') }),
  requestPay: () => ({ kind: 'ok', value: { payUrl: 'https://pay.example/ord-1', status: 'paying' } }),
})

test('A14/A15：同一支付回调只入账一次，重复回调不再请求余额刷新', async () => {
  const { service, refreshes } = setupPurchases({ ledger: purchases.createLedger(), handlers: happyHandlers() })
  const created = await service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-1' })
  assert.equal(created.ok, true)
  const payOutcome = await service.pay('ord-1')
  assert.equal(payOutcome.value.kind, 'payLink')

  const callback = { callbackId: 'cb-1', orderId: 'ord-1', paidAtMs: 1_000, paidYuan: 30, signatureVerified: true }
  const first = await service.handlePaymentCallback(callback)
  assert.equal(first.value.applied, true)
  assert.equal(first.value.reason, 'applied')
  assert.equal(first.value.balanceRefreshRequested, true)
  // 回调结果里没有余额字段：入账不由订单域做
  assert.deepEqual(Object.keys(first.value).sort(), ['applied', 'balanceRefreshRequested', 'order', 'reason'])

  const second = await service.handlePaymentCallback(callback)
  assert.equal(second.value.applied, false)
  assert.equal(second.value.reason, 'duplicate')
  assert.equal(second.value.balanceRefreshRequested, false)

  assert.deepEqual(refreshes, ['paymentCallback'], '只入账一次 = 只喊一次账本')
  const order = service.getOrder('ord-1')
  assert.equal(order.status, 'paid')
  assert.equal(order.revision, 2, 'created→paying→paid：只前进两步')
  assert.equal(service.compensationQueue().length, 0)
})

test('负向对照：把幂等台账换成「无记忆」实现后，同一回调会被入账两次（用例因此变红）', async () => {
  const { service, refreshes } = setupPurchases({ ledger: memorylessLedger(), handlers: happyHandlers() })
  await service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-1' })
  await service.pay('ord-1')
  const callback = { callbackId: 'cb-1', orderId: 'ord-1', paidAtMs: 1_000, paidYuan: 30, signatureVerified: true }

  const first = await service.handlePaymentCallback(callback)
  const second = await service.handlePaymentCallback(callback)

  assert.equal(first.value.applied, true)
  assert.equal(second.value.applied, true, '没有幂等键时第二次回调照样被当成「新生效」')
  assert.equal(second.value.reason, 'applied')
  assert.deepEqual(refreshes, ['paymentCallback', 'paymentCallback'], '没有幂等键时账本会被喊两次')
})

test('幂等键：同一 requestId 重复建单只打一次服务端；「无记忆」台账下会建出第二单', async () => {
  let seq = 0
  const handlers = () => ({
    createOrder: () => ({ kind: 'ok', value: serverOrder('created', { orderId: `ord-${(seq += 1)}` }) }),
    fetchOrder: () => ({ kind: 'ok', value: serverOrder('created') }),
    requestPay: () => ({ kind: 'ok', value: { payUrl: 'https://pay.example/x', status: 'paying' } }),
  })

  const real = setupPurchases({ ledger: purchases.createLedger(), handlers: handlers() })
  const first = await real.service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-9' })
  const second = await real.service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-9' })
  assert.equal(real.calls.filter((call) => call.op === 'createOrder').length, 1, '回放不得再打服务端')
  assert.equal(first.value.orderId, second.value.orderId)

  const broken = setupPurchases({ ledger: memorylessLedger(), handlers: handlers() })
  await broken.service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-9' })
  await broken.service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-9' })
  assert.equal(broken.calls.filter((call) => call.op === 'createOrder').length, 2, '去掉幂等键就会建出第二单')
})

test('支付超时先查询不盲目重试：服务端仍是支付中 → 等待确认，requestPay 只发一次', async () => {
  const { service, calls, refreshes } = setupPurchases({
    ledger: purchases.createLedger(),
    handlers: {
      createOrder: () => ({ kind: 'ok', value: serverOrder('created') }),
      requestPay: () => ({ kind: 'timeout' }),
      fetchOrder: () => ({ kind: 'ok', value: serverOrder('paying') }),
    },
  })
  await service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-2' })

  const outcome = await service.pay('ord-1')
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.kind, 'awaitingConfirmation')
  assert.equal(calls.filter((call) => call.op === 'requestPay').length, 1, '超时后不得自动重发 requestPay')
  assert.equal(calls.filter((call) => call.op === 'fetchOrder').length, 1, '超时后必须先查询服务端')
  assert.deepEqual(refreshes, [], '还不是已支付，不该喊账本刷新')
  assert.equal(service.getOrder('ord-1').status, 'paying')
})

test('对账：服务端落后于本地已支付时给明确补偿步骤（按订单幂等，不刷余额）', async () => {
  const { service, refreshes } = setupPurchases({ ledger: purchases.createLedger(), handlers: happyHandlers() })
  await service.createOrder({ planId: 'plan-1', amountYuan: 30, requestId: 'req-3' })
  await service.pay('ord-1')
  await service.handlePaymentCallback({
    callbackId: 'cb-3',
    orderId: 'ord-1',
    paidAtMs: 1_000,
    paidYuan: 30,
    signatureVerified: false,
  }).then((outcome) => {
    assert.equal(outcome.ok, false, '验签未通过必须失败关闭')
    assert.equal(outcome.error.kind, 'callbackRejected')
  })
  await service.handlePaymentCallback({
    callbackId: 'cb-3',
    orderId: 'ord-1',
    paidAtMs: 1_000,
    paidYuan: 30,
    signatureVerified: true,
  })
  assert.deepEqual(refreshes, ['paymentCallback'])

  // 服务端此时仍是 paying（异步落账）→ 本地 paid 比服务端靠前
  const reconciled = await service.reconcile('ord-1')
  assert.equal(reconciled.value.action, 'compensationRequired')
  assert.deepEqual(reconciled.value.steps.map((step) => step.code), [
    'queryOrderAgain',
    'openSupportTicket',
    'requestRefundReview',
  ])
  await service.reconcile('ord-1')
  assert.equal(service.compensationQueue().length, 1, '同一单反复对账不重复登记补偿')
  assert.deepEqual(refreshes, ['paymentCallback'], '补偿路径不再刷余额')
})

test('回调指向未知订单 / 验签失败：失败关闭，不静默放过', async () => {
  const { service, refreshes } = setupPurchases({ ledger: purchases.createLedger(), handlers: happyHandlers() })
  const unknown = await service.handlePaymentCallback({
    callbackId: 'cb-x',
    orderId: 'ord-unknown',
    paidAtMs: 1_000,
    paidYuan: 30,
    signatureVerified: true,
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.kind, 'unknownOrder')
  assert.deepEqual(refreshes, [])
})

// ───────────────────────────── F06 账本 ─────────────────────────────

const stubWalletGateway = ({ balance = null, calls = [] } = {}) => ({
  async fetchBalance() {
    calls.push('fetchBalance')
    return { kind: 'ok', value: balance === null ? { points: 100, serverRevision: 'r2', fetchedAtMs: 6_000 } : balance }
  },
  async fetchUsage() {
    calls.push('fetchUsage')
    return { kind: 'ok', value: { records: [], nextCursor: null } }
  },
  async redeem() {
    calls.push('redeem')
    return { kind: 'failed', error: { kind: 'server', message: '该用例没有接兑换' } }
  },
  async claim() {
    calls.push('claim')
    return { kind: 'failed', error: { kind: 'server', message: '该用例没有接领取' } }
  },
})

test('B19：余额不因本地恢复而回写（恢复只产出非权威投影，本地改账被拒）', async () => {
  const calls = []
  const storeWrites = []
  const gateway = stubWalletGateway({ calls })
  const store = {
    async read() {
      return { points: 999, serverRevision: 'r1', fetchedAtMs: 1_000 }
    },
    async write(balance) {
      storeWrites.push(balance)
    },
    async clear() {},
  }
  const service = walletFeature.createWalletService({ gateway, store, clock: { nowMs: () => 7_000 } })

  const restored = await service.restoreFromCache()
  assert.equal(restored.ok, true)
  assert.equal(restored.value.points, 999)
  assert.equal(restored.value.source, 'cache')
  assert.equal(restored.value.authoritative, false, '缓存值永远不是权威余额')
  assert.deepEqual(calls, [], '本地恢复不得打服务端，更不得回写账本')
  assert.deepEqual(storeWrites, [], '恢复只读不写')

  const fresh = await service.getBalance()
  assert.equal(fresh.value.points, 100)
  assert.equal(fresh.value.authoritative, true)
  assert.deepEqual(storeWrites.map((entry) => entry.points), [100], '缓存只能被服务端值覆盖')

  assert.throws(
    () => service.applyLocalBalance(9_999),
    (error) => error instanceof walletFeature.WalletError && error.kind === 'localWriteForbidden',
  )
  assert.equal(service.getSnapshot().projection.points, 100, '被拒的本地改账不能污染展示余额')
})

test('账本：缺幂等键的兑换 / 领取失败关闭，且一次请求都不发', async () => {
  const calls = []
  const service = walletFeature.createWalletService({
    gateway: stubWalletGateway({ calls }),
    store: { async read() { return null }, async write() {}, async clear() {} },
    clock: { nowMs: () => 1_000 },
  })
  const redeemed = await service.redeem({ cardNo: 'CARD-1', requestId: '   ' })
  assert.equal(redeemed.ok, false)
  assert.equal(redeemed.error.kind, 'missingIdempotencyKey')
  const claimed = await service.claim({ requestId: '' })
  assert.equal(claimed.ok, false)
  assert.equal(claimed.error.kind, 'missingIdempotencyKey')
  assert.deepEqual(calls, [], '缺幂等键时不得发请求')
})

test('手写缓存策略：新鲜余额命中缓存，有未确认入账时必须回读服务端', async () => {
  let now = 7_000
  const calls = []
  let points = 50
  const gateway = {
    async fetchBalance() {
      calls.push('fetchBalance')
      points += 0
      return { kind: 'ok', value: { points, serverRevision: `rev-${calls.length}`, fetchedAtMs: now } }
    },
    async fetchUsage() {
      calls.push('fetchUsage')
      return { kind: 'ok', value: { records: [], nextCursor: null } }
    },
    async redeem() {
      calls.push('redeem')
      return { kind: 'failed', error: { kind: 'server', message: '未接' } }
    },
    async claim() {
      calls.push('claim')
      return { kind: 'failed', error: { kind: 'server', message: '未接' } }
    },
  }
  const service = walletFeature.createWalletService({
    gateway,
    store: { async read() { return null }, async write() {}, async clear() {} },
    clock: { nowMs: () => now },
  })

  await service.getBalance()
  await service.getBalance()
  assert.equal(calls.filter((call) => call === 'fetchBalance').length, 1, '有效期内命中缓存')

  service.markCreditPending(10)
  now += 1_000
  await service.getBalance()
  assert.equal(calls.filter((call) => call === 'fetchBalance').length, 2, '有未确认入账时必须回读服务端')
  assert.equal(service.getSnapshot().projection.authoritative, true)
})
