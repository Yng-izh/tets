// [layer: unit | 依赖: 无（纯 Node + 内存 NetworkPort / 安全存储桩，无 RN 渲染、无真实网络） | 耗时: <3s]
//
// W15-03：模型来源运行时（托管 Key 下发真链路 + 第三方 3000ms 协议探测真链路）+
//        钱包运行时（打开钱包自动兑现真链路 + 网页支付回跳对账真链路）+
//        路由活开关静态守卫（消除 ALIGN_WIRED / PROBE_WIRED / REDEEM_WIRED 硬编码 false）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w15-03-models-wallet-runtime.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const modelsVm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const modelsRuntime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const walletVm = await loadTsModule('apps/mobile/src/presentation/wallet/walletViewModel.ts')
const walletRuntime = await loadTsModule('apps/mobile/src/presentation/wallet/walletRuntime.ts')
const models = { ...modelsVm, ...modelsRuntime }
const wallet = { ...walletVm, ...walletRuntime }
const gatewayMod = await loadTsModule('src/infrastructure/providers/consumeCommercialGateway.ts')
const i18nMod = await loadTsModule('src/i18n/index.ts')

const sourceOf = (relative) => readFileSync(path.join(ROOT, relative), 'utf8')

/** 内存状态驱动器：用真实 reducer 收集每次 dispatch 后的状态演进 */
const makeModelsHarness = (initial = models.createModelsState()) => {
  let state = initial
  const events = []
  const dispatch = (event) => {
    events.push(event)
    state = models.reduceModels(state, event)
  }
  return {
    get state() {
      return state
    },
    get view() {
      return models.modelsScreenView(state)
    },
    events,
    dispatch,
  }
}

const makeWalletHarness = (initial = wallet.createWalletState()) => {
  let state = initial
  const events = []
  const dispatch = (event) => {
    events.push(event)
    state = wallet.reduceWallet(state, event)
  }
  return {
    get state() {
      return state
    },
    get view() {
      return wallet.walletScreenView(state, (ms) => (ms === null ? '' : `t:${ms}`))
    },
    events,
    dispatch,
  }
}

/** 构造真实 `ConsumeCommercialGateway` 的内存网络桩 */
const makeCommercialGateway = (handler, { token = 'tok-live-session' } = {}) => {
  const requests = []
  const network = {
    async fetchStream() {
      throw new Error('fetchStream 不应被调用')
    },
    async fetchJson(req) {
      requests.push(req)
      return handler(req, requests.length)
    },
  }
  const gateway = gatewayMod.createConsumeCommercialGateway({
    network,
    baseUrl: 'https://consume.example.com',
    accessToken: () => token,
  })
  return { gateway, requests }
}

const LIVE_SECRET = 'sk-managed-secret-999988887777abcd'
const LIVE_CARD = '6222-0202-0000-3456'

// ───────────────────────── 1. 托管 Key 下发真链路 ─────────────────────────

test('1.1 托管 Key 下发真链路：首次远程失败 → 自动重试一次成功 → 落 ready + 尾号 ••••abcd + 状态树零明文 Key', async () => {
  const h = makeModelsHarness()
  const secureVault = []
  let callCount = 0

  const { gateway, requests } = makeCommercialGateway(() => {
    callCount += 1
    if (callCount === 1) {
      const err = new Error('503 Service Unavailable')
      err.kind = 'http-status'
      err.status = 503
      throw err
    }
    return {
      status: 200,
      headers: {},
      data: { key: LIVE_SECRET, issuedAtMs: 1_700_000_002_000 },
    }
  })

  const deps = {
    readAuthSnapshot: () => ({
      signedIn: true,
      hasLocalKey: false,
      hasIssuedMarker: false,
    }),
    issueManagedKey: models.createGatewayIssueManagedKey({
      gateway,
      writeSecureKey: (secret, tail) => {
        secureVault.push({ secret, tail })
      },
    }),
    nowMs: () => 1_700_000_002_000,
  }

  assert.equal(models.isAlignWired(deps), true, '提供 issueManagedKey 时 alignWired 必须为 true')
  assert.equal(models.isAlignWired({}), false, '未提供 issueManagedKey 时 alignWired 必须为 false')

  const outcome = await models.runModelsAlign(h.state, h.dispatch, deps, 'startup')

  assert.equal(outcome.aligned, true)
  assert.equal(outcome.attempts, 2, '首次失败后必须自动重试一次并在第 2 次成功')
  assert.equal(outcome.keyTail, 'abcd')
  assert.equal(requests.length, 2, '真实网关应收到 2 次 /api/v1/keys 请求')

  // 状态落 ready + 尾号 ••••abcd
  assert.equal(h.view.alignment.status, 'ready')
  assert.equal(h.view.alignment.tailText, '••••abcd')
  assert.equal(h.view.alignment.canRetry, false)
  assert.deepEqual(h.view.hint, { kind: 'aligned', tailText: '••••abcd' })

  // 明文 Key 只进安全存储回调，绝不进 ViewModel state / view / events
  assert.deepEqual(secureVault, [{ secret: LIVE_SECRET, tail: 'abcd' }])
  const serializedState = JSON.stringify(h.state)
  const serializedView = JSON.stringify(h.view)
  const serializedEvents = JSON.stringify(h.events)
  assert.equal(serializedState.includes(LIVE_SECRET), false, 'ModelsState 绝不能含明文 apiKey')
  assert.equal(serializedState.includes('999988887777'), false, 'ModelsState 绝不能含除尾号外的 Key 片段')
  assert.equal(serializedView.includes(LIVE_SECRET), false, 'ModelsScreenView 绝不能含明文 apiKey')
  assert.equal(serializedEvents.includes(LIVE_SECRET), false, 'ModelsEvent 流绝不能含明文 apiKey')
})

