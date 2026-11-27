// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W10-03 · L2 流式检查点在 `store.ts` 组合根完成最后一跳（09 §5.4 / 11 §7.3 / A19 / B02）。
//
// 被测：**真** `src/services/chat/store.ts` 的装配路径（不是单独 `createStreamOrchestrator`）。
// W9-02 已经把端口做出来了，但生产组合根从来没把它接上 —— 所以那时的证据只证明「端口能用」，
// 不证明「生产在落盘」。这一包补的就是这一跳：装配点在 store.ts、开关只有一个
// （`configureStreamCheckpoint(deps | null)`）、恢复入口也在 store.ts。
//
// 覆盖（每条都配了负向对照，WP-BRIEF 第 9 条）：
//   [1] chunk 到达按 1s / 4KiB 落盘（注入假时钟 + 假 store 观测）：不到 1s 一个字节都不写；
//       跨过 1s 立刻写一条；再来一块 4 KiB 写第二条；`at` 来自注入时钟而不是 `Date.now()`。
//   [2] 正常结束（同事务提交）清空检查点；用户中断保留检查点，消息是 `stopped`。
//   [3] `recoverInterruptedCheckpoints()`：恢复出来的消息是 `stopped`，字数**等于盘上那条**
//       （故意让盘上比内存多一段：按内存报数就会红），诊断里带 `checkpoint.savedChars`，
//       清完后第二次调用返回空（不重复声称）。
//   [4] 负向对照 A：`configureStreamCheckpoint(null)`（整条链路不接）→ 一个字节都不落盘，
//       也不出现任何「已保存 N 字」的诊断；此时恢复方法如实返回空。
//   [5] 负向对照 B：落盘一律抛错 → 整轮按 `error` 收尾（不静默继续吐字，不显示成完成）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installChatEnv, inlineModule } from '../helpers/dom-env.mjs'

// 假库：IndexedDB 在裸 Node 里不存在。store.ts 的 `./db.js` 只被换成这一份（其余说明符照旧）。
// 与 `chatFakeDb` 同一套导出，多了「会话按 id 存进 Map + 每次 saveSession 记一笔快照」——
// 恢复要写回主记录，断言要看主记录里到底是什么。
const recordingDb = inlineModule(`
globalThis.__db = { sessions: new Map(), saves: [] }
const summaryOf = (session) => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  ...(session.pinnedAt === undefined ? {} : { pinnedAt: session.pinnedAt }),
})
export const loadSessionSummaries = async () => [...globalThis.__db.sessions.values()].map(summaryOf)
export const loadSession = async (id) => globalThis.__db.sessions.get(id)
export const saveSession = async (session) => {
  globalThis.__db.saves.push(structuredClone(session))
  globalThis.__db.sessions.set(session.id, structuredClone(session))
}
export const saveFiles = async () => {}
export const loadFile = async () => undefined
export const deleteSession = async () => {}
export const pinSession = async () => {}
export const renameSession = async () => {}
export const clearStaging = async () => {}
export const addStagingSession = async () => {}
export const saveStagingFiles = async () => {}
export const updateStagingFileTypes = async () => {}
export const commitStaging = async () => []
export const reportStorageError = () => () => {}
export const loadAppAsset = async () => undefined
export const saveAppAsset = async () => {}
export const deleteAppAsset = async () => {}
`)
installChatEnv({ db: recordingDb })

globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.INTERNAL_BUILD = false
globalThis.__INTERNAL_BUILD__ ??= true
globalThis.__log = { records: [], events: [], actions: [] }

// store.ts 的检查点默认依赖是 Web Storage；本文件整体换成注入的假 store，这里只需要
// 「被 import 时不炸」（同样给了 key/length：生产默认的枚举实现真的会用到它们）。
const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => {
    storage.set(key, String(value))
  },
  removeItem: (key) => {
    storage.delete(key)
  },
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size
  },
}
globalThis.requestAnimationFrame = (cb) => setImmediate(cb)
globalThis.cancelAnimationFrame = (id) => clearImmediate(id)
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.window = { addEventListener() {}, removeEventListener() {} }

