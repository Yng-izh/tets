// [layer: unit | 依赖: 纯函数 + 注入替身；真实 IDB 预判部分用 fake-indexeddb（不可用则 skip） | 耗时: <2s]
// D4：merge / skip 是否具破坏性的判定（纯函数）、mergeGuard 的守卫编排、IDB 只读预判视图。
// fake-indexeddb 不是真机 IDB：真机行为 NOT_RUN，见 d4-report.md。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp4-merge-plan.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { planMergeDestructiveness, previewMergeDestructiveness, createMergeCommitGuard } = await import(
  '../../src/services/chat/protection/mergeGuard.ts'
)

const plan = (over = {}) => ({ added: 0, overwritten: 0, skipped: 0, skippedTitles: [], written: [], ...over })

test('planMergeDestructiveness：只有覆盖或附件撞车才算破坏性', () => {
  assert.equal(planMergeDestructiveness(plan()), false)
  assert.equal(planMergeDestructiveness(plan({ added: 3, written: ['a', 'b', 'c'] })), false)
  assert.equal(planMergeDestructiveness(plan({ skipped: 2 })), false)
  assert.equal(planMergeDestructiveness(plan({ overwritten: 1, written: ['a'] })), true)
  assert.equal(planMergeDestructiveness(plan({ added: 1, written: ['a'] }), 1), true)
  assert.equal(planMergeDestructiveness(plan({ added: 1, written: ['a'] }), 0), false)
})

const source = ({ staged = [], local = {}, files = [] } = {}) => ({
  closed: 0,
  readStaged: async () => staged,
  readLocalUpdatedAt: async (ids) => new Map(ids.filter((i) => i in local).map((i) => [i, local[i]])),
  existingFileIds: async (ids) => new Set(ids.filter((i) => files.includes(i))),
  close() { this.closed += 1 },
})
const ref = (id, updatedAt, files = []) => ({ id, title: id, updatedAt, files })

test('previewMergeDestructiveness：与 planMerge 同口径（merge 同 id 且不更旧 = 覆盖；skip 同 id = 跳过）', async () => {
  const local = { s1: 100 }
  assert.equal(await previewMergeDestructiveness(source({ staged: [ref('s1', 100)], local }), 'merge'), true)
  assert.equal(await previewMergeDestructiveness(source({ staged: [ref('s1', 99)], local }), 'merge'), false)
  assert.equal(await previewMergeDestructiveness(source({ staged: [ref('s1', 999)], local }), 'skip'), false)
  assert.equal(await previewMergeDestructiveness(source({ staged: [ref('n', 1)], local }), 'merge'), false)
  assert.equal(await previewMergeDestructiveness(source(), 'merge'), false)
})

test('previewMergeDestructiveness：只数「会被写入的会话」引用的附件撞车', async () => {
  const files = ['f1']
  const staged = [ref('n', 1, ['f1'])]
  assert.equal(await previewMergeDestructiveness(source({ staged, files }), 'merge'), true)
  const skipped = [ref('s1', 9, ['f1'])]
  assert.equal(await previewMergeDestructiveness(source({ staged: skipped, local: { s1: 1 }, files }), 'skip'), false)
})

const orchestrate = (src, { failGuard = false } = {}) => {
  const log = []
  const guard = createMergeCommitGuard('merge', {
    openPreview: async () => src,
    guard: (run) => { log.push('guard'); if (failGuard) { throw new Error('blocked') } return run() },
  })
  return { log, guard }
}

test('createMergeCommitGuard：覆盖型 → 先 guard 后 run；纯新增 → 直接 run；预览视图总被关闭', async () => {
  let src = source({ staged: [ref('s1', 5)], local: { s1: 1 } })
  let o = orchestrate(src)
  await o.guard(async () => o.log.push('run'))
  assert.deepEqual(o.log, ['guard', 'run'])
  assert.equal(src.closed, 1)
  src = source({ staged: [ref('n', 5)] })
  o = orchestrate(src)
  await o.guard(async () => o.log.push('run'))
  assert.deepEqual(o.log, ['run'])
  assert.equal(src.closed, 1)
})

test('createMergeCommitGuard：守卫拦截 → run 不执行；预览读取失败 → 失败关闭且 run 不执行', async () => {
  const o = orchestrate(source({ staged: [ref('s1', 5)], local: { s1: 1 } }), { failGuard: true })
  await assert.rejects(o.guard(async () => o.log.push('run')), /blocked/)
  assert.deepEqual(o.log, ['guard'])
  const bad = { ...source(), readStaged: async () => { throw new Error('read failed') }, closed: 0, close() { this.closed += 1 } }
  const g = createMergeCommitGuard('merge', { openPreview: async () => bad, guard: (run) => run() })
  let ran = false
  await assert.rejects(g(async () => { ran = true }), /read failed/)
  assert.equal(ran, false)
  assert.equal(bad.closed, 1)
})

// ───────────── 真实 IDB 预判视图（fake-indexeddb） ─────────────
let idbReady = true
try {
  await import('fake-indexeddb/auto')
} catch {
  idbReady = false
}
const skip = idbReady ? false : 'fake-indexeddb 不可用'
const { openDB } = await import('idb')
const { openIdbMergePreview } = await import('../../src/services/chat/protection/idbBackends.ts')

const msgs = (ids) => [{ id: 'm', role: 'user', content: 'x', files: ids.map((id) => ({ id })) }, { id: 'a', role: 'assistant', content: 'y' }]

test('IDB 预判视图：读暂存会话引用的附件、本地同 id 更新时间、本地已有附件 id；缺暂存存储则失败关闭', { skip }, async () => {
  const db = await openDB('chat-demo', 12, {
    upgrade(d) {
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging']) { d.createObjectStore(name, { keyPath: 'id' }) }
    },
  })
  await db.put('sessions', { id: 's1', title: 'old', updatedAt: 100, messages: [] })
  await db.put('files', { id: 'f1', blob: new Blob(['a']) })
  await db.put('sessionsStaging', { id: 's1', title: 'new', updatedAt: 200, messages: msgs(['f1', 'f2']) })
  await db.put('sessionsStaging', { id: 'n1', title: 'fresh', updatedAt: 5, messages: msgs([]) })
  db.close()
  const view = await openIdbMergePreview()
  try {
    const staged = (await view.readStaged()).sort((a, b) => a.id.localeCompare(b.id))
    assert.deepEqual(staged, [
      { id: 'n1', title: 'fresh', updatedAt: 5, files: [] },
      { id: 's1', title: 'new', updatedAt: 200, files: ['f1', 'f2'] },
    ])
    assert.deepEqual([...(await view.readLocalUpdatedAt(['s1', 'n1']))], [['s1', 100]])
    assert.deepEqual([...(await view.existingFileIds(['f1', 'f2']))], ['f1'])
  } finally {
    view.close()
  }
  const again = await openIdbMergePreview()
  try {
    assert.equal(await previewMergeDestructiveness(again, 'merge'), true)
  } finally {
    again.close()
  }
  await new Promise((resolve) => { const r = indexedDB.deleteDatabase('chat-demo'); r.onsuccess = resolve; r.onerror = resolve })
  const d2 = await openDB('chat-demo', 12, { upgrade(x) { x.createObjectStore('sessions', { keyPath: 'id' }); x.createObjectStore('files', { keyPath: 'id' }) } })
  d2.close()
  await assert.rejects(openIdbMergePreview())
})