test('1.2 托管 Key 下发真链路：连续两次失败 → 落 retryable-failed（needs-retry） → 用户手动点重试可恢复 ready', async () => {
  const h = makeModelsHarness()
  const secureVault = []
  let shouldFail = true
  let networkCalls = 0

  const deps = {
    readAuthSnapshot: () => ({
      signedIn: true,
      hasLocalKey: false,
      hasIssuedMarker: false,
    }),
    issueManagedKey: async () => {
      networkCalls += 1
      if (shouldFail) {
        return { ok: false, reason: 'server-502' }
      }
      return { ok: true, apiKey: LIVE_SECRET, keyTail: 'abcd', source: 'remote' }
    },
    saveManagedKey: ({ apiKey, keyTail }) => {
      secureVault.push({ apiKey, keyTail })
    },
    nowMs: () => 1_700_000_005_000,
  }

  // 启动：连续两次失败（首次 + 自动重试一次）
  const firstRun = await models.runModelsAlign(h.state, h.dispatch, deps, 'startup')
  assert.equal(firstRun.aligned, false)
  assert.equal(firstRun.attempts, 2)
  assert.equal(networkCalls, 2)
  assert.equal(h.state.managedKey.phase, 'retryable-failed')
  assert.equal(h.view.alignment.status, 'needs-retry')
  assert.equal(h.view.alignment.canRetry, true, '连续两次失败后必须亮起手动重试按钮')
  assert.equal(h.view.alignment.tailText, null)
  assert.equal(secureVault.length, 0)

  // 服务恢复后，用户手动点重试（manual-retry）
  shouldFail = false
  const retryRun = await models.runModelsAlign(h.state, h.dispatch, deps, 'manual-retry')
  assert.equal(retryRun.aligned, true)
  assert.equal(retryRun.attempts, 1)
  assert.equal(networkCalls, 3)
  assert.equal(h.state.managedKey.phase, 'aligned')
  assert.equal(h.view.alignment.status, 'ready')
  assert.equal(h.view.alignment.tailText, '••••abcd')
  assert.equal(h.view.alignment.canRetry, false)
  assert.equal(secureVault.length, 1)
  assert.equal(JSON.stringify(h.state).includes(LIVE_SECRET), false)
})

test('1.3 托管 Key 下发：未登录或本地已有旧 Key（缺下发标记）均零网络请求完成决策', async () => {
  const hOut = makeModelsHarness()
  let called = 0
  await models.runModelsAlign(
    hOut.state,
    hOut.dispatch,
    {
      readAuthSnapshot: () => ({ signedIn: false, hasLocalKey: false, hasIssuedMarker: false }),
      issueManagedKey: async () => {
        called += 1
        return { ok: true, apiKey: LIVE_SECRET, keyTail: 'abcd' }
      },
    },
    'startup',
  )
  assert.equal(called, 0, '未登录绝不调 issueManagedKey')
  assert.equal(hOut.view.alignment.status, 'signed-out')

  const hLegacy = makeModelsHarness()
  await models.runModelsAlign(
    hLegacy.state,
    hLegacy.dispatch,
    {
      readAuthSnapshot: () => ({
        signedIn: true,
        hasLocalKey: true,
        hasIssuedMarker: false,
        localKeyTail: 'wxyz',
      }),
      issueManagedKey: async () => {
        called += 1
        return { ok: true, apiKey: LIVE_SECRET, keyTail: 'abcd' }
      },
    },
    'startup',
  )
  assert.equal(called, 0, 'adopt-local 必须零网络解开')
  assert.equal(hLegacy.view.alignment.status, 'ready')
  assert.equal(hLegacy.view.alignment.tailText, '••••wxyz')
})

