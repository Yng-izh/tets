// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W9-02 · L2 流式检查点接进生产链路（09 §5.4 / 11 §7.3 / 需求 A19 / B02）。
//
// 被测：把 W8-13 的两个模块（判定 `streamCheckpoint.ts` + 落盘 `outboxJournal.ts`）组装成
// 编排器可用端口的新文件 `src/services/chat/protection/streamCheckpointWiring.ts`，
// 以及 `streamOrchestrator.ts` 流式接收路径里的三处接线（chunk / 正常结束 / 中断与错误）。
//
// 两层证据，缺一不可：
//   ① 端口层（W1–W4）：假时钟、假存储，逐条钉住 1s 节流、4KiB 先到者胜、三条收尾路径、
//      恢复只报「已保存的字」；
//   ② 编排器层（W5–W7）：**真** `createStreamOrchestrator` + 真切片 + 假 fetch，证明这条链路
//      真的在生产路径上跑，而不是只在测试里跑。
//
// 负向对照（WP-BRIEF 第 9 条）：每条新断言都配了「注入违规必须红」的另一侧 ——
//   W1 不到 1s 必须**没有**这一行 journal（「每 chunk 都写」会红）；
//   W2 只按时间判的退化实现给相反答案；
//   W3 不 flush 就收尾会丢掉最后一段（断言 flush 前后字节不同）、提交时主记录失败必须保住检查点；
//   W4 「用内存正文报字数」的退化实现会多报，真实现只报盘上那条；
//   W5 落盘即抛错的 store 必须让整轮按 error 收尾（换成正常 store 必须 done）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { createStore } from 'zustand/vanilla'

import { ROOT, installChatEnv, loadTsModule, setupDom } from '../helpers/dom-env.mjs'

const encoder = new TextEncoder()

// 浏览器 / 打包期全局的最小替身（编排器一 import 就会读它们）
setupDom()
Object.assign(globalThis, {
  __API_ORIGIN__: 'https://api.test.invalid',
  INTERNAL_BUILD: false,
  __INTERNAL_BUILD__: true,
  __log: { records: [], events: [], actions: [] },
})
installChatEnv()

const wiringModule = await loadTsModule('src/services/chat/protection/streamCheckpointWiring.ts')
const checkpointModule = await loadTsModule('src/services/chat/protection/streamCheckpoint.ts')
const limits = await loadTsModule('src/services/limits.ts')
const orchestratorModule = await loadTsModule(
  'src/services/chat/orchestrators/streamOrchestrator.ts'
)
const runtimeModule = await loadTsModule('src/services/chat/slices/runtime.ts')
const messagesModule = await loadTsModule('src/services/chat/slices/messagesSlice.ts')
const draftModule = await loadTsModule('src/services/chat/slices/draftSlice.ts')
const settingsModule = await loadTsModule('src/services/chat/slices/settingsSlice.ts')
const draftsModule = await loadTsModule('src/services/chat/drafts.ts')
const apiConfig = await loadTsModule('src/services/api/apiConfig.ts')

apiConfig.setApiKey('sk-w9-02-test')

// ───────────────────────────── 端口层：确定性替身 ─────────────────────────────

