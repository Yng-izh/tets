// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W10-01：`check-log-coverage.mjs` 那三条红的清零证据（母单 #301 / 维度 1、2、9）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w10-01-log-coverage.test.mjs
//
// 覆盖：
//   [1] 真仓 exit 0：R2 关键链路（chat_first_token + durationMs）、R3 meta 贫瘠、R3 基线失效 三项全清
//   [2] 首字耗时是真差值：同一进程里推进两个不同的假时钟间隔（111 / 4242ms），埋点值随之变化
//   [3] 负向对照 A：把 store.ts 里那条 chat_first_token 埋点改坏 → 扫描器必须报「关键链路缺埋点」
//   [4] 负向对照 B：durationMs 写成常量 0 → [2] 的断言必红
//       （扫描器只看 meta 键数，看不出值的真假 —— 值这一层只能靠运行期断言兜，所以这条单独立出来）
//   [5] R3 细节：select-session 的 meta 有 ≥2 个可切片键，且 store.ts 的那条基线登记已经删掉
//
// 为什么 R2 的埋点落在 `store.ts` 而不是编排器：`CRITICAL_PATHS` 的 `files` 是精确文件匹配
// （`src/services/chat/store.ts`），而 W8-05 把首字埋点搬进了 `orchestrators/streamOrchestrator.ts`
// 之后扫描器就看不见它了。修法不是放宽扫描器，而是把**写日志这一步**放回装配处：
// `store.ts` 本来就是全仓唯一 import 采集器的文件（见 `ChatDiagnostics` 的注释），编排器只报
// 「首字到了、花了多少毫秒」。所以 [3] 的反例正好是把那一行改坏 —— 门禁锚的就是这个位置。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { ROOT, installChatEnv } from '../helpers/dom-env.mjs'

const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), 'utf8')

/** `check-log-coverage.mjs` 在**真仓**跑一次（cwd 必须是仓根：脚本按自身位置算 ROOT） */
const runCoverage = (root) =>
  spawnSync(process.execPath, [path.join(root, 'scripts', 'check-log-coverage.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })

// ---------------------------------------------------------------------------
// store 装配：原生桥 + 诊断写入口 + 假库（chat 一族的公共入口）
// ---------------------------------------------------------------------------

const { stub } = installChatEnv()

globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.INTERNAL_BUILD = false
globalThis.__INTERNAL_BUILD__ ??= true
/** 诊断写入口替身的落地位置（`tests/fixtures/chat-stubs/collector.mjs` 往这里 push） */
const log = { records: [], events: [], actions: [] }
globalThis.__log = log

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

const encoder = new TextEncoder()
const chunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`

/** 只有本轮的流式回答算数：自动标题也是流请求，按输出预算区分（同 chat-retry-retryable） */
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

/** 让出微任务 + 真 macrotask，让 tick 触发的 Promise 链继续跑 */
const flush = async (times = 12) => {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => realSetImmediate(resolve))
  }
}

/** 每轮流回答请求的真身：用例自己决定什么时候往流里塞首字 */
const streams = []
let fetchCalls = 0
globalThis.fetch = async (_url, init) => {
  if (!isStreamRequest(init)) {
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  fetchCalls += 1
  let body
  const response = new Response(
    new ReadableStream({
      start(controller) {
        body = controller
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )
  streams.push(body)
  return response
}

// ---------------------------------------------------------------------------
// [1] 真仓门禁
// ---------------------------------------------------------------------------

test('真仓：check-log-coverage.mjs exit 0（R2 关键链路 / R3 meta / R3 基线失效 三项已清）', () => {
  const result = runCoverage(ROOT)
  assert.equal(result.status, 0, `门禁必须 exit 0，实际 ${result.status}\n${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /埋点覆盖面门禁通过/, '通过的输出里应该没有「已知缺口」字样')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /关键链路缺埋点/, 'R2 不许再报缺埋点')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /只有 \d+ 个键/, 'R3 不许再有 meta 贫瘠')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /基线失效/, 'R3 不许再有失效登记')
})

// ---------------------------------------------------------------------------
// [2] 首字耗时必须是真实差值
// ---------------------------------------------------------------------------

