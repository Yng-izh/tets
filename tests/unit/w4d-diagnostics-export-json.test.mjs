// [layer: unit | 纯 Node，零浏览器，不发网络请求 | 耗时: <1s]
//
// W4-D · G3 修复回归：诊断 sink 的 export() 必须是**合法 JSON**（每行一条），且脱敏不许变弱。
//
// 修前：export() 把已经序列化好的 JSON 文本整段再跑一遍文本脱敏规则，`键=值` 规则的值集合
// `[^&\s]*` 会吃到行尾的 `"}` → 导出包缺闭合引号与花括号，下游按行 JSON.parse 直接崩。
// 修后：纵深防御的第二次脱敏放在**序列化之前**（结构化事件上）。
//   node --import ./tests/helpers/injected.mjs tests/unit/w4d-diagnostics-export-json.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createMemorySink } = await loadTsModule('src/services/diagnostics/memorySink.ts')
const { createRedactorPort } = await loadTsModule('src/services/diagnostics/ports.ts')
const { redact } = await loadTsModule('src/services/diagnostics/redact.ts')

const makeSink = (capacity = 8) =>
  createMemorySink({ capacity, clock: () => 1700000000000, redactor: createRedactorPort(redact) })
const rows = (bundle) => bundle.text.split('\n')

test('G3 行尾密钥：msg 以 `api_key=` / `token=` 结尾时，导出包仍是逐行合法 JSON', () => {
  const sink = makeSink()
  sink.record({ level: 'error', msg: 'upload failed: api_key=sk-abcdefghijklmnopqrstuvwx' })
  sink.record({ level: 'error', msg: 'retry with token=TOKENDASHSECRET99' })
  sink.record({ level: 'warn', msg: 'again access_token=ACCSECRET456' })
  const bundle = sink.export()
  const parsed = rows(bundle).map((line) => JSON.parse(line))
  assert.equal(parsed.length, 3)
  assert.deepEqual(
    parsed.map((row) => row.level),
    ['error', 'error', 'warn']
  )
  assert.equal(parsed[0].msg, 'upload failed: api_key=***')
  assert.equal(parsed[1].msg, 'retry with token=***')
  assert.equal(parsed[2].msg, 'again access_token=***')
  // 结构完整：时间戳与字段名都还在（修前这些会被一起吞掉）
  for (const row of parsed) {
    assert.equal(row.t, 1700000000000)
    assert.equal(typeof row.msg, 'string')
  }
})

test('G3 带 meta 的行尾密钥：meta 与闭合括号不许被规则吃掉', () => {
  const sink = makeSink()
  sink.record({ level: 'error', msg: 'save failed password=hunter2SECRET', meta: { stage: 'db.save', attempt: 2 } })
  const [row] = rows(sink.export()).map((line) => JSON.parse(line))
  assert.equal(row.msg, 'save failed password=***')
  assert.deepEqual(row.meta, { stage: 'db.save', attempt: 2 })
})

test('G3 export 包外形不变：format / count / dropped / 每行一条', () => {
  const sink = makeSink(4)
  for (let i = 1; i <= 6; i += 1) {
    sink.record({ level: 'info', msg: `m${i}` })
  }
  const bundle = sink.export()
  assert.equal(bundle.format, 'diagnostics-text-bundle')
  assert.equal(bundle.count, 4)
  assert.equal(bundle.dropped, 2)
  const parsed = rows(bundle).map((line) => JSON.parse(line))
  assert.deepEqual(
    parsed.map((row) => row.msg),
    ['m3', 'm4', 'm5', 'm6']
  )
})

test('脱敏未削弱（A 类字段）：api key / token / 邮箱 / 路径 / JWT 原文一律不出现在导出包里', () => {
  const sink = makeSink()
  const secrets = [
    'sk-abcdefghijklmnopqrstuvwx',
    'TOKENDASHSECRET99',
    'alice@example.com',
    'zhangsan',
    'eyJhbGciOiJIUzI1NiJ9',
  ]
  sink.record({
    level: 'error',
    msg: `k sk-${secrets[0]} mail ${secrets[2]} at C:\\Users\\${secrets[3]}\\notes\\a.txt token=${secrets[1]} jwt ${secrets[4]}.eyJzdWIiOiIxIn0.abcdefghijklmnopqrstuvwxyz012345`,
    meta: { apiKey: 'METASECRET', token: 'METATOKEN', stage: 'net.request', role: 'user' },
  })
  const bundle = sink.export()
  for (const secret of [...secrets, 'METASECRET', 'METATOKEN']) {
    assert.ok(!bundle.text.includes(secret), `导出包不许出现 ${secret}`)
  }
  const [row] = rows(bundle).map((line) => JSON.parse(line))
  assert.ok(row.msg.includes('sk-***'))
  assert.ok(row.msg.includes('[EMAIL]'))
  assert.ok(row.msg.includes('[PATH]'))
  assert.ok(row.msg.includes('[TOKEN]'))
  assert.ok(row.msg.includes('token=***'))
  assert.deepEqual(row.meta, { apiKey: '[REDACTED]', token: '[REDACTED]', stage: 'net.request', role: 'user' })
})

test('脱敏未削弱（载荷省略）：messages / content / prompt 整段省略仍生效且导出包仍可解析', () => {
  const sink = makeSink()
  sink.record({
    level: 'error',
    msg: 'POST /v1/chat failed {"model":"m","messages":[{"role":"user","content":"CHATBODYSECRET"}]}',
  })
  sink.record({ level: 'error', msg: '{"prompt":"PROMPTSECRET"}' })
  const bundle = sink.export()
  assert.ok(!bundle.text.includes('CHATBODYSECRET'))
  assert.ok(!bundle.text.includes('PROMPTSECRET'))
  assert.ok(bundle.text.includes('[Private payload omitted]'))
  for (const line of rows(bundle)) {
    assert.equal(typeof JSON.parse(line), 'object')
  }
})

test('脱敏只在注入项上生效：恒等 redactor 下导出包照样合法 JSON（但会带出原文）', () => {
  const sink = createMemorySink({ capacity: 4, clock: () => 1, redactor: createRedactorPort((text) => text) })
  sink.record({ level: 'error', msg: 'upload failed: api_key=PLAINSECRET123' })
  const bundle = sink.export()
  const [row] = rows(bundle).map((line) => JSON.parse(line))
  assert.equal(row.msg, 'upload failed: api_key=PLAINSECRET123', '强度只由注入的 redactor 决定（负控）')
})
