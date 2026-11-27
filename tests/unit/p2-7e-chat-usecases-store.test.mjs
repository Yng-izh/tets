// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7e（用例计划函数）前置：sendMessage / regenerateReply / editMessage / continueReply /
// selectMessageVersion / retryUpload / stopReply 的 store 级**特征测试**。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/p2-7e-chat-usecases-store.test.mjs
//
// 只锁「当前真实行为」。真实 store + 假库（记录每次 saveSession 的快照与 files 参数）+ 假 fetch。
// 与 chat-store-edit-branch.test.mjs 互补：那边已覆盖 editMessage 主流程/入参/附件沿用/流式中、
// selectMessageVersion 切换与流式中、regenerate 版本保留与非法目标；这里补它没有的：
//   [1-3] sendMessage：新会话骨架、parentId、files 白名单、pendingFiles 累积
//   [4]   sendMessage 并发守卫与 clearSentDraft 仅成功时调用
//   [5]   regenerateReply：updatedAt、回复快照读当前开关、importing/deleting 守卫
//   [6]   editMessage：updatedAt、回复快照、importing/deleting 守卫
//   [7-8] continueReply：缺省回填、清 stopReason/error、拒绝条件、守卫
//   [9]   selectMessageVersion：importing/deleting 守卫
//   [10]  retryUpload：仅 error.kind==='upload' 可重试、保留位置、守卫
//   [11]  stopReply：无会话不抛错；流式中停止后 status==='stopped' 并落盘
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installChatEnv, inlineModule } from '../helpers/dom-env.mjs'

const recordingDb = inlineModule(`
globalThis.__saves = []
globalThis.__saveFiles = []
globalThis.__saveGate = null
globalThis.__deleteGate = null
export const loadSessionSummaries = async () => []
export const loadSession = async () => undefined
export const saveSession = async (session, files) => {
  globalThis.__saves.push(structuredClone(session))
  globalThis.__saveFiles.push(files ? files.map((f) => ({ id: f.id, blob: f.blob instanceof Blob })) : null)
  if (globalThis.__saveGate) {
    await globalThis.__saveGate
  }
}
export const saveFiles = async () => {}
export const loadFile = async () => undefined
export const deleteSession = async () => {
  if (globalThis.__deleteGate) {
    await globalThis.__deleteGate
  }
}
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

const { setApiKey, getModel } = await import('../../src/services/api/apiConfig.ts')
const { setChatMode, setSearch } = await import('../../src/services/settings.ts')
const { resolveMimeType, useUploads } = await import('../../src/services/attachments.ts')
const { setDraftText, getDraft, useDrafts } = await import('../../src/services/chat/drafts.ts')
const { getVisibleMessages } = await import('../../src/services/chat/branches.ts')
const {
  useChatStore,
  initChat,
  sendMessage,
  renameSession,
  editMessage,
  selectMessageVersion,
  regenerateReply,
  continueReply,
  retryUpload,
  stopReply,
  removeSession,
} = await import('../../src/services/chat/store.ts')

const encoder = new TextEncoder()
const chunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`
const replyStream = (text) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const send = (payload) => controller.enqueue(encoder.encode(chunk(payload)))
        send({ id: 'chatcmpl-p27e', choices: [{ index: 0, delta: { role: 'assistant' } }] })
        send({ id: 'chatcmpl-p27e', choices: [{ index: 0, delta: { content: text } }] })
        send({ id: 'chatcmpl-p27e', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

/** 本轮问答请求（自动标题带很小的 max_tokens，排除） */
const requests = []
let nextAnswer = '默认回答'
/** 非空 = 下一次问答请求卡在这个 Promise 上；收到 abort 时以 AbortError 结束 */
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
    await new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException('aborted', 'AbortError'))
      if (init?.signal?.aborted) {
        abort()
      }
      init?.signal?.addEventListener('abort', abort)
      void wait.then(resolve)
    })
  }
  return replyStream(nextAnswer)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const state = () => useChatStore.getState()
