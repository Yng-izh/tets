// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// Issue #41 首字等待的分级提示：纯函数 + 文案表 + 挂载点契约，不需要 DOM / 构建 / 真网络。
//
//   node tests/unit/chat-wait-notice.test.mjs
//
// 覆盖（对应任务书第 1 条）：
//   [1] 5s 之前不打扰用户
//   [2] 5s / 30s / 60s 三档逐级升级，边界精确
//   [3] 60s 档带「停止 / 重试」入口标记
//   [4] 三档文案在 zh / en 都存在且真的翻译了，中文措辞按任务书
//   [5] 定时器清单与分档一一对应（store 挂载用）
//   [6] 挂载点契约：store 有 waitHint 状态、AssistantMessage 渲染提示并给出停止/重试按钮
//   [7] 行为：控制器（假 ports）按 waitDeadlines 挂时、到点才发布、clear 后清掉定时器且不再发布（取代原先对 store.ts 源码文本的 streamNotice / clearTimeout 正则）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installTsResolve } from '../helpers/dom-env.mjs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

// P2-8：streamNotice.ts 现在是 `export * from './pure/streamNotice.js'` 的再导出壳，
// 裸 node 要靠 .js→.ts 解析 hook 才找得到（P2-4 的 session-repair 同样处理）。只加解析 hook，断言未动。
installTsResolve()

const { STREAM_NOTICE_TIERS, STREAM_NOTICE_DELAYS, streamNoticeTier } =
  await import('../../src/services/chat/streamNotice.ts')
const { createWaitHintController } = await import('../../src/services/chat/waitHintController.ts')
const { waitDeadlines } = await import('../../src/services/chat/waitStage.ts')
const { zh } = await import('../../src/i18n/zh.ts')
const { en } = await import('../../src/i18n/en.ts')

test('首字等待提示：5s 之前不打扰', () => {
  assert.equal(streamNoticeTier(0), null, '刚发出请求不提示')
  assert.equal(streamNoticeTier(4_999), null, '4.9s 仍不提示')
})

test('首字等待提示：5s / 30s / 60s 逐级升级', () => {
  assert.equal(streamNoticeTier(5_000).key, 'replyWaitingFirstToken', '5s 提示正在等待响应')
  assert.equal(streamNoticeTier(29_999).key, 'replyWaitingFirstToken', '30s 之前保持第一档')
  assert.equal(streamNoticeTier(30_000).key, 'replyWaitingSlow', '30s 提示服务响应较慢')
  assert.equal(streamNoticeTier(59_999).key, 'replyWaitingSlow', '60s 之前保持第二档')
  assert.equal(streamNoticeTier(60_000).key, 'replyWaitingStalled', '60s 提示等待过久')
  assert.equal(streamNoticeTier(95_000).key, 'replyWaitingStalled', '更久仍是最高档')
})

test('首字等待提示：只有 60s 档给停止/重试入口', () => {
  const tiers = [5_000, 30_000, 60_000].map((elapsed) => streamNoticeTier(elapsed))
  assert.deepEqual(
    tiers.map((tier) => tier.actions),
    [false, false, true],
    '前两档只提示，60s 档才给可点的出口'
  )
})

test('首字等待提示：文案中英齐备并按任务书措辞', () => {
  for (const tier of STREAM_NOTICE_TIERS) {
    assert.equal(typeof zh[tier.key], 'string', `${tier.key} 有中文文案`)
    assert.equal(typeof en[tier.key], 'string', `${tier.key} 有英文文案`)
    assert.notEqual(zh[tier.key], en[tier.key], `${tier.key} 真的翻译了，不是同一串`)
  }
  assert.equal(zh.replyWaitingFirstToken, '正在等待响应')
  assert.equal(zh.replyWaitingSlow, '服务响应较慢，仍在等待')
  assert.match(zh.replyWaitingStalled, /停止/, '60s 档文案要提到停止')
  assert.match(zh.replyWaitingStalled, /重试|重新生成/, '60s 档文案要提到重试')
  assert.doesNotMatch(zh.replyWaitingStalled, /[\d.]+ ?s/i, '文案里不要写死秒数')
})

test('首字等待提示：定时器清单与分档一一对应', () => {
  assert.deepEqual(STREAM_NOTICE_DELAYS, [5_000, 30_000, 60_000], '三档三个定时器')
  assert.deepEqual(
    STREAM_NOTICE_TIERS.map((tier) => tier.afterMs),
    STREAM_NOTICE_DELAYS,
    '分档阈值与定时器不能对不上'
  )
})

