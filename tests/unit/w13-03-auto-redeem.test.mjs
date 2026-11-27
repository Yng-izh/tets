// [layer: unit | 依赖: 无（node:test + 内存 NetworkPort 桩，无网络 / 无 DOM） | 耗时: <3s]
// W13-03 子项 3 的领域用例：钱包「付款后自动兑现」+ 网页支付回跳对账。
//
// 证据等级 **L0**：订单接口、兑换接口、网络全是本文件里的内存桩；**没有真实支付网关**。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-03-auto-redeem.test.mjs
//
// 覆盖：
//   [1] 付款回来直接兑现一次（不用用户再点「兑现」），并产出「应提示已到账 ¥X」的领域结果
//   [2] 幂等：同一订单号二次调用 → already-done，creditedYuan = 0（不重复扣）
//   [3] 订单已兑（服务端 fulfilled / 本地已有记录）→ already-done
//   [4] 无待兑订单 / 订单还没到待兑现状态 → none
//   [5] 处理中（202）→ 去兑换，不自动重试、不改已兑集合
//   [6] 失败 → 按原有守卫回滚，不重复扣、不自动重试
//   [7] 卡密原文不落：领域结果里只有遮盖形态
//   [8] 回跳对账：解析 → 该查哪个订单；已兑现只回读余额；缺订单号交给人
//   [9] 网关 /api/v1/orders + /api/v1/redeem：状态筛选、202 核对历史、错误不带卡密
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const wallet = await loadTsModule('src/features/wallet/index.ts')
const purchases = await loadTsModule('src/features/purchases/index.ts')
const net = await loadTsModule('src/services/net/port.ts')
const gatewayMod = await loadTsModule('src/infrastructure/providers/consumeCommercialGateway.ts')

const CARD = 'CARD-1234-5678-9012-3456'
const CARD_REDACTED = '****3456'

const makeGateway = (handler) => {
  const requests = []
  const port = {
    async fetchStream() {
      throw new Error('fetchStream 不该被消费服务网关调用')
    },
    async fetchJson(request) {
      requests.push(request)
      return handler(request)
    },
  }
  return {
    requests,
    gateway: gatewayMod.createConsumeCommercialGateway({
      network: port,
      baseUrl: 'https://consume.example.com',
      accessToken: () => 'tok-test',
    }),
  }
}

/** 订单接口给的那一笔「待兑现订单」 */
const pendingOrder = { orderId: 'ord-1001', status: 'paid', amountYuan: 12 }

// ───────────────────────── [1] 自动兑现 ─────────────────────────
test('自动兑现：[1] 付款回来直接兑现一次，产出「已到账 ¥12」的领域结果', () => {
  const plan = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD_REDACTED,
  })
  assert.equal(plan.kind, 'redeem')
  assert.equal(plan.orderId, 'ord-1001')
  assert.equal(plan.amountYuan, 12)
  assert.equal(plan.requestId, 'redeem:ord-1001', '幂等键必须由订单号确定，重试才不会重复入账')
  assert.equal(plan.cardRedacted, CARD_REDACTED)

  const settlement = wallet.settleRedeemAttempt({
    plan,
    outcome: { kind: 'credited', points: 1200 },
    alreadyRedeemedOrderIds: [],
  })
  assert.equal(settlement.kind, 'credited')
  assert.equal(settlement.creditedPoints, 1200)
  assert.equal(settlement.creditedYuan, 12)
  assert.deepEqual(settlement.notice, { kind: 'toast-credited', amountYuan: 12, currency: 'CNY' })
  assert.equal(settlement.autoRetry, false)
  assert.deepEqual([...settlement.alreadyRedeemedOrderIds], ['ord-1001'])
})

