// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7（store.ts 瘦身）前置：editMessage / selectMessageVersion / regenerateReply（版本部分）的**特征测试**。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/chat-store-edit-branch.test.mjs
//
// 只锁「当前真实行为」，不是理想行为。真实 store + 假库（记录每次 saveSession）+ 假 fetch（记录请求、回放回答）。
// 抽取 store.ts 时这些断言就是安全网：改了行为必须红，纯搬家必须绿。
//
// 覆盖：
//   [1] editMessage 编辑首条提问：新版本与旧版本同父、旧版本整条链保留、根指针切到新版本、落盘、重新生成
//   [2] editMessage 编辑中间提问：父回答的 selectedChildId 切到新版本，请求历史只含它之前的消息
//   [3] editMessage 入参：正文 trim；空白且无附件 → false；assistant / 不存在的 id / 不存在的会话 → false，无副作用
//   [4] editMessage 保留原附件（正文可为空）
//   [5] editMessage 流式中 → false，无副作用
//   [6] selectMessageVersion 切回旧版本：可见路径恢复旧版本已选中的后续分支，落盘；再切回新版本
//   [7] selectMessageVersion 不在当前路径上的 / 不存在的 id：会话不变（但仍会落盘一次，见 KNOWN-ISSUE）
//   [8] selectMessageVersion 流式中 → 无操作，不落盘
//   [9] regenerateReply 的版本语义：在原问题下新增兄弟回答、旧回答与后续对话保留；非法目标 / 流式中无操作
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installChatEnv, inlineModule } from '../helpers/dom-env.mjs'