const isStreaming = (id) => Object.hasOwn(state().streaming, id)
const waitStreaming = async (id) => {
  for (let i = 0; i < 400 && !isStreaming(id); i += 1) {
    await delay(2)
  }
  assert.equal(isStreaming(id), true, '会话应处于流式中')
}
const awaitIdle = async (id) => {
  for (let i = 0; i < 2000 && isStreaming(id); i += 1) {
    await delay(2)
  }
  assert.equal(isStreaming(id), false, '本轮必须收尾')
  await delay(5)
}
const session = (id) => state().sessionCache[id]
const visible = (id) => getVisibleMessages(session(id))
const textOf = (message) => {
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
const pathOf = (id) => visible(id).map((m) => `${m.role}:${textOf(m)}`)
const requestPath = (body) =>
  body.messages.filter((m) => m.role !== 'system').map((m) => `${m.role}:${textOf(m)}`)
const savesOf = (id) => globalThis.__saves.filter((s) => s.id === id)

/** 造一个会话并连发若干轮；手动命名以掐掉自动标题 */
const seed = async (rounds) => {
  let id = null
  for (const [question, answer] of rounds) {
    setDraftText(id, question)
    nextAnswer = answer
    assert.equal(sendMessage(id), true, `发送「${question}」应成功`)
    if (id === null) {
      id = state().activeId
      renameSession(id, 'p2-7e')
    }
    await awaitIdle(id)
  }
  return id
}

/** 直接改写会话里某条消息（造 stopped / error 等难以自然产生的状态） */
const patchMessage = (sessionId, messageId, patch) => {
  useChatStore.setState((s) => ({
    sessionCache: {
      ...s.sessionCache,
      [sessionId]: {
        ...s.sessionCache[sessionId],
        messages: s.sessionCache[sessionId].messages.map((m) =>
          m.id === messageId ? { ...m, ...patch } : m
        ),
      },
    },
  }))
}

/** 在 importingHistory=true 的条件下执行 */
const whileImporting = async (run) => {
  useChatStore.setState({ importingHistory: true })
  try {
    return await run()
  } finally {
    useChatStore.setState({ importingHistory: false })
  }
}

/** 在会话「删除中」的条件下执行（假库的 deleteSession 卡住，deletingSessions 保持占用） */
const whileDeleting = async (id, run) => {
  let release
  globalThis.__deleteGate = new Promise((resolve) => {
    release = resolve
  })
  const removal = removeSession(id)
  try {
    return await run()
  } finally {
    release()
    globalThis.__deleteGate = null
    await removal
  }
}

/** 一次操作应当「零副作用」：会话引用不变、不发请求、不落盘 */
const expectNoEffect = async (id, run) => {
  const snapshot = session(id)
  const calls = requests.length
  const saves = globalThis.__saves.length
  const result = await run()
  await delay(20)
  assert.equal(session(id), snapshot, '会话对象引用不变')
  assert.equal(requests.length, calls, '不发请求')
  assert.equal(globalThis.__saves.length, saves, '不落盘')
  return result
}

/** 把一个已上传完成的附件放进草稿（附件上传管线不是本测试对象） */
let attachSeq = 0
const attach = (sessionId, name, text = '') => {
  attachSeq += 1
  const file = new File(['abc'], name, { type: 'text/plain' })
  const attachment = { id: `att-${attachSeq}`, file, isImage: false, previewUrl: null }
  useUploads.setState((s) => ({
    tasks: { ...s.tasks, [attachment.id]: { status: 'done', serverId: `srv-${attachSeq}` } },
  }))
  useDrafts.setState((s) => {
    const drafts = new Map(s.drafts)
    const draft = drafts.get(sessionId) ?? { text: '', attachments: [] }
    drafts.set(sessionId, { text: text || draft.text, attachments: [...draft.attachments, attachment] })
    return { drafts }
  })
  return attachment
}

await initChat()
setApiKey('sk-test-p2-7e')
setChatMode('fast')
setSearch(false)

test('[1] sendMessage 新会话：id / 空标题 / rootMessageId / activeId / 列表置顶 / 回复快照 / 草稿清空', async () => {
  setChatMode('expert')
  setSearch(true)
  const before = Date.now()
  setDraftText(null, '  你好  ')
  nextAnswer = 'hi'
  assert.equal(sendMessage(null), true)
  const id = state().activeId
  assert.ok(id, '应新建会话并设为活动会话')
  const s = session(id)
  assert.equal(s.id, id)
  assert.equal(s.title, '', '新会话标题为空（等自动标题）')
  assert.equal(s.messages.length, 2, '提问 + 回答')
  const [q, r] = s.messages
  assert.equal(q.role, 'user')
  assert.equal(q.content, '你好', '正文 trim')
  assert.deepEqual(q.files, [])
  assert.equal(q.parentId, null)
  assert.equal(s.rootMessageId, q.id, '根指针指向首条提问')
  assert.equal(r.role, 'assistant')
  assert.equal(r.parentId, q.id)
  assert.equal(q.selectedChildId, r.id)
  assert.equal(r.model, getModel(), '回复快照记录当前默认模型')
  assert.equal(r.thinking, true, '回复快照记录专家模式')
  assert.equal(r.search, true, '回复快照记录智能搜索')
  assert.equal(r.prefix, true)
  assert.ok(s.createdAt >= before && s.updatedAt === q.createdAt, 'createdAt/updatedAt 同一时刻取自提问')
  assert.equal(state().sessions[0].id, id, '会话列表置顶')
  assert.equal(getDraft(null).text, '', '成功发送后清空新会话草稿')
  renameSession(id, 'p2-7e')
  await awaitIdle(id)
  assert.deepEqual(pathOf(id), ['user:你好', 'assistant:hi'])
  setChatMode('fast')
  setSearch(false)
})

test('[2] sendMessage 已有会话：parentId 取当前路径最后一条，旧分支不动', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1, a1] = visible(id)
  const before = session(id)
  await delay(5)
  setDraftText(id, 'Q2')
  nextAnswer = 'A2'
  assert.equal(sendMessage(id), true)
  const s = session(id)
  assert.equal(s.messages.length, before.messages.length + 2)
  const q2 = visible(id)[2]
  assert.equal(q2.content, 'Q2')
  assert.equal(q2.parentId, a1.id, '新提问挂在路径最后一条（A1）下')
  assert.equal(s.messages.find((m) => m.id === a1.id).selectedChildId, q2.id)
  assert.equal(s.rootMessageId, q1.id, '根不变')
  assert.equal(state().activeId, id)
  assert.ok(s.updatedAt > before.updatedAt, 'updatedAt 更新')
  assert.equal(getDraft(id).text, '')
  await awaitIdle(id)
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2'])
})

