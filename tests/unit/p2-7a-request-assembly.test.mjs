// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7a：请求装配（system + messages）的特征测试。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/p2-7a-request-assembly.test.mjs
//
// 先固定旧行为（store.ts 内联的 toRequestBody），再把它搬到 pure/requestBody.ts 的 assembleRequest。
// 前半（[1]-[3]）走真实 store，抓 mock 上游收到的真实请求体，搬代码前后都必须绿：
//   [1] 支持 latest_reminder（deepseek）：system 恒等于 SYSTEM_PROMPT，messages 里的快照行原样保留
//   [2] 不支持（ours / OpenAI 协议）：system = SYSTEM_PROMPT + 换行 + 折叠后的快照行，messages 里没有快照行
//   [3] 折叠连接符按真实字节固定：是 0x0A（换行），不是字面反斜杠 + n；不得顺手改
//   [4] foldReminders：相邻重复只留一条、非快照行顺序不变（assembleRequest 的 fold 注入点）
//   [5] assembleRequest 直测：支持时原样返回且不调 fold；不支持时 SYSTEM_PROMPT + 换行 + 提醒行，fold 由调用方注入
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installChatHostStubs } from '../helpers/chat-host-stubs.mjs'

installChatHostStubs()

const { setApiKey, setProviderKind } = await import('../../src/services/api/apiConfig.ts')
const { setDraftText } = await import('../../src/services/chat/drafts.ts')
const { useChatStore, initChat, sendMessage, renameSession } = await import(
  '../../src/services/chat/store.ts'
)
const { SYSTEM_PROMPT, assembleRequest } = await import('../../src/services/chat/pure/requestBody.ts')
const { foldReminders } = await import('../../src/services/chat/reply.ts')

const realSetTimeout = globalThis.setTimeout
const encoder = new TextEncoder()
const sse = (payload) => `data: ${JSON.stringify(payload)}\n\n`