const { setApiKey } = await import('../../src/services/api/apiConfig.ts')
const { setDraftText } = await import('../../src/services/chat/drafts.ts')
const chat = await import('../../src/services/chat/store.ts')

setApiKey('sk-w10-03-test')

const encoder = new TextEncoder()

// ───────────────────────────── 确定性替身 ─────────────────────────────

/** 注入的校验和（与生产同一算法族，测试侧可复算） */
const sha256 = async (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const T0 = 1_761_000_000_000

/** 假时钟：只有测试推进才走 —— 被测的 `store.ts` 不许自己取时间（`at` 必须来自这里） */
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
 * 内存 outbox 存储（`Map` 天然满足「原子替换」）+ 逐次写的历史。
 * `failOnWrite` 是「落盘即抛错」的负向对照。
 */
const memoryOutbox = ({ failOnWrite = false } = {}) => {
  const files = new Map()
  const writes = []
  const state = { failOnWrite }
  return {
    files,
    writes,
    state,
    store: {
      read: async (key) => (files.has(key) ? files.get(key) : undefined),
      write: async (key, text) => {
        if (state.failOnWrite) {
          throw new Error('disk full')
        }
        writes.push({ key, text })
        files.set(key, text)
      },
    },
  }
}

const outboxKeyOf = (messageId) => `stream-outbox/${messageId}.jsonl`
const INTENT_PREFIX = 'stream-outbox-intent/'

/** journal 文件文本 → 条目数组（第 1 行是文件头） */
const entriesIn = (text) => {
  if (text === undefined) {
    return null
  }
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(1)
    .map((line) => JSON.parse(line))
}

const entriesOf = (memory, messageId) => entriesIn(memory.files.get(outboxKeyOf(messageId)))

/** 与 `outboxJournal.ts` 的 v1 序列化逐字一致（字段顺序是格式的一部分，别换成通用序列化器） */
const bodyText = (entry) =>
  JSON.stringify({ seq: entry.seq, messageId: entry.messageId, text: entry.text, at: entry.at })

/**
 * 往盘上再补一条检查点（模拟「写完之后进程才被杀」）：用来构造「盘上比内存里多一段」——
 * 恢复只许报盘上的字数，按内存报数就会红。
 */
const appendOnDisk = async (memory, messageId, text, at) => {
  const entries = entriesOf(memory, messageId) ?? []
  const seq = (entries.at(-1)?.seq ?? 0) + 1
  const body = { seq, messageId, text, at }
  const line = JSON.stringify({ ...body, checksum: await sha256(bodyText(body)) })
  const header = JSON.stringify({ kind: 'stream-outbox', schemaVersion: 1, messageId })
  const next = [header, ...entries.map((entry) => JSON.stringify(entry)), line].join('\n') + '\n'
  await memory.store.write(outboxKeyOf(messageId), next)
  return { seq, text }
}

/** 注入的检查点装配（真 store.ts 的 `configureStreamCheckpoint` 是唯一开关） */
const useCheckpoint = (memory, clock) => {
  chat.configureStreamCheckpoint({
    clock,
    store: memory.store,
    checksum: sha256,
    // 生产默认是扫 Web Storage；这里换的是内存 store，所以清单也得跟着从它来
    listPendingMessageIds: async () =>
      [...memory.files.keys()]
        .filter((key) => key.startsWith('stream-outbox/') && key.endsWith('.jsonl'))
        .map((key) => key.slice('stream-outbox/'.length, key.length - '.jsonl'.length))
        .sort(),
  })
}

// ───────────────────────────── 假 fetch：脚本化 SSE ─────────────────────────────

const sseData = (payload) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)

/** `{data}` 推一块，`{wait}` 等一个 promise（用例用它把「时钟走 1 秒」插在两次 chunk 之间） */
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

// ───────────────────────────── store 侧小工具 ─────────────────────────────

const state = () => chat.useChatStore.getState()