test('[3] sendMessage 附件：files 字段白名单（不含 blob）、pendingFiles 随落盘带出并累积', async () => {
  const id = await seed([['Q1', 'A1']])
  const a = attach(id, 'a.txt', 'Q2')
  nextAnswer = 'A2'
  let release
  globalThis.__saveGate = new Promise((resolve) => {
    release = resolve
  })
  try {
    globalThis.__saveFiles.length = 0
    assert.equal(sendMessage(id), true)
    const q2 = visible(id)[2]
    assert.deepEqual(
      q2.files,
      [{ id: a.id, serverId: 'srv-' + a.id.slice(4), name: 'a.txt', size: 3, isImage: false, mimeType: resolveMimeType(a.file) }],
      'files 只含白名单字段'
    )
    assert.equal('blob' in q2.files[0], false, '消息里不带 blob')
    assert.equal(JSON.stringify(savesOf(id).at(-1)).includes('blob'), false, '落盘的会话快照里没有 blob')
    assert.deepEqual(globalThis.__saveFiles.at(-1), [{ id: a.id, blob: true }], '原件经 saveSession 第二参数带出')
    await awaitIdle(id)

    // 第一次保存还没结束（卡住）：pendingFiles 未被清，下一轮的原件累积在后面
    const b = attach(id, 'b.txt', 'Q3')
    nextAnswer = 'A3'
    assert.equal(sendMessage(id), true)
    assert.deepEqual(
      globalThis.__saveFiles.at(-1),
      [{ id: a.id, blob: true }, { id: b.id, blob: true }],
      'pendingFiles 累积：旧原件在前、新原件在后'
    )
    await awaitIdle(id)
  } finally {
    release()
    globalThis.__saveGate = null
  }
  await delay(10)
  setDraftText(id, 'Q4')
  nextAnswer = 'A4'
  globalThis.__saveFiles.length = 0
  assert.equal(sendMessage(id), true)
  assert.equal(globalThis.__saveFiles.at(-1), null, '保存完成后 pendingFiles 已清空，无附件不再带原件')
  await awaitIdle(id)
})

