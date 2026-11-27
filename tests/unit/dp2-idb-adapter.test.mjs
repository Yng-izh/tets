// [layer: unit | 依赖: 无（纯 Node，假 LiveSource + 假 SnapshotStore，不碰真实 IndexedDB） | 耗时: <1s]
// DP-2 适配器逻辑与故障注入（B04 / B05 / B13 / B24 中能在 Node 内证明的部分）。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp2-idb-adapter.test.mjs
// 真机 / 真实 IDB 才能证明的部分（强杀、断电、磁盘满、权限拒绝）不在这里，见 dp-2-report.md 的 NOT_RUN。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { createIdbSnapshotPort, readLiveCountsFrom } = await import('../../src/services/chat/protection/idbAdapter.ts')
const { snapshotBeforeDestructive, SnapshotGuardError } = await import(
  '../../src/services/chat/protection/snapshotBeforeDestructive.ts'
)
const { verifySnapshot } = await import('../../src/services/chat/protection/verifySnapshot.ts')
const { canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')

const sha = async (data) => createHash('sha256').update(data).digest('hex')
const bytes = (text) => new TextEncoder().encode(text)

const session = (id, fileIds = []) => ({
  id,
  title: `t-${id}`,
  messages: [
    { id: `${id}-m1`, role: 'user', content: 'hi', files: fileIds.map((f) => ({ id: f, name: f })) },
    { id: `${id}-m2`, role: 'assistant', content: 'yo' },
  ],
})

/** 假现场：Map 即存储；hooks 用来注入故障。 */
const makeLive = ({ sessions = [], files = {} } = {}) => {
  const live = {
    sessions: new Map(sessions.map((s) => [s.id, s])),
    files: new Map(Object.entries(files).map(([k, v]) => [k, bytes(v)])),
    hooks: {},
    listSessionIds: async () => {
      if (live.hooks.listSessionIds) { return live.hooks.listSessionIds() }
      return [...live.sessions.keys()]
    },
    readSession: async (id) => live.sessions.get(id),
    listFileIds: async () => {
      if (live.hooks.listFileIds) { return live.hooks.listFileIds() }
      return [...live.files.keys()]
    },
    readFile: async (id) => {
      const out = live.files.get(id)
      live.hooks.afterReadFile?.(id)
      return out
    },
  }
  return live
}

/** 内存版 SnapshotStore：gens 记录每代状态；faults 用来注入写失败 / 读篡改。 */
const makeStore = () => {
  const store = {
    gens: new Map(),
    faults: {},
    putCount: 0,
    begin: async (id) => {
      const committed = [...store.gens].filter(([, g]) => g.state === 'committed').map(([gid, g]) => ({ ...g, id: gid }))
      const last = committed.sort((a, b) => b.generation - a.generation)[0]
      store.gens.set(id, { state: 'staging', generation: (last?.generation ?? 0) + 1, objects: new Map(), manifest: null })
      return { generation: (last?.generation ?? 0) + 1, parentBackupId: last ? last.id : null }
    },
    putObject: async (id, objectId, data) => {
      store.putCount += 1
      if (store.faults.failPutAt === store.putCount) { throw new Error('QuotaExceededError (injected)') }
      store.gens.get(id).objects.set(objectId, data)
    },
    putManifest: async (id, manifest) => { store.gens.get(id).manifest = manifest },
    getManifest: async (id) => store.gens.get(id)?.manifest ?? undefined, // D6/F5
    getObject: async (id, objectId) => {
      const out = store.gens.get(id)?.objects.get(objectId)
      if (out && store.faults.tamper) { const c = new Uint8Array(out); c[0] ^= 1; return c }
      return out
    },
    commit: async (id) => {
      if (store.faults.failCommit) { throw new Error('commit failed (injected)') }
      const gen = store.gens.get(id)
      if (!gen || !gen.manifest) { throw new Error('unknown or incomplete generation') }
      gen.state = 'committed'
    },
    discard: async (id) => { store.gens.delete(id) },
    committedIds: () => [...store.gens].filter(([, g]) => g.state === 'committed').map(([id]) => id),
  }
  return store
}

const build = (live, store, over = {}) => {
  let n = 0
  const port = createIdbSnapshotPort({
    live, store, hash: sha, now: () => 1_700_000_000_000, newId: () => `bk-${++n}`, appVersion: 'test', ...over,
  })
  return { port, deps: { port, hash: sha, readLiveCounts: () => readLiveCountsFrom(live) } }
}

const guardRun = (deps, run) => snapshotBeforeDestructive('clear-history', deps, run)
const blocked = (err) => err instanceof SnapshotGuardError && err.phase === 'verify'

test('capture 产出的 manifest 可独立对账；commit 前不算可用快照', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1']), session('s2')], files: { f1: 'AAA', f2: 'BB' } })
  const store = makeStore()
  const { port } = build(live, store)
  const manifest = await port.capture({ operation: 'clear-history' })
  assert.deepEqual(manifest.recordCounts, { sessions: 2, messages: 4, files: 2, assets: 0, missingFiles: 0 })
  assert.equal(manifest.schemaVersion, 12)
  assert.deepEqual(manifest.objects.find((o) => o.id === 'session:s1').dependsOn, ['file:f1'])
  assert.deepEqual(store.committedIds(), [], '未 commit 不可被当作快照')
  const r = await verifySnapshot(manifest, port, { hash: sha, expectedLive: await readLiveCountsFrom(live) })
  assert.equal(r.ok, true, JSON.stringify(r.failures))
  await port.commit(manifest.backupId)
  assert.deepEqual(store.committedIds(), [manifest.backupId])
})