const deferred = () => {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const replyOf = (sessionId) => {
  const session = state().sessionCache[sessionId]
  return session.messages.filter((message) => message.role === 'assistant').at(-1)
}

const textOf = (reply) =>
  reply.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')

const awaitIdle = async (sessionId) => {
  for (let i = 0; i < 4000 && Object.hasOwn(state().streaming, sessionId); i += 1) {
    await delay(2)
  }
  assert.equal(Object.hasOwn(state().streaming, sessionId), false, '本轮必须收尾')
  await delay(5)
}

/** 等到屏幕上真的出现这段正文（「已经显示出来了」的锚点，比等固定毫秒稳） */
const awaitReplyText = async (sessionId, expected) => {
  for (let i = 0; i < 4000; i += 1) {
    const reply = replyOf(sessionId)
    if (reply && textOf(reply).includes(expected)) {
      return
    }
    await delay(2)
  }
  assert.fail(`等不到正文「${expected}」（当前：${textOf(replyOf(sessionId) ?? { blocks: [] })}）`)
}

/** 开一轮（`sessionId = null` = 新会话）；返回本轮会话 id */
const startRound = async (answer, steps) => {
  pendingScript = [steps]
  setDraftText(null, answer)
  assert.equal(chat.sendMessage(null), true, '发送应当成功')
  return state().activeId
}

const delta = (content) => ({
  data: { id: 'chatcmpl-w1003', choices: [{ index: 0, delta: { content } }] },
})

const finish = () => [
  { data: { id: 'chatcmpl-w1003', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } },
  { data: '[DONE]' },
]

const bootSession = async () => {
  await chat.initChat()
  globalThis.__db.sessions.clear()
  globalThis.__db.saves.length = 0
  globalThis.__log.records.length = 0
}

/** 回到「没有当前会话」的空态：下一轮 `sendMessage(null)` 会建一个新会话 */
const newSession = () => {
  chat.newChat()
}

// ───────────────── [1] 1s / 4KiB：按阈值落盘，时间来自注入时钟 ─────────────────

test('[1] 真 store 装配：chunk 按 1s / 4KiB 落盘（不到 1s 一个字节都不写，at 来自注入时钟）', async () => {
  await bootSession()
  const memory = memoryOutbox()
  const clock = fakeClock()
  useCheckpoint(memory, clock)

  newSession()
  const byTime = deferred()
  const byBytes = deferred()
  const big = '正'.repeat(1400) // UTF-8 4200 字节，一次跨过 4 KiB
  assert.ok(encoder.encode(big).length >= 4096, '这一块必须真的够 4 KiB')

  const sessionId = await startRound('说点长的', [
    { data: { id: 'chatcmpl-w1003', choices: [{ index: 0, delta: { role: 'assistant' } }] } },
    delta('第一段'),
    { wait: byTime.promise },
    delta('第二段'),
    { wait: byBytes.promise },
    delta(big),
    ...finish(),
  ])
  await awaitReplyText(sessionId, '第一段')

  // 负向对照：不到 1s、也不到 4 KiB —— 盘上必须什么都没有（「每个 chunk 都写」会在这里红）
  assert.equal(memory.writes.length, 0, '不到阈值不许落盘：先把累计量攒起来')
  assert.equal(memory.files.has(outboxKeyOf(replyOf(sessionId).id)), false)

  // ① 时间条件：假时钟跨过 1s（不真等一秒），下一小块到达即落盘
  const t1 = clock.now() + 1000
  clock.advance(1000)
  byTime.resolve()
  await awaitReplyText(sessionId, '第二段')

  // ② 字节条件：时间几乎没走，一次灌进 4 KiB 也要立刻落盘
  clock.advance(10)
  byBytes.resolve()
  await awaitIdle(sessionId)

  const messageId = replyOf(sessionId).id
  const journalWrites = memory.writes.filter((item) => item.key === outboxKeyOf(messageId))
  const snapshots = journalWrites.map((item) => entriesIn(item.text))
  assert.equal(
    snapshots.length,
    3,
    `这一次落盘：1s 一条、4KiB 一条、收尾清空一条（实际 ${snapshots.length} 条）`
  )
  // 1s 那条只可能是时间触发的：此刻累计才 6 个字节，字节条件根本不可能成立
  assert.equal(snapshots[0].length, 1, '第一条检查点')
  assert.equal(snapshots[0][0].text, '第一段第二段', '检查点存的是截至此刻的累计全文，不是增量')
  assert.equal(snapshots[0][0].seq, 1)
  assert.equal(
    snapshots[0][0].at,
    t1,
    '落盘时间必须来自注入的时钟（用 Date.now() 的实现会在这里红）'
  )
  // 4KiB 那条：累计到两块全长
  assert.equal(snapshots[1].length, 2, '4 KiB 那一块按字节条件再落一条')
  assert.equal(snapshots[1][1].text, `第一段第二段${big}`)

  // 正常结束：主记录到手，检查点被清空（保留文件头 = 空条目数组）
  assert.deepEqual(snapshots.at(-1), [], '正常结束后检查点必须清空')
  assert.equal(replyOf(sessionId).status, 'done')
  assert.equal(
    globalThis.__db.saves.some((session) => session.id === sessionId),
    true,
    '主记录确实落盘了'
  )
})

// ───────────────── [2] 正常结束清空 / 中断保留 ─────────────────

test('[2] 正常结束清空检查点；用户中断保留检查点且消息是 stopped', async () => {
  await bootSession()
  const memory = memoryOutbox()
  const clock = fakeClock()
  useCheckpoint(memory, clock)

  // ① 正常结束
  {
    newSession()
    const sessionId = await startRound('正常的', [delta('完整的回答'), ...finish()])
    await awaitIdle(sessionId)
    const reply = replyOf(sessionId)
    assert.equal(reply.status, 'done')
    assert.deepEqual(entriesOf(memory, reply.id), [], '正常结束必须把检查点清空')
    assert.equal(
      memory.files.get(`${INTENT_PREFIX}${reply.id}.json`),
      '',
      '提交走完了：写前意图必须被清掉（留着会让下次启动拒绝恢复）'
    )
  }

  // ② 用户中断：收尾时落最后一笔，检查点**保留**
  {
    newSession()
    const gate = deferred()
    const sessionId = await startRound('写一半我停', [
      delta('已经显示出来'),
      { wait: gate.promise },
      delta('不该出现'),
      ...finish(),
    ])
    await awaitReplyText(sessionId, '已经显示出来')
    chat.stopReply(sessionId)
    gate.resolve()
    await awaitIdle(sessionId)

    const reply = replyOf(sessionId)
    assert.equal(reply.status, 'stopped', '用户停止必须是 stopped，不是 done')
    const entries = entriesOf(memory, reply.id)
    assert.equal(entries.length, 1, '停止时要把已显示的正文字段落一次盘')
    assert.equal(entries[0].text, '已经显示出来')
    assert.equal(entries[0].text.includes('不该出现'), false, '没到手的正文不许进检查点')
    assert.equal(memory.files.has(outboxKeyOf(reply.id)), true, '中断后检查点必须留在盘上')
  }
})

// ───────────────── [3] 启动恢复：stopped + 字数只认盘上那条 ─────────────────

test('[3] recoverInterruptedCheckpoints：恢复成 stopped，字数等于盘上那条（不是内存里的）', async () => {
  await bootSession()
  const memory = memoryOutbox()
  const clock = fakeClock()
  useCheckpoint(memory, clock)

  newSession()
  const gate = deferred()
  const sessionId = await startRound('崩之前', [
    delta('盘上只有这一段'),
    { wait: gate.promise },
    delta('这一段只在内存里'),
    ...finish(),
  ])
  await awaitReplyText(sessionId, '盘上只有这一段')
  chat.stopReply(sessionId)
  gate.resolve()
  await awaitIdle(sessionId)

  const messageId = replyOf(sessionId).id
  const onDiskBefore = entriesOf(memory, messageId).at(-1)
  assert.equal(onDiskBefore.text, '盘上只有这一段')

  // 模拟「这条之后又落过一条检查点、然后进程被杀」：盘上比内存里多一段。
  // 恢复只许报盘上的字数 —— 用内存正文报数的实现会在这里红。
  const diskText = '盘上只有这一段，还有盘上后来落过的这一段'
  const appended = await appendOnDisk(memory, messageId, diskText, clock.now())

  const recovered = await chat.recoverInterruptedCheckpoints()
  const item = recovered.find((entry) => entry.messageId === messageId)
  assert.ok(item, `恢复结果里必须有这条消息（实际：${JSON.stringify(recovered)}）`)
  assert.equal(item.sessionId, sessionId)
  assert.equal(item.replyStatus, 'stopped', 'A19：恢复出来的一律是中断态，不许是 done')
  assert.equal(item.savedChars, diskText.length, '字数只认盘上那条')
  assert.equal(item.savedSeq, appended.seq)
  assert.notEqual(item.savedChars, '盘上只有这一段，这一段只在内存里'.length, '按内存报数就是多报')

  // 主记录被写回：中断态 + 盘上那段正文
  const stored = globalThis.__db.sessions.get(sessionId)
  const storedReply = stored.messages.find((message) => message.id === messageId)
  assert.equal(storedReply.status, 'stopped', '主记录里必须是中断态')
  assert.equal(textOf(storedReply), diskText, '主记录里的正文必须是盘上那条')

  // 诊断里标出「已保存到第 N 字」
  const record = globalThis.__log.records.find((entry) => entry.message === 'stream checkpoint recovered')
  assert.ok(record, '恢复必须留下诊断记录')
  assert.equal(record.fields['checkpoint.savedChars'], diskText.length)
  assert.equal(record.fields['checkpoint.replyStatus'], 'stopped')

  // 清完之后再调一次：不重复声称，也不返回同一条
  assert.deepEqual(entriesOf(memory, messageId), [], '恢复成功后检查点必须清空')
  assert.deepEqual(await chat.recoverInterruptedCheckpoints(), [], '恢复过的不许再报一次')
})

// ───────────────── [4] 负向对照 A：整条链路不接 ─────────────────

test('[4] 负向对照：checkpoint 端口整个不接 → 不落盘、也不声称已保存', async () => {
  await bootSession()
  const memory = memoryOutbox()
  chat.configureStreamCheckpoint(null)

  newSession()
  const sessionId = await startRound('不接检查点', [delta('照常回答'), ...finish()])
  await awaitIdle(sessionId)

  const reply = replyOf(sessionId)
  assert.equal(reply.status, 'done', '不接检查点不影响这一轮正常完成')
  assert.equal(memory.writes.length, 0, '不接检查点就一个字节都不许落盘')
  assert.equal(
    globalThis.__log.records.some((entry) => entry.message.startsWith('stream checkpoint')),
    false,
    '不落盘就不许出现任何「已保存 N 字」的诊断'
  )
  // 恢复方法也如实说「没有」：装配处没接，盘上不可能有本进程的检查点
  assert.deepEqual(
    await chat.recoverInterruptedCheckpoints(),
    [],
    '没接检查点时恢复必须返回空，不许编一条「已保存」出来'
  )
})

// ───────────────── [5] 负向对照 B：落盘即抛错 → 整轮 error ─────────────────

test('[5] 负向对照：落盘一律抛错 → 整轮按 error 收尾，不静默继续吐字', async () => {
  await bootSession()
  const memory = memoryOutbox()
  memory.state.failOnWrite = true
  useCheckpoint(memory, fakeClock())

  newSession()
  const big = '崩'.repeat(1400) // 一次跨过 4 KiB，第一个 chunk 就会尝试落盘
  const sessionId = await startRound('落盘会炸', [delta(big), delta('不该被接收'), ...finish()])
  await awaitIdle(sessionId)

  const reply = replyOf(sessionId)
  assert.equal(reply.status, 'error', '落盘失败必须让整轮失败（显示成完成就是伪造）')
  assert.notEqual(reply.status, 'done')
  assert.equal(
    textOf(reply).includes('不该被接收'),
    false,
    '落盘失败之后不许继续把后面的字收进来（那就是静默继续）'
  )
  assert.equal(
    globalThis.__log.records.some((entry) => entry.message === 'chat stream failed'),
    true,
    '失败必须留下诊断记录'
  )
  // 绿的一侧：同一场景换成正常 store，必须正常完成（证明上面那条红不是别的原因）
  const healthy = memoryOutbox()
  useCheckpoint(healthy, fakeClock())
  newSession()
  const healthySession = await startRound('落盘正常', [delta(big), delta('后面的字'), ...finish()])
  await awaitIdle(healthySession)
  assert.equal(replyOf(healthySession).status, 'done', '正常 store 下同一轮必须完成')
})