/** 注入的校验和（与生产同一算法，测试侧可复算） */
const sha256 = async (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const T0 = 1_761_000_000_000

/** 假时钟：只有测试推进才走，被测文件自己不许取时间 */
const fakeClock = (start = T0) => {
  let now = start
  return {
    now: () => now,
    advance: (ms) => {
      now += ms
    },
  }
}

/**
 * 内存 outbox 存储（`Map` 天然满足「原子替换」）+ 记录每次写。
 * `failOnWrite` 用来做「落盘即抛错」的负向对照。
 */
const memoryOutbox = ({ failOnWrite = false } = {}) => {
  const files = new Map()
  const writes = []
  return {
    files,
    writes,
    store: {
      read: async (key) => (files.has(key) ? files.get(key) : undefined),
      write: async (key, text) => {
        if (failOnWrite) {
          throw new Error('disk full')
        }
        writes.push({ key, text })
        files.set(key, text)
      },
    },
    /** 真事务语义：失败回滚本次事务内的写入（主记录失败时检查点必须原样保留） */
    transaction: async (run) => {
      const backup = new Map(files)
      try {
        return await run()
      } catch (error) {
        files.clear()
        for (const [key, text] of backup) {
          files.set(key, text)
        }
        throw error
      }
    },
  }
}

const outboxKeyOf = (messageId) => `stream-outbox/${messageId}.jsonl`

/** journal 文件 → 条目数组（第 1 行是文件头） */
const entriesOf = (memory, messageId) => {
  const text = memory.files.get(outboxKeyOf(messageId))
  if (text === undefined) {
    return null
  }
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(1)
    .map((line) => JSON.parse(line))
}

const buildWiring = ({ memory, clock, listPendingMessageIds }) =>
  wiringModule.createStreamCheckpointWiring({
    clock,
    store: memory.store,
    checksum: sha256,
    transaction: memory.transaction,
    ...(listPendingMessageIds ? { listPendingMessageIds } : {}),
  })

// ───────────────────────── W1 1 秒节流（注入假时钟） ─────────────────────────

test('W1 1s 节流：累计不到 1000ms 一个字节都不落盘，到了 1000ms 立刻落一条', async () => {
  const memory = memoryOutbox()
  const clock = fakeClock()
  const sink = buildWiring({ memory, clock }).ports.open({ messageId: 'm-1' })

  // 400ms / +300ms / +350ms：单看每一跳都不到 1s，累计 1050ms 才到
  assert.equal((await sink.onChunk({ text: '你', bytes: 3 })).wrote, false)
  clock.advance(400)
  assert.equal((await sink.onChunk({ text: '你好', bytes: 3 })).wrote, false)
  clock.advance(300)
  assert.equal((await sink.onChunk({ text: '你好呀', bytes: 3 })).wrote, false)

  // 负向对照：到这一刻为止磁盘上必须**什么都没有**（「每个 chunk 都写」的实现会在这里红）
  assert.equal(
    memory.files.has(outboxKeyOf('m-1')),
    false,
    '不到 1s 不许落盘：先把累计量攒起来，而不是每个 chunk 都写一遍'
  )

  clock.advance(350)
  const decision = await sink.onChunk({ text: '你好呀，世界', bytes: 9 })
  assert.deepEqual(
    { wrote: decision.wrote, reason: decision.reason, seq: decision.seq },
    { wrote: true, reason: 'ms', seq: 1 },
    '累计跨过 1000ms 就必须落盘，且原因是 ms'
  )
  const entries = entriesOf(memory, 'm-1')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].text, '你好呀，世界', '检查点存的是截至此刻的累计全文，不是增量')
  assert.equal(entries[0].at, T0 + 1050, '落盘时间来自注入时钟')

  // 落盘之后累计量归零：再走 600ms 不该写第二条（否则「1s 一次」会退化成「每次都写」）
  clock.advance(600)
  assert.equal((await sink.onChunk({ text: '你好呀，世界！', bytes: 3 })).wrote, false)
  assert.equal(entriesOf(memory, 'm-1').length, 1)
})

// ───────────────────────── W2 4KiB 阈值：先到者胜 ─────────────────────────

