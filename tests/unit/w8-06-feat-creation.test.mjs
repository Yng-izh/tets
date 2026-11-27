// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-06 · F01/F02/F03 标准业务模块门面（03 §2.1 目录建议 / 05 §4 模块契约）
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-06-feat-creation.test.mjs
//
// 被测对象是三个新模块的**公开入口**（index.ts），端口全部是假实现：
//   [1] sessions：list / open / rename / delete / fork / group
//   [2] sessions 负向：不存在的会话 open 返回明确错误（不是空对象）；存储吐回 {} 同样报错；
//       空标题 rename 被拒；重复 delete 被拒
//   [3] messages：append / edit / selectVersion / applyEvent / settle / branchOf
//   [4] messages 负向：append 到已删除会话被拒 —— 同一份会话直接喂纯 appendBranch 仍然成功，
//       证明拒绝来自存活校验而不是「纯函数恰好不动」
//   [5] chat：send / regenerate / continue / stop 用脚本化假 transport 跑完整编排
//   [6] chat 负向：并发第二轮被拒且存储未被触碰；上游失败必须落成 error（不伪成功）；
//       目标消息不可重新生成时拒绝
//   [7] 模块边界：三个模块的源码不直接 import idb / capacitor / db.ts / store.ts，
//       且不含 Date / 随机 / 定时器（负向对照：同一个扫描器能抓到植入的违规行）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()
// internalBuildFlag 读的是不带下划线的那个名字（与 tests/unit/chat-stream-interrupt.test.mjs 同口径）
globalThis.INTERNAL_BUILD = false

const sessions = await loadTsModule('src/features/sessions/index.ts')
const messages = await loadTsModule('src/features/messages/index.ts')
const chat = await loadTsModule('src/features/chat/index.ts')
const pureMessages = await loadTsModule('src/services/chat/pureMessages.ts')

// ───────────────────────── 假端口 ─────────────────────────

/** 可控时钟：now() 读当前值，不前进；要断言「时间推进」就显式 advance()。 */
const makeClock = (start = 1_700_000_000_000) => {
  let value = start
  return {
    now: () => value,
    advance: (ms = 1) => {
      value += ms
      return value
    },
  }
}

const makeIds = (prefix = 'n') => {
  let count = 0
  return {
    next: () => {
      count += 1
      return `${prefix}-${count}`
    },
  }
}

/**
 * 内存仓储：一份实现同时满足 F01 的 SessionStorePort、F02 的 SessionExistencePort、
 * F03 的 ChatSessionStore（三者都是它的结构子集 —— 这正是端口按需收窄的好处）。
 *
 * fault 用来做负向对照：'read' 读抛错、'write' 写抛错、'hollow' 把存在的会话读成 `{}`。
 */
const makeStore = ({ seed = [], fault } = {}) => {
  const map = new Map(seed.map((session) => [session.id, structuredClone(session)]))
  let saves = 0
  const summaryOf = (session) => ({
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.pinnedAt === undefined ? {} : { pinnedAt: session.pinnedAt }),
  })
  return {
    saves: () => saves,
    raw: () => [...map.values()],
    has: (id) => map.has(id),
    store: {
      async loadSessionSummaries() {
        if (fault === 'read') {
          throw new Error('read-failed')
        }
        return [...map.values()].map(summaryOf)
      },
      async loadSession(id) {
        if (fault === 'read') {
          throw new Error('read-failed')
        }
        if (fault === 'hollow' && map.has(id)) {
          return {}
        }
        const found = map.get(id)
        return found ? structuredClone(found) : undefined
      },
      async saveSession(session) {
        if (fault === 'write') {
          throw new Error('write-failed')
        }
        saves += 1
        map.set(session.id, structuredClone(session))
      },
      async renameSession(id, title) {
        const found = map.get(id)
        if (found) {
          found.title = title
        }
      },
      async deleteSession(id) {
        map.delete(id)
      },
      async exists(id) {
        return map.has(id)
      },
    },
  }
}

