// [layer: unit | 纯 Node（真 Response / ReadableStream，不发网络请求） | 耗时: <10s]
// T4 · P3 跨模块集成链路 5：错误类型映射缺口
//   client.ts 的 ApiError(kind) / isHtmlResponse→protocol / 401→markKeyRejected
//   能不能映射到 P3-c 的 NetworkErrorKind(network|timeout|aborted|http-status|protocol)
//   本文件先跑出 P3-c 五种 kind 的真实形态，再逐项对表，把映射不上的项钉成断言。
//   node --experimental-transform-types --import ./tests/helpers/injected.mjs --test tests/unit/t4-error-mapping.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()
const { createFakeNetworkPort } = await loadTsModule('src/services/net/fake.ts')
const { NetworkError } = await loadTsModule('src/services/net/port.ts')

const readSrc = (p) => readFileSync(`${ROOT}/${p}`, 'utf8')
const kinds = (src, marker) => {
  const start = src.indexOf(marker)
  assert.ok(start >= 0, `源码里找不到 ${marker}`)
  const rest = src.slice(start + marker.length)
  const end = rest.search(/\n\nexport |\n\nconst |\n\n\/\*\*/)
  const block = end < 0 ? rest : rest.slice(0, end)
  return [...block.matchAll(/'([a-z-]+)'/g)].map((m) => m[1])
}

const netKinds = kinds(readSrc('src/services/net/port.ts'), 'export type NetworkErrorKind =')
const apiKinds = kinds(readSrc('src/services/api/client.ts'), 'export type ApiErrorKind =')

/** 逐项映射表：左边 ApiErrorKind，右边 P3-c 的 NetworkErrorKind。 */
const MAPPED = { network: 'network', timeout: 'timeout', http: 'http-status', protocol: 'protocol' }
/** 映射不上的项（运行时确实存在，但 P3-c 没有对应类别）。 */
const UNMAPPED = ['stream', 'interrupted', 'idle']

const run = async (fn) => fn().then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }))

test('链路5-a 枚举口径：P3-c 5 种 kind、ApiError 7 种 kind（源码为唯一依据，改了这里就红）', () => {
  assert.deepEqual(netKinds, ['network', 'timeout', 'aborted', 'http-status', 'protocol'])
  assert.deepEqual(apiKinds, ['http', 'stream', 'network', 'interrupted', 'protocol', 'timeout', 'idle'])
  assert.deepEqual([...Object.keys(MAPPED), ...UNMAPPED].sort(), [...apiKinds].sort(), '对表必须覆盖 ApiError 的全部 kind')
})

test('链路5-b P3-c 五种 kind 的真实形态（fake 端口实测，不靠读文档）', async () => {
  const seen = {}
  const preAborted = new AbortController(); preAborted.abort('user-stop')
  const cases = {
    network: { call: async () => createFakeNetworkPort(() => ({ connect: { error: new Error('ECONNRESET') } })).port.fetchStream({ url: 'https://api.test/x' }) },
    timeout: { call: async () => createFakeNetworkPort(() => ({ connect: { delayMs: 50 } })).port.fetchStream({ url: 'https://api.test/x', timeoutMs: 10 }) },
    aborted: { call: async () => createFakeNetworkPort(() => ({})).port.fetchStream({ url: 'https://api.test/x' }, { signal: preAborted.signal }) },
    'http-status': { call: async () => createFakeNetworkPort(() => ({ status: 500, headers: { 'content-type': 'text/plain' }, steps: ['boom'] })).port.fetchStream({ url: 'https://api.test/x' }) },
    protocol: { call: async () => createFakeNetworkPort(() => ({ status: 200, steps: ['<html>not json</html>'] })).port.fetchJson({ url: 'https://api.test/x' }) },
  }
  for (const [name, spec] of Object.entries(cases)) {
    const r = await run(spec.call)
    assert.equal(r.ok, false, `${name} 应该失败`)
    assert.ok(r.e instanceof NetworkError, `${name} 必须是 NetworkError，实际 ${r.e?.name}`)
    seen[name] = { kind: r.e.kind, status: r.e.status, bodyText: r.e.bodyText }
    assert.equal(r.e.kind, name)
  }
  assert.equal(seen['http-status'].status, 500)
  assert.equal(seen['http-status'].bodyText, 'boom', 'http-status 必须带正文预览')
  assert.equal(seen.network.status, undefined)
})

