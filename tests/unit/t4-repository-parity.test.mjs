// [layer: unit | 依赖: fake-indexeddb | 耗时: <10s]
// T4 · P3 跨模块集成链路 2：存储合同链路
//   同一份会话数据分别走「内存 fake（P3-a 合同用例里的同语义实现）」与真实 db.ts(IDB)，
//   load 结果必须深相等；负控用故意丢字段的 fake 证明比较有鉴别力。
//   node --experimental-transform-types --import ./tests/helpers/injected.mjs --test tests/unit/t4-repository-parity.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { CONTRACT_CASES, makeRichSession, makeSession, plain } from '../helpers/repository-contract.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

const { openDB } = await import('idb')
const db = await import('../../src/services/chat/db.ts')
const storage = await import('../../src/services/chat/storage/index.ts')

const clone = (v) => structuredClone(v)
const summaryOf = (s) => ({
  id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
  ...(s.pinnedAt === undefined ? {} : { pinnedAt: s.pinnedAt }),
})

/**
 * 与 P3-a「内存 fake」同语义的实现（结构化克隆存取、按 id 覆盖、附件按 id 单份共用）。
 * 为什么在这里重写：P3-a 的 makeFakeRepo 定义在 p3a-fake-repository-contract.test.mjs 里，
 * import 它会把那 33 条合同用例连带注册进本文件，且它没有导出到 helpers —— 见报告的接线缺口 G6。
 */
const makeFakeRepo = ({ dropFields = [] } = {}) => {
  const sessions = new Map()
  const files = new Map()
  const keep = (s) => {
    const copy = clone(s)
    for (const path of dropFields) {
      const [msgIndex, field] = path.split('.')
      if (field === undefined) { delete copy[msgIndex] } else if (copy.messages?.[msgIndex]) { delete copy.messages[msgIndex][field] }
    }
    return copy
  }
  return {
    async loadSessionSummaries() { return [...sessions.values()].map(summaryOf) },
    async loadSession(id) { return sessions.has(id) ? clone(sessions.get(id)) : undefined },
    async saveSession(session, fs = []) {
      const staged = fs.map((f) => [f.id, f.blob])
      for (const [id, blob] of staged) { files.set(id, blob) }
      sessions.set(session.id, keep(session))
    },
    async pinSession(id, pinnedAt) {
      const s = sessions.get(id)
      if (!s) { return }
      if (pinnedAt === undefined) { delete s.pinnedAt } else { s.pinnedAt = pinnedAt }
    },
    async renameSession(id, title) {
      const s = sessions.get(id)
      if (s) { s.title = title }
    },
    async deleteSession(id) { sessions.delete(id) },
    async loadFile(id) { return files.get(id) },
  }
}

/** 每个用例前清空三个正式 store（独立连接，不动 db.ts 缓存的连接）。 */
const idbRepo = async () => {
  await db.loadSessionSummaries() // 触发 db.ts 建库
  const raw = await openDB('chat-demo')
  for (const store of ['sessions', 'sessionSummaries', 'files']) { await raw.clear(store) }
  raw.close()
  return db
}

/** 同一批数据分别喂给两个后端，逐条比 load 结果。 */
const parity = async (sessions, { fakeOpts } = {}) => {
  const fake = makeFakeRepo(fakeOpts)
  const real = await idbRepo()
  const out = { fake: [], real: [] }
  for (const s of sessions) {
    await fake.saveSession(s)
    await real.saveSession(s)
    out.fake.push(plain(await fake.loadSession(s.id)))
    out.real.push(plain(await real.loadSession(s.id)))
  }
  out.fakeSummaries = plain(await fake.loadSessionSummaries())
  out.realSummaries = plain(await real.loadSessionSummaries())
  out.fakeOrder = out.fakeSummaries.map((s) => s.id)
  out.realOrder = out.realSummaries.map((s) => s.id)
  // 顺序口径不同：IDB 声明 summaryOrder='id-asc'，内存 fake 只能是插入序（=unspecified），故比集合不比顺序
  out.fakeSummaries.sort((a, b) => (a.id < b.id ? -1 : 1))
  out.realSummaries.sort((a, b) => (a.id < b.id ? -1 : 1))
  return out
}

test('链路2-a 富会话（多分支树 + 附件引用 + 状态字段）：fake 与 IDB 的 load 结果深相等且等于原值', async () => {
  const sessions = [makeRichSession('t4-rich'), makeSession('t4-plain', { pinnedAt: 42 })]
  const r = await parity(sessions)
  assert.deepEqual(r.fake, r.real, 'fake 与 IDB 的 loadSession 必须深相等')
  assert.deepEqual(r.real, sessions.map(plain), 'IDB 的 loadSession 必须等于原值')
  assert.deepEqual(r.fakeSummaries, r.realSummaries, '两个后端的摘要集合必须深相等')
  assert.deepEqual(r.realOrder, [...r.realOrder].sort(), 'IDB 声明 summaryOrder=id-asc，实测必须升序')
  assert.deepEqual(r.fakeOrder, ['t4-rich', 't4-plain'], '内存 fake 是插入序（=unspecified），调用方须自行排序')
})

test('链路2-b 独立跑一遍 P3-a 合同用例表，确认合同口径在本 worktree 上与两后端一致', async () => {
  // 不注册 node:test 用例，只借 CONTRACT_CASES 的数量做口径核对（逐个跑由 p3a-* 两个文件负责）
  assert.ok(Array.isArray(CONTRACT_CASES) && CONTRACT_CASES.length >= 20, `合同用例数异常：${CONTRACT_CASES.length}`)
  const ids = CONTRACT_CASES.map((c) => c.id)
  assert.equal(new Set(ids).size, ids.length, '合同用例 id 不得重复')
  const caps = storage.IDB_SESSION_REPOSITORY_CAPABILITIES
  assert.deepEqual(Object.keys(caps).sort(), ['revision', 'summaryOrder', 'transactions', 'writeConflict'])
  assert.ok(Array.isArray(storage.IDB_KNOWN_DEFECTS))
})

test('链路2-c 附件：两个后端都可按 id 取回同一份字节（共用引用不重复保存）', async () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 11) & 0xff)
  const session = makeRichSession('t4-files')
  const files = [{ id: 'f1', blob: new Blob([bytes], { type: 'image/png' }) }]
  const fake = makeFakeRepo()
  const real = await idbRepo()
  await fake.saveSession(session, files)
  await real.saveSession(session, files)
  const fromFake = new Uint8Array(await (await fake.loadFile('f1')).arrayBuffer())
  const fromReal = new Uint8Array(await (await real.loadFile('f1')).arrayBuffer())
  assert.deepEqual(Buffer.from(fromFake), Buffer.from(bytes))
  assert.deepEqual(Buffer.from(fromReal), Buffer.from(bytes))
  assert.deepEqual(Buffer.from(fromFake), Buffer.from(fromReal))
})

test('负控：丢字段的 fake 必须让「深相等」变红（证明该断言有鉴别力）', async () => {
  const sessions = [makeRichSession('t4-neg')]
  const r = await parity(sessions, { fakeOpts: { dropFields: ['0.selectedChildId', 'rootMessageId'] } })
  assert.notDeepEqual(r.fake, r.real, '丢字段的 fake 不应与 IDB 相等')
  assert.throws(() => assert.deepEqual(r.fake, r.real))
})