/**
 * 断言「这条 chat_first_token 记的是真实首字耗时」：
 * 值必须是数字，且等于点发送 → 首字之间**实际推进**的假时间。
 * [4] 的负向对照就用同一个函数验：常量 0 过不了这一条。
 */
const assertRealDuration = (event, expectedMs) => {
  assert.ok(event, '必须有一条 chat_first_token 埋点（R2 关键链路）')
  const value = event.fields?.durationMs
  assert.equal(typeof value, 'number', `durationMs 必须是数字，实际 ${JSON.stringify(value)}`)
  assert.equal(
    value,
    expectedMs,
    `durationMs 必须是「点发送 → 首字」的真实差值：期望 ${expectedMs}ms，实际 ${value}ms`
  )
}

const START = 1_700_000_000_000

/** 跑一轮真实发送：推进 gapMs 之后才让首字到达，返回本轮的 chat_first_token 埋点 */
const runRound = async ({ target, text, reply, gapMs, clock }) => {
  const eventsBefore = log.events.length
  const callsBefore = fetchCalls
  setDraftText(target, text)
  assert.equal(sendMessage(target), true, `「${text}」应该发得出去`)
  const sessionId = useChatStore.getState().activeId
  assert.ok(sessionId, '应已绑定会话')

  // 等本轮请求真正发出（流已就绪）：还没推进时钟，首字也还没到
  for (let i = 0; i < 200 && fetchCalls === callsBefore; i += 1) {
    await flush(2)
  }
  assert.equal(fetchCalls > callsBefore, true, '本轮回答请求应该已经发出')
  const body = streams.at(-1)

  // 关键一步：先推进假时钟，再让首字到达 —— 两者的差值就是埋点该记的数
  clock.now += gapMs
  body.enqueue(
    encoder.encode(
      chunk({
        id: 'chatcmpl-w1001',
        model: 'deepseek-v4.1-flash',
        choices: [{ index: 0, delta: { role: 'assistant' } }],
      })
    )
  )
  body.enqueue(
    encoder.encode(chunk({ id: 'chatcmpl-w1001', choices: [{ index: 0, delta: { content: reply } }] }))
  )

  const pickFirstToken = () =>
    log.events.slice(eventsBefore).find((event) => event.kind === 'chat_first_token')
  for (let i = 0; i < 200 && !pickFirstToken(); i += 1) {
    await flush(2)
  }
  const firstToken = pickFirstToken()
  assert.ok(firstToken, '首字到达时必须写一条 chat_first_token')

  // 收尾，让 store 回到可再发的状态
  body.enqueue(
    encoder.encode(
      chunk({ id: 'chatcmpl-w1001', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    )
  )
  body.enqueue('data: [DONE]\n\n')
  body.close()
  for (let i = 0; i < 200 && Object.hasOwn(useChatStore.getState().streaming, sessionId); i += 1) {
    await flush(2)
  }
  assert.equal(
    Object.hasOwn(useChatStore.getState().streaming, sessionId),
    false,
    '本轮必须收尾（否则第二条埋点会落进上一轮）'
  )
  return firstToken
}

test('首字耗时：durationMs 随注入的两个假时刻变化（真差值，不是常数）', async (t) => {
  /**
   * 假时钟：只换 `Date.now`（store / 编排器算耗时就靠它），定时器与 Promise 全是真的。
   * 不用 node:test 的 MockTimers：这里要的只是「时刻可挪」，把 setTimeout 一起假掉反而干扰
   * 流式读取与假库的微任务链。
   */
  const clock = { now: START }
  const realNow = Date.now
  Date.now = () => clock.now
  t.after(() => {
    Date.now = realNow
  })
  // 请求预算 / 空闲预算挪到 10 分钟外：本用例只推进到 4.2s，不该被超时打断
  setRequestTimeout(600_000)
  setStreamIdleTimeout(600_000)
  await initChat()
  setApiKey('sk-test-w1001')

  const first = await runRound({ target: null, text: '你好', reply: '你好呀', gapMs: 111, clock })
  assertRealDuration(first, 111)
  assert.match(first.message, /first token in 111ms/, '人类可读文案里也必须是同一个数')

  const second = await runRound({
    target: useChatStore.getState().activeId,
    text: '再来一句',
    reply: '收到',
    gapMs: 4242,
    clock,
  })
  assertRealDuration(second, 4242)
  assert.notEqual(
    first.fields.durationMs,
    second.fields.durationMs,
    '换一个假时钟间隔，埋点值必须跟着变（常量 0 / 固定值过不了这一条）'
  )

  // 两次都带够 meta（R2 还要求「带够 meta 的埋点」）：能切片定位
  for (const event of [first, second]) {
    assert.equal(event.fields.stage, 'chat.stream', 'stage 要能定位到链路')
    assert.equal(event.fields.flow, 'chat')
    assert.equal(event.fields.status, 'ok')
    assert.equal(event.fields.attempt, 1)
    assert.equal(typeof event.fields.chunks, 'number', '分段数要能切片「首字之后的吐字」')
  }
})

// ---------------------------------------------------------------------------
// [3] 负向对照 A：埋点改坏 → 扫描器必须红
// ---------------------------------------------------------------------------

/**
 * 目录树拷贝：**不用 `fs.cpSync`** —— 在这个 Node/Windows 组合上它对 `src/` 这份树会直接把进程
 * abort 掉（exit 0xC0000409，没有任何 JS 栈可看，已实测复现）。逐目录 copyFile 稳且够快（541 个文件）。
 */
const copyTree = (from, to) => {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      copyTree(source, target)
    } else if (entry.isFile()) {
      fs.copyFileSync(source, target)
    }
  }
}