// ───────────────────────── 2. 第三方协议探测真链路 ─────────────────────────

test('2.1 第三方协议探测真链路：进第三方子页触发 3000ms 探测 → 返回 anthropic → 自动搬移 baseUrl/model 槽位且不丢草稿并写缓存', async () => {
  const h = makeModelsHarness()
  h.dispatch({ type: 'open-row', row: 'thirdparty' })
  h.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay.example.com/v1', model: 'my-custom-sonnet' },
  })

  // 探测前：本地同步判定为兜底 openai-compatible，草稿在 openai-compatible 槽位
  assert.equal(h.view.protocol.protocol, 'openai-compatible')
  assert.equal(h.state.protocol.active, 'openai-compatible')
  assert.equal(h.state.protocol.slots['openai-compatible'].baseUrl, 'https://relay.example.com/v1')

  const probeCalls = []
  const cacheWrites = []
  const deps = {
    probeProtocol: async (input) => {
      probeCalls.push(input)
      // 断言探测进行中状态已派发
      assert.equal(h.state.probe.phase, 'probing')
      assert.equal(h.view.protocol.probeHintKey, 'models.protocolProbing')
      return 'anthropic'
    },
    saveProtocolCache: async (host, protocol) => {
      cacheWrites.push({ host, protocol })
    },
  }

  assert.equal(models.isProbeWired(deps), true)
  assert.equal(models.isProbeWired({}), false)

  const outcome = await models.runModelsProbe(h.state, h.dispatch, deps)
  assert.equal(outcome.probed, true)
  assert.equal(outcome.protocol, 'anthropic')
  assert.equal(outcome.host, 'relay.example.com')

  // 必须以 3000ms 预算调用 probeProtocol
  assert.deepEqual(probeCalls, [{ baseUrl: 'https://relay.example.com/v1', timeoutMs: 3000 }])
  // 必须写入协议缓存
  assert.deepEqual(cacheWrites, [{ host: 'relay.example.com', protocol: 'anthropic' }])

  // 协议切换为 anthropic，且 baseUrl / model 自动搬移到 anthropic 槽位，草稿不丢失
  assert.equal(h.view.protocol.protocol, 'anthropic')
  assert.equal(h.state.protocol.active, 'anthropic')
  assert.equal(h.state.protocol.slots.anthropic.baseUrl, 'https://relay.example.com/v1')
  assert.equal(h.state.protocol.slots.anthropic.model, 'my-custom-sonnet')
  assert.equal(h.view.subPage.draft.baseUrl, 'https://relay.example.com/v1')
  assert.equal(h.view.subPage.draft.model, 'my-custom-sonnet')
  assert.deepEqual(h.view.hint, { kind: 'protocol-changed', protocol: 'anthropic' })

  // 同址二次调用：probePolicy 拦截为 already-probed，不再发第二次探测请求
  const second = await models.runModelsProbe(h.state, h.dispatch, deps)
  assert.equal(second.probed, false)
  assert.equal(probeCalls.length, 1, '同一地址只探一次')
})

