// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7d：附件映射纯化的特征测试。第一段（store 级）在搬运前对旧代码先跑绿，搬运后原样不动：
//   [1] 服务端判 file_id 失效且点名了：只清点名的附件，没点名的不碰（invalidateFiles）
//   [2] 没点名（如 file data not found）：清本次请求用到的全部附件（invalidateFiles + collectServerFileIds）
//   [3] 补传得到的 serverId 只写回引用同一 file.id 的消息（saveServerIds）
//   [4] 历史附件无 serverId 不补传：由 imported-attachment-379.test.mjs 经 store 覆盖，这里不重复
//
//   node --import ./tests/helpers/injected.mjs tests/unit/p2-7d-attachment-plan.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installChatHostStubs } from '../helpers/chat-host-stubs.mjs'

const T0 = Date.parse('2026-11-10T09:00:00Z')
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])

const file = (id, serverId) => ({
  id,
  serverId,
  name: `${id}.png`,
  size: 2048,
  isImage: true,
  mimeType: 'image/png',
})
const user = (id, files, child) => ({
  id,
  role: 'user',
  content: `问 ${id}`,
  createdAt: T0,
  selectedChildId: child,
  files,
})
const assistant = (id, child) => ({
  id,
  role: 'assistant',
  selectedChildId: child,
  createdAt: T0 + 1,
  model: null,
  thinking: false,
  search: false,
  prefix: false,
  status: 'done',
  blocks: [{ type: 'text', text: `答 ${id}` }],
})
const session = (id, messages) => ({
  id,
  title: id,
  createdAt: T0,
  updatedAt: T0 + 5,
  rootMessageId: messages[0].id,
  messages,
})
/** 两轮历史，各带一个本机上传过的附件（file-api-A / file-api-B），原件都在本机 */
const twoFileSession = (id) =>
  session(id, [
    user('u1', [file(`${id}-fa`, 'file-api-A')], 'a1'),
    assistant('a1', 'u2'),
    user('u2', [file(`${id}-fb`, 'file-api-B')], 'a2'),
    assistant('a2'),
  ])

const NAMED = 'p2-7d-named'
const UNNAMED = 'p2-7d-unnamed'
const SHARED = 'p2-7d-shared'

installChatHostStubs({
  sessions: [
    twoFileSession(NAMED),
    twoFileSession(UNNAMED),
    // 同一个附件 f1 被两条消息引用（编辑、重新生成会共用附件），f2 是无关附件
    session(SHARED, [
      user('s1', [file('f1', null)], 'sa1'),
      assistant('sa1', 's2'),
      user('s2', [file('f1', null)], 'sa2'),
      assistant('sa2', 's3'),
      user('s3', [file('f2', null)], 'sa3'),
      assistant('sa3'),
    ]),
  ],
  loadFile: (id) => new Blob([PNG], { type: 'image/png' }),
})

const { setApiKey } = await import('../../src/services/api/apiConfig.ts')
const { setDraftText } = await import('../../src/services/chat/drafts.ts')
const store = await import('../../src/services/chat/store.ts')
const { useChatStore, initChat, selectSession, sendMessage, regenerateReply } = store

const realSetTimeout = globalThis.setTimeout
const delay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
const encoder = new TextEncoder()