test('guard + 适配器：成功时先 commit 再放行；第二次快照 parent 指向上一代', async () => {
  const live = makeLive({ sessions: [session('s1')], files: {} })
  const store = makeStore()
  const { deps } = build(live, store)
  const order = []
  const seen = []
  await guardRun({ ...deps, onVerified: (m) => seen.push(m) }, async () => { order.push(store.committedIds().length) })
  await guardRun({ ...deps, onVerified: (m) => seen.push(m) }, async () => {})
  assert.deepEqual(order, [1])
  assert.equal(seen[1].parentBackupId, seen[0].backupId)
  assert.equal(seen[1].generation, 2)
})

test('B04 悬空引用（缺图只显示文件名，合法状态）：登记为 missing 并放行；抹掉登记的伪造仍拦截（D6/F1 口径变更）', async () => {
  const live = makeLive({ sessions: [session('s1', ['f9'])], files: { f1: 'A' } })
  const store = makeStore()
  const { deps } = build(live, store)
  let ran = false
  await guardRun(deps, async () => { ran = true })
  assert.equal(ran, true)
  assert.deepEqual(store.gens.get('bk-1').manifest.missingObjects, [{ id: 'file:f9', referencedBy: ['session:s1'] }])

  const store2 = makeStore()
  const { deps: deps2 } = build(live, store2)
  const stripped = { ...deps2.port, capture: async (r) => {
    const m = await deps2.port.capture(r)
    const u = { ...m, missingObjects: [], recordCounts: { ...m.recordCounts, missingFiles: 0 }, manifestSha256: '' }
    return { ...u, manifestSha256: await sha(canonicalBytes(u)) }
  } }
  ran = false
  await assert.rejects(guardRun({ ...deps2, port: stripped }, async () => { ran = true }), (e) => blocked(e) && /dangling-reference/.test(e.message))
  assert.equal(ran, false)
  assert.equal(store2.gens.size, 0)
})

test('B04 捕获期间并发新增会话 → 现场计数不符，拦截', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1'])], files: { f1: 'A' } })
  live.hooks.afterReadFile = () => { live.sessions.set('s-new', session('s-new')) }
  const store = makeStore()
  const { deps } = build(live, store)
  let ran = false
  await assert.rejects(guardRun(deps, async () => { ran = true }), (e) => blocked(e) && /live-mismatch/.test(e.message))
  assert.equal(ran, false)
  assert.equal(store.committedIds().length, 0)
})

test('B04 枚举到的会话在读取时消失 → capture 抛错', async () => {
  const live = makeLive({ sessions: [session('s1')] })
  live.hooks.listSessionIds = async () => ['s1', 'ghost']
  const store = makeStore()
  const { port } = build(live, store)
  await assert.rejects(port.capture({ operation: 'clear-history' }), /ghost/)
  assert.equal(store.gens.size, 0)
})