// ───────────────────────── [2] 幂等 ─────────────────────────
test('自动兑现：[2] 同一订单号二次调用不重复扣', () => {
  const first = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD_REDACTED,
  })
  const settled = wallet.settleRedeemAttempt({
    plan: first,
    outcome: { kind: 'credited', points: 1200 },
    alreadyRedeemedOrderIds: [],
  })

  const second = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: settled.alreadyRedeemedOrderIds,
    cardRedacted: CARD_REDACTED,
  })
  assert.equal(second.kind, 'already-done')
  assert.equal(second.orderId, 'ord-1001')
  assert.equal(second.creditedYuan, 0, '第二次必须是 0，否则会出现第二条到账提示')

  // 去重集合本身也是幂等的（重复登记不产生第二份）
  const merged = wallet.mergeRedeemedOrderIds(settled.alreadyRedeemedOrderIds, 'ord-1001')
  assert.deepEqual([...merged], ['ord-1001'])
  assert.equal(merged, settled.alreadyRedeemedOrderIds, '已经在集合里就原样返回，不制造新数组')
})

// ───────────────────────── [3] 订单已兑 ─────────────────────────
test('自动兑现：[3] 订单已兑（服务端 fulfilled）→ already-done，不再入账', () => {
  const plan = wallet.planAutoRedeem({
    latestPendingOrder: { orderId: 'ord-2002', status: 'fulfilled', amountYuan: 30 },
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD_REDACTED,
  })
  assert.equal(plan.kind, 'already-done')
  assert.equal(plan.creditedYuan, 0)
  assert.match(plan.reason, /fulfilled/)
})

// ───────────────────────── [4] 无待兑订单 ─────────────────────────
test('自动兑现：[4] 无待兑订单 / 还没到待兑现状态 → none（不是失败）', () => {
  const empty = wallet.planAutoRedeem({
    latestPendingOrder: null,
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD_REDACTED,
  })
  assert.equal(empty.kind, 'none')
  assert.equal(empty.orderId, null)

  for (const status of ['created', 'paying', 'expired']) {
    const plan = wallet.planAutoRedeem({
      latestPendingOrder: { orderId: 'ord-3003', status, amountYuan: 12 },
      alreadyRedeemedOrderIds: [],
      cardRedacted: CARD_REDACTED,
    })
    assert.equal(plan.kind, 'none', status)
  }
})

// ───────────────────────── [5] 处理中 ─────────────────────────
test('自动兑现：[5] 处理中（202）→ 去兑换，不自动重试', () => {
  const plan = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD_REDACTED,
  })
  const settlement = wallet.settleRedeemAttempt({
    plan,
    outcome: { kind: 'processing' },
    alreadyRedeemedOrderIds: [],
  })
  assert.equal(settlement.kind, 'go-manual')
  assert.equal(settlement.reason, 'processing')
  assert.equal(settlement.autoRetry, false)
  assert.equal(settlement.rolledBack, false)
  assert.deepEqual([...settlement.alreadyRedeemedOrderIds], [], '处理中不算已兑，也不给到账提示')
})

// ───────────────────────── [6] 失败回滚 ─────────────────────────
test('自动兑现：[6] 失败按原有守卫回滚，不重复扣、不自动重试', () => {
  const plan = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD_REDACTED,
  })
  const settlement = wallet.settleRedeemAttempt({
    plan,
    outcome: { kind: 'failed', reason: '服务端返回 400' },
    alreadyRedeemedOrderIds: [],
  })
  assert.equal(settlement.kind, 'go-manual')
  assert.equal(settlement.reason, 'failed')
  assert.equal(settlement.rolledBack, true)
  assert.equal(settlement.autoRetry, false)
  assert.deepEqual([...settlement.alreadyRedeemedOrderIds], [])

  // 用户点重试时复用同一个幂等键（同一次兑现，服务端只会记一次）
  const retry = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: settlement.alreadyRedeemedOrderIds,
    cardRedacted: CARD_REDACTED,
  })
  assert.equal(retry.kind, 'redeem')
  assert.equal(retry.requestId, plan.requestId)
})