const makeSession = (id, { title = '会话', createdAt = 1_000, updatedAt = 2_000, pinnedAt, messages = [], rootMessageId } = {}) => ({
  id,
  title,
  createdAt,
  updatedAt,
  messages,
  ...(rootMessageId === undefined ? {} : { rootMessageId }),
  ...(pinnedAt === undefined ? {} : { pinnedAt }),
})

const textOf = (reply) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** 一棵带两条回答版本的小树：m2 当前选中，m3 是同一父节点的另一个版本。 */
const branchingSession = () =>
  makeSession('s1', {
    rootMessageId: 'm1',
    messages: [
      { id: 'm1', role: 'user', content: '你好', files: [], createdAt: 1_000, parentId: null, selectedChildId: 'm2' },
      {
        id: 'm2',
        role: 'assistant',
        createdAt: 1_001,
        parentId: 'm1',
        model: 'chat-model',
        thinking: false,
        search: false,
        prefix: true,
        status: 'done',
        stopReason: 'end_turn',
        blocks: [{ type: 'text', text: '你好呀' }],
      },
      {
        id: 'm3',
        role: 'assistant',
        createdAt: 1_002,
        parentId: 'm1',
        model: 'chat-model',
        thinking: false,
        search: false,
        prefix: true,
        status: 'done',
        stopReason: 'end_turn',
        blocks: [{ type: 'text', text: '另一个版本' }],
      },
    ],
  })

// ───────────────────────── [1] sessions 主用例 ─────────────────────────

test('sessions·list：按「置顶优先 → updatedAt 倒序」给出摘要，且不把消息带进列表', async () => {
  const seeded = makeStore({
    seed: [
      makeSession('a', { title: 'A', updatedAt: 5_000 }),
      makeSession('b', { title: 'B', updatedAt: 9_000 }),
      makeSession('c', { title: 'C', updatedAt: 100, pinnedAt: 7 }),
    ],
  })
  const result = await sessions.listSessions({ store: seeded.store })
  assert.equal(result.ok, true, 'list 必须成功')
  assert.deepEqual(result.value.map((item) => item.id), ['c', 'b', 'a'], '置顶的 c 在最前，其余按 updatedAt 倒序')
  assert.equal(result.value[0].messages, undefined, '摘要不得携带 messages')
})

test('sessions·list 负向：存储读失败时返回 session-store-failed，不回退成空列表', async () => {
  const broken = makeStore({ seed: [makeSession('a')], fault: 'read' })
  const result = await sessions.listSessions({ store: broken.store })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-store-failed')
})

test('sessions·open：读回带消息的会话', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const result = await sessions.openSession({ store: seeded.store }, 's1')
  assert.equal(result.ok, true)
  assert.equal(result.value.messages.length, 3)
  assert.equal(result.value.rootMessageId, 'm1')
})

test('sessions·open 负向：不存在的会话返回 session-not-found（明确错误，不是空对象）', async () => {
  const seeded = makeStore()
  const missing = await sessions.openSession({ store: seeded.store }, 'ghost')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'session-not-found')
  assert.equal(missing.error.sessionId, 'ghost')
  assert.equal('value' in missing, false, '失败分支不得带一个可以误用的 value')

  // 存储把「存在的会话」读成 {} 也是同一种伪成功，必须一起挡住
  const hollow = makeStore({ seed: [makeSession('s1')], fault: 'hollow' })
  const hollowed = await sessions.openSession({ store: hollow.store }, 's1')
  assert.equal(hollowed.ok, false)
  assert.equal(hollowed.error.code, 'session-not-found')
})