/** 把真仓的 src + 扫描器 + 基线拷进临时目录：改坏一份、跑一次，看门禁认不认 */
const cloneSkeleton = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10-01-logcov-'))
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  copyTree(path.join(ROOT, 'src'), path.join(dir, 'src'))
  for (const name of ['check-log-coverage.mjs', 'log-coverage-baseline.json']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(dir, 'scripts', name))
  }
  return dir
}

const patchFile = (full, from, to) => {
  const source = fs.readFileSync(full, 'utf8')
  assert.ok(source.includes(from), `反例要改的那段代码不在了：${from}`)
  fs.writeFileSync(full, source.replace(from, to))
}

test('负向对照 A：把 store.ts 的 chat_first_token 埋点改坏，扫描器必须报「关键链路缺埋点」', (t) => {
  const dir = cloneSkeleton()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const storeFile = path.join(dir, 'src', 'services', 'chat', 'store.ts')

  // 还原面：拷过去的那份原样跑，必须和真仓一样 exit 0（否则反例说明不了任何问题）
  const clean = runCoverage(dir)
  assert.equal(clean.status, 0, `拷贝出来的干净副本必须也 exit 0\n${clean.stdout}${clean.stderr}`)

  // 注入违规：kind 从字面量里消失 → 这条链路就没有埋点了
  patchFile(storeFile, "'chat_first_token'", "'chat_first_token_broken'")
  const broken = runCoverage(dir)
  assert.equal(broken.status, 1, `埋点被改坏后门禁必须 exit 1\n${broken.stdout}${broken.stderr}`)
  assert.match(
    `${broken.stdout}${broken.stderr}`,
    /关键链路缺埋点：发送 → 首字耗时/,
    '要报的正是 R2 这条链路'
  )
})

test('负向对照 A2：把埋点从 store.ts 挪回编排器（W8-05 那次回归），门禁同样必须红', (t) => {
  const dir = cloneSkeleton()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  // 精确文件匹配：换到 `slices/` 下写同一条埋点，扫描器照样看不见 —— 这就是当初三条红之一的成因
  const storeFile = path.join(dir, 'src', 'services', 'chat', 'store.ts')
  const sliceFile = path.join(dir, 'src', 'services', 'chat', 'slices', 'sessionsSlice.ts')
  patchFile(storeFile, "'chat_first_token'", "'chat_first_token_moved'")
  const slice = fs.readFileSync(sliceFile, 'utf8')
  fs.writeFileSync(
    sliceFile,
    `${slice}\nexport const __moved = (recordEvent) =>\n  recordEvent('chat_first_token', 'first token', { durationMs: 1, stage: 'chat.stream' })\n`
  )
  const broken = runCoverage(dir)
  assert.equal(broken.status, 1, `埋点搬出 store.ts 后门禁必须 exit 1\n${broken.stdout}${broken.stderr}`)
  assert.match(`${broken.stdout}${broken.stderr}`, /关键链路缺埋点：发送 → 首字耗时/)
})