// 假库：和 chatFakeDb 同一套导出，只多了「每次 saveSession 记一笔快照」，用来断言落盘。
const recordingDb = inlineModule(`
globalThis.__saves = []
export const loadSessionSummaries = async () => []
export const loadSession = async () => undefined
export const saveSession = async (session) => {
  globalThis.__saves.push(structuredClone(session))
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
globalThis.requestAnimationFrame = (cb) => setImmediate(cb)
globalThis.cancelAnimationFrame = (id) => clearImmediate(id)
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.window = { addEventListener() {}, removeEventListener() {} }

const { setApiKey } = await import('../../src/services/api/apiConfig.ts')
const { setDraftText } = await import('../../src/services/chat/drafts.ts')
const { getVisibleMessages } = await import('../../src/services/chat/branches.ts')
const {
  useChatStore,
  initChat,
  sendMessage,
  renameSession,
  editMessage,
  selectMessageVersion,
  regenerateReply,
} = await import('../../src/services/chat/store.ts')

const encoder = new TextEncoder()
const chunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`
const replyStream = (text) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const send = (payload) => controller.enqueue(encoder.encode(chunk(payload)))
        send({ id: 'chatcmpl-p27', choices: [{ index: 0, delta: { role: 'assistant' } }] })
        send({ id: 'chatcmpl-p27', choices: [{ index: 0, delta: { content: text } }] })
        send({ id: 'chatcmpl-p27', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

/** 本轮问答请求（排除自动标题：它带很小的 max_tokens）：解析后的请求体 */
const requests = []
/** 下一条回答的正文；每次请求取用一次 */
let nextAnswer = '默认回答'
/** 非空 = 下一次问答请求先卡在这个 Promise 上（用来把会话停在「流式中」） */
let gate = null

globalThis.fetch = async (_url, init) => {
  let body = {}
  try {
    body = JSON.parse(init?.body ?? '{}')
  } catch {
    body = {}
  }
  if (typeof body.max_tokens === 'number' && body.max_tokens <= 64) {
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  requests.push(body)
  if (gate) {
    const wait = gate
    gate = null
    await wait
  }
  return replyStream(nextAnswer)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const state = () => useChatStore.getState()
const isStreaming = (id) => Object.hasOwn(state().streaming, id)
const awaitIdle = async (id) => {
  for (let i = 0; i < 2000 && isStreaming(id); i += 1) {
    await delay(2)
  }
  assert.equal(isStreaming(id), false, '本轮必须收尾')
  await delay(5) // 让落盘的 .then 链走完
}
const session = (id) => state().sessionCache[id]
const visible = (id) => getVisibleMessages(session(id))
// 本地 user 消息正文在 content（字符串）；assistant 消息正文在 blocks 的 text 块里；
// 请求体里的 assistant 消息 content 是块数组或字符串，一并兼容。
const textOfMessage = (message) => {
  if (message.role === 'assistant' && Array.isArray(message.blocks)) {
    return message.blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('')
  }
  return typeof message.content === 'string'
    ? message.content
    : (message.content ?? []).map((block) => block.text ?? '').join('')
}
/** 可见路径的「角色:正文」摘要，断言路径时一眼能读 */
const pathOf = (id) => visible(id).map((m) => `${m.role}:${textOfMessage(m)}`)
/** 请求体里除 system 之外的消息摘要 */
const requestPath = (body) =>
  body.messages.filter((m) => m.role !== 'system').map((m) => `${m.role}:${textOfMessage(m)}`)
const savesOf = (id) => globalThis.__saves.filter((s) => s.id === id)

/** 造一个会话并连发若干轮（每轮 [提问, 回答]）；返回会话 id */
const seed = async (rounds) => {
  let id = null
  for (const [question, answer] of rounds) {
    setDraftText(id, question)
    nextAnswer = answer
    assert.equal(sendMessage(id), true, `发送「${question}」应成功`)
    if (id === null) {
      id = state().activeId
      assert.ok(id, '应新建会话')
      renameSession(id, 'p2-7') // 手动命名：掐掉自动标题（另一路请求 + 重试退避）
    }
    await awaitIdle(id)
  }
  return id
}

await initChat()
setApiKey('sk-test-p2-7')

test('[1] editMessage 编辑首条提问：新版本与旧版本同父，旧链整条保留，落盘并重新生成', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const before = session(id)
  const [q1, a1, q2, a2] = visible(id)
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2'])
  assert.equal(before.rootMessageId, q1.id)

  requests.length = 0
  const saves = savesOf(id).length
  nextAnswer = 'A1-edited'
  assert.equal(editMessage(id, q1.id, '  Q1-edited  '), true)

  // 同步阶段：新版本立刻进会话，正文被 trim，旧版本不动
  const after = session(id)
  const path = visible(id)
  assert.equal(path.length, 2, '新路径只有 新提问 + 新回答 两条')
  const [newQ, newReply] = path
  assert.notEqual(newQ.id, q1.id, '编辑产生新的消息 id，不是原地改')
  assert.equal(newQ.content, 'Q1-edited', '正文被 trim')
  assert.equal(newQ.parentId, q1.parentId, '新版本与旧版本同父（这里同为根）')
  assert.equal(newQ.parentId, null)
  assert.equal(newReply.parentId, newQ.id)
  assert.equal(newReply.role, 'assistant')
  assert.equal(after.rootMessageId, newQ.id, '根指针切到新版本')
  assert.equal(after.messages.length, before.messages.length + 2, '只新增 提问+回答 两条')
  for (const old of [q1, a1, q2, a2]) {
    const kept = after.messages.find((m) => m.id === old.id)
    assert.ok(kept, `旧消息 ${old.id} 必须保留`)
    assert.equal(kept.content === old.content || textOfMessage(kept) === textOfMessage(old), true)
  }
  assert.equal(
    after.messages.find((m) => m.id === q1.id).selectedChildId,
    a1.id,
    '旧版本自己选中的后续（A1）不被改动，之后切回还能恢复'
  )
  assert.ok(after.updatedAt >= before.updatedAt)

  // 落盘：同步触发一次 saveSession，快照里已有新版本
  assert.equal(savesOf(id).length, saves + 1, '编辑后立刻落盘一次')
  assert.equal(savesOf(id).at(-1).rootMessageId, newQ.id)

  // 重新生成：编辑必然触发新请求，历史 = 编辑点之前（此处为空），提问 = 新正文
  await awaitIdle(id)
  assert.equal(requests.length, 1, '编辑后触发一次回答请求')
  assert.deepEqual(requestPath(requests[0]), ['user:Q1-edited'], '后续对话（Q2/A2）不进新分支的上下文')
  assert.deepEqual(pathOf(id), ['user:Q1-edited', 'assistant:A1-edited'])
})

test('[2] editMessage 编辑中间提问：父回答改选新版本，请求历史只含编辑点之前', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [q1, a1, q2, a2] = visible(id)

  requests.length = 0
  nextAnswer = 'A2-edited'
  assert.equal(editMessage(id, q2.id, 'Q2-edited'), true)
  const s = session(id)
  const newQ = visible(id)[2]
  assert.equal(newQ.content, 'Q2-edited')
  assert.equal(newQ.parentId, a1.id, '新版本挂在被编辑提问的父回答下')
  assert.equal(s.messages.find((m) => m.id === a1.id).selectedChildId, newQ.id, '父回答改选新版本')
  assert.equal(s.rootMessageId, q1.id, '根不变')
  assert.ok(s.messages.some((m) => m.id === q2.id) && s.messages.some((m) => m.id === a2.id), '旧版本与其回答保留')
  assert.equal(s.messages.find((m) => m.id === q2.id).parentId, a1.id)

  await awaitIdle(id)
  assert.deepEqual(requestPath(requests[0]), ['user:Q1', 'assistant:A1', 'user:Q2-edited'])
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2-edited', 'assistant:A2-edited'])
})

test('[3] editMessage 入参：空白无附件 / assistant / 未知 id / 未知会话 → false 且无副作用', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1, a1] = visible(id)
  const snapshot = session(id)
  requests.length = 0
  const saves = globalThis.__saves.length

  assert.equal(editMessage(id, q1.id, '   \n '), false, '空白且没有附件不能编辑')
  assert.equal(editMessage(id, a1.id, '改回答'), false, '只能编辑 user 消息')
  assert.equal(editMessage(id, 'no-such-message', 'x'), false, '不存在的消息 id')
  assert.equal(editMessage('no-such-session', q1.id, 'x'), false, '不存在的会话')

  await delay(20)
  assert.equal(session(id), snapshot, '会话对象引用不变（零写入）')
  assert.equal(requests.length, 0, '不触发请求')
  assert.equal(globalThis.__saves.length, saves, '不落盘')
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1'])
})

test('[4] editMessage 保留原附件：正文可清空，files 原样沿用', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1] = visible(id)
  const file = { id: 'f1', serverId: 'file-server-1', name: 'a.txt', size: 3, isImage: false, mimeType: 'text/plain' }
  // 造一条带附件的提问（附件上传管线不是本测试的对象，直接写进会话状态）
  useChatStore.setState((s) => ({
    sessionCache: {
      ...s.sessionCache,
      [id]: {
        ...s.sessionCache[id],
        messages: s.sessionCache[id].messages.map((m) => (m.id === q1.id ? { ...m, files: [file] } : m)),
      },
    },
  }))

  nextAnswer = 'A1-with-file'
  assert.equal(editMessage(id, q1.id, ''), true, '有附件时正文可以为空')
  const newQ = visible(id)[0]
  assert.equal(newQ.content, '')
  assert.deepEqual(newQ.files, [file], '附件元信息沿用旧版本')
  assert.notEqual(newQ.id, q1.id)
  await awaitIdle(id)
})

