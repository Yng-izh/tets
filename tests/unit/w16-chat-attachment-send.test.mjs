// [layer: unit | 依赖: 内存 SQL 替身 | 耗时: <5s]
// W16：带附件发送——草稿清空时机、提问气泡上的文件卡片、落盘后重载仍有附件、
// 以及「提问只存用户文字、附件正文在请求组装时按 files[].id 取回注入」。
//
// 真机 v18/v20 复现：选 note-test.txt → 发送。①附件卡片发完还在输入框上方 ②提问气泡没有文件卡片
// ③（v20）冷启动重开会话，气泡正文是「【附件：note-test.txt】\n…\n\n用户文字」，整段正文进了气泡。
// 旧版对照（只读）：`src/services/chat/orchestrators/streamOrchestrator.ts:287-334`「同步接收成功才清空草稿」，
// `src/components/messages/UserMessage.tsx:69-80` 按 `message.files` 渲染 `MessageFile`，`content` 只有用户输入。
// 本文件不含真机结论（NOT_RUN）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { planSend, planRegenerate } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { createMemorySqliteDriver } = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const { createSqliteSessionRepository } = await loadTsModule('src/infrastructure/storage/sqlite/repository.ts')
const { createSqliteAttachmentRepository } = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const wiring = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const chatCore = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const chatModel = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const { createMobileChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')

const SHA = 'a'.repeat(64)
const NOTE_FILE = {
  id: `att:${SHA}`,
  serverId: '',
  name: 'note-test.txt',
  size: 35,
  isImage: false,
  mimeType: 'text/plain',
}
const NOTE_TEXT = 'hello attachment world\nsecond line'
const USER_TEXT = 'what_does_the_file_say'

const noteItem = (extra = {}) => ({
  attachmentId: 'tray-1',
  name: 'note-test.txt',
  kind: 'document',
  status: 'parsed',
  text: NOTE_TEXT,
  sha256: SHA,
  file: NOTE_FILE,
  ...extra,
})

const roundValue = (session, reply, status = 'done') => ({ session, reply, status, hasText: status === 'done' })

// ───────────────────────── 最小容器：只给带附件发送会碰的那几处

const attachmentPortFake = () => {
  const metas = new Map()
  const progress = new Map()
  return {
    metas,
    progress,
    port: {
      readMeta: async (id) => metas.get(id),
      writeMeta: async (meta) => void metas.set(meta.id, meta),
      saveParseProgress: async (value) => void progress.set(value.attachmentId, value),
      readParseProgress: async (id) => progress.get(id),
    },
  }
}

const fakeContainer = (sendImpl, calls, attachmentPort) => ({
  ports: {
    clock: { now: () => 1_000 },
    ids: { next: () => 'id-1' },
    features: {
      sessions: { store: { saveSession: async () => {} } },
      chat: { registry: {} },
      attachments: { port: attachmentPort },
    },
    adapters: { clipboardAudio: { writeText: async () => {} } },
    files: { writeBytes: async () => {} },
  },
  features: {
    chat: {
      send: async (input) => {
        calls.push(input)
        return sendImpl(input)
      },
    },
    sessions: {},
    messages: {},
  },
})

const okRound = (status = 'done') => ({
  ok: true,
  value: roundValue(
    { id: 's-1', title: '', createdAt: 1, updatedAt: 2, messages: [] },
    { id: 'a1', role: 'assistant', createdAt: 2, model: 'm', prefix: false, status, blocks: [] },
    status,
  ),
})

const makePorts = (sendImpl, attachmentPort = attachmentPortFake().port) => {
  const calls = []
  const ports = wiring.createChatScreenPorts(fakeContainer(sendImpl, calls, attachmentPort), { sessionId: null })
  return { ports, calls }
}

test('1. 发送成功：chat.send 收到的是用户原文 + files；正文进附件库；草稿清空', async () => {
  const fake = attachmentPortFake()
  const { ports, calls } = makePorts(() => okRound('done'), fake.port)
  ports.rich.setAttachments([noteItem()])

  const result = await ports.useCases.send(USER_TEXT)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, USER_TEXT, '提问落盘的 content 只能是用户输入，附件正文不能拼进去')
  assert.deepEqual(calls[0].files.map((file) => file.name), ['note-test.txt'])
  const stored = fake.progress.get(NOTE_FILE.id)
  assert.equal(stored?.done, true, '正文要以「已解析完」存进附件库')
  assert.equal(stored?.text, NOTE_TEXT)
  assert.equal(fake.metas.get(NOTE_FILE.id)?.name, 'note-test.txt', '外键要求 attachment_texts 之前先有元数据行')
  assert.deepEqual(ports.rich.getAttachments(), [], '消息入库之后草稿托盘必须清空')
})

