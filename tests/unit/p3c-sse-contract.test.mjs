// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P3-c：src/services/api/sse.ts 的行为合同（对「现有」实现跑绿，不改 sse.ts）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3c-sse-contract.test.mjs
//
// 分三段：
//   [A] 回放矩阵：每个具名 fixture × 多种切片（任意字节边界 / 逐字节 / 伪随机），事件必须与规范字面量一致
//   [B] 流的失败面：中途断开、空闲超时、abort、提前退出
//   [C] known-defect 特征用例：把当前的「不理想但真实」行为钉住，修了它会红（红了就改断言并从报告摘掉）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import {
  FIXTURES,
  collect,
  concatBytes,
  everyTwoWaySplit,
  fixture,
  makeFakeStream,
  sliceAt,
  sliceEvery,
  sliceSeeded,
  utf8,
} from '../helpers/sse-fixtures.mjs'

installTsResolve()
const { ServerSentEventDecoder, StreamIdleTimeoutError, readServerSentEvents } = await loadTsModule(
  'src/services/api/sse.ts'
)

const replay = async (chunks, signal, idleMs) => {
  const { stream, state } = makeFakeStream(chunks)
  return { ...(await collect(readServerSentEvents(stream, signal, idleMs))), state }
}

const slicings = (bytes) => {
  // 长行按小分片喂会触发 push() 每次从头扫整个缓冲（二次方），见 [C3]；矩阵里只用大分片
  const long = bytes.length > 400
  const list = [
    ['whole', [bytes]],
    ['per-3', long ? sliceEvery(bytes, 4096) : sliceEvery(bytes, 3)],
    ['seeded-1', sliceSeeded(bytes, 1, long ? 9000 : 7)],
    ['seeded-2', sliceSeeded(bytes, 20260101, long ? 60000 : 13)],
  ]
  if (!long) {
    list.push(['per-byte', sliceEvery(bytes, 1)])
    everyTwoWaySplit(bytes).forEach((parts, at) => list.push([`split@${at}`, parts]))
  }
  return list
}

test('[A1] 每个 fixture 在任意切片下，事件与规范字面量一致', async () => {
  assert.ok(FIXTURES.length >= 15, 'fixture 语料不许被悄悄删空')
  for (const item of FIXTURES) {
    for (const [label, chunks] of slicings(item.bytes)) {
      const { items, error } = await replay(chunks)
      assert.equal(error, undefined, `${item.name}/${label}`)
      assert.deepEqual(items, item.expected, `${item.name}/${label}`)
    }
  }
})

test('[A2] 多字节字符在字节中间被切开：不出现 U+FFFD，CRLF 被切在 CR|LF 之间不多出事件', async () => {
  const text = fixture('utf8-multibyte')
  const bytes = text.bytes
  // 🙂 是 4 字节：它的每个内部边界都切一遍
  const start = bytes.indexOf(0xf0)
  for (let at = start + 1; at < start + 4; at += 1) {
    const { items } = await replay(sliceAt(bytes, [at]))
    assert.deepEqual(items, text.expected, `cut@${at}`)
    assert.ok(!items[0].data.includes('\ufffd'), `cut@${at} 不许有替换字符`)
  }
  const crlf = fixture('crlf')
  const cut = crlf.bytes.indexOf(0x0d) + 1
  const { items } = await replay(sliceAt(crlf.bytes, [cut]))
  assert.deepEqual(items, crlf.expected)
})

test('[A3] 解码器：lastEventId 跨事件保留，end() 清掉未完成事件且可复用', () => {
  const decoder = new ServerSentEventDecoder()
  assert.deepEqual(decoder.push('id: 1\ndata: a\n\ndata: b\n\n'), [
    { event: 'message', data: 'a', lastEventId: '1' },
    { event: 'message', data: 'b', lastEventId: '1' },
  ])
  assert.deepEqual(decoder.push('event: x\ndata: half'), [])
  assert.deepEqual(decoder.end(), [])
  // 上一轮残留的 event/data 不许串到下一轮
  assert.deepEqual(decoder.push('data: c\n\n'), [{ event: 'message', data: 'c', lastEventId: '1' }])
})

test('[B1] 连接中途断开：已完整的事件保留，半截事件不产出，错误原样抛出', async () => {
  const boom = new Error('socket hang up')
  const chunks = [utf8('data: a\n\ndata: b\n\ndata: hal'), { error: boom }]
  const { items, error } = await replay(chunks)
  assert.deepEqual(
    items.map((i) => i.data),
    ['a', 'b']
  )
  assert.equal(error, boom)
})