test('[4] sendMessage 并发守卫：未就绪 / 导入中 / 删除中 / 流式中 / 未知会话 / 空草稿 → false，草稿保留、零副作用', async () => {
  const id = await seed([['Q1', 'A1']])
  const keep = async (label, run, draftKept = true) => {
    setDraftText(id, 'pending-text')
    assert.equal(await run(), false, label)
    if (draftKept) {
      assert.equal(getDraft(id).text, 'pending-text', `${label}：草稿不被清空（clearSentDraft 仅成功时调用）`)
    }
  }

  useChatStore.setState({ ready: false })
  await keep('未就绪', () => expectNoEffect(id, () => sendMessage(id)))
  useChatStore.setState({ ready: true })

  await keep('导入中', () => whileImporting(() => expectNoEffect(id, () => sendMessage(id))))
  // 删除完成会连带清掉该会话的草稿（clearDraft），所以这一支不断言草稿
  await keep('删除中', () => whileDeleting(id, () => expectNoEffect(id, () => sendMessage(id))), false)
})

test('[4b] sendMessage 守卫：流式中 / 未知会话 / 空草稿 → false；成功后才清草稿', async () => {
  const id = await seed([['Q1', 'A1']])
  // 流式中
  let release
  gate = new Promise((resolve) => {
    release = resolve
  })
  setDraftText(id, 'Q2')
  nextAnswer = 'A2'
  assert.equal(sendMessage(id), true)
  await waitStreaming(id)
  setDraftText(id, 'Q3')
  const streamingSnapshot = session(id)
  const streamingCalls = requests.length
  assert.equal(sendMessage(id), false, '流式中不能再发')
  assert.equal(session(id), streamingSnapshot, '被拒绝时会话同步不变')
  assert.equal(requests.length, streamingCalls)
  assert.equal(getDraft(id).text, 'Q3', '被拒绝时草稿保留')
  release()
  await awaitIdle(id)
  // 未知会话 id
  setDraftText('no-such-session', 'x')
  const total = globalThis.__saves.length
  assert.equal(sendMessage('no-such-session'), false)
  assert.equal(getDraft('no-such-session').text, 'x', '未知会话：草稿保留')
  assert.equal(globalThis.__saves.length, total)
  // 空草稿
  setDraftText(id, '   ')
  assert.equal(await expectNoEffect(id, () => sendMessage(id)), false, '空白草稿')
  // 成功才清空
  setDraftText(id, 'Q3')
  nextAnswer = 'A3'
  assert.equal(sendMessage(id), true)
  assert.equal(getDraft(id).text, '', '成功后草稿清空')
  await awaitIdle(id)
})

test('[5] regenerateReply：updatedAt 更新、新回答读当前开关、importing/deleting 守卫', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1, a1] = visible(id)
  assert.equal(a1.thinking, false)
  assert.equal(a1.search, false)
  const before = session(id)
  await delay(5)
  setChatMode('expert')
  setSearch(true)
  nextAnswer = 'A1-v2'
  regenerateReply(id)
  const s = session(id)
  assert.ok(s.updatedAt > before.updatedAt, 'updatedAt 更新')
  const [, newA] = visible(id)
  assert.notEqual(newA.id, a1.id)
  assert.equal(newA.parentId, q1.id)
  assert.equal(newA.thinking, true, '新回答快照用当前模式，不沿用旧回答')
  assert.equal(newA.search, true)
  assert.equal(newA.model, getModel())
  await awaitIdle(id)
  setChatMode('fast')
  setSearch(false)

  await whileImporting(() => expectNoEffect(id, () => regenerateReply(id)))
  const fresh = await seed([['QX', 'AX']])
  await whileDeleting(fresh, () => expectNoEffect(fresh, () => regenerateReply(fresh)))
})

test('[6] editMessage：updatedAt 更新、新回答读当前开关、importing/deleting 守卫返回 false', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1] = visible(id)
  const before = session(id)
  await delay(5)
  setChatMode('expert')
  nextAnswer = 'A1-edit'
  assert.equal(editMessage(id, q1.id, 'Q1-edit'), true)
  assert.ok(session(id).updatedAt > before.updatedAt, 'updatedAt 更新')
  assert.equal(visible(id)[1].thinking, true, '新回答快照读当前模式')
  assert.equal(visible(id)[0].createdAt >= before.updatedAt, true)
  await awaitIdle(id)
  setChatMode('fast')

  const q = visible(id)[0]
  assert.equal(await whileImporting(() => expectNoEffect(id, () => editMessage(id, q.id, 'x'))), false)
  const fresh = await seed([['QX', 'AX']])
  const qx = visible(fresh)[0]
  assert.equal(
    await whileDeleting(fresh, () => expectNoEffect(fresh, () => editMessage(fresh, qx.id, 'y'))),
    false
  )
})

