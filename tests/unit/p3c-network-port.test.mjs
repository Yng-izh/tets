// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P3-c：NetworkPort 合同在两个适配器上一致。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3c-network-port.test.mjs
//   [Web]  createWebNetworkPort + 注入的假 fetch（真 Response、真 ReadableStream，没有真网络）
//   [Fake] createFakeNetworkPort（脚本回放）
//   [W/F]  两个适配器各自的补充：不引用 window、fake 的请求记录
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'
import { defineNetworkPortContract } from '../helpers/network-port-contract.mjs'
import { makeFakeStream, utf8 } from '../helpers/sse-fixtures.mjs'

installTsResolve()
const { NetworkError } = await loadTsModule('src/services/net/port.ts')
const { createWebNetworkPort } = await loadTsModule('src/services/net/web.ts')
const { createFakeNetworkPort } = await loadTsModule('src/services/net/fake.ts')
const { readServerSentEvents } = await loadTsModule('src/services/api/sse.ts')

const abortError = () => new DOMException('The operation was aborted.', 'AbortError')

/** 连接阶段：延时 / 出错 / 挂起，且都响应 signal */
const connect = (spec, signal) =>
  new Promise((resolve, reject) => {
    const conn = spec.connect ?? {}
    const onAbort = () => reject(abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    if (conn.error) {
      reject(conn.error)
    } else if (!conn.hang) {
      setTimeout(resolve, conn.delayMs ?? 0)
    }
  })

const toHelperSteps = (steps = []) =>
  steps.map((step) => (typeof step === 'object' && 'delayMs' in step ? { delay: step.delayMs } : step))

const webHarness = {
  create: (spec) => {
    const log = []
    const fakeFetch = async (url, init) => {
      log.push({ url, method: init.method, headers: init.headers, body: init.body })
      if (init.signal?.aborted) {
        throw abortError()
      }
      await connect(spec, init.signal)
      const { stream } = makeFakeStream(toHelperSteps(spec.steps))
      return new Response(stream, { status: spec.status ?? 200, headers: spec.headers })
    }
    return { port: createWebNetworkPort({ fetch: fakeFetch }), seen: () => log }
  },
}

const fakeHarness = {
  create: (spec) => {
    const fake = createFakeNetworkPort(() => spec)
    return { port: fake.port, seen: () => fake.requests }
  },
}

const common = { NetworkError, readServerSentEvents }
defineNetworkPortContract({ name: 'Web', harness: webHarness, ...common })
defineNetworkPortContract({ name: 'Fake', harness: fakeHarness, ...common })

test('[W1] net/ 源码不引用 window / document / navigator（经注入的 fetch 访问网络）', () => {
  const dir = `${ROOT}/src/services/net`
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 3)
  for (const name of files) {
    const code = readFileSync(`${dir}/${name}`, 'utf8')
    assert.ok(!/\b(window|document|navigator|localStorage|Capacitor)\b/.test(code), name)
  }
})

test('[F1] fake 适配器：handler 能按请求区分响应，并记录每个请求', async () => {
  const fake = createFakeNetworkPort((request) =>
    request.url.endsWith('/bad') ? { status: 500, steps: [utf8('boom')] } : { steps: [utf8('ok')] }
  )
  const good = await fake.port.fetchJson({ url: 'https://x.invalid/ok' }).catch((error) => error)
  assert.equal(good.kind, 'protocol', '"ok" 不是 JSON')
  const bad = await fake.port.fetchStream({ url: 'https://x.invalid/bad' }).catch((error) => error)
  assert.equal(bad.status, 500)
  assert.deepEqual(
    fake.requests.map((r) => r.url),
    ['https://x.invalid/ok', 'https://x.invalid/bad']
  )
})