/** Anthropic 协议（deepseek）的 SSE */
const anthropicStream = (text) => () =>
  new Response(
    new ReadableStream({
      start(controller) {
        const send = (payload) => controller.enqueue(encoder.encode(sse(payload)))
        send({
          type: 'message_start',
          message: {
            id: 'msg-7a',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-flash',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        })
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
        send({ type: 'content_block_stop', index: 0 })
        send({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 5 },
        })
        send({ type: 'message_stop' })
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

/** OpenAI 协议（ours）的 SSE */
const openaiStream = (text) => () =>
  new Response(
    new ReadableStream({
      start(controller) {
        const send = (payload) => controller.enqueue(encoder.encode(sse(payload)))
        send({ id: 'chatcmpl-7a', choices: [{ index: 0, delta: { role: 'assistant' } }] })
        send({ id: 'chatcmpl-7a', choices: [{ index: 0, delta: { content: text } }] })
        send({ id: 'chatcmpl-7a', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

let streamFor = anthropicStream
let answer = null
const requests = []

globalThis.fetch = async (_url, init) => {
  const raw = typeof init?.body === 'string' ? init.body : ''
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    body = {}
  }
  // 自动标题请求带 max_tokens，走另一套体，与本题无关
  if (body?.max_tokens !== undefined) {
    return streamFor('会话标题')()
  }
  requests.push({ raw, body })
  return answer()
}

const delay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
const awaitIdle = async (sessionId, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!Object.hasOwn(useChatStore.getState().streaming, sessionId)) {
      return
    }
    await delay(2)
  }
  throw new Error('本轮没有收尾，测试无法继续')
}

const useChannel = (kind) => {
  setProviderKind(kind)
  streamFor = kind === 'ours' || kind === 'openai' ? openaiStream : anthropicStream
}

/** 起一个会话发两轮，返回第二轮的请求（带第一轮历史，所以 messages 里有快照行） */
const runTwoRounds = async (kind) => {
  await initChat()
  setApiKey('sk-test-7a')
  useChannel(kind)
  requests.length = 0
  let id = null
  for (const text of ['第一问', '第二问']) {
    setDraftText(id, text)
    answer = streamFor(`答：${text}`)
    assert.equal(sendMessage(id), true, `${text} 应能发出去`)
    if (!id) {
      id = useChatStore.getState().activeId
      assert.ok(id, '第一轮应新建会话')
      await awaitIdle(id)
      renameSession(id, '7a')
      continue
    }
    await awaitIdle(id)
  }
  assert.equal(requests.length, 2, '两轮应各发一次问答请求')
  return requests[1]
}

const reminderRows = (messages) => messages.filter((message) => message.role === 'latest_reminder')

test('[1] 支持 latest_reminder（deepseek）：system 恒等于 SYSTEM_PROMPT，快照行原样留在 messages', async () => {
  const { body } = await runTwoRounds('deepseek')
  assert.equal(body.system, SYSTEM_PROMPT)
  const rows = reminderRows(body.messages)
  assert.ok(rows.length >= 1, '第二轮请求的 messages 里应带快照行')
  assert.equal(body.messages.at(-1).role, 'user')
  assert.equal(body.messages.at(-1).content, '第二问')
})

/** ours 走 OpenAI 协议：system 被适配器放到 messages 头部的 {role:'system'} 行 */
const openaiSystem = (body) => {
  assert.equal(body.system, undefined, 'OpenAI 请求体没有顶层 system 字段')
  const [head, ...rest] = body.messages
  assert.equal(head.role, 'system', 'messages 头部应是 system 行')
  return { system: head.content, rest }
}

test('[2] 不支持（ours）：system = SYSTEM_PROMPT + 换行 + 折叠后的快照行，messages 里没有快照行', async () => {
  const { body } = await runTwoRounds('ours')
  const { system, rest } = openaiSystem(body)
  assert.equal(reminderRows(rest).length, 0, 'messages 里不应再有 latest_reminder')
  assert.deepEqual(
    rest.map((message) => message.role),
    ['user', 'assistant', 'user']
  )
  assert.ok(system.startsWith(SYSTEM_PROMPT + '\n'), 'system 以 SYSTEM_PROMPT + 换行开头')
  const reminderPart = system.slice(SYSTEM_PROMPT.length + 1)
  assert.ok(reminderPart.length > 0, '快照内容应折进 system')
  // 同一天的两轮快照相同，相邻重复只留一条：折叠后只有一行快照
  assert.equal(reminderPart.includes('\n'), false)
  assert.equal(reminderPart.split(',').length >= 5, true, '快照仍是五段逗号分隔')
  assert.equal(rest.at(-1).content, '第二问')
})

test('[3] 折叠连接符按真实字节固定：0x0A 换行，不是字面反斜杠 + n', async () => {
  const { body } = await runTwoRounds('ours')
  const { system } = openaiSystem(body)
  const bytes = Buffer.from(system, 'utf8')
  const promptBytes = Buffer.from(SYSTEM_PROMPT, 'utf8').length
  assert.equal(bytes[promptBytes], 0x0a, 'SYSTEM_PROMPT 之后的第一个字节必须是 0x0A')
  assert.equal(system.includes('\\'), false, 'system 里不应出现字面反斜杠')
})

test('[4] foldReminders：相邻重复只留一条，其它消息顺序不变', () => {
  const messages = [
    { role: 'latest_reminder', content: 'A' },
    { role: 'user', content: 'u1' },
    { role: 'latest_reminder', content: 'A' },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
    { role: 'latest_reminder', content: 'B' },
    { role: 'user', content: 'u2' },
  ]
  const folded = foldReminders(messages)
  assert.deepEqual(folded.reminders, ['A', 'B'])
  assert.deepEqual(
    folded.messages.map((message) => message.role),
    ['user', 'assistant', 'user']
  )
  assert.equal([SYSTEM_PROMPT, ...folded.reminders].join('\n'), `${SYSTEM_PROMPT}\nA\nB`)
})

test('[5] assembleRequest：支持时原样返回且不调 fold；不支持时折进 system', () => {
  const messages = [
    { role: 'latest_reminder', content: 'A' },
    { role: 'user', content: 'u1' },
    { role: 'latest_reminder', content: 'B' },
    { role: 'user', content: 'u2' },
  ]
  let called = 0
  const spy = (input) => {
    called += 1
    return foldReminders(input)
  }
  const kept = assembleRequest({
    supportsLatestReminder: true,
    systemPrompt: SYSTEM_PROMPT,
    messages,
    fold: spy,
  })
  assert.equal(kept.system, SYSTEM_PROMPT)
  assert.equal(kept.messages, messages, 'messages 原样（同一引用）')
  assert.equal(called, 0)

  const folded = assembleRequest({
    supportsLatestReminder: false,
    systemPrompt: SYSTEM_PROMPT,
    messages,
    fold: spy,
  })
  assert.equal(called, 1)
  assert.equal(folded.system, `${SYSTEM_PROMPT}\nA\nB`)
  assert.equal(Buffer.from(folded.system)[Buffer.from(SYSTEM_PROMPT).length], 0x0a)
  assert.deepEqual(folded.messages, [
    { role: 'user', content: 'u1' },
    { role: 'user', content: 'u2' },
  ])
  assert.equal(messages.length, 4, '入参不被改动')

  const none = assembleRequest({
    supportsLatestReminder: false,
    systemPrompt: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: 'x' }],
    fold: spy,
  })
  assert.equal(none.system, SYSTEM_PROMPT, '没有快照行时 system 不多出换行')
})
