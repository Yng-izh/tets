// [layer: unit | 纯 Node，零浏览器，不发网络请求 | 耗时: <5s]
// T4 · P3 跨模块集成链路 6：诊断 sink 的脱敏强度完全取决于注入的 redactor
//   P3-e 的 DiagnosticsSinkPort 自己不做脱敏，只调 options.redactor；
//   本文件用 P3-e2 修好的 redact 作为 redactor，验证导出包内无敏感串，并用「恒等 redactor」做负控。
//   node --experimental-transform-types --import ./tests/helpers/injected.mjs --test tests/unit/t4-diagnostics-sink.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createMemorySink } = await loadTsModule('src/services/diagnostics/memorySink.ts')
const { createRedactorPort } = await loadTsModule('src/services/diagnostics/ports.ts')
const { redact } = await loadTsModule('src/services/diagnostics/redact.ts')

const SK = 'sk-abcdefghij1234567890abcdef'
const EMAIL = 'alice@example.com'
const PATH = 'C:\\Users\\alice\\AppData\\Local\\jingluo\\secret.txt'
const TOKEN = 'tok-LIVE-9f8e7d6c5b4a'
/**
 * 敏感串清单：导出包里一个都不许出现。全是纯 ASCII，避开了 JSON 转义带来的形态差异；
 * `alice` / `AppData` 同时覆盖邮箱、本机路径两处来源。文件名 `secret.txt` 按设计保留，不作探针。
 */
const SECRETS = [SK, EMAIL, TOKEN, 'alice', 'AppData']

const events = () => [
  { level: 'error', msg: `upload failed: api_key=${SK}` },
  { level: 'warn', msg: `contact ${EMAIL} for help` },
  { level: 'info', msg: `wrote ${PATH}` },
  { level: 'debug', msg: 'request', meta: { url: `https://api.test/v1/chat?token=${TOKEN}`, 'http.status': 500 } },
  { level: 'error', msg: 'auth', meta: { apiKey: SK, 'key.fingerprint': 'host#abc' } },
]
const build = (redactor) => {
  let at = 1_700_000_000_000
  return createMemorySink({ capacity: 50, clock: () => (at += 1), redactor })
}
const fill = (sink) => { for (const e of events()) { sink.record(e) } }

test('链路6-a 注入 P3-e2 的 redact：导出包里没有任何敏感串，占位符齐全', () => {
  const sink = build(createRedactorPort(redact))
  fill(sink)
  const bundle = sink.export()
  assert.equal(bundle.format, 'diagnostics-text-bundle')
  assert.equal(bundle.count, events().length)
  for (const secret of SECRETS) {
    assert.ok(!bundle.text.includes(secret), `导出包泄漏了敏感串：${secret}`)
  }
  // sk- 先被打成 sk-***，随即被 api_key=*** 那条键规则收走 —— 两种都算脱敏成功
  assert.ok(/api_key=\*\*\*|sk-\*\*\*/.test(bundle.text), '密钥必须打码（api_key=*** 或 sk-***）')
  assert.ok(bundle.text.includes('[EMAIL]'), '邮箱应打成 [EMAIL]')
  assert.ok(bundle.text.includes('[PATH]'), '本机路径应打成 [PATH]/文件名')
  assert.ok(bundle.text.includes('token=***'), 'URL 里的 token 应打码')
  assert.ok(bundle.text.includes('[PATH]/secret.txt'), '路径只保留文件名')
})

test('链路6-a2 已修（原 KD 级）：敏感值在行尾时导出包仍是逐行合法 JSON', () => {
  // 原缺陷：export 把「已 JSON 序列化的每行」整段再过一次 redact，`键=值` 规则的 `[^&\s]*`
  // 会把 `api_key=***"}` 里的闭合引号与花括号一起吃掉 —— 下游按行 JSON.parse 会崩。
  // W4-D 把二次脱敏移到**序列化之前的结构化事件**上，闭合符不再被文本规则碰到。
  const sink = build(createRedactorPort(redact))
  fill(sink)
  const lines = sink.export().text.split('\n')
  assert.equal(lines.length, events().length)
  const broken = lines.filter((line) => {
    try { JSON.parse(line); return false } catch { return true }
  })
  assert.deepEqual(broken, [], '修复后：0 行解析失败（行尾密钥不再吞闭合引号与花括号）')
  for (const line of lines) {
    assert.ok(!line.endsWith('***'), `行尾是完整的，未被 *** 切断：${line}`)
  }
})

test('链路6-b 缓冲里从不留原文：flush 交给 writer 的批次同样已脱敏', async () => {
  const batches = []
  let at = 1
  const sink = createMemorySink({
    capacity: 20,
    clock: () => (at += 1),
    redactor: createRedactorPort(redact),
    writer: async (batch) => { batches.push(batch) },
  })
  fill(sink)
  const result = await sink.flush()
  assert.deepEqual(result, { ok: true, flushed: events().length })
  const shipped = JSON.stringify(batches)
  for (const secret of SECRETS) {
    assert.ok(!shipped.includes(secret), `writer 收到的批次泄漏了 ${secret}`)
  }
  assert.equal(sink.export().count, 0, 'flushed 之后缓冲应清空')
})

test('链路6-c 负控：换成恒等 redactor，同样的敏感串原样进导出包（强度只由注入项决定）', () => {
  const identity = { redact: (input) => input }
  const sink = build(identity)
  fill(sink)
  const bundle = sink.export()
  for (const secret of SECRETS) {
    assert.ok(bundle.text.includes(secret), `恒等 redactor 下必然原文泄漏：${secret}`)
  }
  assert.ok(!bundle.text.includes('[REDACTED]'), '恒等 redactor 连键维度兜底都没有：sink 自身零脱敏')
})

test('链路6-d 键维度兜底在 RedactorPort 的装配层，而不在 sink：文本函数失效时它仍然生效', () => {
  const sink = build(createRedactorPort((text) => text)) // 文本脱敏故意失灵
  fill(sink)
  const bundle = sink.export()
  // 值维度全漏（注入的文本函数没干活）
  assert.ok(bundle.text.includes(SK) && bundle.text.includes(EMAIL), '文本函数失灵 → 值维度必然泄漏')
  // 键维度仍生效：meta 的 apiKey 由 ports.ts 的 redactDeep 按键名整条丢弃
  assert.ok(bundle.text.includes('[REDACTED]'), '键名像密钥就整条丢弃，这一层在 createRedactorPort 里')
})

test('链路6-e 结论锚点：sink 自身不做任何脱敏，只把事件交给 redactor', () => {
  const calls = []
  const recording = { redact: (input) => { calls.push(typeof input === 'object' ? 'object' : 'string'); return input } }
  const sink = build(recording)
  sink.record({ level: 'info', msg: 'm', meta: { a: 'b' } })
  sink.export()
  // W4-D 后 export 也在**序列化之前**把结构化事件交给 redactor（不再对已序列化文本二次脱敏），
  // 所以两次都是对象；sink 依然零脱敏，强度仍完全由注入的 RedactorPort 决定。
  assert.deepEqual(calls, ['object', 'object'], 'record 与 export 都把事件对象交给 redactor，sink 不自己脱敏')
})