// ───────────────────────── [7] 卡密原文不落 ─────────────────────────
test('自动兑现：[7] 领域结果里不出现卡密原文', () => {
  const raw = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: [],
    cardRedacted: CARD,
  })
  assert.equal(raw.kind, 'redeem')
  assert.equal(raw.cardRedacted, CARD_REDACTED, '原文进来也要就地遮盖')
  const dumped = JSON.stringify(raw)
  assert.equal(dumped.includes('5678'), false)
  assert.equal(dumped.includes('9012'), false)
  assert.equal(dumped.includes(CARD), false)

  // 没有卡密 → 交给人（去兑换），不自动重试
  const noCard = wallet.planAutoRedeem({
    latestPendingOrder: pendingOrder,
    alreadyRedeemedOrderIds: [],
    cardRedacted: null,
  })
  assert.equal(noCard.kind, 'go-manual')
  assert.equal(noCard.reason, 'card-missing')
  assert.equal(noCard.autoRetry, false)

  // 遮盖函数本身：太短连尾号都不给
  assert.equal(wallet.redactCard(''), null)
  assert.equal(wallet.redactCard(null), null)
  assert.equal(wallet.redactCard('1234'), wallet.CARD_MASK)
  assert.equal(wallet.redactCard('1234 5678 9012 3456'), CARD_REDACTED)
})

// ───────────────────────── [8] 回跳对账 ─────────────────────────
test('回跳对账：[8] 解析回跳 → 该查哪个订单；已兑现只回读余额', () => {
  const url =
    'https://app.example.com/pay/return?order_id=ord-1001&status=paid&total_fee=1200&token=secret-sign-value'
  const parsed = purchases.parsePayReturnUrl(url)
  assert.equal(parsed.orderId, 'ord-1001')
  assert.equal(parsed.statusRaw, 'paid')
  assert.equal(parsed.status, 'paid')
  assert.equal(parsed.amountYuan, 12)
  assert.equal([...parsed.keys].includes('token'), true)
  assert.equal(JSON.stringify(parsed).includes('secret-sign-value'), false, '回跳里的值一律不留（可能带签名/令牌）')

  const plan = purchases.planPayReturnReconcile({ params: parsed, alreadyFulfilledOrderIds: [] })
  assert.equal(plan.kind, 'query-order')
  assert.equal(plan.orderId, 'ord-1001')
  assert.equal(plan.idempotencyKey, 'pay-return:ord-1001')
  assert.deepEqual([...plan.steps], ['queryOrderStatus', 'autoRedeem', 'refreshBalance'])
  assert.equal('amountYuan' in plan, false, '计划里没有金额字段：不可能照回跳的数字入账')

  // 已兑现：只剩回读余额（刷新页面不会二次兑现）
  const settled = purchases.planPayReturnReconcile({ params: parsed, alreadyFulfilledOrderIds: ['ord-1001'] })
  assert.equal(settled.kind, 'already-settled')
  assert.deepEqual([...settled.steps], ['refreshBalance'])
  assert.equal([...settled.steps].includes('autoRedeem'), false)

  // 缺订单号 → 交给人，不猜一个订单
  const missing = purchases.planWebPayReturn({
    url: 'https://app.example.com/pay/return?status=paid',
    alreadyFulfilledOrderIds: [],
  })
  assert.equal(missing.plan.kind, 'manual')
  assert.equal(missing.plan.reason, 'missing-order-id')

  // 裸 query 也能解析（有些渠道回跳只给参数串）
  const bare = purchases.parsePayReturnUrl('orderId=ord-2&trade_status=TRADE_SUCCESS')
  assert.equal(bare.orderId, 'ord-2')
  assert.equal(bare.status, 'paid')
  assert.equal(bare.amountYuan, null)
  // 认不出的状态按 unknown，仍然要去查
  assert.equal(purchases.parsePayReturnUrl('order_id=ord-3').status, 'unknown')
})