test('sessions·rename：trim 后写入；空标题被拒；不存在的会话不写脏数据', async () => {
  const seeded = makeStore({ seed: [makeSession('s1', { title: '旧标题' })] })
  const renamed = await sessions.renameSession({ store: seeded.store }, 's1', '  新标题  ')
  assert.equal(renamed.ok, true)
  assert.equal(renamed.value.title, '新标题')
  assert.equal(seeded.raw()[0].title, '新标题')

  const empty = await sessions.renameSession({ store: seeded.store }, 's1', '   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'session-title-empty')
  assert.equal(seeded.raw()[0].title, '新标题', '被拒的 rename 不得改动存储')

  const missing = await sessions.renameSession({ store: seeded.store }, 'ghost', '标题')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'session-not-found')
  assert.equal(seeded.has('ghost'), false, '不存在的 id 不得被 put 成孤儿记录')
})

test('sessions·delete：删除后不可再删（第二次是 session-not-found，不是伪成功）', async () => {
  const seeded = makeStore({ seed: [makeSession('s1')] })
  const first = await sessions.deleteSession({ store: seeded.store }, 's1')
  assert.equal(first.ok, true)
  assert.equal(seeded.has('s1'), false)
  const second = await sessions.deleteSession({ store: seeded.store }, 's1')
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'session-not-found')
})

test('sessions·fork：复制可见路径为新会话，消息 id 全部重新生成且末条无 selectedChildId', async () => {
  const source = branchingSession()
  const seeded = makeStore({ seed: [source] })
  const clock = makeClock(9_000)
  const ids = makeIds('fork')
  const result = await sessions.forkSession({ store: seeded.store, clock, ids }, { sessionId: 's1' })
  assert.equal(result.ok, true)
  const forked = seeded.raw().find((session) => session.id === result.value.id)
  assert.ok(forked, '新会话必须落盘')
  assert.equal(forked.messages.length, 2, '只复制可见路径（m1 → m2），不带未选中的 m3')
  assert.deepEqual(
    forked.messages.map((message) => message.id),
    ['fork-1', 'fork-2'],
    '消息 id 必须重新生成'
  )
  assert.equal(forked.messages[0].parentId, null)
  assert.equal(forked.messages[0].selectedChildId, 'fork-2')
  assert.equal(forked.messages[1].parentId, 'fork-1')
  assert.equal(forked.messages[1].selectedChildId, undefined, '末条不得留下悬空指针')
  assert.equal(forked.rootMessageId, 'fork-1')
  assert.equal(forked.createdAt, 9_000, '时间来自注入的时钟')
})

test('sessions·fork 负向：锚点不在可见路径上时拒绝（fork-point-not-found）', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const result = await sessions.forkSession(
    { store: seeded.store, clock: makeClock(), ids: makeIds('fork') },
    { sessionId: 's1', atMessageId: 'm3' }
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'fork-point-not-found')
  assert.equal(seeded.raw().length, 1, '失败时不得留下半个新会话')
})

test('sessions·group：复用 pureSessions 的分桶规则（今天 / 昨天 / 7 天内）', async () => {
  const day = 86_400_000
  const now = 10 * day
  const summaries = [
    makeSession('today', { updatedAt: now }),
    makeSession('yesterday', { updatedAt: now - day }),
    makeSession('week', { updatedAt: now - 3 * day }),
  ]
  const groups = sessions.groupSessions(summaries, {
    clock: { now: () => now },
    translate: (key) => `t:${key}`,
  })
  assert.deepEqual(
    groups.map((group) => group.key),
    ['sessionHistoryTimelineLabelToday', 'sessionHistoryTimelineLabelYesterday', 'sessionHistoryTimelineLabel7days']
  )
  assert.equal(groups[0].sessions[0].id, 'today')
  assert.equal(groups[0].label, 't:sessionHistoryTimelineLabelToday', '文案由注入的 translate 给出')
})

// ───────────────────────── [3] messages 主用例 ─────────────────────────