test('挂载点契约：store 写提示、消息组件渲染并给出口', () => {
  const store = read('../../src/services/chat/store.ts')
  assert.match(store, /waitHint/i, 'store 要有首字等待提示状态')
  // 「按分档规则写入」与「收尾清定时器」原先靠对 store.ts 源码文本的正则（一句注释就能过、控制器去掉 clearTimer 仍绿），
  // 已由下面 [7] 的行为断言承接。

  const component = read('../../src/components/messages/AssistantMessage.tsx')
  assert.match(component, /waitHint/i, '等待占位要显示分级提示文案')
  assert.match(component, /stopReply/, '最高档要能停止')
  assert.match(component, /regenerateReply/, '最高档要能重新生成')
})

// ───────────── [7] 行为：控制器 + 假 ports（不读源码文本）─────────────
const START = 1_700_000_000_000

const makeFake = (startNow = START) => {
  const clock = { now: startNow }
  const timers = []
  const published = []
  const ports = {
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false }
      timers.push(handle)
      return handle
    },
    clearTimer: (handle) => {
      handle.cleared = true
    },
    publish: (sessionId, hint) => published.push({ sessionId, hint }),
  }
  return { clock, timers, published, ports }
}

test('[7a] arm：按 waitDeadlines 离 startedAt 的剩余时间挂三档定时器；已过去的时间不重算', () => {
  const fake = makeFake()
  const controller = createWaitHintController(fake.ports)
  controller.arm('s1', START)
  assert.deepEqual(fake.timers.map((t) => t.ms), waitDeadlines(START).map((d) => d - START))
  assert.deepEqual(fake.timers.map((t) => t.ms), STREAM_NOTICE_DELAYS)
  assert.ok(fake.timers.every((t) => !t.cleared))

  // 点发送后 2s 才 arm（比如先补传附件）：定时器按剩余时间挂，而不是重新数 5s/30s/60s
  const late = makeFake(START + 2_000)
  createWaitHintController(late.ports).arm('s1', START)
  assert.deepEqual(late.timers.map((t) => t.ms), [3_000, 28_000, 58_000])
})

test('[7b] 定时器到点才发布提示；未到点（不足 5s）发布 undefined', () => {
  const fake = makeFake()
  const controller = createWaitHintController(fake.ports)
  controller.arm('s1', START)
  fake.published.length = 0
  fake.clock.now = START + 4_000
  fake.timers[0].fn()
  assert.deepEqual(fake.published.map((p) => p.hint), [undefined], '4s 时不显示')
  fake.clock.now = START + 5_000
  fake.timers[0].fn()
  const hint = fake.published.at(-1).hint
  assert.ok(hint, '5s 到点要有提示')
  fake.clock.now = START + 60_000
  fake.timers[2].fn()
  assert.notDeepEqual(fake.published.at(-1).hint, hint, '60s 档与 5s 档提示不同')
  assert.equal(fake.published.at(-1).sessionId, 's1')
})

test('[7c] clear：清掉所有没到点的定时器、撤下提示，之后迟到的定时器回调不再 publish', () => {
  const fake = makeFake()
  const controller = createWaitHintController(fake.ports)
  controller.arm('s1', START)
  const handles = [...fake.timers]
  fake.published.length = 0
  controller.clear('s1')
  assert.ok(handles.every((t) => t.cleared), '三个定时器都经 clearTimer 清掉')
  assert.deepEqual(fake.published, [{ sessionId: 's1', hint: undefined }], 'clear 只撤下提示一次')
  // 即使某个已排队的回调漏网触发，也不得复活提示
  fake.clock.now = START + 60_000
  for (const t of handles) t.fn()
  assert.equal(fake.published.length, 1, 'clear 之后不再 publish')
  // setStage 在未 armed 时是 no-op
  controller.setStage('s1', 'connecting')
  assert.equal(fake.published.length, 1)
})

test('[7d] 重新 arm 先清掉上一轮的定时器；各会话互不影响', () => {
  const fake = makeFake()
  const controller = createWaitHintController(fake.ports)
  controller.arm('s1', START)
  controller.arm('s2', START)
  const firstRound = fake.timers.slice(0, 3)
  const other = fake.timers.slice(3, 6)
  controller.arm('s1', START + 1_000)
  assert.ok(firstRound.every((t) => t.cleared), '重 arm 清掉旧定时器')
  assert.ok(other.every((t) => !t.cleared), '别的会话的定时器不受影响')
  controller.clear('s1')
  assert.ok(other.every((t) => !t.cleared))
})