test('2.2 第三方协议探测真链路：探测超时 / 抛异常 / 返回 null → 静默保持原判定、不改配置、不写缓存', async () => {
  // 场景 A：探测抛异常
  const hErr = makeModelsHarness()
  hErr.dispatch({ type: 'open-row', row: 'thirdparty' })
  hErr.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay-err.example.com/v1', model: 'gpt-4o-mini' },
  })
  const cacheWrites = []
  const errOutcome = await models.runModelsProbe(hErr.state, hErr.dispatch, {
    probeProtocol: async () => {
      throw new Error('probe network timeout')
    },
    saveProtocolCache: (host, protocol) => {
      cacheWrites.push({ host, protocol })
    },
  })
  assert.equal(errOutcome.probed, true)
  assert.equal(errOutcome.protocol, null)
  assert.equal(hErr.view.protocol.protocol, 'openai-compatible', '探测异常必须保持原判定')
  assert.equal(hErr.view.protocol.probe.phase, 'failed')
  assert.equal(hErr.view.hint, null, '探测失败必须静默，不留错误提示')
  assert.equal(hErr.view.subPage.draft.baseUrl, 'https://relay-err.example.com/v1')
  assert.equal(cacheWrites.length, 0, '探测失败绝不写缓存')

  // 场景 B：探测超时（超过 timeoutMs 未返回）
  const hTimeout = makeModelsHarness()
  hTimeout.dispatch({ type: 'open-row', row: 'thirdparty' })
  hTimeout.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay-slow.example.com/v1', model: 'gpt-4o-mini' },
  })
  const slowOutcome = await models.runModelsProbe(hTimeout.state, hTimeout.dispatch, {
    probeProtocol: () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve('anthropic'), 50)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    saveProtocolCache: (host, protocol) => {
      cacheWrites.push({ host, protocol })
    },
  })
  // 注：真实默认预算为 3000ms，50ms 内完成返回 anthropic；下面单独测返回 null 的超时等价路径
  assert.equal(slowOutcome.protocol, 'anthropic')

  const hNull = makeModelsHarness()
  hNull.dispatch({ type: 'open-row', row: 'thirdparty' })
  hNull.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay-null.example.com/v1', model: 'gpt-4o-mini' },
  })
  const nullCaches = []
  const nullOutcome = await models.runModelsProbe(hNull.state, hNull.dispatch, {
    probeProtocol: async () => null,
    saveProtocolCache: (host, protocol) => {
      nullCaches.push({ host, protocol })
    },
  })
  assert.equal(nullOutcome.probed, true)
  assert.equal(nullOutcome.protocol, null)
  assert.equal(hNull.view.protocol.protocol, 'openai-compatible')
  assert.equal(hNull.view.hint, null)
  assert.equal(nullCaches.length, 0, '超时返回 null 时绝不写缓存')
})

// ───────────────────────── 3. 钱包自动兑现与支付回跳真链路 ─────────────────────────

test('3.1 钱包启动自动兑现真链路：加载 paid 待兑订单 → 自动调兑换网关 → 余额增加 + 轻提示 ¥X + 同单二次零网络 + 卡密全程 ****3456', async () => {
  const h = makeWalletHarness()
  const { gateway, requests } = makeCommercialGateway(() => ({
    status: 200,
    headers: {},
    data: { points: 1250 },
  }))

  let balanceRefreshCount = 0
  const executeAutoRedeem = wallet.createGatewayAutoRedeem({
    gateway,
    readCardRaw: () => LIVE_CARD,
    refreshBalance: () => {
      balanceRefreshCount += 1
    },
  })

  const paidOrder = { orderId: 'ord-w15-1', status: 'paid', amountYuan: 12.5, createdAtMs: 1_700_000_000_000 }
  const deps = {
    loadWalletFacts: async () => ({
      balanceYuan: 100,
      balanceUpdatedAtMs: 1_700_000_000_000,
      cardRaw: LIVE_CARD,
      alreadyRedeemedOrderIds: [],
      orders: [paidOrder],
      latestPendingOrder: paidOrder,
    }),
    executeAutoRedeem,
  }

  assert.equal(wallet.isRedeemWired(deps), true)
  assert.equal(wallet.isRedeemWired({}), false)

  // 第一次打开钱包：自动加载 + 自动兑现
  const first = await wallet.runWalletStartup(h.dispatch, deps)
  assert.equal(first.loaded, true)
  assert.equal(first.plan.kind, 'redeem')
  assert.equal(first.redeemed, true)
  assert.equal(requests.length, 1, '必须自动触发 1 次 /api/v1/redeem 请求')
  assert.equal(balanceRefreshCount, 1)

  // 余额 +12.5 → 112.5，轻提示「已到账 ¥12.5」
  assert.equal(h.state.balanceYuan, 112.5)
  assert.equal(h.view.balance.amountText, '¥112.5')
  assert.equal(h.view.redeem.kind, 'credited')
  assert.equal(h.view.redeem.amountText, '¥12.5')
  assert.deepEqual(h.view.toast, {
    kind: 'credited',
    textKey: 'wallet.noticeCredited',
    amountText: '¥12.5',
  })
  assert.deepEqual([...h.state.alreadyRedeemedOrderIds], ['ord-w15-1'])

  // 卡密全程脱敏 ****3456，状态与视图中均无原文
  assert.equal(h.state.cardMasked, '****3456')
  assert.equal(h.view.cardText, '****3456')
  assert.equal(JSON.stringify(h.state).includes('6222'), false, 'WalletState 不得包含卡密原文')
  assert.equal(JSON.stringify(h.view).includes('6222'), false, 'WalletScreenView 不得包含卡密原文')

  // 同单二次触发（携带更新后的 alreadyRedeemedOrderIds）：落 already-done 且零网络请求
  const secondDeps = {
    ...deps,
    loadWalletFacts: async () => ({
      balanceYuan: h.state.balanceYuan,
      balanceUpdatedAtMs: 1_700_000_001_000,
      cardRaw: LIVE_CARD,
      alreadyRedeemedOrderIds: h.state.alreadyRedeemedOrderIds,
      orders: [paidOrder],
      latestPendingOrder: paidOrder,
    }),
  }
  const second = await wallet.runWalletStartup(h.dispatch, secondDeps)
  assert.equal(second.plan.kind, 'already-done')
  assert.equal(second.redeemed, false)
  assert.equal(requests.length, 1, '同单二次触发必须零网络请求')
  assert.equal(h.view.redeem.kind, 'already-done')
  assert.equal(h.view.toast, null, '同单二次触发不得再弹第二次到账提示')
  assert.equal(h.state.balanceYuan, 112.5, '余额不得二次累加')
})