test('messages·append：复用 appendBranch 挂到父节点并推进 updatedAt', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const clock = makeClock(11_000)
  const reply = {
    id: 'm4',
    role: 'assistant',
    createdAt: 10_500,
    model: null,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
  const result = await messages.appendMessage(
    { sessions: seeded.store, clock },
    { session: branchingSession(), parentId: 'm3', messages: [reply] }
  )
  assert.equal(result.ok, true)
  assert.equal(result.value.messages.length, 4)
  assert.equal(result.value.messages.find((m) => m.id === 'm3').selectedChildId, 'm4', '新分支被选中')
  assert.equal(result.value.messages.at(-1).parentId, 'm3')
  assert.equal(result.value.updatedAt, 11_000, 'updatedAt 来自注入的时钟')
})

test('messages·append 负向：会话已被删除时拒绝；同一份会话喂纯 appendBranch 仍然成功', async () => {
  const seeded = makeStore() // 空库 = s1 已被删除
  const stale = branchingSession()
  const clock = makeClock()
  const reply = { id: 'm4', role: 'assistant', createdAt: 1, model: null, prefix: true, status: 'pending', blocks: [] }

  const rejected = await messages.appendMessage(
    { sessions: seeded.store, clock },
    { session: stale, parentId: 'm2', messages: [reply] }
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'session-gone')

  // 负向对照的另一半：纯变换对**同一个** stale 会话照样成功 ——
  // 所以上面的拒绝确实来自存活校验，而不是纯函数碰巧不动。
  const pureAppended = pureMessages.appendBranch(stale, 'm2', [reply])
  assert.equal(pureAppended.messages.length, 4, '纯 appendBranch 不知道会话已被删除，仍会追加')
})

test('messages·append 负向：消息 id 与已有消息冲突时拒绝', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const clash = { id: 'm2', role: 'assistant', createdAt: 1, model: null, prefix: true, status: 'pending', blocks: [] }
  const result = await messages.appendMessage(
    { sessions: seeded.store, clock: makeClock() },
    { session: branchingSession(), parentId: 'm1', messages: [clash] }
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'message-append-rejected')
})

test('messages·edit：新增同父版本，不覆盖原提问；附件沿用', async () => {
  const session = branchingSession()
  const result = messages.editMessage(
    { clock: makeClock(12_000), ids: makeIds('edit') },
    { session, messageId: 'm1', content: '  改过的提问  ' }
  )
  assert.equal(result.ok, true)
  assert.equal(result.value.message.id, 'edit-1')
  assert.equal(result.value.message.content, '改过的提问', 'trim 后写入')
  assert.equal(result.value.message.parentId, undefined, '与 m1 同父（m1 是根，所以父为 null 系）')
  assert.equal(result.value.session.messages.find((m) => m.id === 'm1').content, '你好', '原提问不得被改')
  assert.equal(
    result.value.session.messages.find((m) => m.id === 'm2').selectedChildId,
    undefined,
    '旧回答与后续对话保持原样'
  )
})

test('messages·edit 负向：内容为空且无附件时拒绝；目标不是提问时拒绝', async () => {
  const empty = messages.editMessage(
    { clock: makeClock(), ids: makeIds('edit') },
    { session: branchingSession(), messageId: 'm1', content: '   ' }
  )
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'message-edit-rejected')

  const notQuestion = messages.editMessage(
    { clock: makeClock(), ids: makeIds('edit') },
    { session: branchingSession(), messageId: 'm2', content: '改回答' }
  )
  assert.equal(notQuestion.ok, false)
  assert.equal(notQuestion.error.code, 'message-not-found')
})