test('[B2] 正常结束但最后一个事件没有空行：丢弃（规范口径），不当成错误', async () => {
  const { items, error } = await replay([utf8('data: a\n\ndata: tail\n')])
  assert.equal(error, undefined)
  assert.deepEqual(
    items.map((i) => i.data),
    ['a']
  )
})

test('[B3] 空闲超时：静默到点抛 StreamIdleTimeoutError，已收事件保留，底层流被取消', async () => {
  const { items, error, state } = await replay([utf8('data: a\n\n'), { hang: true }], undefined, 40)
  assert.deepEqual(
    items.map((i) => i.data),
    ['a']
  )
  assert.ok(error instanceof StreamIdleTimeoutError)
  assert.equal(error.name, 'StreamIdleTimeoutError')
  assert.equal(error.idleMs, 40)
  assert.equal(state.cancelled, true, '超时必须真的断开连接')
})

test('[B4] 空闲口径不是总时长：每片都重新计时；0/非有限值表示不启用；小数四舍五入', async () => {
  const drip = [utf8('data: 1\n\n'), { delay: 25 }, utf8('data: 2\n\n'), { delay: 25 }, utf8('data: 3\n\n')]
  const slow = await replay(drip, undefined, 60)
  assert.equal(slow.error, undefined)
  assert.equal(slow.items.length, 3)
  for (const off of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const quiet = await replay([{ delay: 70 }, utf8('data: x\n\n')], undefined, off)
    assert.equal(quiet.error, undefined, `idle=${off}`)
    assert.equal(quiet.items.length, 1)
  }
  const rounded = await replay([{ hang: true }], undefined, 30.4)
  assert.equal(rounded.error.idleMs, 30)
})

test('[B5] 读取中 abort：静默结束（不抛错），底层流带 reason 被取消，之后晚到的数据不再产出', async () => {
  const controller = new AbortController()
  const reason = new Error('user stop')
  const { stream, state } = makeFakeStream([utf8('data: a\n\n'), { hang: true }])
  setTimeout(() => controller.abort(reason), 20)
  const { items, error } = await collect(readServerSentEvents(stream, controller.signal))
  assert.equal(error, undefined, '上层靠 signal.aborted 判断，生成器自己不抛')
  assert.deepEqual(
    items.map((i) => i.data),
    ['a']
  )
  assert.equal(state.cancelled, true)
  assert.equal(state.cancelReason, reason)
})

test('[B6] 调用方提前退出（break）：取消底层流，释放连接', async () => {
  const { stream, state } = makeFakeStream([utf8('data: a\n\ndata: b\n\n'), utf8('data: c\n\n')])
  for await (const event of readServerSentEvents(stream)) {
    assert.equal(event.data, 'a')
    break
  }
  assert.equal(state.cancelled, true)
})

test('[C1] known-defect：signal 在调用前就已 aborted → 监听器不会触发，读取照常继续（应当立即终止）', async () => {
  const controller = new AbortController()
  controller.abort()
  const data = await replay([utf8('data: a\n\n'), utf8('data: b\n\n')], controller.signal)
  // 缺陷：已 aborted 的 signal 被无视，事件照常产出，流也没被取消
  assert.deepEqual(
    data.items.map((i) => i.data),
    ['a', 'b']
  )
  assert.equal(data.state.cancelled, false)
  // 缺陷的后果：上游挂起时只能靠空闲超时兜底，而不是 abort
  const hung = await replay([{ hang: true }], controller.signal, 50)
  assert.ok(hung.error instanceof StreamIdleTimeoutError)
})

test('[C2] known-defect：abort 发生在一个分片内，同分片里剩余的完整事件仍会被产出', async () => {
  const controller = new AbortController()
  const { stream } = makeFakeStream([utf8('data: a\n\ndata: b\n\ndata: c\n\n'), utf8('data: d\n\n')])
  const got = []
  for await (const event of readServerSentEvents(stream, controller.signal)) {
    got.push(event.data)
    if (got.length === 1) {
      controller.abort()
    }
  }
  // 理想：['a']。现状：同一分片已解出的 b、c 照样产出；后续分片 d 不会再来
  assert.deepEqual(got, ['a', 'b', 'c'])
})

// 另：push() 每次从缓冲头部重扫换行，小分片喂长行是二次方（实测 200KB 单行 × 7 字节分片 ≈ 18s），见报告，不在此计时断言（计时断言会抖）
test('[C3] known-defect：单行没有长度上限，2MB 单行被完整缓冲成一个事件（上游异常时内存无界）', async () => {
  const line = 'y'.repeat(2 * 1024 * 1024)
  const { items } = await replay(sliceEvery(utf8(`data: ${line}\n\n`), 256 * 1024))
  assert.equal(items.length, 1)
  assert.equal(items[0].data.length, line.length)
})