test('W2 4KiB：字节先到就按字节落盘（不等 1s）；时间先到就按时间落盘', async () => {
  const memory = memoryOutbox()
  const clock = fakeClock()
  const sink = buildWiring({ memory, clock }).ports.open({ messageId: 'm-2' })

  // 一次性灌进 1400 个汉字（UTF-8 4200 字节 ≥ 4096），时间几乎没走
  const big = '正'.repeat(1400)
  const bytes = encoder.encode(big).length
  assert.ok(bytes >= limits.STREAM_CHECKPOINT_BYTES, '这一块必须真的够 4 KiB')
  clock.advance(10)
  const byBytes = await sink.onChunk({ text: big, bytes })
  assert.deepEqual(
    { wrote: byBytes.wrote, reason: byBytes.reason },
    { wrote: true, reason: 'bytes' },
    '字节条件单独成立时立刻落盘，不等 1 秒'
  )
  assert.equal(entriesOf(memory, 'm-2')[0].text, big)

  // 负向对照：只按时间判的退化实现，同一 tick 会给出相反答案
  const timeOnly = (counters, tick, thresholds) => {
    const pendingMs = counters.pendingMs + tick.elapsedMs
    if (pendingMs >= thresholds.ms) {
      return { write: true, reason: 'ms', counters: { pendingMs: 0, pendingBytes: 0 } }
    }
    return {
      write: false,
      reason: 'none',
      counters: { pendingMs, pendingBytes: counters.pendingBytes + tick.bytes },
    }
  }
  const degraded = timeOnly(
    checkpointModule.noCheckpointProgress(),
    { bytes, elapsedMs: 10 },
    checkpointModule.DEFAULT_CHECKPOINT_THRESHOLDS
  )
  assert.equal(degraded.write, false, '退化实现（只看时间）在同一次大块上不落盘 —— 这就是反例')

  // 时间先到：慢速小包靠 1s 兜底
  clock.advance(1200)
  const byMs = await sink.onChunk({ text: `${big}慢`, bytes: 3 })
  assert.deepEqual({ wrote: byMs.wrote, reason: byMs.reason }, { wrote: true, reason: 'ms' })
  assert.equal(entriesOf(memory, 'm-2').length, 2)
})

// ───────────────────────── W3 三条收尾路径都必须 flush ─────────────────────────

test('W3 三路径：正常结束 → 补落最后一笔并同事务清检查点；中断/错误 → 补落但保留', async () => {
  // ① 正常结束（commit）：收尾时还有 200 字节没落盘，必须补一笔再清
  {
    const memory = memoryOutbox()
    const clock = fakeClock()
    const sink = buildWiring({ memory, clock }).ports.open({ messageId: 'm-done' })
    await sink.onChunk({ text: '半句', bytes: 200 })
    assert.equal(memory.files.has(outboxKeyOf('m-done')), false, '还没到阈值，此时盘上没有东西')

    const order = []
    const outcome = await sink.commit({
      text: '半句加一个尾巴',
      writeMainRecord: async () => {
        order.push('main-record')
      },
    })
    assert.deepEqual(outcome, { forced: true, seq: 1, removed: 1 }, '收尾必须补落一笔，并把检查点清掉')
    assert.deepEqual(entriesOf(memory, 'm-done'), [], '主记录已经接走正文：检查点清空（保留文件头）')
    assert.deepEqual(order, ['main-record'], '主记录必须在清理之前写（顺序反了就是丢唯一副本）')

    // 负向对照：不补这一笔，内存里那 200 字节从来就没上过盘
    const noFlush = memoryOutbox()
    const sinkNoFlush = buildWiring({ memory: noFlush, clock: fakeClock() }).ports.open({
      messageId: 'm-done',
    })
    await sinkNoFlush.onChunk({ text: '半句', bytes: 200 })
    assert.equal(
      entriesOf(noFlush, 'm-done'),
      null,
      '只走 chunk、不收尾的实现在崩溃后连一条检查点都没有 —— 这正是 flush 要防的'
    )
  }

  // ② 用户中断（suspend）：补落最后一笔，检查点**保留**
  {
    const memory = memoryOutbox()
    const clock = fakeClock()
    const sink = buildWiring({ memory, clock }).ports.open({ messageId: 'm-stop' })
    await sink.onChunk({ text: '已经显', bytes: 300 })
    const outcome = await sink.suspend({ text: '已经显示出来的半句' })
    assert.equal(outcome.forced, true, '中断时还有未落盘字节，必须补一笔')
    assert.equal(outcome.notice.status, 'interrupted')
    assert.equal(outcome.notice.savedChars, Array.from('已经显示出来的半句').length)
    assert.equal(outcome.savedSeq, 1)
    const entries = entriesOf(memory, 'm-stop')
    assert.equal(entries.length, 1, '中断不清检查点（清了就再也说不出「有 N 字已保存」）')
    assert.equal(entries[0].text, '已经显示出来的半句')
    // 没有未落盘字节时再 suspend 一次：不再写第二条（省一次无收益的 IO）
    assert.equal((await sink.suspend({ text: '已经显示出来的半句' })).forced, false)
    assert.equal(entriesOf(memory, 'm-stop').length, 1)
  }

  // ③ 网络错误（同样是 suspend）：语义与用户中断一致，不许因为「是错误」就少报或改报成完成
  {
    const memory = memoryOutbox()
    const clock = fakeClock()
    const sink = buildWiring({ memory, clock }).ports.open({ messageId: 'm-error' })
    await sink.onChunk({ text: '断网前', bytes: 400 })
    const outcome = await sink.suspend({ text: '断网前收到的字' })
    assert.equal(outcome.forced, true)
    assert.deepEqual(outcome.notice, {
      status: 'interrupted',
      interrupted: true,
      savedChars: 7,
      detail: '中断，有 7 字已保存',
    })
    assert.equal(entriesOf(memory, 'm-error').length, 1)
  }

  // ④ 负向对照：提交时主记录写失败 → 整轮报错，检查点必须原样留着（不许被清掉）
  {
    const memory = memoryOutbox()
    const clock = fakeClock()
    const sink = buildWiring({ memory, clock }).ports.open({ messageId: 'm-rollback' })
    await sink.onChunk({ text: '要写进去的正文', bytes: 900 })
    await assert.rejects(
      sink.commit({
        text: '要写进去的正文',
        writeMainRecord: async () => {
          throw new Error('主记录写不进去')
        },
      }),
      /主记录写不进去/
    )
    assert.equal(
      entriesOf(memory, 'm-rollback').length,
      1,
      '主记录失败时检查点是唯一副本，绝不能被一起清掉'
    )
  }
})