test('messages·selectVersion：切到兄弟版本；无效 id 翻译成 message-not-found', () => {
  const switched = messages.selectMessageVersion({ clock: makeClock(13_000) }, { session: branchingSession(), messageId: 'm3' })
  assert.equal(switched.ok, true)
  assert.equal(switched.value.messages.find((m) => m.id === 'm1').selectedChildId, 'm3')
  assert.equal(switched.value.updatedAt, 13_000)

  const invalid = messages.selectMessageVersion({ clock: makeClock() }, { session: branchingSession(), messageId: 'ghost' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'message-not-found', '纯函数原样返回时必须变成显式失败')
})

test('messages·applyEvent + settle：复用既有实现累积正文、封口思考块', () => {
  const clock = makeClock(20_000)
  const blockIndexes = new Map()
  let reply = {
    id: 'r1',
    role: 'assistant',
    createdAt: 19_000,
    parentId: 'q1',
    model: 'chat-model',
    thinking: true,
    search: false,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
  const feed = (event) => {
    reply = messages.applyEvent({ clock }, { reply, event, blockIndexes })
  }
  feed({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
  feed({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想一想' } })
  feed({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
  feed({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '你' } })
  feed({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '好' } })
  feed({ type: 'content_block_stop', index: 1 })
  feed({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })

  assert.equal(reply.status, 'streaming')
  assert.equal(reply.stopReason, 'end_turn')
  assert.equal(textOf(reply), '你好')
  assert.equal(reply.blocks[0].type, 'thinking')
  assert.equal(reply.blocks[0].thinking, '想一想')

  const settled = messages.settleReply({ clock }, { reply, status: 'done' })
  assert.equal(settled.status, 'done')
  assert.equal(settled.hasText, true)
  assert.equal(settled.reply.status, 'done')
  assert.equal(settled.reply.blocks[0].endedAt, 20_000, '未封口的思考块由 settle 补 endedAt')
})

test('messages·branchOf：可见路径内切片；被切走的兄弟版本按 parentId 回溯', () => {
  const visible = messages.branchOf(branchingSession(), 'm2')
  assert.equal(visible.ok, true)
  assert.deepEqual(visible.value.map((m) => m.id), ['m1', 'm2'])

  const sibling = messages.branchOf(branchingSession(), 'm3')
  assert.equal(sibling.ok, true)
  assert.deepEqual(sibling.value.map((m) => m.id), ['m1', 'm3'], '回溯出被切走分支的祖先链')

  const unknown = messages.branchOf(branchingSession(), 'ghost')
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'message-not-found')
})

// ───────────────────────── [5] chat 编排 ─────────────────────────

const textEvents = (chunks) => {
  const events = [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }]
  for (const chunk of chunks) {
    events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } })
  }
  events.push(
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } },
    { type: 'message_stop' }
  )
  return events
}

/** 假 transport：把脚本化的事件序列吐出来；requests 记录调用方给的上下文与开关。 */
const makeTransport = (script) => {
  const requests = []
  return {
    requests,
    transport: {
      async *stream(request) {
        requests.push(request)
        yield* script(request)
      },
    },
  }
}

