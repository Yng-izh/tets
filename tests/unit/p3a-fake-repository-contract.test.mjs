// [layer: unit | 依赖: 无（不碰 IndexedDB） | 耗时: <3s]
// P3-a：同一套合同跑在“内存 fake”上，证明套件不绑定 IDB；并用故意写错的 fake 做负控（套件必须变红）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3a-fake-repository-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { evaluateRepositoryContract, runRepositoryContract } from '../helpers/repository-contract.mjs'

const clone = (v) => structuredClone(v)
const fileIdsOf = (s) => [...new Set(s.messages.flatMap((m) => (m.role === 'user' ? m.files.map((f) => f.id) : [])))]
const summaryOf = (s) => ({
  id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
  ...(s.pinnedAt === undefined ? {} : { pinnedAt: s.pinnedAt }),
})

/** 内存实现；fault 指定一种故意的错误，undefined 表示正确实现。 */
export const makeFakeRepo = (fault) => {
  const sessions = new Map()
  const files = new Map()
  const stored = (s) => (fault === 'alias' ? s : clone(s))
  const prepare = (s) => {
    if (fault === 'drop-fields') {
      const c = clone(s)
      for (const m of c.messages) { delete m.selectedChildId }
      delete c.futureField
      return c
    }
    if (fault === 'truncate') {
      const c = clone(s)
      for (const m of c.messages) { if (m.role === 'user') { m.content = m.content.slice(0, 1000) } }
      return c
    }
    return stored(s)
  }
  const repo = {
    async loadSessionSummaries() {
      return [...sessions.values()].map((s) => (fault === 'fat-summary' ? { ...summaryOf(s), messages: clone(s.messages) } : summaryOf(s)))
    },
    async loadSession(id) {
      if (!sessions.has(id)) { return fault === 'empty-object' ? {} : undefined }
      return stored(sessions.get(id))
    },
    async saveSession(session, fs = []) {
      if (fault === 'non-atomic') { sessions.set(session.id, prepare(session)) }
      const staged = fs.map((f) => [f.id, f.blob]) // 不可序列化的附件在此抛错
      for (const f of fs) { clone(f) }
      for (const [id, blob] of staged) { files.set(id, blob) }
      sessions.set(session.id, prepare(session))
      if (fault === 'fixed') {
        const used = new Set([...sessions.values()].flatMap(fileIdsOf))
        for (const id of [...files.keys()]) { if (!used.has(id)) { files.delete(id) } }
      }
    },
    async pinSession(id, pinnedAt) {
      const s = sessions.get(id)
      if (!s) { return }
      if (pinnedAt === undefined && fault !== 'pin-undefined-key') { delete s.pinnedAt } else { s.pinnedAt = pinnedAt }
    },
    async renameSession(id, title) {
      const s = sessions.get(id)
      if (s) { s.title = title }
    },
    async deleteSession(id) {
      const s = sessions.get(id)
      sessions.delete(id)
      if (!s || fault === 'leak-files') { return }
      const still = new Set([...sessions.values()].flatMap(fileIdsOf))
      for (const f of fileIdsOf(s)) { if (!still.has(f)) { files.delete(f) } }
    },
    async loadFile(id) { return files.get(id) },
  }
  return repo
}

const fakeCaps = { transactions: true, revision: false, writeConflict: 'last-write-wins', summaryOrder: 'unspecified' }
const makeFake = (fault, caps = fakeCaps, knownDefects = []) => async () => ({
  repo: makeFakeRepo(fault), capabilities: caps, knownDefects,
})

// 内存 fake 与 IDB 一样“整会话替换后不清理旧附件”，所以也登记同一个已知缺陷；缺陷不是套件的一部分。
runRepositoryContract('Fake(memory)', makeFake(undefined, fakeCaps, ['KD-FILE-ORPHAN-ON-REPLACE']), { test })
const failedIds = async (makeRepo) => (await evaluateRepositoryContract(makeRepo)).filter((r) => r.status === 'fail').map((r) => r.id)

test('已修复缺陷的 fake（保存时清理不再被引用的附件、不登记 KD）：整套全绿，KD 用例反向生效', async () => {
  const results = await evaluateRepositoryContract(makeFake('fixed'))
  assert.deepEqual(results.filter((r) => r.status === 'fail'), [])
  assert.equal(results.filter((r) => r.status === 'pass').length, results.length)
})

test('负控：丢字段（selectedChildId/未知字段）→ 往返用例变红', async () => {
  const failed = await failedIds(makeFake('drop-fields', fakeCaps, ['KD-FILE-ORPHAN-ON-REPLACE']))
  assert.ok(failed.includes('ROUNDTRIP-TREE') && failed.includes('ROUNDTRIP-UNKNOWN-FIELDS'), `实际红：${failed}`)
})

test('负控：删除会话不清理附件 → 附件清理用例变红', async () => {
  const failed = await failedIds(makeFake('leak-files', fakeCaps, ['KD-FILE-ORPHAN-ON-REPLACE']))
  assert.ok(failed.includes('DELETE-FILE-CLEANUP'), `实际红：${failed}`)
})

test('负控：load 不存在的 id 返回空对象 → 空库/不存在用例变红', async () => {
  const failed = await failedIds(makeFake('empty-object', fakeCaps, ['KD-FILE-ORPHAN-ON-REPLACE']))
  assert.ok(failed.includes('EMPTY-STORE') && failed.includes('LOAD-MISSING'), `实际红：${failed}`)
})

test('负控：读写共享引用 / 摘要带 messages / 非原子保存 / 截断大会话 / 取消置顶残留键', async () => {
  const kd = ['KD-FILE-ORPHAN-ON-REPLACE']
  const expectRed = { alias: 'ISOLATION', 'fat-summary': 'SUMMARIES-SHAPE', 'non-atomic': 'SAVE-ATOMIC', truncate: 'LARGE-SESSION', 'pin-undefined-key': 'PIN' }
  for (const [fault, id] of Object.entries(expectRed)) {
    const failed = await failedIds(makeFake(fault, fakeCaps, kd))
    assert.ok(failed.includes(id), `${fault} 应使 ${id} 变红，实际红：${failed}`)
  }
})

test('负控：后端实现已修复缺陷却仍登记 KD，或缺陷存在却没登记 → KD 用例变红', async () => {
  assert.ok((await failedIds(makeFake(undefined, fakeCaps, []))).includes('KD-FILE-ORPHAN-ON-REPLACE'))
  assert.ok((await failedIds(makeFake('fixed', fakeCaps, ['KD-FILE-ORPHAN-ON-REPLACE']))).includes('KD-FILE-ORPHAN-ON-REPLACE'))
})

test('能力声明门控：revision-check 后端跳过后写覆盖特征用例；缺字段的 capabilities 被拒', async () => {
  const gated = await evaluateRepositoryContract(makeFake(undefined, { ...fakeCaps, writeConflict: 'revision-check', revision: true }, ['KD-FILE-ORPHAN-ON-REPLACE']))
  assert.deepEqual(gated.filter((r) => r.status === 'skip').map((r) => r.id).sort(),
    ['LWW-DELETE-VS-SAVE', 'LWW-LOST-UPDATE', 'LWW-PIN-VS-SAVE', 'LWW-SAVE-SAVE'])
  const bad = await evaluateRepositoryContract(makeFake(undefined, { transactions: true }))
  assert.ok(bad.every((r) => r.status === 'fail'))
})