// ───────────────────────── [9] 网关 orders / redeem ─────────────────────────
test('网关：[9] 订单接口取最新待兑订单（状态筛选 + 分页）', async () => {
  const { gateway, requests } = makeGateway((request) => ({
    status: 200,
    headers: {},
    data: {
      items: [
        { orderId: 'ord-1001', planId: 'plan-basic', status: 'paid', amountYuan: 12, updatedAtMs: 1_700_000_000 },
      ],
      total: 1,
      page: 1,
      pageSize: 1,
    },
  }))

  const latest = await gateway.fetchLatestPendingOrder()
  assert.equal(latest.ok, true)
  assert.equal(latest.value.orderId, 'ord-1001')
  assert.equal(latest.value.status, 'paid')
  assert.equal(latest.value.amountYuan, 12)

  const url = requests[0].url
  assert.equal(url.includes('status=paid'), true, '数据源必须是「待兑现订单」而不是已兑流水')
  assert.equal(url.includes('page=1'), true)
  assert.equal(url.includes('pageSize=1'), true)
  assert.equal(requests[0].timeoutMs, 60000)

  const empty = makeGateway(() => ({ status: 200, headers: {}, data: { items: [], total: 0, page: 1, pageSize: 1 } }))
  const none = await empty.gateway.fetchLatestPendingOrder()
  assert.equal(none.ok, true)
  assert.equal(none.value, null)
})

test('网关：[9b] 兑换：200 直接入账；202 核对历史再下结论；错误不带卡密', async () => {
  const direct = makeGateway(() => ({ status: 200, headers: {}, data: { points: 1200 } }))
  const one = await direct.gateway.redeem({ cardNo: CARD, requestId: 'redeem:ord-1001' })
  assert.equal(one.ok, true)
  assert.equal(one.value.accepted, true)
  assert.equal(one.value.pending, false)
  assert.equal(one.value.points, 1200)
  assert.equal(one.value.reconciled, false)

  // 202 + 历史里查到了这一笔 → 已到账（不是「处理中」）
  const reconciled = makeGateway((request) => {
    if (request.url.includes('/api/v1/redeem/history')) {
      return { status: 200, headers: {}, data: { items: [{ orderId: 'ord-1001', points: 1200, status: 'credited' }] } }
    }
    return { status: 202, headers: {}, data: { status: 'processing' } }
  })
  const two = await reconciled.gateway.redeem({ cardNo: CARD, requestId: 'redeem:ord-1001', orderId: 'ord-1001' })
  assert.equal(two.ok, true)
  assert.equal(two.value.reconciled, true)
  assert.equal(two.value.historyFound, true)
  assert.equal(two.value.pending, false)
  assert.equal(two.value.points, 1200)
  assert.equal(reconciled.requests.length, 2, '202 必须去核对一次历史')
  assert.equal(reconciled.requests[0].body.includes(CARD), true, '卡密只出现在请求体里')
  assert.equal(reconciled.requests[1].url.includes('requestId=redeem%3Aord-1001'), true)

  // 202 + 历史里还没有 → 处理中（不是失败、也不是到账）
  const still = makeGateway((request) => {
    if (request.url.includes('/api/v1/redeem/history')) {
      return { status: 200, headers: {}, data: { items: [] } }
    }
    return { status: 202, headers: {}, data: { status: 'processing' } }
  })
  const three = await still.gateway.redeem({ cardNo: CARD, requestId: 'redeem:ord-1001' })
  assert.equal(three.value.pending, true)
  assert.equal(three.value.points, null)
  assert.equal(three.value.historyFound, false)

  // 失败：错误里绝不出现卡密
  const broken = makeGateway(() => {
    throw new net.NetworkError('http-status', 'bad', { status: 400, bodyText: `card invalid: ${CARD}` })
  })
  const four = await broken.gateway.redeem({ cardNo: CARD, requestId: 'redeem:ord-1001' })
  assert.equal(four.ok, false)
  assert.equal(four.error.kind, 'bad-response')
  assert.equal(four.error.message.includes(CARD), false)
  assert.equal(four.error.message.includes('3456'), false)
})
