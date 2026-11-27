// [layer: unit | 依赖: 无（纯 Node；IndexedDB / 原生桥 / 诊断只替换边界） | 耗时: <5s]
//
// W6-B：把「快照恢复」与「加密归档导出/导入」从「写了但界面摸不到」接到真实入口上。
// 本文件钉四件事（都能在裸 Node 里断言，不伪造点击）：
//
//   §1 恢复编排：列出 → 预览 → 二次确认 → 执行 → 结果；每一步失败都不得改动现场数据
//   §2 加密导出：给了口令 → JLENCARC 信封，解密回来与明文 ZIP **逐字节相同**
//   §3 无口令：与接线前完全一样（普通 ZIP、不带魔数、文件名不带 .enc、两次导出字节一致）
//   §4 导出走会话存储端口：配置了仓库就读仓库，不再直连 db.loadSession
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w6b-restore-entry.test.mjs
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { asTypescript, installBuildDefines } from '../fixtures/domain05/hooks.mjs'

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`

// ── 边界替身：只有存储 / 列表 / 诊断三处 ─────────────────────────────────────────
const dbStub = dataUrl(`
export const originals = new Map()
export const calls = []
export const loadFile = async (id) => originals.get(id)
export const loadSession = async (id) => { calls.push(id); return undefined }
export const clearStaging = async () => {}
export const reportStorageError = () => () => {}
globalThis.__dbCalls = calls
`)

// store 替身带上 `getSessionRepository`：§4 要证「导出读的是配置的仓库而不是 db」。
// 访问器读 globalThis.__repo，所以用例可以先 import 再配置。
const storeStub = dataUrl(`
export const state = { sessions: [], sessionCache: {} }
export const useChatStore = { getState: () => state }
export const replaceHistory = async (run) => await run()
export const importHistoryInto = async () => ({ sessions: 0, skipped: [], mode: 'replace' })
export const getSessionRepository = () => globalThis.__repo
globalThis.__uxStore = state
`)

const collectorStub = new URL('../fixtures/url-import-stubs/collector.mjs', import.meta.url).href
const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = String(context.parentURL ?? '')
    if ((specifier === './errors.js' || specifier === './history/errors.js') && !parent.includes('/api/')) {
      return { url: errorsStub, shortCircuit: true }
    }
    if (specifier === '../../diagnostics/collector.js') return { url: collectorStub, shortCircuit: true }
    if (specifier === './db.js' && parent.endsWith('/chat/backup.ts')) return { url: dbStub, shortCircuit: true }
    if (specifier === '../db.js' && parent.includes('/history/')) return { url: dbStub, shortCircuit: true }
    if (specifier === './store.js' && parent.endsWith('/chat/backup.ts')) return { url: storeStub, shortCircuit: true }
    const typescript = asTypescript(specifier, context.parentURL)
    if (typescript !== null) return { url: typescript, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

await installBuildDefines()

const { createRestoreEntry } = await import('../../src/components/settings/restoreEntry.ts')
const { exportHistory } = await import('../../src/services/chat/backup.ts')
const { decryptArchive } = await import('../../src/services/chat/history/encryptedArchive.ts')
const { createWebCryptoPort } = await import('../../src/services/chat/history/encryptedArchiveWebCrypto.ts')

const store = globalThis.__uxStore
const dbCalls = globalThis.__dbCalls
const T = 1_760_000_000_000

// ─────────────────────────────────────────────────── 恢复编排：假端口

/** 一代快照行（`SnapshotRow` 的字面量形态；校验失败的代带 invalidReasons）。 */
const row = (over = {}) => ({
  snapshotId: 'gen-3',
  generation: 3,
  createdAt: T,
  operation: 'import-overwrite',
  state: 'committed',
  protected: false,
  sessions: 2,
  files: 1,
  objects: 7,
  missing: 0,
  bytes: 4096,
  valid: true,
  invalidReasons: [],
  ...over,
})

const previewOf = (snapshotId) => ({
  snapshotId,
  counts: { sessions: 2, files: 1, messages: 4, missing: 0 },
  diff: {
    sessions: { added: 1, removed: 0, changed: 1, same: 0 },
    files: { added: 0, removed: 0, changed: 1, same: 0 },
  },
})

/**
 * 假端口：每个动作都被记录（`calls`），可以让任意一步抛错或返回失败结果。
 * 恢复编排只认这个形状，所以「失败关闭」的语义能在没有 IndexedDB 的环境里断言。
 */
const createPort = (over = {}) => {
  const calls = []
  const port = {
    calls,
    list: async () => {
      calls.push('list')
      if (over.listError) {
        throw over.listError
      }
      return over.rows ?? [row()]
    },
    preview: async (snapshotId) => {
      calls.push(`preview:${snapshotId}`)
      if (over.previewError) {
        throw over.previewError
      }
      return over.preview ?? previewOf(snapshotId)
    },
    setProtected: async (snapshotId, value) => {
      calls.push(`protect:${snapshotId}:${String(value)}`)
      if (over.protectError) {
        throw over.protectError
      }
    },
    restore: async (snapshotId) => {
      calls.push(`restore:${snapshotId}`)
      if (over.restoreThrows) {
        throw over.restoreThrows
      }
      return (
        over.outcome ?? {
          ok: true,
          rollbackPointIds: ['pre-restore-1'],
          restored: { sessions: 2, files: 1, missingFiles: 0 },
        }
      )
    },
  }
  return port
}

test('恢复编排：列出 → 预览 → 二次确认 → 执行 → 结果（不确认不执行）', async () => {
  const port = createPort()
  const entry = createRestoreEntry(port)

  await entry.refresh()
  assert.deepEqual(port.calls, ['list'])
  assert.equal(entry.getState().loaded, true)
  assert.equal(entry.getState().rows.length, 1)

  entry.select('gen-3')
  assert.equal(entry.getState().selectedId, 'gen-3')
  await entry.preview()
  assert.deepEqual(port.calls, ['list', 'preview:gen-3'])
  assert.equal(entry.getState().preview.counts.sessions, 2)

  // 预览成功但**没有**二次确认：一步都不许写。
  assert.equal(port.calls.filter((call) => call.startsWith('restore:')).length, 0)
  entry.requestRestore()
  assert.equal(entry.getState().stage, 'confirming')
  assert.equal(port.calls.filter((call) => call.startsWith('restore:')).length, 0)

  await entry.confirm()
  const state = entry.getState()
  assert.deepEqual(port.calls.slice(0, 3), ['list', 'preview:gen-3', 'restore:gen-3'])
  assert.equal(state.result.restored.sessions, 2)
  assert.deepEqual(state.result.rollbackPointIds, ['pre-restore-1'])
  assert.equal(state.failure, null)
  // 恢复后重读列表（代数与保护点都变了），预演作废。
  assert.equal(port.calls.filter((call) => call === 'list').length, 2)
  assert.equal(state.preview, null)
})

test('恢复编排：列不出快照 ≠ 没有快照（loaded 保持 false，只挂错误）', async () => {
  const port = createPort({ listError: new Error('protection db is blocked') })
  const entry = createRestoreEntry(port)
  await entry.refresh()
  const state = entry.getState()
  assert.equal(state.loaded, false)
  assert.equal(state.rows.length, 0)
  assert.equal(state.failure.step, 'list')
  // 只读动作，现场没动。
  assert.equal(state.failure.dataState, 'unchanged')
  assert.match(state.failure.detail, /blocked/)
  assert.equal(state.stage, 'idle')
})

test('恢复编排：预览失败就没有「可恢复」，二次确认也进不去', async () => {
  const port = createPort({ previewError: new Error('manifest unreadable') })
  const entry = createRestoreEntry(port)
  await entry.refresh()
  entry.select('gen-3')
  await entry.preview()
  assert.equal(entry.getState().preview, null)
  assert.equal(entry.getState().failure.step, 'preview')
  assert.equal(entry.getState().failure.dataState, 'unchanged')
  entry.requestRestore()
  assert.equal(entry.getState().stage, 'idle')
  await entry.confirm()
  assert.equal(port.calls.filter((call) => call.startsWith('restore:')).length, 0)
})

test('恢复编排：校验没通过的一代选不中（也就无法预览/恢复）', async () => {
  const port = createPort({ rows: [row({ valid: false, invalidReasons: ['object-hash-mismatch'] })] })
  const entry = createRestoreEntry(port)
  await entry.refresh()
  entry.select('gen-3')
  const state = entry.getState()
  assert.equal(state.selectedId, null)
  assert.equal(state.failure.code, 'snapshot-invalid')
  assert.match(state.failure.detail, /object-hash-mismatch/)
  await entry.preview()
  assert.equal(port.calls.filter((call) => call.startsWith('preview:')).length, 0)
})

test('恢复编排：执行失败按阶段说清现场状态（未改动 / 可能已提交 / 无法确认）', async () => {
  const untouched = createRestoreEntry(
    createPort({
      outcome: { ok: false, phase: 'stage', code: 'quota-exceeded', detail: 'no room', rollbackPointIds: ['pre-restore-9'] },
    })
  )
  await untouched.refresh()
  untouched.select('gen-3')
  await untouched.preview()
  untouched.requestRestore()
  await untouched.confirm()
  assert.equal(untouched.getState().failure.step, 'restore')
  assert.equal(untouched.getState().failure.phase, 'stage')
  // stage 阶段失败：restoreSnapshot 保证正式数据未动。
  assert.equal(untouched.getState().failure.dataState, 'unchanged')
  assert.deepEqual(untouched.getState().failure.rollbackPointIds, ['pre-restore-9'])
  // 失败后预览作废：必须重新预览一次才能再点恢复（不做「再点一次就好」的暗示）。
  assert.equal(untouched.getState().preview, null)
  assert.equal(untouched.getState().result, null)
  untouched.requestRestore()
  assert.equal(untouched.getState().stage, 'idle')

  const committed = createRestoreEntry(
    createPort({
      outcome: { ok: false, phase: 'post-commit', code: 'verify-after-commit', detail: 'mismatch', rollbackPointIds: ['pre-restore-10'] },
    })
  )
  await committed.refresh()
  committed.select('gen-3')
  await committed.preview()
  committed.requestRestore()
  await committed.confirm()
  // post-commit 之后**不能**说「未改动」。
  assert.equal(committed.getState().failure.dataState, 'changed')

  const unknown = createRestoreEntry(createPort({ restoreThrows: new Error('port crashed') }))
  await unknown.refresh()
  unknown.select('gen-3')
  await unknown.preview()
  unknown.requestRestore()
  await unknown.confirm()
  assert.equal(unknown.getState().failure.code, 'restore-threw')
  // 端口自己抛错：没有任何证据说明现场没变。
  assert.equal(unknown.getState().failure.dataState, 'unknown')
})

test('恢复编排：标记保护点只改代记录，失败不动数据', async () => {
  const port = createPort()
  const entry = createRestoreEntry(port)
  await entry.refresh()
  await entry.toggleProtected('gen-3')
  assert.deepEqual(port.calls, ['list', 'protect:gen-3:true'])
  assert.equal(entry.getState().rows[0].protected, true)
  assert.deepEqual(entry.getState().lastProtect, { snapshotId: 'gen-3', protected: true })

  const failing = createRestoreEntry(createPort({ protectError: new Error('readonly catalog') }))
  await failing.refresh()
  await failing.toggleProtected('gen-3')
  assert.equal(failing.getState().failure.step, 'protect')
  assert.equal(failing.getState().failure.dataState, 'unchanged')
  assert.equal(failing.getState().rows[0].protected, false)
})

// ─────────────────────────────────────────────── 加密导出 / 明文导出 / 存储端口

/** 最小会话；`files` 里挂一个 id 就会进归档的附件表。 */
const makeSession = (id) => ({
  id,
  title: id,
  createdAt: T,
  updatedAt: T,
  messages: [
    { id: `${id}-u`, role: 'user', content: `${id} 的问题`, files: [], createdAt: T },
    { id: `${id}-a`, role: 'assistant', content: `${id} 的回答`, createdAt: T },
  ],
})

/** 导出可用的列表摘要（导出只读 summary + 详情）。 */
const seed = (ids) => {
  store.sessions = ids.map((id) => ({ id, title: id, createdAt: T, updatedAt: T, messageCount: 2 }))
  store.sessionCache = {}
}

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer())
const MAGIC = 'JLENCARC'

test('加密导出：口令 → JLENCARC 信封，解密回来与明文 ZIP 逐字节相同', async () => {
  seed(['s1', 's2'])
  globalThis.__repo = { loadSession: async (id) => makeSession(id) }
  const crypto = createWebCryptoPort()

  const plain = await exportHistory({})
  const plainBytes = await bytesOf(plain.blob)
  assert.equal(plain.encrypted, false)
  assert.match(plain.name, /\.zip$/)

  const sealed = await exportHistory({ passphrase: 'correct horse', crypto })
  const sealedBytes = await bytesOf(sealed.blob)
  assert.equal(sealed.encrypted, true)
  assert.match(sealed.name, /\.zip\.enc$/)
  assert.equal(new TextDecoder().decode(sealedBytes.subarray(0, MAGIC.length)), MAGIC)
  // 内容确实被换掉了（不是「加了后缀的明文」）。
  assert.notDeepEqual(sealedBytes.subarray(MAGIC.length), plainBytes.subarray(MAGIC.length))

  const opened = await decryptArchive(sealedBytes, 'correct horse', crypto)
  assert.deepEqual(Buffer.from(opened), Buffer.from(plainBytes))

  // 错口令必须失败关闭，不能解出半个包。
  await assert.rejects(() => decryptArchive(sealedBytes, 'wrong horse', crypto), /passphrase|corrupt/i)
})

test('无口令导出：与接线前完全一样（普通 ZIP、无魔数、两次字节一致）', async () => {
  seed(['s1', 's2'])
  globalThis.__repo = { loadSession: async (id) => makeSession(id) }
  const first = await exportHistory({})
  const second = await exportHistory({})
  const a = await bytesOf(first.blob)
  const b = await bytesOf(second.blob)
  // ZIP 本地文件头 'PK\x03\x04'：没有口令时必须还是裸 ZIP。
  assert.deepEqual([...a.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  assert.notEqual(new TextDecoder().decode(a.subarray(0, MAGIC.length)), MAGIC)
  assert.equal(first.name.endsWith('.enc'), false)
  assert.equal(first.encrypted, false)
  // 明文路径没有引入随机量（ZIP 内 mtime 固定）：两次导出逐字节相同。
  assert.deepEqual(Buffer.from(a), Buffer.from(b))
})

test('导出读会话存储端口：配置了仓库就用仓库，不再直连 db.loadSession', async () => {
  seed(['s1', 's2'])
  const seen = []
  globalThis.__repo = {
    loadSession: async (id) => {
      seen.push(id)
      return makeSession(id)
    },
  }
  dbCalls.length = 0
  const result = await exportHistory({})
  assert.deepEqual(seen, ['s1', 's2'])
  // db 替身的 loadSession 一次都不该被调用（它就是「绕开端口」的旧路径）。
  assert.deepEqual(dbCalls, [])
  assert.equal(result.sessions, 2)
})
