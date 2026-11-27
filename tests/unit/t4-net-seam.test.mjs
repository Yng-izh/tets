// [layer: unit | 纯 Node（真 Response / ReadableStream，不发网络请求） | 耗时: <5s]
// T4 · P3 跨模块集成链路 4：NetworkPort（P3-c）与 sse.ts 对「response.body 为 null」的口径差异
//   P3-c 适配器：null 正文按空流处理（call.ts settleStream → wrapBody(raw.body ?? emptyBody())）
//   sse.ts   ：readServerSentEvents 直接 stream.getReader()，喂 null 是 TypeError
//   本文件把两边实际行为钉下来，并判断 P3-i 接线时会不会出问题。
//   node --experimental-transform-types --import ./tests/helpers/injected.mjs --test tests/unit/t4-net-seam.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()
const { createWebNetworkPort } = await loadTsModule('src/services/net/web.ts')
const { createFakeNetworkPort } = await loadTsModule('src/services/net/fake.ts')
const { readServerSentEvents } = await loadTsModule('src/services/api/sse.ts')

const silentFetch = (makeResponse) => createWebNetworkPort({ fetch: async () => makeResponse() })
const drain = async (stream) => {
  const reader = stream.getReader()
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) { break }
    bytes += value.length
  }
  return bytes
}
const collect = async (gen) => {
  const out = []
  for await (const event of gen) { out.push(event) }
  return out
}

test('链路4-a Web 适配器：200 + body=null → 不报错，得到一个空流（0 字节）', async () => {
  const port = silentFetch(() => new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
  const res = await port.fetchStream({ url: 'https://api.test/v1/chat' })
  assert.equal(res.status, 200)
  assert.ok(res.body, '端口保证 body 非 null')
  assert.equal(await drain(res.body), 0)
})

test('链路4-b sse.ts：直接喂 null 是 TypeError，不是「空流」', async () => {
  const error = await collect(readServerSentEvents(null)).then(() => null, (e) => e)
  assert.ok(error, 'readServerSentEvents(null) 必须抛错')
  assert.equal(error.name, 'TypeError', `实际：${error.name}: ${error.message}`)
})

test('链路4-c sse.ts：喂空流（0 字节）→ 0 个事件、不抛错 —— 与端口的「空流」形态一致', async () => {
  const empty = new ReadableStream({ start(c) { c.close() } })
  assert.deepEqual(await collect(readServerSentEvents(empty)), [])
  // 端口那条路上拿到的东西喂给 sse.ts 走的是这一支
  const port = silentFetch(() => new Response(null, { status: 200 }))
  const res = await port.fetchStream({ url: 'https://api.test/x' })
  assert.deepEqual(await collect(readServerSentEvents(res.body)), [])
  const fake = createFakeNetworkPort(() => ({ status: 200, steps: [] }))
  const fakeRes = await fake.port.fetchStream({ url: 'https://api.test/x' })
  assert.deepEqual(await collect(readServerSentEvents(fakeRes.body)), [])
})

test('链路4-d 现有客户端没有踩到这个差异：client.ts / autoTitle.ts 都先查 !response.body', () => {
  const clientSrc = readFileSync(`${ROOT}/src/services/api/client.ts`, 'utf8')
  const titleSrc = readFileSync(`${ROOT}/src/services/chat/autoTitle.ts`, 'utf8')
  const guards = clientSrc.match(/!response\.body \|\| !contentType\.includes\('text\/event-stream'\)/g) ?? []
  assert.equal(guards.length, 2, `client.ts 的两条流式路径都要有 body 守卫（实际 ${guards.length} 处）`)
  assert.ok(/!response\.body \|\| !contentType\.includes\('text\/event-stream'\)/.test(titleSrc), 'autoTitle.ts 也要有 body 守卫')
  // 守卫踩中的分支：null body → 按 protocol 错误处理（不是当空流放过去）
  assert.ok(/throw await readErrorResponse\(response, 'protocol', ''\)/.test(clientSrc), 'null body 必须落进 protocol 错误')
})

test('链路4-e 接线风险：端口把 null 归一成空流后，原守卫变死代码，空流只剩「0 帧」一条信号', () => {
  // 端口契约只有 { status, headers, body: ReadableStream }，没有「本来就没有正文」这个状态
  const portSrc = readFileSync(`${ROOT}/src/services/net/port.ts`, 'utf8')
  assert.ok(/body: ReadableStream<Uint8Array>/.test(portSrc), '端口 body 类型是非空流')
  assert.ok(!/body\??:.*\| null/.test(portSrc), '端口不回传 null body —— 接线后 !response.body 永不成立')
  // 因此 client.ts 里靠 !response.body 区分「网页/非 SSE」的那一支会失效，必须用 frames === 0 + content-type 兜住
  const clientSrc = readFileSync(`${ROOT}/src/services/api/client.ts`, 'utf8')
  assert.ok(/let frames = 0/.test(clientSrc), '空流判定依赖 frames 计数')
  assert.ok(/stream_empty/.test(clientSrc), 'frames 为 0 时必须落到 stream_empty（interrupted）')
})