test('capture 枚举失败必须抛错，不得返回空 manifest（O3）', async () => {
  for (const hook of ['listSessionIds', 'listFileIds']) {
    for (const bad of [async () => { throw new Error('enum boom') }, async () => undefined, async () => null]) {
      const live = makeLive({ sessions: [session('s1')], files: { f1: 'A' } })
      live.hooks[hook] = bad
      const store = makeStore()
      const { port, deps } = build(live, store)
      await assert.rejects(port.capture({ operation: 'clear-history' }), undefined, `${hook}`)
      let ran = false
      await assert.rejects(guardRun(deps, async () => { ran = true }))
      assert.equal(ran, false)
      assert.equal(store.gens.size, 0, '失败后不留暂存代')
    }
  }
})

test('现场确实为空：空快照 + 现场计数 0 → 放行', async () => {
  const live = makeLive()
  const { deps } = build(live, makeStore())
  assert.equal(await guardRun(deps, async () => 'ok'), 'ok')
})

test('readLiveCountsFrom 枚举失败时抛错（不返回 0 计数）', async () => {
  const live = makeLive({ sessions: [session('s1')] })
  live.hooks.listFileIds = async () => { throw new Error('boom') }
  await assert.rejects(readLiveCountsFrom(live), /boom/)
})

test('B05 写对象中途失败（磁盘满注入）：无未完成代、旧有效点仍可读、不放行', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1']), session('s2')], files: { f1: 'A' } })
  const store = makeStore()
  const { deps } = build(live, store)
  await guardRun(deps, async () => {})
  const [good] = store.committedIds()
  assert.ok(good)
  store.faults.failPutAt = store.putCount + 2
  let ran = false
  await assert.rejects(guardRun(deps, async () => { ran = true }), /QuotaExceeded/)
  assert.equal(ran, false)
  assert.deepEqual(store.committedIds(), [good])
  assert.equal(store.gens.size, 1, '失败代已丢弃')
  assert.ok(await store.getObject(good, 'session:s1'), '旧有效点仍可读')
})

test('B05 commit 失败：丢弃暂存代、不放行；未知代 commit 抛错', async () => {
  const live = makeLive({ sessions: [session('s1')] })
  const store = makeStore()
  const { port, deps } = build(live, store)
  store.faults.failCommit = true
  let ran = false
  await assert.rejects(guardRun(deps, async () => { ran = true }), /commit failed/)
  assert.equal(ran, false)
  assert.equal(store.gens.size, 0)
  store.faults.failCommit = false
  await assert.rejects(port.commit('nope'))
})

test('B13 对象被篡改 / manifest 被篡改 → 对账失败，拦截并丢弃', async () => {
  const live = makeLive({ sessions: [session('s1', ['f1'])], files: { f1: 'AAA' } })
  const store = makeStore()
  const { deps } = build(live, store)
  store.faults.tamper = true
  let ran = false
  await assert.rejects(guardRun(deps, async () => { ran = true }), (e) => blocked(e) && /hash-mismatch/.test(e.message))
  assert.equal(ran, false)
  assert.equal(store.gens.size, 0)
  store.faults.tamper = false
  const forged = { ...deps.port, capture: async (r) => {
    const m = await deps.port.capture(r)
    return { ...m, recordCounts: { ...m.recordCounts, sessions: 99 } }
  } }
  await assert.rejects(guardRun({ ...deps, port: forged }, async () => { ran = true }), (e) => blocked(e) && /manifest-digest/.test(e.message))
  assert.equal(ran, false)
})

test('B24 验证不可被跳过：对象缺失 → 拦截；任何分支都不能得到 verified 而不对账', async () => {
  const live = makeLive({ sessions: [session('s1')] })
  const store = makeStore()
  const { port, deps } = build(live, store)
  const lossy = { ...port, readObject: async () => undefined }
  let ran = false
  await assert.rejects(guardRun({ ...deps, port: lossy }, async () => { ran = true }), (e) => blocked(e) && /object-missing/.test(e.message))
  assert.equal(ran, false)
  // 空 manifest 但现场非空（伪造“虚假成功”）：拦截
  const fakeEmpty = { ...port, capture: async (r) => {
    const m = await port.capture(r)
    return { ...m, objects: [], recordCounts: { sessions: 0, messages: 0, files: 0, assets: 0 } }
  } }
  await assert.rejects(guardRun({ ...deps, port: fakeEmpty }, async () => { ran = true }), blocked)
  assert.equal(ran, false)
})