test('2. 发送失败（请求没被接受 / 没入库 / 抛错 / 正文存不下）：附件保留，可原样重试', async () => {
  const rejected = makePorts(() => ({ ok: false, error: { code: 'chat-store-failed', message: '存储不可用' } }))
  rejected.ports.rich.setAttachments([noteItem()])
  assert.equal((await rejected.ports.useCases.send(USER_TEXT)).ok, false)
  assert.equal(rejected.ports.rich.getAttachments().length, 1, '失败不得吞掉草稿附件')

  const thrown = makePorts(() => {
    throw new Error('传输层炸了')
  })
  thrown.ports.rich.setAttachments([noteItem()])
  assert.equal((await thrown.ports.useCases.send('x')).ok, false)
  assert.equal(thrown.ports.rich.getAttachments().length, 1, '抛错同样保留草稿附件')

  const brokenStore = attachmentPortFake()
  brokenStore.port.saveParseProgress = async () => {
    throw new Error('disk full')
  }
  const noStore = makePorts(() => okRound(), brokenStore.port)
  noStore.ports.rich.setAttachments([noteItem()])
  const failed = await noStore.ports.useCases.send(USER_TEXT)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'attachment-text-store-failed')
  assert.equal(noStore.calls.length, 0, '正文存不下就不发：发出去模型也看不到文件')
  assert.equal(noStore.ports.rich.getAttachments().length, 1)
})

test('3. 一轮回复失败（离线 chat-round-error）：提问已入库 → 草稿清空，重试走 regenerate 复用原提问', async () => {
  const { ports } = makePorts(() => okRound('error'))
  ports.rich.setAttachments([noteItem()])
  const result = await ports.useCases.send(USER_TEXT)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'error')
  assert.deepEqual(ports.rich.getAttachments(), [], '提问（含附件）已经落盘，重试 = regenerate 原提问')
})

test('4. 没有 file 元数据的附件不会让待发气泡出现空卡片', () => {
  const { ports } = makePorts(() => okRound())
  ports.rich.setAttachments([noteItem({ file: undefined }), noteItem({ attachmentId: 'tray-2' })])
  const views = ports.pendingFiles()
  assert.equal(views.length, 1)
  assert.equal(views[0].name, 'note-test.txt')
  assert.equal(views[0].sizeBytes, 35)
  assert.equal(views[0].kind, 'doc')
})

test('5. 提交那一刻提问气泡就带上文件卡片；没有待发附件时 files 为空', async () => {
  const buildPorts = (pending) => ({
    sessionId: 's1',
    clock: { now: () => 1_000 },
    ids: { next: (() => { let n = 0; return () => `gen-${(n += 1)}` })() },
    ...(pending === undefined ? {} : { pendingFiles: () => pending }),
    useCases: {
      load: async () => ({ ok: true, session: null }),
      send: () => new Promise(() => {}),
      stop: async () => ({ ok: true, message: null }),
      regenerate: () => new Promise(() => {}),
      switchVersion: async () => ({ ok: false, code: 'x', message: 'x' }),
    },
  })

  const withFiles = chatCore.createChatScreenCore(
    buildPorts([{ id: 'att-1', name: 'note-test.txt', sizeBytes: 35, kind: 'doc', state: 'done' }]),
  )
  await withFiles.boot()
  withFiles.actions.draftChange(USER_TEXT)
  withFiles.actions.submit()
  const userBubble = withFiles.getSnapshot().messages.find((message) => message.role === 'user')
  assert.equal(userBubble.files.length, 1)
  assert.equal(userBubble.files[0].name, 'note-test.txt')
  withFiles.dispose()

  const plain = chatCore.createChatScreenCore(buildPorts(undefined))
  await plain.boot()
  plain.actions.draftChange('hi')
  plain.actions.submit()
  assert.deepEqual(plain.getSnapshot().messages.find((message) => message.role === 'user').files, [])
  plain.dispose()
})