test('[5] editMessage 流式中 → false，无副作用', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1] = visible(id)
  let release
  gate = new Promise((resolve) => {
    release = resolve
  })
  setDraftText(id, 'Q2')
  nextAnswer = 'A2'
  assert.equal(sendMessage(id), true)
  for (let i = 0; i < 200 && !isStreaming(id); i += 1) {
    await delay(2)
  }
  assert.equal(isStreaming(id), true, '会话处于流式中')
  const snapshot = session(id)
  const saves = globalThis.__saves.length
  const calls = requests.length

  assert.equal(editMessage(id, q1.id, 'Q1-edited'), false)
  assert.equal(session(id), snapshot, '流式中编辑不改会话')
  assert.equal(globalThis.__saves.length, saves, '不落盘')
  assert.equal(requests.length, calls, '不另发请求')

  release()
  await awaitIdle(id)
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2'])
})

test('[6] selectMessageVersion 切回旧版本：恢复旧版本已选中的后续分支并落盘，可再切回', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [q1] = visible(id)
  nextAnswer = 'A1-edited'
  assert.equal(editMessage(id, q1.id, 'Q1-edited'), true)
  await awaitIdle(id)
  const newQ = visible(id)[0]
  assert.deepEqual(pathOf(id), ['user:Q1-edited', 'assistant:A1-edited'])

  const saves = savesOf(id).length
  selectMessageVersion(id, q1.id)
  assert.deepEqual(
    pathOf(id),
    ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2'],
    '切回旧版本后，旧版本自己选中的整条后续对话恢复可见'
  )
  assert.equal(session(id).rootMessageId, q1.id, '首条提问的版本切换改的是 rootMessageId')
  assert.equal(savesOf(id).length, saves + 1, '切换版本会落盘')
  assert.equal(savesOf(id).at(-1).rootMessageId, q1.id)
  assert.equal(session(id).messages.length, 6, '切换不增删消息')

  selectMessageVersion(id, newQ.id)
  assert.deepEqual(pathOf(id), ['user:Q1-edited', 'assistant:A1-edited'])
  assert.equal(session(id).rootMessageId, newQ.id)
})