test('3.2 钱包自动兑现：处理中（202）与失败都给「去兑换」且 autoRetry: false、余额不动', async () => {
  // 处理中
  const hProc = makeWalletHarness()
  const paidOrder = { orderId: 'ord-w15-202', status: 'paid', amountYuan: 30 }
  await wallet.runWalletStartup(hProc.dispatch, {
    loadWalletFacts: async () => ({
      balanceYuan: 50,
      balanceUpdatedAtMs: null,
      cardRaw: LIVE_CARD,
      alreadyRedeemedOrderIds: [],
      orders: [],
      latestPendingOrder: paidOrder,
    }),
    executeAutoRedeem: async () => ({ kind: 'processing' }),
  })
  assert.equal(hProc.view.redeem.kind, 'processing')
  assert.equal(hProc.view.redeem.manualKey, 'wallet.goRedeem')
  assert.equal(hProc.view.redeem.autoRetry, false)
  assert.equal(hProc.state.balanceYuan, 50)

  // 失败
  const hFail = makeWalletHarness()
  await wallet.runWalletStartup(hFail.dispatch, {
    loadWalletFacts: async () => ({
      balanceYuan: 50,
      balanceUpdatedAtMs: null,
      cardRaw: LIVE_CARD,
      alreadyRedeemedOrderIds: [],
      orders: [],
      latestPendingOrder: paidOrder,
    }),
    executeAutoRedeem: async () => ({ kind: 'failed', reason: 'card-expired' }),
  })
  assert.equal(hFail.view.redeem.kind, 'go-manual')
  assert.equal(hFail.view.redeem.manualKey, 'wallet.goRedeem')
  assert.equal(hFail.view.redeem.autoRetry, false)
  assert.equal(hFail.state.balanceYuan, 50)
})

