// [layer: unit | 依赖: 无（纯 Node；真实 backup.ts + store.ts + protection/mergeGuard.ts，IndexedDB / 快照 guard 只换边界） | 耗时: <2s]
// D4 接线：覆盖本地已有会话 / 附件的 merge（及 skip 中附件撞车）提交前必须先过快照守卫（操作名 import-merge）。
//   - 同 id 且包内不更旧（merge 取包内）→ 先 guard:import-merge，后 mergeStaging
//   - 纯新增 / 本地更新而被跳过 / skip 无附件撞车 → 不走 guard（不付全量复制成本）
//   - guard 拦截或预判失败 → mergeStaging 不被调用，暂存清空，本地数据不变
//   node --import ./tests/helpers/injected.mjs tests/unit/dp4-merge-wiring.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installBuildDefines, installHooks } from '../fixtures/domain05/hooks.mjs'

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`

const fakeDB = dataUrl(`
export const calls = []
export const staging = []
export const local = new Map()
export const localFiles = new Set()
export const clearStaging = async () => { calls.push('clearStaging'); staging.length = 0 }
export const addStagingSession = async (s) => { staging.push(s) }
export const saveStagingFiles = async () => {}
export const updateStagingFileTypes = async () => {}
export const commitStaging = async () => { calls.push('commitStaging'); return [] }
export const mergeStaging = async (policy) => {
  calls.push('mergeStaging:' + policy)
  for (const s of staging) {
    if (policy === 'skip' && local.has(s.id)) continue
    if (policy === 'merge' && local.has(s.id) && s.updatedAt < local.get(s.id)) continue
    local.set(s.id, s.updatedAt)
    for (const f of s.files ?? []) localFiles.add(f)
  }
  staging.length = 0
  return { added: 0, overwritten: 0, skipped: 0, skippedTitles: [], written: [] }
}
export const reportStorageError = () => () => {}
export const loadSessionSummaries = async () => [...local].map(([id, updatedAt]) => ({ id, title: id, createdAt: 1, updatedAt }))
export const loadSession = async () => undefined
export const loadFile = async () => undefined
export const saveSession = async () => {}
export const saveFiles = async () => {}
export const deleteSession = async () => {}
export const pinSession = async () => {}
export const renameSession = async () => {}
globalThis.__fakeDB = { calls, staging, local, localFiles, addStagingSession }
`)

// 快照 guard 替身（backup.ts 的覆盖路径与 mergeGuard.ts 的 import-merge 路径共用）
const fakeGuard = dataUrl(`
globalThis.__guard = { fail: false }
export const createHistoryCommitGuard = (operation) => async (run) => {
  globalThis.__fakeDB.calls.push('guard:' + operation)
  if (globalThis.__guard.fail) { throw new Error('guard blocked') }
  return run()
}
`)

// 预判用的只读视图替身：读 fake db 的暂存与本地数据（真实 IDB 版本由 dp4-merge-preview 覆盖）
const fakePreview = dataUrl(`
export const openIdbMergePreview = async () => {
  if (globalThis.__previewFail) { throw new Error('preview unavailable') }
  const db = globalThis.__fakeDB
  return {
    readStaged: async () => db.staging.map((s) => ({ id: s.id, title: s.id, updatedAt: s.updatedAt, files: s.files ?? [] })),
    readLocalUpdatedAt: async (ids) => new Map(ids.filter((i) => db.local.has(i)).map((i) => [i, db.local.get(i)])),
    existingFileIds: async (ids) => new Set(ids.filter((i) => db.localFiles.has(i))),
    close: () => {},
  }
}
`)

const importArchiveStub = dataUrl(`
export const checkArchiveFormat = async () => {}
export const importArchive = async () => { for (const s of globalThis.__incoming) await globalThis.__fakeDB.addStagingSession(s) }
`)

const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href
const collectorStub = new URL('../fixtures/url-import-stubs/collector.mjs', import.meta.url).href

installHooks((specifier, parent) => {
  if (specifier === './errors.js' || specifier === './history/errors.js') { return errorsStub }
  if (specifier === '../../diagnostics/collector.js') { return collectorStub }
  if (specifier === './db.js' && /\/chat\/(store|backup)\.ts$/.test(parent)) { return fakeDB }
  if (specifier === './protection/guard.js' && parent.endsWith('/chat/backup.ts')) { return fakeGuard }
  if (specifier === './guard.js' && parent.endsWith('/protection/mergeGuard.ts')) { return fakeGuard }
  if (specifier === './idbBackends.js' && parent.endsWith('/protection/mergeGuard.ts')) { return fakePreview }
  if (specifier === './history/importArchive.js') { return importArchiveStub }
  return null
})
await installBuildDefines()

const { importHistory } = await import('../../src/services/chat/backup.ts')
const store = await import('../../src/services/chat/store.ts')
const db = globalThis.__fakeDB
const guard = globalThis.__guard

const reset = ({ local = {}, files = [], incoming = [] } = {}) => {
  db.calls.length = 0
  db.staging.length = 0
  db.local.clear()
  db.localFiles.clear()
  for (const [id, at] of Object.entries(local)) { db.local.set(id, at) }
  for (const f of files) { db.localFiles.add(f) }
  globalThis.__incoming = incoming
  globalThis.__previewFail = false
  guard.fail = false
  store.useChatStore.setState({ importingHistory: false, ready: true, sessions: [] })
}
const file = () => new File([new Uint8Array(8)], 'x.zip')
const guardIndex = () => db.calls.indexOf('guard:import-merge')
const guardCalls = () => db.calls.filter((c) => c.startsWith('guard:'))

test('merge：包内更新的同 id 会话会覆盖本地 → 先 guard:import-merge，后 mergeStaging', async () => {
  reset({ local: { s1: 100 }, incoming: [{ id: 's1', updatedAt: 200 }] })
  await importHistory(file(), { mode: 'merge' })
  assert.ok(guardIndex() >= 0, '覆盖型 merge 必须先过快照守卫: ' + JSON.stringify(db.calls))
  assert.ok(guardIndex() < db.calls.indexOf('mergeStaging:merge'))
})

test('merge：时间戳相同（幂等重导）同样是覆盖 → 走 guard', async () => {
  reset({ local: { s1: 100 }, incoming: [{ id: 's1', updatedAt: 100 }] })
  await importHistory(file(), { mode: 'merge' })
  assert.ok(guardIndex() >= 0)
})

test('merge：纯新增 → 不走 guard，仍 mergeStaging', async () => {
  reset({ local: { s1: 100 }, incoming: [{ id: 'n1', updatedAt: 5 }] })
  await importHistory(file(), { mode: 'merge' })
  assert.deepEqual(guardCalls(), [])
  assert.ok(db.calls.includes('mergeStaging:merge'))
})

test('merge：本地更新而包内被跳过 → 没有覆盖，不走 guard', async () => {
  reset({ local: { s1: 300 }, incoming: [{ id: 's1', updatedAt: 200 }] })
  await importHistory(file(), { mode: 'merge' })
  assert.deepEqual(guardCalls(), [])
})

test('skip：同 id 一律保留本地 → 不走 guard', async () => {
  reset({ local: { s1: 100 }, incoming: [{ id: 's1', updatedAt: 999 }, { id: 'n1', updatedAt: 1 }] })
  await importHistory(file(), { mode: 'skip' })
  assert.deepEqual(guardCalls(), [])
  assert.ok(db.calls.includes('mergeStaging:skip'))
})

test('新增会话引用的附件 id 在本地已存在 → 附件会被覆盖，merge / skip 都走 guard', async () => {
  for (const mode of ['merge', 'skip']) {
    reset({ local: { s1: 100 }, files: ['f1'], incoming: [{ id: 'n1', updatedAt: 5, files: ['f1'] }] })
    await importHistory(file(), { mode })
    assert.ok(guardIndex() >= 0, mode + ' 附件撞车应走 guard')
  }
})

test('skip：被跳过的会话引用的附件不会搬运 → 撞车也不算覆盖', async () => {
  reset({ local: { s1: 100 }, files: ['f1'], incoming: [{ id: 's1', updatedAt: 999, files: ['f1'] }] })
  await importHistory(file(), { mode: 'skip' })
  assert.deepEqual(guardCalls(), [])
})

test('guard 拦截 → mergeStaging 不执行、暂存清空、本地数据不变、错误上抛、锁释放', async () => {
  reset({ local: { s1: 100 }, incoming: [{ id: 's1', updatedAt: 200 }] })
  guard.fail = true
  await assert.rejects(importHistory(file(), { mode: 'merge' }), /guard blocked/)
  assert.equal(db.calls.some((c) => c.startsWith('mergeStaging')), false)
  assert.equal(db.calls.at(-1), 'clearStaging')
  assert.equal(db.local.get('s1'), 100)
  assert.equal(store.useChatStore.getState().importingHistory, false)
})

test('预判读取失败 → 失败关闭：不合并、暂存清空、本地不变', async () => {
  reset({ local: { s1: 100 }, incoming: [{ id: 'n1', updatedAt: 5 }] })
  globalThis.__previewFail = true
  await assert.rejects(importHistory(file(), { mode: 'merge' }), /preview unavailable/)
  assert.equal(db.calls.some((c) => c.startsWith('mergeStaging')), false)
  assert.equal(db.calls.at(-1), 'clearStaging')
  assert.equal(db.local.has('n1'), false)
})

test('overwrite 仍只走 import-overwrite（既有 DP-2 行为不变）', async () => {
  reset({ incoming: [{ id: 'a', updatedAt: 1 }] })
  await importHistory(file(), { mode: 'overwrite' })
  assert.deepEqual(guardCalls(), ['guard:import-overwrite'])
})