test('[6b] selectMessageVersion 切换非首条提问的版本：改的是父节点的 selectedChildId', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [, a1, q2] = visible(id)
  nextAnswer = 'A2-edited'
  assert.equal(editMessage(id, q2.id, 'Q2-edited'), true)
  await awaitIdle(id)
  const newQ2 = visible(id)[2]

  selectMessageVersion(id, q2.id)
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2'])
  assert.equal(session(id).messages.find((m) => m.id === a1.id).selectedChildId, q2.id)
  selectMessageVersion(id, newQ2.id)
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2-edited', 'assistant:A2-edited'])
})

test('[7] selectMessageVersion 越界：不存在 / 不在当前路径上的 id → 会话不变（KNOWN-ISSUE：仍会落盘）', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1, a1] = visible(id)
  nextAnswer = 'A1-edited'
  assert.equal(editMessage(id, q1.id, 'Q1-edited'), true)
  await awaitIdle(id)
  // 当前路径是 Q1-edited → A1-edited；旧 A1 挂在旧 Q1 下，不在当前路径上
  const snapshot = session(id)
  const pathBefore = pathOf(id)

  const saves = savesOf(id).length
  selectMessageVersion(id, 'no-such-message')
  assert.equal(session(id), snapshot, '不存在的 id：会话对象引用不变')
  selectMessageVersion(id, a1.id)
  assert.equal(session(id), snapshot, '旧分支里的回答（不在当前路径）不能直接切')
  assert.deepEqual(pathOf(id), pathBefore)
  // KNOWN-ISSUE：什么都没改也会 persist 一次（无谓写盘）。这里把现状写成测试；抽取时不要顺手改。
  assert.equal(savesOf(id).length, saves + 2, 'KNOWN-ISSUE: 无效切换仍各落盘一次')

  // 不存在的会话：不抛错，也不落盘
  const total = globalThis.__saves.length
  assert.doesNotThrow(() => selectMessageVersion('no-such-session', q1.id))
  assert.equal(globalThis.__saves.length, total)
})