// ───────────────────────── W4 中断恢复只报「已保存的字」 ─────────────────────────

test('W4 恢复：只报磁盘上真有的字数，标中断态，绝不出现完成态', async () => {
  const memory = memoryOutbox()
  const clock = fakeClock()
  const wiring = buildWiring({ memory, clock, listPendingMessageIds: async () => ['m-r', 'm-empty'] })
  const sink = wiring.ports.open({ messageId: 'm-r' })

  // 一段超过 4 KiB 的正文先落盘（seq 1），之后又收到一段但进程被杀 —— 没有 suspend、没有 commit
  const saved = '已保存到第一段'.repeat(200) // 1400 字
  await sink.onChunk({ text: saved, bytes: encoder.encode(saved).length })
  const inMemoryOnly = `${saved}这一段只活在内存里`
  await sink.onChunk({ text: inMemoryOnly, bytes: 10 })
  assert.equal(entriesOf(memory, 'm-r').length, 1, '只有第一段落过盘')

  const recovered = await wiring.recovery.read()
  assert.equal(recovered.length, 1, '被正常结束清空过的 journal 不该出现在恢复结果里')
  const item = recovered[0]
  assert.equal(item.messageId, 'm-r')
  assert.equal(item.status, 'interrupted')
  assert.equal(item.interrupted, true)
  assert.equal(item.replyStatus, wiringModule.RECOVERED_REPLY_STATUS)
  assert.equal(item.replyStatus, 'stopped', '恢复出来的消息只能标中断态，不许标完成')
  assert.equal(item.savedChars, Array.from(saved).length, 'N 必须来自实际落盘的正文')
  assert.equal(item.text, saved)
  assert.equal(item.detail, `中断，有 ${Array.from(saved).length} 字已保存`)

  // 负向对照：拿内存正文报字数的退化实现会多报（A19 的违约形态就是这个数字对不上）
  assert.equal(
    Array.from(inMemoryOnly).length > item.savedChars,
    true,
    '内存里确实比盘上多一段：报内存字数就是伪造'
  )
  assert.equal(Object.hasOwn(item, 'completed'), false, '恢复结果不允许有完成态字段')
  assert.notEqual(item.status, 'done')

  // 已提交（truncate 过）的消息：恢复时必须什么也不声明
  const doneSink = wiring.ports.open({ messageId: 'm-clear' })
  await doneSink.onChunk({ text: '完整回复', bytes: 5000 })
  await doneSink.commit({ text: '完整回复', writeMainRecord: async () => {} })
  const afterCommit = await buildWiring({
    memory,
    clock,
    listPendingMessageIds: async () => ['m-clear'],
  }).recovery.read()
  assert.deepEqual(afterCommit, [], '已提交的消息不许再被恢复成「中断」')

  // 损坏的检查点：抛错，不返回「尽力而为的部分条目」
  const corrupt = memoryOutbox()
  const corruptSink = buildWiring({ memory: corrupt, clock: fakeClock() }).ports.open({
    messageId: 'm-bad',
  })
  await corruptSink.onChunk({ text: 'x'.repeat(5000), bytes: 5000 })
  corrupt.files.set(
    outboxKeyOf('m-bad'),
    // 只改正文一个字（不能碰文件头：头被改坏会被判成「不是本文件」，那是另一种失败）
    corrupt.files.get(outboxKeyOf('m-bad')).replace('"text":"x', '"text":"y')
  )
  await assert.rejects(
    buildWiring({ memory: corrupt, clock: fakeClock(), listPendingMessageIds: async () => ['m-bad'] })
      .recovery.read(),
    /checksum-mismatch/,
    '坏行必须让恢复失败，不能静默少恢复一段'
  )

  // 没有注入「未提交清单」时也是失败关闭（读不到 ≠ 没有）
  await assert.rejects(
    buildWiring({ memory, clock }).recovery.read(),
    /listPendingMessageIds/,
    '读不到清单就是读不到，不是「没有未提交检查点」'
  )
})

