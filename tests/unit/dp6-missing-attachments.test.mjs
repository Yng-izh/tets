// [layer: unit | 依赖: 无（纯 Node，假 LiveSource + 假 SnapshotStore） | 耗时: <1s]
// D6 / F1：会话引用但本地不存在的附件（导入时「缺图只显示文件名」是合法状态）
//   - capture 时就缺：manifest 显式登记 missingObjects，计数两边口径一致，放行并留痕；
//   - capture 时存在、验证时消失 / 被篡改：仍然拦截；
//   - 伪造 / 不一致的 missing 登记：拦截。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp6-missing-attachments.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { createIdbSnapshotPort, readLiveCountsFrom } = await import('../../src/services/chat/protection/idbAdapter.ts')
const { canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')
const { snapshotBeforeDestructive, SnapshotGuardError } = await import(
  '../../src/services/chat/protection/snapshotBeforeDestructive.ts'
)
const { verifySnapshot } = await import('../../src/services/chat/protection/verifySnapshot.ts')

const sha = async (data) => createHash('sha256').update(data).digest('hex')
const bytes = (text) => new TextEncoder().encode(text)
const session = (id, fileIds = []) => ({
  id,
  messages: [{ id: `${id}-m`, role: 'user', content: 'hi', files: fileIds.map((f) => ({ id: f, name: f })) }],
})

const makeLive = ({ sessions = [], files = {} } = {}) => {
  const live = {
    sessions: new Map(sessions.map((s) => [s.id, s])),
    files: new Map(Object.entries(files).map(([k, v]) => [k, bytes(v)])),
    hooks: {},
    listSessionIds: async () => [...live.sessions.keys()],
    readSession: async (id) => live.sessions.get(id),
    listFileIds: async () => [...live.files.keys()],
    readFile: async (id) => {
      const out = live.files.get(id)
      live.hooks.afterReadFile?.(id)
      return out
    },
  }
  return live
}

const makeStore = () => {
  const store = {
    gens: new Map(),
    faults: {},
    begin: async (id) => {
      store.gens.set(id, { state: 'staging', generation: 1, objects: new Map(), manifest: null })
      return { generation: 1, parentBackupId: null }
    },
    putObject: async (id, objectId, data) => { store.gens.get(id).objects.set(objectId, data) },
    putManifest: async (id, manifest) => { store.gens.get(id).manifest = manifest },
    getObject: async (id, objectId) => {
      if (store.faults.vanish === objectId) { return undefined }
      const out = store.gens.get(id)?.objects.get(objectId)
      if (out && store.faults.tamper === objectId) { const c = new Uint8Array(out); c[0] ^= 1; return c }
      return out
    },
    getManifest: async (id) => store.gens.get(id)?.manifest ?? undefined,
    commit: async (id) => { store.gens.get(id).state = 'committed' },
    discard: async (id) => { store.gens.delete(id) },
    committed: () => [...store.gens.values()].filter((g) => g.state === 'committed'),
  }
  return store
}

const build = (live, store) => {
  let n = 0
  const port = createIdbSnapshotPort({ live, store, hash: sha, now: () => 1, newId: () => `bk-${++n}`, appVersion: 'test' })
  return { port, deps: { port, hash: sha, readLiveCounts: () => readLiveCountsFrom(live) } }
}
const guardRun = (deps, run) => snapshotBeforeDestructive('clear-history', deps, run)
const blocked = (err) => err instanceof SnapshotGuardError && err.phase === 'verify'
const reseal = async (m) => {
  const unsealed = { ...m, manifestSha256: '' }
  return { ...unsealed, manifestSha256: await sha(canonicalBytes(unsealed)) }
}

test('F1 同一会话引用缺失附件：放行并留痕（missingObjects + 计数对账），不拦截', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1', 'f9']), session('s2', ['f9'])], files: { f1: 'A' } })
  const store = makeStore()
  const { deps } = build(live, store)
  let ran = false
  await guardRun(deps, async () => { ran = true })
  assert.equal(ran, true, '缺图只显示文件名是合法状态，不得让破坏性操作永久不可用')
  const [gen] = store.committed()
  assert.deepEqual(gen.manifest.missingObjects, [{ id: 'file:f9', referencedBy: ['session:s1', 'session:s2'] }])
  assert.equal(gen.manifest.recordCounts.files, 1, 'files 只计真实存在的对象')
  assert.equal(gen.manifest.recordCounts.missingFiles, 1)
  assert.equal((await readLiveCountsFrom(live)).missingFiles, 1, '现场计数与 manifest 口径一致')
})