test('[7] continueReply 回填与清理：缺省 model/thinking/search 用当前值，stopReason/error/stopDetails 清掉，updatedAt 更新', async () => {
  const id = await seed([['Q1', 'A1']])
  const [, a1] = visible(id)
  patchMessage(id, a1.id, {
    status: 'stopped',
    model: null,
    thinking: undefined,
    search: undefined,
    stopReason: 'max_tokens',
    stopDetails: { type: 'x' },
    error: { kind: 'network', message: 'boom' },
  })
  const before = session(id)
  await delay(5)
  setChatMode('expert')
  setSearch(true)
  nextAnswer = '续写'
  requests.length = 0
  continueReply(id, a1.id)
  const s = session(id)
  const r = s.messages.find((m) => m.id === a1.id)
  assert.equal(s.messages.length, before.messages.length, '续写不新增消息，原地继续')
  assert.equal(r.model, getModel(), 'model 缺省回填默认模型')
  assert.equal(r.thinking, true, 'thinking 缺省回填当前开关')
  assert.equal(r.search, true, 'search 缺省回填当前开关')
  assert.equal(r.stopReason, undefined)
  assert.equal(r.stopDetails, undefined)
  assert.equal(r.error, undefined)
  assert.equal(r.parentId, before.messages.find((m) => m.id === a1.id).parentId, '保留树位置')
  assert.deepEqual(r.blocks.slice(0, before.messages[1].blocks.length), before.messages[1].blocks, '原块保留')
  assert.ok(s.updatedAt > before.updatedAt, 'updatedAt 更新')
  await awaitIdle(id)
  assert.equal(requests.length, 1)
  assert.equal(requestPath(requests[0]).at(-1), 'assistant:A1', '续写把原回答作为前缀')
  setChatMode('fast')
  setSearch(false)
})

test('[7b] continueReply：已记录的 model/thinking/search 不被当前设置覆盖', async () => {
  const id = await seed([['Q1', 'A1']])
  const [, a1] = visible(id)
  patchMessage(id, a1.id, { status: 'stopped', model: 'deepseek-custom-x', thinking: true, search: false })
  setChatMode('fast')
  setSearch(true)
  nextAnswer = '续'
  continueReply(id, a1.id)
  const r = session(id).messages.find((m) => m.id === a1.id)
  assert.equal(r.model, 'deepseek-custom-x')
  assert.equal(r.thinking, true)
  assert.equal(r.search, false)
  await awaitIdle(id)
  setSearch(false)
})

test('[8] continueReply 拒绝：非最后一条 / id 不符 / 不可续写 / 未知会话 / 流式中 / importing / deleting → 无副作用', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [, a1, q2, a2] = visible(id)
  patchMessage(id, a1.id, { status: 'stopped' })
  await expectNoEffect(id, () => continueReply(id, a1.id)) // 不是路径最后一条
  patchMessage(id, a2.id, { status: 'stopped' })
  await expectNoEffect(id, () => continueReply(id, q2.id)) // id 指向提问
  await expectNoEffect(id, () => continueReply(id, a1.id)) // id 不是最后一条
  await expectNoEffect(id, () => continueReply(id, 'no-such-message'))
  await expectNoEffect(id, () => continueReply('no-such-session', a2.id))
  patchMessage(id, a2.id, { status: 'done', stopReason: 'end_turn' })
  await expectNoEffect(id, () => continueReply(id, a2.id)) // 完整结束的回答不可续写
  patchMessage(id, a2.id, { status: 'stopped', stopReason: 'refusal' })
  await expectNoEffect(id, () => continueReply(id, a2.id)) // refusal 不可续写
  patchMessage(id, a2.id, { status: 'stopped', stopReason: undefined })
  await whileImporting(() => expectNoEffect(id, () => continueReply(id, a2.id)))
  await whileDeleting(id, () => expectNoEffect(id, () => continueReply(id, a2.id)))
})

test('[8b] continueReply 流式中无操作', async () => {
  const id = await seed([['Q1', 'A1']])
  const [, a1] = visible(id)
  patchMessage(id, a1.id, { status: 'stopped' })
  let release
  gate = new Promise((resolve) => {
    release = resolve
  })
  setDraftText(id, 'Q2')
  nextAnswer = 'A2'
  assert.equal(sendMessage(id), true)
  await waitStreaming(id)
  const snapshot = session(id)
  const calls = requests.length
  continueReply(id, a1.id)
  assert.equal(session(id), snapshot)
  assert.equal(requests.length, calls)
  release()
  await awaitIdle(id)
})