const makeChatPorts = ({ store, transport, canContinue = () => true, clock = makeClock(30_000) }) => {
  const rounds = new Map()
  const handles = new WeakMap()
  const makeCancel = () => {
    let cancelled = false
    const listeners = new Set()
    const cancel = {
      get cancelled() {
        return cancelled
      },
      onCancel(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    return {
      cancel,
      abort() {
        cancelled = true
        for (const listener of listeners) {
          listener()
        }
      },
    }
  }
  const registry = {
    begin(sessionId, cancel) {
      if (rounds.has(sessionId)) {
        return false
      }
      rounds.set(sessionId, cancel)
      return true
    },
    end(sessionId) {
      rounds.delete(sessionId)
    },
    abort(sessionId) {
      const cancel = rounds.get(sessionId)
      if (!cancel) {
        return false
      }
      handles.get(cancel)?.abort()
      return true
    },
  }
  const ports = {
    store,
    registry,
    transport,
    newCancellation: () => {
      const handle = makeCancel()
      handles.set(handle.cancel, handle)
      return handle.cancel
    },
    plan: {
      clock,
      ids: makeIds('round'),
      settings: { read: () => ({ thinking: true, search: false }) },
      model: { current: () => 'chat-model' },
    },
    canContinue,
  }
  return { ports, registry, clock }
}

test('chat·send：新建会话 → 落盘 pending → 流式应用事件 → 收尾为 done 并再落盘', async () => {
  const seeded = makeStore()
  const fake = makeTransport(() => textEvents(['你', '好呀']))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport })

  const result = await chat.sendRound(ports, { session: null, text: '你好', files: [] })
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'done')
  assert.equal(result.value.hasText, true)
  assert.equal(textOf(result.value.reply), '你好呀')

  const saved = seeded.raw()
  assert.equal(saved.length, 1, '新会话必须落盘')
  assert.equal(saved[0].messages.length, 2, '提问 + 回答')
  assert.equal(saved[0].messages[0].content, '你好')
  assert.equal(saved[0].messages[1].status, 'done')
  assert.equal(saved[0].messages[1].thinking, true, '开关快照进回复（来自注入的设置端口）')
  assert.equal(saved[0].messages[1].search, false)
  assert.equal(seeded.saves(), 2, '先落 pending 再落终态，两次写入')

  const request = fake.requests[0]
  assert.equal(request.context.question.content, '你好')
  assert.equal(request.context.history.length, 0)
  assert.deepEqual(request.switches, { model: 'chat-model', thinking: true, search: false })
})

test('chat·send 负向：空正文且无附件被拒，不产生空会话', async () => {
  const seeded = makeStore()
  const fake = makeTransport(() => textEvents([]))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport })
  const result = await chat.sendRound(ports, { session: null, text: '   ', files: [] })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'chat-empty-message')
  assert.equal(seeded.raw().length, 0)
  assert.equal(fake.requests.length, 0, '拒绝时不得发出请求')
})

test('chat·send 负向：并发第二轮被拒（chat-round-busy），且存储没被触碰第二次', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const fake = makeTransport(() => textEvents(['好']))
  const { ports, registry } = makeChatPorts({ store: seeded.store, transport: fake.transport, clock: makeClock(40_000) })
  const other = ports.newCancellation()
  assert.equal(registry.begin('s1', other), true, '先假装已有一轮在跑')

  const busy = await chat.sendRound(ports, { session: branchingSession(), text: '第二条', files: [] })
  assert.equal(busy.ok, false)
  assert.equal(busy.error.code, 'chat-round-busy')
  assert.equal(fake.requests.length, 0, '被拒的一轮不得发请求')
  assert.equal(seeded.saves(), 0, '被拒的一轮不得写存储')
  assert.equal(seeded.raw()[0].messages.length, 3, '会话保持原样')
})

test('chat·send 负向：上游失败必须落成 error（不能伪成功）', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const upstreamError = { kind: 'http', message: 'upstream 500', status: 500, upstreamCode: 'server_error' }
  const fake = {
    requests: [],
    transport: {
      async *stream(request) {
        fake.requests.push(request)
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半句' } }
        throw upstreamError
      },
    },
  }
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport, clock: makeClock(41_000) })
  const result = await chat.sendRound(ports, { session: branchingSession(), text: '再说一句', files: [] })
  assert.equal(result.ok, true, '这一轮跑起来了，结局是「失败」而不是「没跑成」')
  assert.equal(result.value.status, 'error')
  assert.equal(textOf(result.value.reply), '半句', '已收到的半句不能丢')
  assert.equal(result.value.reply.status, 'error')
  assert.equal(result.value.reply.error.status, 500, '适配层映射好的错误形状必须原样落盘')
  const stored = seeded.raw()[0].messages.at(-1)
  assert.equal(stored.status, 'error', '落盘的必须是 error，不能是 done')
})