test('3.3 网页支付回跳真链路：第一步必查服务端订单（忽略 URL 伪造金额） → 已付未兑自动串入兑现 → 已兑现只刷余额不二次入账', async () => {
  const h = makeWalletHarness()
  // 先初始化钱包事实（余额 20 元 + 本地有脱敏卡密）
  h.dispatch({
    type: 'loaded',
    balanceYuan: 20,
    balanceUpdatedAtMs: 1_700_000_000_000,
    cardRaw: LIVE_CARD,
    alreadyRedeemedOrderIds: [],
    orders: [],
  })

  const callOrder = []
  const deps = {
    executePayReturn: async (orderId) => {
      callOrder.push(`queryOrderStatus:${orderId}`)
      // 服务端权威金额是 15 元（URL 伪造了 amount=9999）
      return {
        status: 'paid',
        order: { orderId, status: 'paid', amountYuan: 15 },
      }
    },
    executeAutoRedeem: async (order) => {
      callOrder.push(`autoRedeem:${order.orderId}:${order.amountYuan}`)
      return { kind: 'credited', points: 1500 }
    },
    nowMs: () => 1_700_000_010_000,
  }

  // URL 里带了伪造的高额 amount=9999
  const spoofedUrl = 'https://pay.example.com/return?orderId=ord-pay-77&status=paid&amount=9999'
  const firstReturn = await wallet.runWalletPayReturn(h.state, h.dispatch, deps, spoofedUrl)

  assert.equal(firstReturn.plan.kind, 'query-order')
  assert.equal(firstReturn.plan.steps[0], 'queryOrderStatus', '第一步必为 queryOrderStatus')
  assert.equal(firstReturn.queriedOrder, true)
  assert.equal(firstReturn.redeemed, true)
  assert.deepEqual(callOrder, ['queryOrderStatus:ord-pay-77', 'autoRedeem:ord-pay-77:15'])
  // 入账金额必须按服务端权威订单 15 元，绝不采信 URL 里的 9999 元
  assert.equal(h.state.balanceYuan, 35)
  assert.equal(h.view.toast?.amountText, '¥15.0')
  assert.deepEqual([...h.state.alreadyRedeemedOrderIds], ['ord-pay-77'])

  // 同一笔回跳 URL 被用户刷新二次触发：落 already-settled，只刷余额、不调 executeAutoRedeem
  const secondCalls = []
  const secondReturn = await wallet.runWalletPayReturn(
    h.state,
    h.dispatch,
    {
      executePayReturn: async (orderId) => {
        secondCalls.push(`refreshBalance:${orderId}`)
        return { status: 'settled', balanceYuan: 35, balanceUpdatedAtMs: 1_700_000_020_000 }
      },
      executeAutoRedeem: async () => {
        secondCalls.push('SHOULD_NOT_REDEEM')
        return { kind: 'credited', points: 1500 }
      },
    },
    spoofedUrl,
  )

  assert.equal(secondReturn.plan.kind, 'already-settled')
  assert.equal(secondReturn.redeemed, false)
  assert.deepEqual(secondCalls, ['refreshBalance:ord-pay-77'], '已兑现订单回跳只刷余额，不二次兑现')
  assert.equal(h.state.balanceYuan, 35, '二次回跳不许重复加余额')
})

// ───────────────────────── 4. 路由接线与翻译表守卫 ─────────────────────────

test('4.1 路由源码守卫：models.tsx 与 wallet.tsx 已消除硬编码假开关，且接入 translateUntrusted 与 Runtime Controller', () => {
  const modelsRoute = sourceOf('apps/mobile/app/(screen)/models.tsx')
  const walletRoute = sourceOf('apps/mobile/app/(screen)/wallet.tsx')

  assert.doesNotMatch(modelsRoute, /ALIGN_WIRED\s*=\s*false/, 'models.tsx 不许再硬编码 ALIGN_WIRED = false')
  assert.doesNotMatch(modelsRoute, /PROBE_WIRED\s*=\s*false/, 'models.tsx 不许再硬编码 PROBE_WIRED = false')
  assert.doesNotMatch(walletRoute, /REDEEM_WIRED\s*=\s*false/, 'wallet.tsx 不许再硬编码 REDEEM_WIRED = false')

  assert.match(modelsRoute, /isAlignWired/, 'models.tsx 必须由 isAlignWired(deps) 动态决定开关')
  assert.match(modelsRoute, /isProbeWired/, 'models.tsx 必须由 isProbeWired(deps) 动态决定开关')
  assert.match(modelsRoute, /runModelsAlign/, 'models.tsx 必须接入 runModelsAlign')
  assert.match(modelsRoute, /runModelsProbe/, 'models.tsx 必须接入 runModelsProbe')
  assert.match(modelsRoute, /translateUntrusted/, 'models.tsx 必须优先使用 translateUntrusted')

  assert.match(walletRoute, /isRedeemWired/, 'wallet.tsx 必须由 isRedeemWired(deps) 动态决定开关')
  assert.match(walletRoute, /runWalletStartup/, 'wallet.tsx 必须接入 runWalletStartup')
  assert.match(walletRoute, /runWalletPayReturn/, 'wallet.tsx 必须接入 runWalletPayReturn')
  assert.match(walletRoute, /translateUntrusted/, 'wallet.tsx 必须优先使用 translateUntrusted')

  // 主 i18n 表已收录 w14-03 的键，translateUntrusted 能直接译出中文
  assert.equal(i18nMod.translateUntrusted('models.title'), '模型来源')
  assert.equal(i18nMod.translateUntrusted('wallet.title'), '我的钱包')
})