test('[9] selectMessageVersion：importing / deleting 守卫无操作（流式中与切换落盘见 chat-store-edit-branch）', async () => {
  const id = await seed([['Q1', 'A1']])
  const [q1] = visible(id)
  nextAnswer = 'A1e'
  assert.equal(editMessage(id, q1.id, 'Q1e'), true)
  await awaitIdle(id)
  await whileImporting(() => expectNoEffect(id, () => selectMessageVersion(id, q1.id)))
  await whileDeleting(id, () => expectNoEffect(id, () => selectMessageVersion(id, q1.id)))
})

test('[10] retryUpload：仅 error.kind==="upload" 可重试；保留回答位置，清 error，重新请求', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [, , , a2] = visible(id)
  // 没有错误 / 其它错误类型：无操作
  await expectNoEffect(id, () => retryUpload(id, a2.id))
  patchMessage(id, a2.id, { status: 'error', error: { kind: 'network', message: 'net' } })
  await expectNoEffect(id, () => retryUpload(id, a2.id))
  // 目标是提问 / 不存在 / 未知会话
  const q2 = visible(id)[2]
  patchMessage(id, a2.id, { status: 'error', error: { kind: 'upload', message: 'up', retryable: true } })
  await expectNoEffect(id, () => retryUpload(id, q2.id))
  await expectNoEffect(id, () => retryUpload(id, 'no-such-message'))
  await expectNoEffect(id, () => retryUpload('no-such-session', a2.id))
  await whileImporting(() => expectNoEffect(id, () => retryUpload(id, a2.id)))
  await whileDeleting(id, () => expectNoEffect(id, () => retryUpload(id, a2.id)))
})

test('[10b] retryUpload 成功路径：同一条回答原地重试，历史 = 提问之前，落盘', async () => {
  const id = await seed([
    ['Q1', 'A1'],
    ['Q2', 'A2'],
  ])
  const [, , q2, a2] = visible(id)
  // 真实的上传失败没有任何回答块（请求没发出）；现状：retryUpload 不清块，只清 error/status
  patchMessage(id, a2.id, {
    status: 'error',
    blocks: [],
    error: { kind: 'upload', message: 'up', retryable: true },
  })
  const before = session(id)
  const parentId = before.messages.find((m) => m.id === a2.id).parentId
  const saves = savesOf(id).length
  requests.length = 0
  nextAnswer = 'A2-retried'
  retryUpload(id, a2.id)
  const r = session(id).messages.find((m) => m.id === a2.id)
  assert.equal(session(id).messages.length, before.messages.length, '不新增消息')
  assert.equal(r.error, undefined, 'error 被清')
  assert.ok(r.status === 'pending' || r.status === 'streaming')
  assert.equal(r.parentId, parentId, '树位置保留')
  assert.equal(savesOf(id).length >= saves + 1, true, '立刻落盘')
  assert.equal(session(id).updatedAt, before.updatedAt, 'retryUpload 不改 updatedAt（现状）')
  await awaitIdle(id)
  assert.equal(requests.length, 1)
  assert.deepEqual(requestPath(requests[0]), ['user:Q1', 'assistant:A1', 'user:Q2'], '历史到提问为止')
  assert.deepEqual(pathOf(id), ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2-retried'])
  assert.equal(q2.id, visible(id)[2].id)
})

test('[11] stopReply：未知会话不抛错；流式中停止后回复 status==="stopped" 并落盘', async () => {
  assert.doesNotThrow(() => stopReply('no-such-session'))
  const id = await seed([['Q1', 'A1']])
  setDraftText(id, 'Q2')
  gate = new Promise(() => {})
  assert.equal(sendMessage(id), true)
  await waitStreaming(id)
  const saves = savesOf(id).length
  stopReply(id)
  await awaitIdle(id)
  const last = visible(id).at(-1)
  assert.equal(last.role, 'assistant')
  assert.equal(last.status, 'stopped')
  assert.equal(isStreaming(id), false)
  assert.ok(savesOf(id).length > saves, '停止后落盘')
  assert.equal(savesOf(id).at(-1).messages.at(-1).status, 'stopped')
})
