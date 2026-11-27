// [layer: unit | 纯 Node，零浏览器，不发网络请求 | 耗时: <1s]
//
// P3-e 诊断 sink：环形缓冲容量 / 溢出计数、export 脱敏、flush 失败不丢缓冲。
// 时间经注入的 clock，不读系统时钟。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3e-sink-ring-buffer.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createRingBuffer } = await loadTsModule('src/services/diagnostics/ringBuffer.ts')
const { createMemorySink } = await loadTsModule('src/services/diagnostics/memorySink.ts')
const { createRedactorPort, redactDeep } = await loadTsModule('src/services/diagnostics/ports.ts')
const { redact } = await loadTsModule('src/services/diagnostics/redact.ts')

test('环形缓冲: 容量必须是正整数', () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() => createRingBuffer(bad), RangeError)
  }
})

test('环形缓冲: 未满时保持顺序，不丢', () => {
  const ring = createRingBuffer(3)
  ring.push('a')
  ring.push('b')
  assert.deepEqual(ring.toArray(), ['a', 'b'])
  assert.equal(ring.size, 2)
  assert.equal(ring.droppedCount, 0)
})

test('环形缓冲: 溢出丢最旧并计数，size 不超过容量', () => {
  const ring = createRingBuffer(3)
  for (const item of [1, 2, 3, 4, 5]) ring.push(item)
  assert.deepEqual(ring.toArray(), [3, 4, 5])
  assert.equal(ring.size, 3)
  assert.equal(ring.droppedCount, 2)
})

test('环形缓冲: 多圈回绕后顺序仍正确', () => {
  const ring = createRingBuffer(4)
  for (let i = 1; i <= 23; i += 1) ring.push(i)
  assert.deepEqual(ring.toArray(), [20, 21, 22, 23])
  assert.equal(ring.droppedCount, 19)
})

test('环形缓冲: 容量 1 只留最新一条', () => {
  const ring = createRingBuffer(1)
  ring.push('x')
  ring.push('y')
  assert.deepEqual(ring.toArray(), ['y'])
  assert.equal(ring.droppedCount, 1)
})

test('环形缓冲: removeOldest 不计入 dropped，越界与非法值被夹取', () => {
  const ring = createRingBuffer(4)
  for (const item of [1, 2, 3, 4, 5]) ring.push(item)
  assert.equal(ring.removeOldest(2), 2)
  assert.deepEqual(ring.toArray(), [4, 5])
  assert.equal(ring.droppedCount, 1)
  assert.equal(ring.removeOldest(Number.NaN), 0)
  assert.equal(ring.removeOldest(-3), 0)
  assert.equal(ring.removeOldest(99), 2)
  assert.equal(ring.size, 0)
  ring.push(9)
  assert.deepEqual(ring.toArray(), [9])
})

test('环形缓冲: clear 清空内容，但保留累计 dropped', () => {
  const ring = createRingBuffer(2)
  for (const item of [1, 2, 3]) ring.push(item)
  ring.clear()
  assert.equal(ring.size, 0)
  assert.deepEqual(ring.toArray(), [])
  assert.equal(ring.droppedCount, 1)
})

// ── sink：clock 注入 / 溢出 / export 脱敏 ──
const makeClock = (start = 1000) => {
  let now = start
  return () => (now += 1)
}
const strictText = (text) =>
  redact(text).replace(/[\w.]+@[\w.]+\.\w+/g, '[EMAIL]').replace(/\/home\/\w+/g, '/home/[USER]')
const SECRETS = ['SKSECRETabcdefghijklmnopqrst', 'BEARERSECRET9', 'TOKSECRET77', '13812345678']
const sensitiveEvent = {
  level: 'error',
  msg: `key sk-${SECRETS[0]} Authorization: Bearer ${SECRETS[1]} token=${SECRETS[2]} tel ${SECRETS[3]}`,
  meta: { stage: 'net.request', apiKey: 'METAKEYSECRET', note: 'ok' },
}

test('sink: 时间来自注入的 clock，显式 t 保持不变', () => {
  const sink = createMemorySink({ capacity: 5, clock: makeClock(), redactor: createRedactorPort(redact) })
  sink.record({ level: 'info', msg: 'a' })
  sink.record({ level: 'info', msg: 'b', t: 42 })
  const rows = sink.export().text.split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(rows.map((row) => row.t), [1001, 42])
})

test('sink: 溢出丢最旧，export 带 count / dropped', () => {
  const sink = createMemorySink({ capacity: 3, clock: makeClock(), redactor: createRedactorPort(redact) })
  for (let i = 1; i <= 5; i += 1) sink.record({ level: 'info', msg: `m${i}` })
  const bundle = sink.export()
  assert.equal(bundle.format, 'diagnostics-text-bundle')
  assert.equal(bundle.count, 3)
  assert.equal(bundle.dropped, 2)
  assert.deepEqual(bundle.text.split('\n').map((line) => JSON.parse(line).msg), ['m3', 'm4', 'm5'])
})

test('sink: export 不含 key / Bearer / token / 手机号 / 密钥键的值，保留非敏感字段', () => {
  const sink = createMemorySink({ capacity: 5, clock: makeClock(), redactor: createRedactorPort(strictText) })
  sink.record(sensitiveEvent)
  const { text } = sink.export()
  for (const secret of [...SECRETS, 'METAKEYSECRET']) assert.ok(!text.includes(secret), secret)
  assert.equal(JSON.parse(text).meta.stage, 'net.request')
  assert.equal(JSON.parse(text).meta.note, 'ok')
})