test('F1 没有悬空时 missingObjects 为空数组、missingFiles 为 0', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1'])], files: { f1: 'A' } })
  const store = makeStore()
  await guardRun(build(live, store).deps, async () => {})
  const [gen] = store.committed()
  assert.deepEqual(gen.manifest.missingObjects, [])
  assert.equal(gen.manifest.recordCounts.missingFiles, 0)
})

test('F1 capture 时存在、验证时从存储消失 → 仍拦截（object-missing）', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1'])], files: { f1: 'A' } })
  const store = makeStore()
  store.faults.vanish = 'file:f1'
  let ran = false
  await assert.rejects(guardRun(build(live, store).deps, async () => { ran = true }), (e) => blocked(e) && /object-missing/.test(e.message))
  assert.equal(ran, false)
  assert.equal(store.gens.size, 0)
})

test('F1 capture 时存在、验证时被篡改 → 仍拦截（hash-mismatch）', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1'])], files: { f1: 'AAA' } })
  const store = makeStore()
  store.faults.tamper = 'file:f1'
  let ran = false
  await assert.rejects(guardRun(build(live, store).deps, async () => { ran = true }), (e) => blocked(e) && /hash-mismatch/.test(e.message))
  assert.equal(ran, false)
})

test('F1 capture 之后现场附件消失（存在→缺失）→ 现场对账不符，拦截', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1'])], files: { f1: 'A' } })
  live.hooks.afterReadFile = (id) => { live.files.delete(id) }
  let ran = false
  await assert.rejects(guardRun(build(live, makeStore()).deps, async () => { ran = true }), (e) => blocked(e) && /live-mismatch/.test(e.message))
  assert.equal(ran, false)
})

/** 取一份合法 manifest，按 mutate 改写后重新封印（摘要有效，专测语义对账）。 */
const forgedVerify = async (mutate, extraLive) => {
  const live = makeLive({ sessions: [session('s1', ['f1', 'f9'])], files: { f1: 'A' } })
  const store = makeStore()
  const { port } = build(live, store)
  const m = await port.capture({ operation: 'clear-history' })
  const forged = await reseal(mutate(structuredClone(m)))
  return verifySnapshot(forged, port, { hash: sha, expectedLive: extraLive ?? (await readLiveCountsFrom(live)) })
}
const codes = (r) => r.failures.map((f) => f.code)

test('F1 基线：未改动的 manifest 重新封印后验证通过', async () => {
  const r = await forgedVerify((m) => m)
  assert.equal(r.ok, true, JSON.stringify(r.failures))
})

test('F1 伪造：删掉 missing 登记隐藏悬空 → dangling-reference', async () => {
  const r = await forgedVerify((m) => { m.missingObjects = []; m.recordCounts.missingFiles = 0; return m })
  assert.equal(r.ok, false)
  assert.ok(codes(r).includes('dangling-reference'))
})

test('F1 伪造：missing 登记与 missingFiles 计数不一致 → count-mismatch', async () => {
  const r = await forgedVerify((m) => { m.recordCounts.missingFiles = 5; return m })
  assert.equal(r.ok, false)
  assert.ok(codes(r).includes('count-mismatch'))
})

test('F1 伪造：把真实存在的附件登记为 missing → missing-invalid', async () => {
  const r = await forgedVerify((m) => {
    m.missingObjects.push({ id: 'file:f1', referencedBy: ['session:s1'] })
    m.recordCounts.missingFiles = 2
    return m
  })
  assert.equal(r.ok, false)
  assert.ok(codes(r).includes('missing-invalid'))
})

test('F1 伪造：missing 条目没有任何会话引用 / referencedBy 不符 → missing-invalid', async () => {
  const r1 = await forgedVerify((m) => { m.missingObjects[0].referencedBy = ['session:nobody']; return m })
  assert.ok(codes(r1).includes('missing-invalid'))
  const r2 = await forgedVerify((m) => { m.missingObjects.push({ id: 'file:zzz', referencedBy: [] }); m.recordCounts.missingFiles = 2; return m })
  assert.ok(codes(r2).includes('missing-invalid'))
})

test('F1 缺失登记只允许 file: 类型', async () => {
  const r = await forgedVerify((m) => { m.missingObjects[0] = { id: 'session:s1', referencedBy: ['session:s1'] }; return m })
  assert.ok(codes(r).includes('missing-invalid'))
})
