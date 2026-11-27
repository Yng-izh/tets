// [layer: unit | 依赖: 无（纯 Node；真实 store.ts，IndexedDB 只换边界） | 耗时: <1s]
// D6 低①：store.importHistoryInto / replaceHistory 的快照 guard 参数必填——忘记传就拒绝执行，
// 不再静默退化成「无保护覆盖」。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp6-guard-required.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installBuildDefines, installHooks } from '../fixtures/domain05/hooks.mjs'

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`
const fakeDB = dataUrl(`
export const calls = []
export const clearStaging = async () => { calls.push('clearStaging') }
export const addStagingSession = async (s) => { calls.push('add:' + s.id) }
export const saveStagingFiles = async () => {}
export const updateStagingFileTypes = async () => {}
export const commitStaging = async () => { calls.push('commitStaging'); return [] }
export const mergeStaging = async () => { calls.push('mergeStaging'); return { added: 0, overwritten: 0, skipped: 0, skippedTitles: [], written: [] } }
export const reportStorageError = () => () => {}
export const loadSessionSummaries = async () => []
export const loadSession = async () => undefined
export const loadFile = async () => undefined
export const saveSession = async () => {}
export const saveFiles = async () => {}
export const deleteSession = async () => {}
export const pinSession = async () => {}
export const renameSession = async () => {}
globalThis.__calls = calls
`)
const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href
const collectorStub = new URL('../fixtures/url-import-stubs/collector.mjs', import.meta.url).href
installHooks((specifier, parent) => {
  if (specifier === './errors.js' || specifier === './history/errors.js') { return errorsStub }
  if (specifier === '../../diagnostics/collector.js') { return collectorStub }
  if (specifier === './db.js' && /\/chat\/store\.ts$/.test(parent)) { return fakeDB }
  return null
})
await installBuildDefines()
const store = await import('../../src/services/chat/store.ts')
const calls = globalThis.__calls
const reset = () => { calls.length = 0; store.useChatStore.setState({ importingHistory: false, ready: true, sessions: [] }) }
const noopGuard = (run) => run()

test('importHistoryInto 不传 guard（overwrite / merge / skip）→ 拒绝，不写、不提交、不占锁', async () => {
  for (const mode of ['overwrite', 'merge', 'skip']) {
    reset()
    let wrote = false
    await assert.rejects(store.importHistoryInto(async () => { wrote = true }, mode), /guard/i, mode)
    assert.equal(wrote, false, `${mode}: write 不得执行`)
    assert.ok(!calls.includes('commitStaging') && !calls.includes('mergeStaging'), mode)
    assert.equal(store.useChatStore.getState().importingHistory, false, `${mode}: 不得占着导入锁`)
  }
})

test('replaceHistory 不传 guard → 拒绝；显式传入 guard 时按原行为提交', async () => {
  reset()
  await assert.rejects(store.replaceHistory(async () => {}), /guard/i)
  assert.ok(!calls.includes('commitStaging'))
  reset()
  await store.replaceHistory(async () => {}, noopGuard)
  assert.ok(calls.includes('commitStaging'))
})

test('静态：store.ts 中 importHistoryInto 的 guard 形参无 ? 且无默认值；backup.ts 生产入口都传了 guard', () => {
  const src = readFileSync(new URL('../../src/services/chat/store.ts', import.meta.url), 'utf8')
  const sig = src.slice(src.indexOf('export const importHistoryInto'), src.indexOf('): Promise<HistoryImportSummary>'))
  assert.match(sig, /guardOverwrite: /)
  assert.doesNotMatch(sig, /guardOverwrite\?|guardOverwrite\s*=[^>]/)
  const backup = readFileSync(new URL('../../src/services/chat/backup.ts', import.meta.url), 'utf8')
  assert.equal((backup.match(/importHistoryInto\(/g) ?? []).length, 2)
  assert.match(backup, /createHistoryCommitGuard\('clear-history',\s*\{\s*open:/)
  assert.match(backup, /createHistoryCommitGuard\('import-overwrite',\s*\{\s*open:/)
})