test('[8] selectMessageVersion 流式中 → 无操作、不落盘', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1] = visible(id)
  nextAnswer = 'A1-edited'
  assert.equal(editMessage(id, q1.id, 'Q1-edited'), true)
  await awaitIdle(id)

  let release
  gate = new Promise((resolve) => {
    release = resolve
  })
  setDraftText(id, 'Q2')
  nextAnswer = 'A2'
  assert.equal(sendMessage(id), true)
  for (let i = 0; i < 200 && !isStreaming(id); i += 1) {
    await delay(2)
  }
  assert.equal(isStreaming(id), true)
  const snapshot = session(id)
  const saves = globalThis.__saves.length

  selectMessageVersion(id, q1.id)
  assert.equal(session(id), snapshot, '流式中切版本不改会话')
  assert.equal(globalThis.__saves.length, saves, '不落盘')

  release()
  await awaitIdle(id)
  assert.equal(visible(id)[0].content, 'Q1-edited', '收尾后路径仍在编辑版本上')
})

test('[9] regenerateReply 版本语义：原问题下新增兄弟回答，旧回答与后续对话保留', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [q1, a1, q2, a2] = visible(id)

  // 重新生成中间回答 A1：新版本挂在 Q1 下，Q2/A2 留在旧分支里
  requests.length = 0
  nextAnswer = 'A1-v2'
  regenerateReply(id, a1.id)
  const s = session(id)
  assert.equal(s.messages.length, 5, '只新增一条回答')
  const [, newA1] = visible(id)
  assert.notEqual(newA1.id, a1.id)
  assert.equal(newA1.parentId, q1.id, '新回答与旧回答同父（原问题）')
  assert.equal(s.messages.find((m) => m.id === q1.id).selectedChildId, newA1.id, '原问题改选新回答')
  assert.ok(s.messages.some((m) => m.id === a1.id && m.selectedChildId === q2.id), '旧回答保留且仍指向 Q2')
  assert.ok(s.messages.some((m) => m.id === q2.id) && s.messages.some((m) => m.id === a2.id))
  await awaitIdle(id)
  assert.deepEqual(requestPath(requests[0]), ['user:Q1'], '历史只到被重新生成的那条问题')
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1-v2'])

  // 切回旧回答：Q2/A2 重新可见
  selectMessageVersion(id, a1.id)
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2'])
})

test('[9b] regenerateReply 非法目标 / 流式中 → 无操作', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1, a1] = visible(id)
  const snapshot = session(id)
  requests.length = 0
  const saves = globalThis.__saves.length

  regenerateReply(id, q1.id) // 提问不能重新生成
  regenerateReply(id, 'no-such-message')
  regenerateReply('no-such-session')
  await delay(20)
  assert.equal(session(id), snapshot)
  assert.equal(requests.length, 0)
  assert.equal(globalThis.__saves.length, saves)

  // 不给 messageId = 当前路径最后一条
  nextAnswer = 'A1-default'
  regenerateReply(id)
  assert.equal(session(id).messages.length, 3, '2 条旧消息 + 1 条新回答')
  assert.equal(visible(id)[1].parentId, q1.id)
  assert.notEqual(visible(id)[1].id, a1.id)

  // 流式中不能再触发
  await awaitIdle(id)
  let release
  gate = new Promise((resolve) => {
    release = resolve
  })
  nextAnswer = 'A1-v3'
  regenerateReply(id)
  for (let i = 0; i < 200 && !isStreaming(id); i += 1) {
    await delay(2)
  }
  assert.equal(isStreaming(id), true)
  const during = session(id)
  regenerateReply(id)
  assert.equal(session(id), during, '流式中再点重新生成无操作')
  release()
  await awaitIdle(id)
})
