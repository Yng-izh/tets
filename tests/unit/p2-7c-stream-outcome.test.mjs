// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7c：流结局判定（重试 + 错误落盘）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p2-7c-stream-outcome.test.mjs
//
// 分两段：
//   [A] 特征测试：真实 store / client / errors 代码，只把 fetch、IndexedDB、Capacitor 换成替身。
//       先对旧代码跑绿，搬运前后都必须是绿的（锁住 streamReply 的错误收尾口径）。
//   [B] 纯函数：pure/streamOutcome.ts（搬运之后才追加）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatFakeDb, inlineModule, installChatEnv } from '../helpers/dom-env.mjs'

// 假 db 只改一处：loadFile 给一个 Blob，让「附件补传」阶段真的走到上传请求
const fakeDbSource = decodeURIComponent(chatFakeDb().slice('data:text/javascript,'.length)).replace(
  'export const loadFile = async () => undefined',
  'export const loadFile = async () => new Blob(["x"], { type: "text/plain" })'
)
installChatEnv({ db: inlineModule(fakeDbSource) })

globalThis.__API_ORIGIN__ = 'https://api.test.invalid'
globalThis.INTERNAL_BUILD = false
globalThis.__INTERNAL_BUILD__ ??= true
globalThis.__log = { records: [], events: [], actions: [] }
const memory = new Map()
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => void memory.set(key, String(value)),
  removeItem: (key) => void memory.delete(key),
}
const realSetTimeout = globalThis.setTimeout
globalThis.requestAnimationFrame = (cb) => realSetTimeout(cb, 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.window = { addEventListener() {}, removeEventListener() {} }

const { ApiError, setRequestTimeout } = await import('../../src/services/api/client.ts')
const { classifyApiError } = await import('../../src/services/api/errors.ts')
const { classifyKeyFailure } = await import('../../src/services/api/keyFailure.ts')
const { setApiKey, setProviderKind } = await import('../../src/services/api/apiConfig.ts')
const { setDraftText } = await import('../../src/services/chat/drafts.ts')
const { useSettings } = await import('../../src/services/settings.ts')
const { pinLocale } = await import('../helpers/locale.mjs')
const store = await import('../../src/services/chat/store.ts')
const { useChatStore, initChat, sendMessage, regenerateReply } = store
assert.equal(pinLocale(useSettings), 'zh-CN')
// 默认渠道随构建（内部构建是 OpenAI 协议）；本文件的 SSE 帧是 Anthropic 协议，固定用 deepseek 官方渠道
setProviderKind('deepseek')

const delay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
const encoder = new TextEncoder()

// ---- Anthropic 风格 SSE 帧（默认渠道 deepseek 走这条协议） ----
const sse = (events) =>
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('')
const startFrames = [
  ['message_start', { type: 'message_start', message: { usage: { input_tokens: 8, output_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '已出的半句' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
]
const deltaFrame = [
  'message_delta',
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
]
const stopFrame = ['message_stop', { type: 'message_stop' }]
const sseResponse = (body) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(body))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )
const completeAnswer = () => sseResponse(sse([...startFrames, deltaFrame, stopFrame]))
const jsonError = (status, error) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

let calls = 0
let respond = () => completeAnswer()
globalThis.fetch = async (url, init) => {
  let body = {}
  try {
    body = JSON.parse(init?.body ?? '{}')
  } catch {
    body = {}
  }
  // 自动标题请求不算本轮回答
  if (typeof body?.max_tokens === 'number' && body.max_tokens <= 64) {
    return completeAnswer()
  }
  calls += 1
  return respond(String(url), body)
}

const waitIdle = async (sessionId) => {
  const deadline = Date.now() + 15000
  while (Object.hasOwn(useChatStore.getState().streaming, sessionId) && Date.now() < deadline) {
    await delay(5)
  }
  assert.equal(Object.hasOwn(useChatStore.getState().streaming, sessionId), false, '本轮必须收尾')
}
const lastReply = (sessionId) =>
  useChatStore.getState().sessionCache[sessionId].messages.filter((m) => m.role === 'assistant').at(-1)

/** 发一轮：fetch 的回应由 handler 决定；返回 { sessionId, reply, calls } */
const runRound = async (handler) => {
  respond = handler
  calls = 0
  setRequestTimeout(4000)
  await initChat()
  setApiKey('sk-test-7c-abcdef')
  setDraftText(null, '写点什么')
  assert.equal(sendMessage(null), true)
  const sessionId = useChatStore.getState().activeId
  await waitIdle(sessionId)
  return { sessionId, reply: lastReply(sessionId), calls }
}
const failureLog = () => __log.records.filter((r) => r.message === 'chat stream failed').at(-1)

// ======================= [A] 特征测试 =======================

test('[A1] interrupted + 已收到结束原因：判 done，没有 error', async () => {
  // 有 message_delta（stop_reason），缺 message_stop：请求层抛 interrupted，store 按「正常结束」收尾
  const { reply, calls: sent } = await runRound(() =>
    sseResponse(sse([...startFrames, deltaFrame]))
  )
  assert.equal(sent, 1, '已出过内容，不重发')
  assert.equal(reply.stopReason, 'end_turn')
  assert.equal(reply.status, 'done')
  assert.equal(reply.error, undefined)
})

test('[A1b] interrupted 但没有结束原因：仍是 error，kind=interrupted，带断流文案', async () => {
  const { reply, calls: sent } = await runRound(() => sseResponse(sse(startFrames)))
  assert.equal(sent, 1)
  assert.equal(reply.status, 'error')
  assert.equal(reply.error.kind, 'interrupted')
  assert.equal(reply.error.code, 'stream_interrupted')
  assert.deepEqual(reply.error.localMessage, { key: 'replyStreamInterrupted' })
})

test('[A2] 401 → apiKeyRejected，并落 keyFailure（用当次的 Key 判）', async () => {
  const { reply, calls: sent } = await runRound(() =>
    jsonError(401, { message: 'Authentication Fails, invalid api key', type: 'authentication_error' })
  )
  assert.equal(sent, 1)
  assert.equal(reply.status, 'error')
  assert.equal(reply.error.kind, 'http')
  assert.equal(reply.error.status, 401)
  assert.deepEqual(reply.error.localMessage, { key: 'apiKeyRejected' })
  assert.equal(reply.error.upstreamCode, 'authentication_error')
  const expected = classifyKeyFailure({
    status: 401,
    code: 'authentication_error',
    message: reply.error.message,
    apiKey: 'sk-test-7c-abcdef',
  })
  assert.deepEqual(reply.error.keyFailure, expected)
  assert.equal(expected.tail, 'cdef')
  assert.equal(failureLog().fields['ui.condition'], 'unauthorized')
  assert.equal(failureLog().fields['ui.notice'], 'apiKeyRejected')
})

test('[A2] 上下文超限 → replyContextLimit；不落 keyFailure', async () => {
  const { reply } = await runRound(() =>
    jsonError(400, { message: 'context_length_exceeded: prompt is too long' })
  )
  assert.deepEqual(reply.error.localMessage, { key: 'replyContextLimit' })
  assert.equal(reply.error.status, 400)
  assert.equal('keyFailure' in reply.error, false)
  assert.equal(failureLog().fields['ui.notice'], 'replyContextLimit')
})

test('[A2] 额度不足 → replyInsufficientBalance，upstreamCode 落盘', async () => {
  const { reply } = await runRound(() =>
    jsonError(402, { message: 'Insufficient Balance', code: 'insufficient_balance' })
  )
  assert.deepEqual(reply.error.localMessage, { key: 'replyInsufficientBalance' })
  assert.equal(reply.error.status, 402)
  assert.equal(reply.error.upstreamCode, 'insufficient_balance')
  assert.equal('keyFailure' in reply.error, false)
  assert.equal(failureLog().fields['billing.quota'], 'exhausted')
})

test('[A3] 落盘字段逐项：upstream_returned_html 的 code / detail / localMessage / status', async () => {
  const { reply } = await runRound(
    () =>
      new Response('<html><body>gateway home</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
  )
  assert.equal(reply.status, 'error')
  assert.equal(reply.error.kind, 'protocol')
  assert.equal(reply.error.status, 200)
  assert.equal(reply.error.code, 'upstream_returned_html')
  assert.match(reply.error.detail, /^content-type: text\/html; charset=utf-8\n<html>/)
  assert.deepEqual(reply.error.localMessage, { key: 'upstreamReturnedHtml' })
  assert.equal('upstreamCode' in reply.error, false)
  assert.equal('keyFailure' in reply.error, false)
})

test('[A3] 落盘字段逐项：429 + insufficient_quota 的 upstreamCode；普通 http 错误没有多余字段', async () => {
  const quota = await runRound(() =>
    jsonError(429, { message: 'You exceeded your current quota', code: 'insufficient_quota' })
  )
  assert.equal(quota.reply.error.upstreamCode, 'insufficient_quota')
  assert.equal(quota.reply.error.status, 429)
  assert.equal('code' in quota.reply.error, false)
  assert.equal('detail' in quota.reply.error, false)
  // 400 参数错误：既无 upstreamCode 也无 keyFailure，localMessage 为空（走 reply.error 原文 + 分类渲染）
  const bad = await runRound(() => jsonError(400, { message: 'temperature must be <= 2' }))
  assert.equal(bad.reply.error.kind, 'http')
  assert.equal(bad.reply.error.status, 400)
  for (const field of ['upstreamCode', 'code', 'detail', 'keyFailure']) {
    assert.equal(field in bad.reply.error, false, `${field} 不该落盘`)
  }
  assert.equal(bad.reply.error.localMessage, undefined)
  assert.equal(failureLog().fields['ui.notice'], 'http')
})

test('[A3] 401 且 Key 本地格式不对：keyFailure.kind=format，不回显尾号', async () => {
  respond = () => jsonError(401, { message: 'invalid api key' })
  setRequestTimeout(4000)
  await initChat()
  setApiKey('sk-bad key\nwith-newline')
  setDraftText(null, '再来')
  assert.equal(sendMessage(null), true)
  const sessionId = useChatStore.getState().activeId
  await waitIdle(sessionId)
  const { keyFailure } = lastReply(sessionId).error
  assert.deepEqual(keyFailure, { kind: 'format', source: 'local', tail: '' })
})

test('[A4] 非 ApiError：kind=protocol，message 取 Error.message，无其他字段', async () => {
  // 响应对象缺 headers：请求层在 try 之外读 headers.get 抛 TypeError（不是 ApiError）
  const { reply, calls: sent } = await runRound(() => ({ ok: true, status: 200 }))
  // 非 ApiError 按「未知故障」可重试：用满上限后收尾（退避 1s + 2s，这条要几秒）
  assert.equal(sent, 1 + store.STREAM_RETRY_LIMIT)
  assert.equal(reply.status, 'error')
  assert.equal(reply.error.kind, 'protocol')
  assert.equal(typeof reply.error.message, 'string')
  assert.ok(reply.error.message.length > 0)
  assert.deepEqual(Object.keys(reply.error).sort(), ['kind', 'message'])
  assert.equal(failureLog().fields['ui.notice'], 'unknown')
  assert.equal(failureLog().fields['ui.condition'], classifyApiError(new TypeError('x')))
})

test('[A5] preparing 阶段（附件补传失败）：kind=upload，message 空，带 localMessage 与 retryable', async () => {
  const first = await runRound(() => completeAnswer())
  const { sessionId } = first
  const file = { id: 'f-7c', name: 'a.txt', size: 1, isImage: false, mimeType: 'text/plain' }
  useChatStore.setState((s) => ({
    sessionCache: {
      ...s.sessionCache,
      [sessionId]: {
        ...s.sessionCache[sessionId],
        messages: s.sessionCache[sessionId].messages.map((m) =>
          m.role === 'user' ? { ...m, files: [file] } : m
        ),
      },
    },
  }))
  const uploadUrls = []
  respond = (url) => {
    if (url.endsWith('/files')) {
      uploadUrls.push(url)
      return jsonError(400, { message: 'unsupported file' })
    }
    return completeAnswer()
  }
  calls = 0
  regenerateReply(sessionId)
  await waitIdle(sessionId)
  const reply = lastReply(sessionId)
  assert.equal(uploadUrls.length, 1, '上传请求发出过一次')
  assert.equal(calls, 1, '只有上传那一次请求，聊天请求没发出')
  assert.equal(reply.status, 'error')
  assert.equal(reply.error.kind, 'upload')
  assert.equal(reply.error.message, '')
  assert.deepEqual(reply.error.localMessage, { key: 'uploadFileStatusFailed' })
  assert.equal(reply.error.retryable, false)
  assert.deepEqual(Object.keys(reply.error).sort(), ['kind', 'localMessage', 'message', 'retryable'])
  assert.equal(failureLog().fields.stage, 'chat.upload')
})

// ======================= [B] 纯函数（pure/streamOutcome.ts） =======================
const outcome = await import('../../src/services/chat/pure/streamOutcome.ts')
const { isRetryableApiError } = await import('../../src/services/api/errors.ts')

test('[B1] store 仍导出 decideStreamRetry / STREAM_RETRY_LIMIT，行为与注入前一致', () => {
  assert.equal(typeof store.decideStreamRetry, 'function')
  const base = { error: new ApiError('network', 'x'), attempt: 0, receivedContent: false, aborted: false, fileRecovered: false }
  assert.equal(store.decideStreamRetry(base), 'retry')
  assert.equal(store.decideStreamRetry({ ...base, aborted: true }), 'aborted')
  assert.equal(store.decideStreamRetry({ ...base, receivedContent: true }), 'final')
  assert.equal(store.decideStreamRetry({ ...base, attempt: store.STREAM_RETRY_LIMIT }), 'final')
  assert.equal(store.decideStreamRetry({ ...base, error: new ApiError('http', 'bad', 400) }), 'final')
  assert.equal(store.decideStreamRetry({ ...base, error: new ApiError('http', 'bad', 400), fileRecovered: true }), 'retry')
})

test('[B2] createStreamRetryDecider：上限与可重试分类都来自注入', () => {
  const decide = outcome.createStreamRetryDecider({ limit: 2, isRetryable: (e) => e === 'ok' })
  const base = { error: 'ok', attempt: 0, receivedContent: false, aborted: false, fileRecovered: false }
  assert.equal(decide(base), 'retry')
  assert.equal(decide({ ...base, attempt: 1 }), 'retry')
  assert.equal(decide({ ...base, attempt: 2 }), 'final')
  assert.equal(decide({ ...base, error: 'no' }), 'final')
  assert.equal(decide({ ...base, error: 'no', fileRecovered: true }), 'retry')
  assert.equal(decide({ ...base, aborted: true, attempt: 9 }), 'aborted', 'abort 优先于上限')
})

const deps = (apiKey) => ({
  apiKey,
  classifyApiError,
  classifyKeyFailure,
  isApiError: (e) => e instanceof ApiError,
})

test('[B3] classifyFailure：401 / 额度 / 上下文超限的 notice 与 condition', () => {
  const k = classifyFailure401()
  assert.deepEqual(k.notice, { key: 'apiKeyRejected' })
  assert.equal(k.condition, 'unauthorized')
  assert.deepEqual(
    outcome.classifyFailure(new ApiError('http', 'x', 402, undefined, undefined, 'insufficient_balance'), deps('k')).notice,
    { key: 'replyInsufficientBalance' }
  )
  assert.deepEqual(
    outcome.classifyFailure(new ApiError('http', 'prompt is too long', 400), deps('k')).notice,
    { key: 'replyContextLimit' }
  )
  const own = { key: 'replyEmptyStream' }
  const interrupted = new ApiError('interrupted', own, undefined, 'stream_empty')
  assert.deepEqual(outcome.classifyFailure(interrupted, deps('k')).notice, own)
})
function classifyFailure401() {
  return outcome.classifyFailure(new ApiError('http', 'invalid', 401), deps('sk-0123456789abcdefgh'))
}

test('[B4] classifyFailure：replyError 字段逐项，且键集合不多不少', () => {
  const html = new ApiError('protocol', { key: 'upstreamReturnedHtml' }, 200, 'upstream_returned_html', 'content-type: text/html')
  const { replyError } = outcome.classifyFailure(html, deps('k'))
  assert.deepEqual(Object.keys(replyError).sort(), ['code', 'detail', 'kind', 'localMessage', 'message', 'status'])
  assert.equal(replyError.code, 'upstream_returned_html')
  assert.equal(replyError.detail, 'content-type: text/html')
  const quota = outcome.classifyFailure(new ApiError('http', 'q', 429, undefined, undefined, 'insufficient_quota'), deps('k')).replyError
  assert.equal(quota.upstreamCode, 'insufficient_quota')
  const auth = classifyFailure401().replyError
  assert.deepEqual(auth.keyFailure, { kind: 'rejected', source: 'status', tail: 'efgh' })
  assert.equal(auth.status, 401)
  // 没有 Key（空串）时跳过本地格式判定
  const noKey = outcome.classifyFailure(new ApiError('http', 'invalid', 401), deps('')).replyError
  assert.equal(noKey.keyFailure.kind, 'rejected')
  assert.equal(noKey.keyFailure.tail, '')
  const plain = outcome.classifyFailure(new ApiError('http', 'bad', 400), deps('k')).replyError
  assert.deepEqual(Object.keys(plain).sort(), ['kind', 'localMessage', 'message', 'status'])
  assert.equal(plain.localMessage, undefined)
})

test('[B5] classifyFailure：非 ApiError → protocol；isCompletedInterruption 只认 interrupted + stopReason', () => {
  assert.deepEqual(outcome.classifyFailure(new TypeError('boom'), deps('k')).replyError, { kind: 'protocol', message: 'boom' })
  assert.deepEqual(outcome.classifyFailure('plain', deps('k')).replyError, { kind: 'protocol', message: 'plain' })
  assert.equal(outcome.classifyFailure('plain', deps('k')).notice, undefined)
  const is = (e) => e instanceof ApiError
  const interrupted = new ApiError('interrupted', 'x')
  assert.equal(outcome.isCompletedInterruption(interrupted, 'end_turn', is), true)
  assert.equal(outcome.isCompletedInterruption(interrupted, undefined, is), false)
  assert.equal(outcome.isCompletedInterruption(new ApiError('stream', 'x'), 'end_turn', is), false)
  assert.equal(outcome.isCompletedInterruption(new Error('x'), 'end_turn', is), false)
  assert.equal(isRetryableApiError(interrupted), true)
})