test('sink: 经端口脱敏邮箱与路径（strict redactor 生效，不是巧合）', () => {
  const sink = createMemorySink({ capacity: 5, clock: makeClock(), redactor: createRedactorPort(strictText) })
  sink.record({ level: 'warn', msg: 'mail a.b@example.com at /home/zhangsan/x' })
  const { text } = sink.export()
  assert.ok(!text.includes('a.b@example.com') && !text.includes('zhangsan'))
})

test('负控: 恒等 redactor 时 export 必然带出敏感串（断言能红）', () => {
  const sink = createMemorySink({ capacity: 5, clock: makeClock(), redactor: createRedactorPort((t) => t) })
  sink.record(sensitiveEvent)
  const { text } = sink.export()
  assert.ok(SECRETS.every((secret) => text.includes(secret)))
})

test('sink: record 不改入参，循环 meta / 异常输入不抛错', () => {
  const sink = createMemorySink({ capacity: 2, clock: makeClock(), redactor: createRedactorPort(redact) })
  const meta = { stage: 's' }
  meta.self = meta
  assert.doesNotThrow(() => sink.record({ level: 'info', msg: 'c', meta }))
  assert.doesNotThrow(() => sink.record(null))
  assert.equal(meta.self, meta)
  assert.equal(sink.export().count, 1)
})

test('redactDeep: 循环引用占位，过深截断，数组 / 非敏感字段保持', () => {
  const root = { list: ['sk-' + 'x'.repeat(24)], n: 3 }
  root.me = root
  const out = redactDeep(redact, root)
  assert.equal(out.me, '[Circular]')
  assert.equal(out.list[0], 'sk-***')
  assert.equal(out.n, 3)
})

// ── flush：失败不丢缓冲 ──
const flushSink = (writer, capacity = 5) =>
  createMemorySink({ capacity, clock: makeClock(), redactor: createRedactorPort(redact), writer })
const fill = (sink, n) => {
  for (let i = 1; i <= n; i += 1) sink.record({ level: 'info', msg: `m${i}` })
}
const msgs = (sink) => sink.export().text.split('\n').filter(Boolean).map((l) => JSON.parse(l).msg)

test('flush: 无 writer 时不做事，缓冲保留', async () => {
  const sink = flushSink(undefined)
  fill(sink, 2)
  assert.deepEqual(await sink.flush(), { ok: true, flushed: 0 })
  assert.deepEqual(msgs(sink), ['m1', 'm2'])
})

test('flush: 成功后清掉已交付条目，writer 拿到的是脱敏后的事件', async () => {
  const seen = []
  const sink = flushSink(async (events) => void seen.push(...events))
  sink.record(sensitiveEvent)
  fill(sink, 1)
  assert.deepEqual(await sink.flush(), { ok: true, flushed: 2 })
  assert.equal(sink.export().count, 0)
  assert.ok(SECRETS.every((secret) => !JSON.stringify(seen).includes(secret)))
})

test('flush: writer reject → ok=false，缓冲与 dropped 原样保留，之后重试成功', async () => {
  let fail = true
  const sink = flushSink(async () => {
    if (fail) throw new Error('disk full')
  }, 3)
  fill(sink, 4)
  assert.deepEqual(await sink.flush(), { ok: false, flushed: 0 })
  assert.deepEqual(msgs(sink), ['m2', 'm3', 'm4'])
  assert.equal(sink.export().dropped, 1)
  fail = false
  assert.deepEqual(await sink.flush(), { ok: true, flushed: 3 })
  assert.equal(sink.export().count, 0)
})

test('flush: writer 同步抛错同样不丢缓冲、不向外抛', async () => {
  const sink = flushSink(() => {
    throw new Error('sync boom')
  })
  fill(sink, 2)
  assert.deepEqual(await sink.flush(), { ok: false, flushed: 0 })
  assert.deepEqual(msgs(sink), ['m1', 'm2'])
})

test('flush: 失败后继续 record 仍可用，且新旧条目都在', async () => {
  const sink = flushSink(async () => Promise.reject(new Error('x')))
  fill(sink, 1)
  await sink.flush()
  sink.record({ level: 'info', msg: 'after' })
  assert.deepEqual(msgs(sink), ['m1', 'after'])
})

test('flush: 写入期间新增的条目不被误清', async () => {
  let sinkRef
  const sink = flushSink(async () => {
    sinkRef.record({ level: 'info', msg: 'during' })
  })
  sinkRef = sink
  fill(sink, 2)
  assert.deepEqual(await sink.flush(), { ok: true, flushed: 2 })
  assert.deepEqual(msgs(sink), ['during'])
})

test('flush: 写入期间溢出挤掉旧条目，不会多删新条目', async () => {
  let sinkRef
  const sink = flushSink(async () => {
    fill(sinkRef, 2)
  }, 3)
  sinkRef = sink
  fill(sink, 3)
  await sink.flush()
  assert.deepEqual(msgs(sink), ['m1', 'm2'])
})

test('flush: 并发调用共用同一次写入', async () => {
  let calls = 0
  const sink = flushSink(async () => void (calls += 1))
  fill(sink, 1)
  const [a, b] = await Promise.all([sink.flush(), sink.flush()])
  assert.equal(calls, 1)
  assert.deepEqual(a, b)
})