// ---------------------------------------------------------------------------
// [4] 负向对照 B：durationMs 写成常量 0 → [2] 的断言必红
// ---------------------------------------------------------------------------

test('负向对照 B：durationMs 写成常量 0，[2] 的断言必红（扫描器看不出值的真假）', (t) => {
  // 常量 0 的埋点：形状完全合法（meta 键数够、kind 对），扫描器照样放行 —— 所以值这一层要单独兜
  const constantZero = {
    kind: 'chat_first_token',
    message: 'first token in 0ms',
    fields: { durationMs: 0, stage: 'chat.stream' },
  }
  assert.throws(
    () => assertRealDuration(constantZero, 111),
    /真实差值/,
    '常量 0 必须被断言拦住'
  )

  // 同一份代码里把 durationMs 改成字面量 0，扫描器**仍然** exit 0 —— 这条就是要说清「门禁不等于等价物」
  const dir = cloneSkeleton()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  patchFile(
    path.join(dir, 'src', 'services', 'chat', 'store.ts'),
    'durationMs: report.durationMs,',
    'durationMs: 0,'
  )
  const blind = runCoverage(dir)
  assert.equal(
    blind.status,
    0,
    '扫描器只看 meta 键数，看不出 durationMs 是常量 0（这正是运行期断言必须存在的原因）'
  )

  // 真仓源码里不许出现这种写法：埋点值必须是算术差值，不是字面量
  const storeSource = read('src/services/chat/store.ts')
  assert.doesNotMatch(storeSource, /durationMs:\s*\d+/, 'store.ts 里的 durationMs 不许是字面量')
  assert.match(
    storeSource,
    /durationMs: report\.durationMs/,
    'store.ts 的 durationMs 必须来自编排器报上来的真实差值'
  )
  assert.match(
    read('src/services/chat/orchestrators/streamOrchestrator.ts'),
    /durationMs: Date\.now\(\) - startedAt/,
    '编排器必须在首字到达那一刻用 Date.now() - startedAt 现算'
  )
})

// ---------------------------------------------------------------------------
// [5] R3：select-session 的 meta 与基线登记
// ---------------------------------------------------------------------------

test('R3：select-session 的 meta ≥2 个可切片键，且 store.ts 的那条基线登记已删', () => {
  const sliceSource = read('src/services/chat/slices/sessionsSlice.ts')
  const start = sliceSource.indexOf("recordAction('nav', 'select-session'")
  assert.ok(start >= 0, 'select-session 埋点必须还在')
  const block = sliceSource.slice(start, sliceSource.indexOf('})', start) + 2)
  const keys = [...block.matchAll(/^\s{8}([A-Za-z_$][\w$]*):/gm)].map((match) => match[1])
  assert.ok(keys.length >= 2, `meta 至少 2 个键，实际 ${keys.length}：${keys.join(', ')}`)
  assert.ok(keys.includes('cacheHit'), 'cacheHit：目标详情在不在内存（切会话"卡一下"只有这一位能分开）')
  assert.ok(keys.includes('stage'), 'stage：这条动作落在会话域')

  const baseline = JSON.parse(read('scripts/log-coverage-baseline.json'))
  assert.ok(
    !baseline.metaDebt.includes('src/services/chat/store.ts::nav::select-session#1'),
    '登记簿只能减：代码已修好，这条登记必须删掉（留着会被判「基线失效」）'
  )
  // 减的只是这一条：别的存量登记不许被顺手清空（清空了就说明有人整份重写基线）
  assert.equal(baseline.metaDebt.length, 5, `metaDebt 现在应是 5 条，实际 ${baseline.metaDebt.length}`)
})
