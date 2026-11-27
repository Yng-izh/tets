// [layer: unit | 依赖: 无（纯 Node；真实 backup.ts + store.ts，IndexedDB / guard 只换边界） | 耗时: <2s]
// DP-2 接线：覆盖导入 / 清空历史在 commitStaging 之前必须先过快照 guard。
//   - guard 失败 → db.commitStaging 不被调用，暂存被清空，错误上抛，旧数据不变
//   - guard 成功 → 先 guard、后 commitStaging（原行为不变）
//   - merge 模式不是覆盖，不走 guard
//   node --import ./tests/helpers/injected.mjs tests/unit/dp2-wiring.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installBuildDefines, installHooks } from '../fixtures/domain05/hooks.mjs'

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`

const fakeDB = dataUrl(`
export const staging = new Set()
export const committed = []
export const calls = []
export const clearStaging = async () => { calls.push('clearStaging'); staging.clear() }
export const addStagingSession = async (s) => { calls.push('addStagingSession:' + s.id); staging.add(s.id) }
export const saveStagingFiles = async () => {}
export const updateStagingFileTypes = async () => {}
export const commitStaging = async () => {
  calls.push('commitStaging')
  const moved = [...staging].map((id) => ({ id, title: '', createdAt: 1, updatedAt: 1 }))
  committed.push(...moved); staging.clear(); return moved
}
export const mergeStaging = async () => {
  calls.push('mergeStaging')
  return { added: 0, overwritten: 0, skipped: 0, skippedTitles: [], written: [] }
}
export const reportStorageError = () => () => {}
export const loadSessionSummaries = async () => []
export const loadSession = async () => undefined
export const loadFile = async () => undefined
export const saveSession = async () => {}
export const saveFiles = async () => {}
export const deleteSession = async () => {}
export const pinSession = async () => {}
export const renameSession = async () => {}
globalThis.__fakeDB = { staging, committed, calls, addStagingSession }
`)

// guard 替身：把「走了哪个操作」与「是否拦截」记进同一条 calls，便于断言先后顺序。
const fakeGuard = dataUrl(`
globalThis.__guard = { fail: false }
export const createHistoryCommitGuard = (operation) => async (run) => {
  globalThis.__fakeDB.calls.push('guard:' + operation)
  if (globalThis.__guard.fail) { throw new Error('guard blocked') }
  return run()
}
`)

const importArchiveStub = dataUrl(`
export const checkArchiveFormat = async () => {}
export const importArchive = async () => { await globalThis.__fakeDB.addStagingSession({ id: 'imp-1' }) }
`)

const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href
const collectorStub = new URL('../fixtures/url-import-stubs/collector.mjs', import.meta.url).href

installHooks((specifier, parent) => {
  if (specifier === './errors.js' || specifier === './history/errors.js') { return errorsStub }
  if (specifier === '../../diagnostics/collector.js') { return collectorStub }
  if (specifier === './db.js' && /\/chat\/(store|backup)\.ts$/.test(parent)) { return fakeDB }
  if (specifier === './protection/guard.js' && parent.endsWith('/chat/backup.ts')) { return fakeGuard }
  if (specifier === './history/importArchive.js') { return importArchiveStub }
  return null
})
await installBuildDefines()

const { clearHistory, importHistory } = await import('../../src/services/chat/backup.ts')
const store = await import('../../src/services/chat/store.ts')
const db = globalThis.__fakeDB
const guard = globalThis.__guard

const reset = () => {
  db.staging.clear()
  db.committed.length = 0
  db.calls.length = 0
  guard.fail = false
  store.useChatStore.setState({ importingHistory: false, ready: true, sessions: [] })
}
const file = () => new File([new Uint8Array(8)], 'x.zip')
const has = (name) => db.calls.includes(name)

test('clearHistory：guard 通过 → 先 guard:clear-history，后 commitStaging', async () => {
  reset()
  await clearHistory()
  assert.ok(db.calls.indexOf('guard:clear-history') >= 0)
  assert.ok(db.calls.indexOf('guard:clear-history') < db.calls.indexOf('commitStaging'))
})

test('clearHistory：guard 拦截 → commitStaging 不执行、暂存被清空、错误上抛、锁释放', async () => {
  reset()
  guard.fail = true
  await assert.rejects(clearHistory(), /guard blocked/)
  assert.equal(has('commitStaging'), false)
  assert.equal(db.calls.at(-1), 'clearStaging')
  assert.equal(db.committed.length, 0)
  assert.equal(store.useChatStore.getState().importingHistory, false)
})

test('importHistory(overwrite)：先 guard:import-overwrite 后 commitStaging；拦截时旧数据不动', async () => {
  reset()
  const summary = await importHistory(file(), { mode: 'overwrite' })
  assert.equal(summary.count, 1)
  assert.ok(db.calls.indexOf('guard:import-overwrite') < db.calls.indexOf('commitStaging'))

  reset()
  guard.fail = true
  await assert.rejects(importHistory(file(), { mode: 'overwrite' }), /guard blocked/)
  assert.equal(has('commitStaging'), false)
  assert.equal(db.committed.length, 0)
  assert.equal(db.staging.size, 0, '拦截后暂存被清空')
})

test('importHistory(merge)：不是覆盖，不走 guard，仍走 mergeStaging', async () => {
  reset()
  guard.fail = true
  await importHistory(file(), { mode: 'merge' })
  assert.equal(db.calls.some((c) => c.startsWith('guard:')), false)
  assert.equal(has('mergeStaging'), true)
  assert.equal(has('commitStaging'), false)
})

test('部分成功导入（#49 路径）：guard 拦截同样阻止 commitStaging', async () => {
  reset()
  guard.fail = true
  const { PartialHistoryImportError } = store
  const guarded = (run) => (async () => { db.calls.push('guard:x'); throw new Error('guard blocked') })()
  await assert.rejects(
    store.importHistoryInto(
      async () => { await db.addStagingSession({ id: 'p1' }); throw new PartialHistoryImportError([], 1) },
      'overwrite',
      guarded
    ),
    /guard blocked/
  )
  assert.equal(has('commitStaging'), false)
  assert.equal(db.calls.at(-1), 'clearStaging')
})

test('store.importHistoryInto 显式传入 passthrough guard 时原行为不变（D6：guard 已必填，不传则拒绝，见 dp6-guard-required）', async () => {
  reset()
  const summary = await store.importHistoryInto(async () => { await db.addStagingSession({ id: 'z' }) }, 'overwrite', (run) => run())
  assert.equal(summary.count, 1)
  assert.equal(has('commitStaging'), true)
})