// ───────────────────────────── 编排器层：真流式链路 ─────────────────────────────

const noopWait = {
  arm: () => {},
  preparing: () => {},
  connecting: () => {},
  awaitingFirstToken: () => {},
  thinking: () => {},
  retrying: () => {},
  clear: () => {},
}

const sseData = (payload) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)

/** 脚本化 SSE：`{data}` 推一块，`{wait}` 等一个 promise，`{error}` 让流报错 */
const scriptedReply = (steps) =>
  new Response(
    new ReadableStream({
      async pull(controller) {
        const step = steps.shift()
        if (!step) {
          controller.close()
          return
        }
        if (step.wait) {
          await step.wait
        }
        if (step.error) {
          controller.error(step.error)
          return
        }
        if (step.data) {
          controller.enqueue(sseData(step.data))
        }
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

/** 待发货的脚本：每次问答请求取一个 */
let pendingScript = []

globalThis.fetch = async (_url, init) => {
  let body = {}
  try {
    body = JSON.parse(init?.body ?? '{}')
  } catch {
    body = {}
  }
  // 自动标题（很小的 max_tokens）不参与本文件的断言
  if (typeof body.max_tokens === 'number' && body.max_tokens <= 64) {
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const script = pendingScript.shift()
  if (!script) {
    return new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } })
  }
  return scriptedReply(script)
}

const idleState = () => ({
  ready: true,
  initError: null,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
  importSkipped: [],
  importSummary: null,
  waitHints: {},
})

/** 真编排器 + 真切片；只有存储 / 诊断 / 网络是替身 */
const setupOrchestrator = ({ checkpointPorts } = {}) => {
  const state = createStore(idleState)
  const saves = []
  const records = []
  const repository = {
    loadSessionSummaries: async () => [],
    loadSession: async () => undefined,
    saveSession: async (session) => {
      saves.push(structuredClone(session))
    },
    saveFiles: async () => {},
    loadFile: async () => undefined,
    deleteSession: async () => {},
    pinSession: async () => {},
    renameSession: async () => {},
  }
  const runtime = runtimeModule.createChatRuntime({
    get: state.getState,
    set: state.setState,
    subscribe: state.subscribe,
    repository: () => repository,
    reportStorageError: () => () => {},
  })
  const orchestrator = orchestratorModule.createStreamOrchestrator({
    get: state.getState,
    set: state.setState,
    runtime,
    messages: messagesModule.createMessagesSlice({ runtime }),
    drafts: draftModule.createDraftSlice({ runtime }),
    settings: settingsModule.settingsSlice,
    wait: noopWait,
    repository: () => repository,
    diagnostics: {
      record: (kind, level, message, fields = {}) => {
        records.push({ kind, level, message, fields })
      },
      recordEvent: (kind, message, fields = {}) => {
        records.push({ kind, level: 'event', message, fields })
      },
      recordAction: () => {},
      captureStateSnapshot: async () => '',
      errorMeta: () => ({}),
    },
    retry: { limit: 0, baseDelayMs: 1 },
    // W10-01：首字耗时埋点的**写入口**搬到了装配处（`store.ts` 是全仓唯一 import 采集器的文件），
    // 编排器只往这个端口报「首字到了、花了多少毫秒」。这里按生产口径落到 `records` ——
    // 本文件的 `awaitRecord(env, 'first token')` 拿它当「首字已到」的同步点。
    firstToken: (report) => {
      records.push({
        kind: 'chat_first_token',
        level: 'event',
        message: `first token in ${report.durationMs}ms`,
        fields: {},
      })
    },
    ...(checkpointPorts ? { checkpoint: checkpointPorts } : {}),
  })
  return { state, orchestrator, saves, records, runtime }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const awaitIdle = async (env, sessionId) => {
  for (let i = 0; i < 2000 && Object.hasOwn(env.state.getState().streaming, sessionId); i += 1) {
    await delay(2)
  }
  assert.equal(
    Object.hasOwn(env.state.getState().streaming, sessionId),
    false,
    '本轮必须收尾'
  )
  await delay(5)
}

const awaitRecord = async (env, prefix) => {
  const hit = () => env.records.some((item) => item.message.startsWith(prefix))
  for (let i = 0; i < 2000 && !hit(); i += 1) {
    await delay(2)
  }
  assert.equal(hit(), true, `等不到诊断「${prefix}」（收到的诊断：${env.records.map((r) => r.message).join(' | ')}）`)
}

const replyOf = (env, sessionId) => {
  const session = env.state.getState().sessionCache[sessionId]
  return session.messages.filter((message) => message.role === 'assistant').at(-1)
}

/**
 * 发一轮并返回会话 id。
 * `content` 是这次的正文（拆成两块推），`tail` 决定流怎么结束：'done' | 'stop' | 'error'。
 */
const runRound = async (env, { answer, first, second, tail, gate }) => {
  const steps = [
    { data: { id: 'chatcmpl-w902', choices: [{ index: 0, delta: { role: 'assistant' } }] } },
    { data: { id: 'chatcmpl-w902', choices: [{ index: 0, delta: { content: first } }] } },
  ]
  if (second !== undefined) {
    if (gate) {
      steps.push({ wait: gate.promise })
    }
    steps.push({ data: { id: 'chatcmpl-w902', choices: [{ index: 0, delta: { content: second } }] } })
  }
  if (tail === 'error') {
    steps.push({ error: new Error('connection reset') })
  } else if (tail === 'done') {
    steps.push({ data: { id: 'chatcmpl-w902', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } })
    steps.push({ data: '[DONE]' })
  } else if (tail === 'stop') {
    // 用户中断：后面这一块永远不会被消费（流已经被 abort）
    steps.push({ wait: new Promise(() => {}) })
  }
  pendingScript = [steps]
  draftsModule.setDraftText(null, answer)
  assert.equal(env.orchestrator.sendMessage(null), true, '发送应当成功')
  const sessionId = env.state.getState().activeId
  // 有内容块到手再动手（首字事件就是「正文已经在屏幕上」的锚点）
  await awaitRecord(env, 'first token')
  return sessionId
}

// ───────────────────── W5 编排器层：chunk 落盘 + 正常结束清检查点 ─────────────────────

test('W5 编排器：流式途中按阈值落盘，正常结束后检查点被同事务清掉', async () => {
  const memory = memoryOutbox()
  const clock = { now: () => T0 }
  const ports = buildWiring({ memory, clock }).ports
  const env = setupOrchestrator({ checkpointPorts: ports })

  const big = '编'.repeat(1500) // UTF-8 4500 字节，一次跨过 4 KiB
  const sessionId = await runRound(env, { answer: '说点长的', first: big, second: '尾巴', tail: 'done' })
  await awaitIdle(env, sessionId)

  const reply = replyOf(env, sessionId)
  assert.equal(reply.status, 'done')
  assert.equal(reply.blocks.filter((block) => block.type === 'text').map((b) => b.text).join(''), `${big}尾巴`)

  const messageId = reply.id
  // 途中落过盘：第一块 4500 字节超过了 4 KiB 阈值
  assert.equal(
    memory.writes.some((item) => item.key === outboxKeyOf(messageId)),
    true,
    '流式途中必须有检查点写盘（接线没接上时这里会红）'
  )
  // 正常结束：主记录到手，检查点清空
  assert.deepEqual(entriesOf(memory, messageId), [], '正常结束后检查点必须清空（保留文件头）')
  assert.equal(
    env.saves.some((session) => session.id === sessionId && session.messages.some((m) => m.id === messageId)),
    true,
    '主记录确实落盘了'
  )
})

// ───────────────────── W6 编排器层：中断 / 错误两条路径保留检查点 ─────────────────────

test('W6 编排器：用户停止与网络错误都 flush 已收正文，检查点保留且消息不是完成态', async () => {
  // ① 用户停止
  {
    const memory = memoryOutbox()
    const clock = { now: () => T0 }
    const ports = buildWiring({ memory, clock }).ports
    const env = setupOrchestrator({ checkpointPorts: ports })
    const gate = { promise: null, resolve: null }
    gate.promise = new Promise((resolve) => {
      gate.resolve = resolve
    })
    const sessionId = await runRound(env, {
      answer: '写一半我停',
      first: '已经显示出来',
      second: '不该出现',
      tail: 'stop',
      gate,
    })
    env.orchestrator.stopReply(sessionId)
    gate.resolve()
    await awaitIdle(env, sessionId)

    const reply = replyOf(env, sessionId)
    assert.equal(reply.status, 'stopped', '用户停止必须是 stopped，不是 done')
    const entries = entriesOf(memory, reply.id)
    assert.equal(entries.length, 1, '停止时要把已显示的正文字段落一次盘')
    assert.equal(entries[0].text, '已经显示出来')
    assert.equal(
      entries[0].text.includes('不该出现'),
      false,
      '没到手的正文不许出现在检查点里（伪造内容比丢内容更糟）'
    )
    // 收了尾但没清：下次启动还能说出「有 N 字已保存」
    assert.equal(memory.files.has(outboxKeyOf(reply.id)), true)
  }

  // ② 网络错误
  {
    const memory = memoryOutbox()
    const clock = { now: () => T0 }
    const ports = buildWiring({ memory, clock }).ports
    const env = setupOrchestrator({ checkpointPorts: ports })
    const sessionId = await runRound(env, {
      answer: '断网',
      first: '断网前收到的',
      tail: 'error',
    })
    await awaitIdle(env, sessionId)

    const reply = replyOf(env, sessionId)
    assert.equal(reply.status, 'error')
    const entries = entriesOf(memory, reply.id)
    assert.equal(entries.length, 1, '网络错误也要 flush 已收正文')
    assert.equal(entries[0].text, '断网前收到的')
    assert.equal(memory.files.has(outboxKeyOf(reply.id)), true)
  }
})

// ───────────────────── W7 负向对照：落盘即抛错 → 整轮失败关闭 ─────────────────────

test('W7 负向对照：落盘即抛错的 store 让整个流式流程按 error 收尾，不静默继续', async () => {
  // 红：写必失败
  const broken = memoryOutbox({ failOnWrite: true })
  const brokenPorts = buildWiring({ memory: broken, clock: { now: () => T0 } }).ports
  const brokenEnv = setupOrchestrator({ checkpointPorts: brokenPorts })
  const big = '崩'.repeat(1500)
  const brokenSession = await runRound(brokenEnv, {
    answer: '落盘会炸',
    first: big,
    second: '不该被接收',
    tail: 'done',
  })
  await awaitIdle(brokenEnv, brokenSession)

  const brokenReply = replyOf(brokenEnv, brokenSession)
  assert.equal(brokenReply.status, 'error', '落盘失败必须让整轮失败（显示成完成就是伪造）')
  assert.notEqual(brokenReply.status, 'done')
  assert.equal(
    brokenReply.blocks.filter((block) => block.type === 'text').map((b) => b.text).join('').includes('不该被接收'),
    false,
    '落盘失败之后不许继续把后面的字收进来（那就是静默继续）'
  )
  assert.equal(
    brokenEnv.records.some((item) => item.message === 'chat stream failed'),
    true,
    '失败必须留下诊断记录'
  )
  assert.equal(
    brokenEnv.records.some((item) => item.kind === 'chat_done'),
    false,
    '失败的一轮不许记 chat_done'
  )
  assert.equal(
    brokenEnv.records.some(
      (item) => item.message === 'stream checkpoint flush failed' && item.fields['checkpoint.unsaved'] === true
    ),
    true,
    '收尾 flush 也失败时要如实写「未保存」，不能装作保存成功'
  )

  // 绿：同一轮换成正常 store，必须正常完成（证明上面那条红不是因为别的原因）
  const healthy = memoryOutbox()
  const healthyPorts = buildWiring({ memory: healthy, clock: { now: () => T0 } }).ports
  const healthyEnv = setupOrchestrator({ checkpointPorts: healthyPorts })
  const healthySession = await runRound(healthyEnv, {
    answer: '落盘正常',
    first: big,
    second: '后面的字',
    tail: 'done',
  })
  await awaitIdle(healthyEnv, healthySession)
  assert.equal(replyOf(healthyEnv, healthySession).status, 'done')
})

// ───────────────────── W8 结构守卫：纯逻辑边界没被破坏 ─────────────────────

test('W8 纯逻辑：判定文件仍不读时钟/不定时，接线文件也不自己取时间', () => {
  /** 去掉注释再扫（注释里解释「为什么不用 Date」不算违规） */
  const stripComments = (source) =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  const sourceOf = (file) => stripComments(readFileSync(path.join(ROOT, file), 'utf8'))

  // 判定层（W8-13 建的，本包不许给它加宿主能力）
  for (const forbidden of [/\bDate\b/, /\bperformance\b/, /\bsetTimeout\b/, /\bsetInterval\b/, /\bglobalThis\b/]) {
    assert.equal(
      forbidden.test(sourceOf('src/services/chat/protection/streamCheckpoint.ts')),
      false,
      `streamCheckpoint.ts 不许出现 ${forbidden}`
    )
  }

  // 接线层：时间只能来自注入的 clock，不许自己取
  const wiringSource = sourceOf('src/services/chat/protection/streamCheckpointWiring.ts')
  for (const forbidden of [
    /\bDate\b/,
    /\bperformance\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\bglobalThis\b/,
    /\blocalStorage\b/,
    /\bindexedDB\b/,
    /\bMath\.random\b/,
  ]) {
    assert.equal(forbidden.test(wiringSource), false, `streamCheckpointWiring.ts 出现了宿主能力：${forbidden}`)
  }
  // 组装而不是自建：真正落盘/校验/事务都从外面注入
  assert.match(wiringSource, /createOutboxJournal\(/, '必须复用 W8-13 的 journal 实现')
  assert.match(wiringSource, /decideCheckpoint\(/, '必须复用 W8-13 的判定')
  assert.doesNotMatch(wiringSource, /new\s+Map\(|crypto\.subtle/, '不许自己造存储 / 哈希实现')
})