const sse = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        const send = (p) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(p)}\n\n`))
        send({
          type: 'message_start',
          message: {
            id: 'm',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-flash',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        })
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
        send({ type: 'content_block_stop', index: 0 })
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
        send({ type: 'message_stop' })
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

const uploads = []
const chats = []
let uploadSeq = 0
/** 第一次问答回 400，之后正常；message 由用例指定 */
let firstChatError = null

globalThis.fetch = async (url, init) => {
  const target = String(url)
  if (target.includes('/files')) {
    uploads.push({ method: init?.method ?? 'GET' })
    uploadSeq += 1
    return new Response(JSON.stringify({ id: `file-api-new-${uploadSeq}`, object: 'file' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  const raw = typeof init?.body === 'string' ? init.body : ''
  if (JSON.parse(raw || '{}')?.max_tokens !== undefined) {
    return sse()
  }
  chats.push({ raw })
  if (firstChatError && chats.length === 1) {
    return new Response(JSON.stringify({ error: { message: firstChatError } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return sse()
}

const cached = (id) => useChatStore.getState().sessionCache[id]
const load = async (id) => {
  selectSession(id)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !cached(id)) {
    await delay(2)
  }
  assert.ok(cached(id), `会话 ${id} 要加载进来`)
}
const idle = async (id) => {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (!Object.hasOwn(useChatStore.getState().streaming, id)) {
      return
    }
    await delay(2)
  }
  throw new Error('本轮没有收尾')
}
const serverIdOf = (id, messageId) =>
  cached(id).messages.find((m) => m.id === messageId).files.map((f) => f.serverId)

await initChat()
setApiKey('sk-test-7d')

test('① 报错点名了 file-api-A：只清 A 并重传，B 的 serverId 原样保留', async () => {
  await load(NAMED)
  uploads.length = 0
  chats.length = 0
  firstChatError = 'messages.0.content.0.source.file_id: invalid file_id: file-api-A'
  try {
    setDraftText(NAMED, '再看看')
    assert.equal(sendMessage(NAMED), true)
    await idle(NAMED)
  } finally {
    firstChatError = null
  }
  assert.equal(uploads.length, 1, '只有点名的 A 要重传')
  assert.ok(chats.length >= 2, '失效 → 重传 → 重发')
  assert.deepEqual(serverIdOf(NAMED, 'u2'), ['file-api-B'], '未点名的 B 不动')
  const [newA] = serverIdOf(NAMED, 'u1')
  assert.match(newA, /^file-api-new-/, 'A 换成新 id 并写回会话')
  assert.equal(chats.at(-1).raw.includes(newA), true, '重发带新 id')
  assert.equal(chats.at(-1).raw.includes('file-api-A"'), false, '旧 id 不再发')
})

test('② 报错没点名：清本次请求用到的全部附件（A、B 都重传）', async () => {
  await load(UNNAMED)
  uploads.length = 0
  chats.length = 0
  firstChatError = 'file data not found for file_id'
  try {
    setDraftText(UNNAMED, '再看看')
    assert.equal(sendMessage(UNNAMED), true)
    await idle(UNNAMED)
  } finally {
    firstChatError = null
  }
  assert.equal(uploads.length, 2, '没点名时两个附件都要重传')
  const ids = [...serverIdOf(UNNAMED, 'u1'), ...serverIdOf(UNNAMED, 'u2')]
  assert.equal(ids.every((id) => /^file-api-new-/.test(id)), true, `两个附件都换了新 id：${ids}`)
  assert.equal(new Set(ids).size, 2, '两个附件各自拿到不同的新 id')
})

test('③ 补传的 serverId 只写回引用同一 file.id 的消息', async () => {
  await load(SHARED)
  uploads.length = 0
  regenerateReply(SHARED, 'sa1')
  await idle(SHARED)
  assert.equal(uploads.length, 1, '本轮提问的 f1 补传一次，历史的 f2 不补传')
  const [first] = serverIdOf(SHARED, 's1')
  assert.match(first, /^file-api-new-/, 's1 拿到 serverId')
  assert.deepEqual(serverIdOf(SHARED, 's2'), [first], '引用同一 f1 的 s2 同步写回')
  assert.deepEqual(serverIdOf(SHARED, 's3'), [null], '无关附件 f2 不被改动')
})

// ---- 纯函数层（搬运后新增）：pure/attachmentPlan.ts 的数据变换，不经 store ----
const plan = await import('../../src/services/chat/pure/attachmentPlan.ts')

const planMessages = () => [
  user('p1', [file('x', 'file-api-X'), file('y', 'file-api-Y')], 'pa1'),
  assistant('pa1', 'p2'),
  user('p2', [file('x', 'file-api-X')], 'pa2'),
  assistant('pa2'),
]

test('纯 ① invalidateFiles：点名只清点名的 serverId，并登记 recovering', () => {
  const messages = planMessages()
  const out = plan.invalidateFiles(messages, new Set(['file-api-X']))
  assert.deepEqual(out.localIds, ['x', 'x'], '两条消息引用同一 x，都被清')
  assert.deepEqual(out.messages[0].files.map((f) => f.serverId), [null, 'file-api-Y'])
  assert.deepEqual(out.messages[2].files.map((f) => f.serverId), [null])
  assert.deepEqual([...out.recovering.keys()], ['x'])
  assert.equal(out.recovering.get('x').serverId, null)
  assert.equal(out.messages[1], messages[1], '助手消息保持原引用')
  assert.equal(messages[0].files[0].serverId, 'file-api-X', '入参不被改写')
})

test('纯 ② invalidateFiles：targets 覆盖全部（未点名时 store 传入全部 id）则全清；无命中保持引用', () => {
  const messages = planMessages()
  const all = plan.invalidateFiles(messages, new Set(['file-api-X', 'file-api-Y']))
  assert.deepEqual(all.localIds, ['x', 'y', 'x'])
  assert.deepEqual([...all.recovering.keys()].sort(), ['x', 'y'])
  const none = plan.invalidateFiles(messages, new Set(['file-api-Z']))
  assert.deepEqual(none.localIds, [])
  assert.equal(none.recovering.size, 0)
  assert.equal(none.messages[0], messages[0])
})

test('纯 ③ applyServerIds：只改引用同一 file.id 的消息，空映射原样返回内容', () => {
  const messages = [
    user('q1', [file('f1', null)], 'qa1'),
    assistant('qa1', 'q2'),
    user('q2', [file('f1', null), file('f2', null)], 'qa2'),
    assistant('qa2', 'q3'),
    user('q3', [file('f3', null)], null),
  ]
  const out = plan.applyServerIds(messages, new Map([['f1', 'file-api-1']]))
  assert.deepEqual(out[0].files.map((f) => f.serverId), ['file-api-1'])
  assert.deepEqual(out[2].files.map((f) => f.serverId), ['file-api-1', null])
  assert.equal(out[4], messages[4], '无关消息保持原引用')
  assert.equal(out[1], messages[1])
  assert.deepEqual(plan.applyServerIds(messages, new Map()), messages)
})

test('纯 ④ collectServerFileIds：本轮提问 + 上下文历史提问，空 serverId 忽略', () => {
  const question = user('cq', [file('c', 'file-api-C'), file('d', null)], null)
  const ids = plan.collectServerFileIds({ question }, [
    user('h1', [file('x', 'file-api-X')], null),
    user('h2', [file('c', 'file-api-C')], null),
  ])
  assert.deepEqual([...ids].sort(), ['file-api-C', 'file-api-X'])
  assert.equal(plan.collectServerFileIds({ question }, []).size, 1)
})

test('纯 ⑤ refreshRequest：按 id 换成会话里的最新消息，找不到的保留快照，prefix 原样', () => {
  const stale = user('r1', [file('x', 'file-api-X')], 'ra1')
  const fresh = { ...stale, files: [file('x', null)] }
  const prefix = assistant('rp')
  const request = {
    history: [stale, assistant('ra1')],
    question: user('rq', [], null),
    prefix,
  }
  const out = plan.refreshRequest([fresh], request)
  assert.equal(out.history[0], fresh)
  assert.equal(out.history[1], request.history[1], '会话里没有的消息保留快照')
  assert.equal(out.question, request.question)
  assert.equal(out.prefix, prefix)
})