test('链路5-c 正向映射成立：network / timeout / http / protocol 四档一一对应', () => {
  for (const [apiKind, netKind] of Object.entries(MAPPED)) {
    assert.ok(netKinds.includes(netKind), `${apiKind} → ${netKind} 的落点必须存在`)
  }
  // http → http-status 是「压平」：P3-c 只给 status，401/402/413/429/5xx 的分档要上层再做（errors.ts classifyStatus）
  assert.ok(/'unauthorized'/.test(readSrc('src/services/api/errors.ts')), '状态码分档在 errors.ts，不在端口')
  assert.ok(/status === 401/.test(readSrc('src/services/api/errors.ts')))
})

test('链路5-d 映射不上：api 的 stream / interrupted / idle 这三个 kind 在 P3-c 里没有落点', () => {
  const missing = apiKinds.filter((k) => !(k in MAPPED))
  assert.deepEqual(missing.sort(), [...UNMAPPED].sort(), '缺口清单必须与源码一致')
  // stream：上游 SSE 错误帧（OpenAIStreamError）——端口/契约里没有任何「错误帧」概念
  assert.ok(/new ApiError\('stream', error\.message\)/.test(readSrc('src/services/api/client.ts')))
  // interrupted：流没走到 message_stop —— 端口只管字节流，不知道 SSE 语义
  assert.ok(/streamInterrupted/.test(readSrc('src/services/api/client.ts')))
  // idle：正文阶段空闲超时 —— P3-c 的 timeout 预算只覆盖到响应头（port.ts 有明确注释）
  assert.ok(/只覆盖「到响应头」/.test(readSrc('src/services/net/port.ts')))
  assert.ok(/StreamIdleTimeoutError/.test(readSrc('src/services/api/sse.ts')))
})

test('链路5-e 反向缺口：P3-c 的 aborted 在 ApiError 里没有对应 kind', () => {
  const reverse = netKinds.filter((k) => !Object.values(MAPPED).includes(k))
  assert.deepEqual(reverse, ['aborted'], '反向对不上的项必须只有 aborted')
  // 现状：调用方取消时 client.ts 原样抛出底层错误（不是 ApiError），所以上层没有「aborted」这一档
  assert.ok(
    /if \(callerSignal\?\.aborted\) \{\s*\n\s*throw error/.test(readSrc('src/services/api/client.ts')),
    'client.ts 取消路径原样抛原始错误'
  )
})

test('链路5-f isHtmlResponse 判 protocol：能映射到 protocol，但与 P3-c 的 protocol 语义不同', () => {
  const clientSrc = readSrc('src/services/api/client.ts')
  assert.ok(/'protocol',\s*\{\s*key: 'upstreamReturnedHtml' \}/s.test(clientSrc), '网页响应走 ApiError protocol')
  assert.ok(/includes\('text\/html'\)/.test(clientSrc), 'isHtmlResponse 按 content-type 判')
  // P3-c 的 protocol 只有一个含义：正文不是合法 JSON（settleJson）；网页判定不在端口里
  assert.ok(/response body is not valid JSON/.test(readSrc('src/services/net/call.ts')))
  assert.ok(!/text\/html/.test(readSrc('src/services/net/call.ts')), '端口不做 html 判定 —— 这条语义映射会丢信息')
})

test('链路5-g 401 → markKeyRejected 这条副作用在 P3-c 里没有钩子（接线必须自己补）', () => {
  assert.ok(/markKeyRejected\('request'\)/.test(readSrc('src/services/api/client.ts')), 'client.ts 在 401 上报')
  assert.ok(/markKeyRejected\('probe'\)/.test(readSrc('src/services/api/client.ts')), '探测路径也上报')
  for (const f of ['src/services/net/call.ts', 'src/services/net/web.ts', 'src/services/net/fake.ts', 'src/services/net/port.ts']) {
    const src = readSrc(f)
    assert.ok(!/markKeyRejected|keyRejection/.test(src), `${f} 不应引用 key 失效状态（端口保持无副作用）`)
  }
})