test('chat·regenerate：新增回答版本，不覆盖旧回答', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const fake = makeTransport(() => textEvents(['新版本']))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport, clock: makeClock(42_000) })
  const result = await chat.regenerateRound(ports, { sessionId: 's1' })
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'done')
  assert.equal(textOf(result.value.reply), '新版本')

  const saved = seeded.raw()[0]
  assert.equal(saved.messages.length, 4, 'm1 + m2 + m3 + 新回答')
  assert.equal(saved.messages.find((m) => m.id === 'm2').status, 'done', '旧回答原样保留')
  assert.equal(saved.messages.find((m) => m.id === 'm1').selectedChildId, result.value.reply.id, '新版本被选中')
  assert.equal(fake.requests[0].context.question.id, 'm1', '重发的仍是原提问')
  assert.equal(fake.requests[0].context.history.length, 0, '原提问之前没有历史')
})

test('chat·regenerate 负向：目标不是回答时拒绝（chat-round-not-allowed）', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const fake = makeTransport(() => textEvents([]))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport })
  const result = await chat.regenerateRound(ports, { sessionId: 's1', messageId: 'm1' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'chat-round-not-allowed')
  assert.equal(fake.requests.length, 0)

  const missingSession = await chat.regenerateRound(ports, { sessionId: 'ghost' })
  assert.equal(missingSession.ok, false)
  assert.equal(missingSession.error.code, 'chat-session-not-found')
})

test('chat·continue：带 prefix 续写同一回复，块追加在已有内容之后', async () => {
  const seeded = makeStore({
    seed: [
      makeSession('s2', {
        rootMessageId: 'q1',
        messages: [
          { id: 'q1', role: 'user', content: '讲个故事', files: [], createdAt: 1_000, parentId: null, selectedChildId: 'a1' },
          {
            id: 'a1',
            role: 'assistant',
            createdAt: 1_001,
            parentId: 'q1',
            model: 'chat-model',
            thinking: true,
            search: false,
            prefix: true,
            status: 'stopped',
            blocks: [{ type: 'text', text: '从前有座山' }],
          },
        ],
      }),
    ],
  })
  const fake = makeTransport(() => textEvents(['，山里有座庙']))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport, clock: makeClock(43_000) })
  const result = await chat.continueRound(ports, { sessionId: 's2', messageId: 'a1' })
  assert.equal(result.ok, true)
  assert.equal(textOf(result.value.reply), '从前有座山，山里有座庙', '续写追加在原块之后')
  assert.equal(result.value.reply.id, 'a1', '续写不新建回复')
  const request = fake.requests[0]
  assert.equal(request.context.prefix?.id, 'a1', '前缀交给传输层')
  assert.equal(request.context.history.length, 0)
})

test('chat·continue 负向：canContinue 不认可时拒绝', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  const fake = makeTransport(() => textEvents([]))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport, canContinue: () => false })
  const result = await chat.continueRound(ports, { sessionId: 's1', messageId: 'm2' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'chat-round-not-allowed')
})

test('chat·stop：中止进行中的一轮 → 落成 stopped、保留半句、不再当错误', async () => {
  const seeded = makeStore({ seed: [branchingSession()] })
  let stopResult
  const fake = {
    requests: [],
    transport: {
      async *stream(request) {
        fake.requests.push(request)
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '说到一半' } }
        // 用户点了停止：先走 stopRound 用例，再像真实适配器那样抛出去
        stopResult = chat.stopRound({ registry: harness.registry }, 's1')
        throw new Error('aborted')
      },
    },
  }
  const harness = makeChatPorts({ store: seeded.store, transport: fake.transport, clock: makeClock(44_000) })
  const result = await chat.sendRound(harness.ports, { session: branchingSession(), text: '继续讲', files: [] })
  assert.deepEqual(stopResult, { ok: true, value: { aborted: true } })
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'stopped')
  assert.equal(result.value.reply.error, undefined, '用户停止不是错误')
  assert.equal(textOf(result.value.reply), '说到一半')
  assert.equal(seeded.raw()[0].messages.at(-1).status, 'stopped')

  // 没有在跑的一轮时，stop 返回 aborted:false（不是错误，也不假装做过什么）
  assert.deepEqual(chat.stopRound({ registry: harness.registry }, 's1'), { ok: true, value: { aborted: false } })
})