// ───────────────────────── 整链：wiring → planSend → SQLite 落盘 → 重载 → 请求组装

const planPorts = () => {
  let n = 0
  return {
    clock: { now: () => 1_000 },
    ids: { next: () => `p-${(n += 1)}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'deepseek-chat' },
  }
}

const CANCEL = { cancelled: false, onCancel: () => () => {} }

/** 真 transport + 假网络：只抓请求体，然后让 fetchStream 抛错收场（不需要真的流）。 */
const captureBody = async (request, { attachments, log }) => {
  let body
  const network = {
    fetchStream: async (req) => {
      body = JSON.parse(req.body)
      throw new Error('stop-after-capture')
    },
    fetchJson: async () => {
      throw new Error('unused')
    },
  }
  const transport = createMobileChatTransport({
    network,
    baseUrl: 'http://example.test',
    readApiKey: () => 'key',
    attachments,
    log,
    streamBus: { emit: () => {}, subscribe: () => () => {} },
  })
  try {
    for await (const _ of transport.stream(request, CANCEL)) {
      void _
    }
  } catch {
    // 预期：fetchStream 抛的 stop-after-capture
  }
  assert.ok(body, '请求体必须被抓到')
  return body
}

const requestOf = (plan) => ({
  context: { history: plan.history, question: plan.question },
  switches: { model: 'deepseek-chat', thinking: false, search: false },
})

const makeChain = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1000 })
  const repo = createSqliteSessionRepository(driver, { now: () => 1000 })
  const attachmentRepo = createSqliteAttachmentRepository(driver, { now: () => 1000 })
  const logs = []
  const log = (event, detail) => logs.push({ event, detail })
  const bodies = []
  const ports = planPorts()
  const container = {
    ports: {
      clock: { now: () => 1_000 },
      ids: { next: () => 'unused' },
      features: {
        sessions: { store: repo },
        chat: { registry: {} },
        attachments: { port: attachmentRepo.ports },
      },
      adapters: { clipboardAudio: { writeText: async () => {} } },
      files: { writeBytes: async () => {} },
    },
    features: {
      chat: {
        // 与 runRound 同一顺序：planSend → 先落盘 → 再组装请求
        send: async ({ session, text, files }) => {
          const plan = planSend({ session, text, files }, ports)
          await repo.saveSession(plan.session)
          bodies.push(await captureBody(requestOf(plan), { attachments: attachmentRepo.ports, log }))
          return { ok: true, value: roundValue(plan.session, plan.reply, 'done') }
        },
      },
      sessions: {},
      messages: {},
    },
  }
  const screen = wiring.createChatScreenPorts(container, { sessionId: null })
  return { driver, repo, attachmentRepo, screen, bodies, logs, log, ports }
}

const lastUserContent = (body) => [...body.messages].reverse().find((message) => message.role === 'user').content
const INJECTED = `【附件：note-test.txt】\n${NOTE_TEXT}\n\n${USER_TEXT}`

test('6. (a) 发送后落盘：content === 用户原文，files 非空；重载后仍然如此，并能映射成气泡文件卡片', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  const sent = await chain.screen.useCases.send(USER_TEXT)
  assert.equal(sent.ok, true)

  const loaded = await chain.repo.loadSession(sent.session.id)
  const question = loaded.messages.find((message) => message.role === 'user')
  assert.equal(question.content, USER_TEXT, '气泡正文只剩用户文字')
  assert.equal(question.files.length, 1, '重载后提问的附件不能丢')
  assert.equal(question.files[0].name, 'note-test.txt')
  assert.equal(question.files[0].id, NOTE_FILE.id)
  assert.deepEqual(
    chatModel.toMessageFiles(question.files).map((card) => [card.name, card.kind, card.sizeBytes]),
    [['note-test.txt', 'doc', 35]],
  )
  assert.equal(chain.screen.rich.getAttachments().length, 0)
})

test('7. (b) 请求体里模型看到的 user 文本 = 附件正文在前、用户文字在后（格式不变）', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  await chain.screen.useCases.send(USER_TEXT)
  assert.equal(chain.bodies.length, 1)
  assert.equal(lastUserContent(chain.bodies[0]), INJECTED)
  assert.ok(lastUserContent(chain.bodies[0]).indexOf(NOTE_TEXT) < lastUserContent(chain.bodies[0]).indexOf(USER_TEXT))
  assert.deepEqual(chain.logs, [], '正常路径不该有 warn')
})

test('8. (c) regenerate 复用原提问，请求仍带附件正文；后续轮次里历史提问也带', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  const sent = await chain.screen.useCases.send(USER_TEXT)
  const session = await chain.repo.loadSession(sent.session.id)

  const plan = planRegenerate(session, sent.replyId, chain.ports)
  assert.ok(plan, 'planRegenerate 必须能找到原提问')
  const body = await captureBody(requestOf(plan), { attachments: chain.attachmentRepo.ports, log: chain.log })
  assert.equal(lastUserContent(body), INJECTED, 'regenerate 请求必须仍带附件正文')

  // 第二轮纯文字：历史里的第一条提问仍然要带正文（否则模型第二轮就忘了文件）
  const second = await chain.screen.useCases.send('follow_up')
  assert.equal(second.ok, true)
  const secondBody = chain.bodies.at(-1)
  assert.equal(secondBody.messages[0].content, INJECTED)
  assert.equal(lastUserContent(secondBody), 'follow_up')
})

test('9. (d) 旧格式 content（正文已拼进去）regenerate 不重复注入', async () => {
  const chain = await makeChain()
  const legacyContent = `【附件：note-test.txt】\nOLD_TEXT_IN_CONTENT\n\n${USER_TEXT}`
  const plan = planSend({ session: null, text: legacyContent, files: [NOTE_FILE] }, chain.ports)
  await chain.repo.saveSession(plan.session)
  // 附件库里即使有（新的）正文，旧消息也不能再注入第二遍
  // 元数据行已由 saveSession 建好（且被消息引用）：这里只能写正文，不能再 writeMeta（INSERT OR REPLACE 会撞 RESTRICT）
  await chain.attachmentRepo.ports.saveParseProgress({
    attachmentId: NOTE_FILE.id, cursor: 35, text: 'NEW_TEXT_FROM_STORE', carryHex: '', done: true,
  })
  const session = await chain.repo.loadSession(plan.session.id)
  const regenerate = planRegenerate(session, plan.reply.id, chain.ports)
  const body = await captureBody(requestOf(regenerate), { attachments: chain.attachmentRepo.ports, log: chain.log })
  const content = lastUserContent(body)
  assert.equal(content, legacyContent, '旧数据原样发送')
  assert.equal(content.split('【附件：').length - 1, 1, '只出现一次「【附件：」')
  assert.ok(!content.includes('NEW_TEXT_FROM_STORE'))
})

test('10. (e) 附件记录缺失 / 没解析完 / 读取抛错 / 没有读口：降级只发文字，warn，不抛', async () => {
  const chain = await makeChain()
  const plan = planSend({ session: null, text: USER_TEXT, files: [NOTE_FILE] }, chain.ports)
  await chain.repo.saveSession(plan.session)
  const session = await chain.repo.loadSession(plan.session.id)
  const regenerate = planRegenerate(session, plan.reply.id, chain.ports)

  const missing = await captureBody(requestOf(regenerate), { attachments: chain.attachmentRepo.ports, log: chain.log })
  assert.equal(lastUserContent(missing), USER_TEXT)
  assert.equal(chain.logs.length, 1)
  assert.equal(chain.logs[0].event, 'attachment-text-missing')
  assert.equal(chain.logs[0].detail.attachmentId, NOTE_FILE.id)
  assert.equal(chain.logs[0].detail.reason, 'record-missing')

  const halfDone = { readParseProgress: async () => ({ attachmentId: NOTE_FILE.id, cursor: 3, text: 'par', carryHex: '', done: false }) }
  const unfinishedLogs = []
  const unfinished = await captureBody(requestOf(regenerate), { attachments: halfDone, log: (e, d) => unfinishedLogs.push([e, d]) })
  assert.equal(lastUserContent(unfinished), USER_TEXT, '没解析完的正文不能半截注入')
  assert.equal(unfinishedLogs[0][1].reason, 'not-finished')

  const broken = { readParseProgress: async () => { throw new Error('db gone') } }
  const brokenLogs = []
  const brokenBody = await captureBody(requestOf(regenerate), { attachments: broken, log: (e, d) => brokenLogs.push([e, d]) })
  assert.equal(lastUserContent(brokenBody), USER_TEXT)
  assert.match(brokenLogs[0][1].reason, /read-failed: db gone/)

  const noReader = await captureBody(requestOf(regenerate), { attachments: undefined, log: () => {} })
  assert.equal(lastUserContent(noReader), USER_TEXT)
})

test('11. (f) 大文本不进气泡：重载后 content 长度 = 用户输入长度，但请求里仍是全文', async () => {
  const chain = await makeChain()
  const big = '大'.repeat(200_000)
  chain.screen.rich.setAttachments([noteItem({ text: big, file: { ...NOTE_FILE, size: 600_000 } })])
  const sent = await chain.screen.useCases.send(USER_TEXT)
  assert.equal(sent.ok, true)

  const loaded = await chain.repo.loadSession(sent.session.id)
  const question = loaded.messages.find((message) => message.role === 'user')
  assert.equal(question.content.length, USER_TEXT.length)
  assert.equal(question.files.length, 1)
  // 请求里是经预算裁过的正文（与此前同一个预算，超出部分带「已截断」说明），不是空的
  const requestText = lastUserContent(chain.bodies[0])
  assert.ok(requestText.startsWith('【附件：note-test.txt'))
  assert.ok(requestText.endsWith(`\n\n${USER_TEXT}`))
  assert.ok(requestText.length > USER_TEXT.length)
})

test('12. 同一份文件在后一条消息里再次发送：附件库行已被引用也不会撞外键、不丢正文', async () => {
  const chain = await makeChain()
  chain.screen.rich.setAttachments([noteItem()])
  const first = await chain.screen.useCases.send(USER_TEXT)
  assert.equal(first.ok, true)
  chain.screen.rich.setAttachments([noteItem()])
  const second = await chain.screen.useCases.send('again')
  assert.equal(second.ok, true, '第二次 persist 对已被引用的元数据行不能再 INSERT OR REPLACE')
  assert.equal(lastUserContent(chain.bodies[1]), `【附件：note-test.txt】\n${NOTE_TEXT}\n\nagain`)
  const progress = await chain.attachmentRepo.ports.readParseProgress(NOTE_FILE.id)
  assert.equal(progress.text, NOTE_TEXT)
})

// ───────────────────────── 壳层接线（源码钉住）

test('13. app/index.tsx：解析成功把 att:<sha256> 的 file 元数据写进待发附件；一轮结束时重读草稿', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../../apps/mobile/app/index.tsx', import.meta.url), 'utf8')
  assert.match(source, /patchAttachment\(attachmentId, \{[\s\S]{0,600}?file: \{[\s\S]{0,300}?id: `att:\$\{parsed\.sha256\}`[\s\S]{0,200}?name: picked\.name/)
  assert.match(
    source,
    /setAttachVersion\(\(v\) => v \+ 1\)\s*\n\s*\}, \[view\.messages\.length, view\.streaming, newChatNonce\]\)/,
    '只盯 messages.length 会在清空之前就读完，托盘停在旧草稿上',
  )
  const assembly = readFileSync(
    new URL('../../apps/mobile/src/shell/adapters/productionAssembly.ts', import.meta.url),
    'utf8',
  )
  assert.match(assembly, /attachments: attachments\.port,/, '请求组装要拿到附件库读口')
})