test('chat 负向：落盘失败必须中断（chat-store-failed），不继续流式', async () => {
  const seeded = makeStore({ seed: [branchingSession()], fault: 'write' })
  const fake = makeTransport(() => textEvents(['不该出现']))
  const { ports } = makeChatPorts({ store: seeded.store, transport: fake.transport })
  const result = await chat.sendRound(ports, { session: branchingSession(), text: '写不进去', files: [] })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'chat-store-failed')
  assert.equal(fake.requests.length, 0, '落盘失败后不得发请求')
})

// ───────────────────────── [7] 模块边界自检 ─────────────────────────

const FEATURE_DIRS = ['sessions', 'messages', 'chat']
const FEATURE_FORBIDDEN = [
  /^idb(\/|$)/,
  /^@capacitor\//,
  /services\/chat\/db\.(js|ts)$/,
  /services\/chat\/store\.(js|ts)$/,
  /services\/api\/client\.(js|ts)$/,
  /(^|\/)app\//,
  /(^|\/)components\//,
]
const NON_DETERMINISTIC = [/new Date\b/, /\bDate\.now\b/, /\bperformance\b/, /\bMath\.random\b/, /\bsetTimeout\b/, /\bsetInterval\b/, /\bglobalThis\b/, /\bwindow\./]

const featureSources = () => {
  const files = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.name.endsWith('.ts')) {
        files.push(full)
      }
    }
  }
  for (const dir of FEATURE_DIRS) {
    walk(path.join(ROOT, 'src', 'features', dir))
  }
  return files
}

/** 只留代码：注释里提到 `Date` / `db.ts` 不算违规（与 check-architecture 的去注释口径一致）。 */
const codeOnly = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

const specifiersOf = (source) =>
  [...codeOnly(source).matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1])

test('模块边界：三个 feature 不 import idb / capacitor / db.ts / store.ts / UI 层，且不含非确定性 API', () => {
  const files = featureSources()
  assert.ok(files.length >= 20, `应当扫到三个模块的源码（实际 ${files.length}）`)

  const importViolations = []
  const nondetViolations = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const relative = path.relative(ROOT, file).split(path.sep).join('/')
    for (const spec of specifiersOf(source)) {
      if (FEATURE_FORBIDDEN.some((re) => re.test(spec))) {
        importViolations.push(`${relative} → ${spec}`)
      }
    }
    for (const re of NON_DETERMINISTIC) {
      if (re.test(codeOnly(source))) {
        nondetViolations.push(`${relative} → ${re}`)
      }
    }
  }
  assert.deepEqual(importViolations, [], '业务模块不得直接依赖 idb / capacitor / db.ts / store.ts / UI 层')
  assert.deepEqual(nondetViolations, [], '业务模块不得直接读时钟 / 随机 / 定时器 / 全局对象')

  // 负向对照：同一个扫描器必须能抓到植入的违规，否则上面的空数组说明不了任何事
  const planted = [
    "import { openDB } from 'idb'",
    "import * as db from '../../../services/chat/db.js'",
    "import { useChatStore } from '../../../services/chat/store.js'",
  ].join('\n')
  const plantedSpecs = specifiersOf(planted)
  assert.equal(plantedSpecs.length, 3)
  assert.equal(
    plantedSpecs.filter((spec) => FEATURE_FORBIDDEN.some((re) => re.test(spec))).length,
    3,
    '扫描器必须识别这些违规说明符'
  )
  assert.ok(NON_DETERMINISTIC.some((re) => re.test(codeOnly('const now = Date.now()'))), '扫描器必须识别时钟读取')
})
