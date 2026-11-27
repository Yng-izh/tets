// [layer: unit | 依赖: fake-indexeddb（devDependencies；缺失即失败，不 skip）| 耗时: <8s]
// P3-f 恢复失败关闭：预览失败 / 对象缺失 / sha 不符 / manifest 摘要或读回不符 / 暂存失败 / 暂存校验失败 /
// commit 失败 / 配额失败，各注入一次 —— 现场数据逐字节不变，已有快照与回滚点保留。
// fake-indexeddb 非真机：强杀、断电、真实磁盘满、真机 IDB 事务行为 NOT_RUN（此处为 EMU 等级模拟）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3f-restore-failclosed.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { backends, corruptLive, createIdbSnapshotPort, dumpLive, dumpProtection, guardFor, openDB, readLiveCountsFrom, reset, seedLive, webCryptoSha256 } from '../helpers/p3f-env.mjs'
import { restoreWith, takeSnapshot, withDeps } from '../helpers/p3f-restore-env.mjs'

/** 现场 = 快照之后又变过（新增 s9、删 s3、删 f2）；快照库里只有 gen1。 */
const setup = async () => {
  await reset()
  await seedLive()
  await takeSnapshot()
  const db = await openDB(backends.LIVE_DB_NAME)
  await db.put('sessions', { id: 's9', title: 'later', createdAt: 5, updatedAt: 50, messages: [] })
  await db.delete('sessions', 's3')
  await db.delete('files', 'f2')
  db.close()
  const [snap] = await withDeps((d, m) => m.listSnapshots({ catalog: d.catalog, hash: d.hash }))
  return { id: snap.snapshotId, cur: await dumpLive(), prot: await dumpProtection() }
}
const tamperObject = async (suffix, mutate) => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const key = (await db.getAllKeys('objects')).map(String).find((k) => k.endsWith(suffix))
  if (mutate) { await db.put('objects', mutate(await db.get('objects', key)), key) } else { await db.delete('objects', key) }
  db.close()
}
const expectFailClosed = async (ctx, opts, expected, { rollbackPoint = false } = {}) => {
  await assert.rejects(restoreWith(ctx.id, opts), (e) => {
    assert.equal(e.name, 'RestoreError')
    assert.equal(e.phase, expected.phase)
    if (expected.code) { assert.equal(e.code, expected.code) }
    return true
  })
  assert.deepEqual(await dumpLive(), ctx.cur, '现场（含暂存库）必须逐字节不变')
  const prot = await dumpProtection()
  if (rollbackPoint) {
    assert.equal(prot.gens.length, ctx.prot.gens.length + 1, '回滚点保留')
    assert.deepEqual(prot.gens[0], ctx.prot.gens[0], '原快照记录不变')
  } else {
    assert.deepEqual(prot, ctx.prot, '快照库原样（暂存代已丢弃，无新增）')
  }
}

test('对照：不注入故障时同一场景恢复成功且现场确实变了（证明失败用例的「不变」是注入造成的）', async () => {
  const ctx = await setup()
  await restoreWith(ctx.id)
  assert.notDeepEqual(await dumpLive(), ctx.cur)
})

test('预览失败：对象缺失 → preview/object-missing', async () => {
  const ctx = await setup()
  await tamperObject('|file:f1')
  ctx.prot = await dumpProtection()
  await expectFailClosed(ctx, {}, { phase: 'preview', code: 'object-missing' })
})

test('sha 不符：附件字节被改但长度不变 → preview/hash-mismatch', async () => {
  const ctx = await setup()
  await tamperObject('|file:f1', (b) => { const c = new Uint8Array(b); c[5] ^= 0xff; return c })
  ctx.prot = await dumpProtection()
  await expectFailClosed(ctx, {}, { phase: 'preview', code: 'hash-mismatch' })
})

test('manifest 摘要被改 → preview/manifest-digest', async () => {
  const ctx = await setup()
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const rec = (await db.getAll('generations'))[0]
  rec.manifest.recordCounts.sessions += 1
  await db.put('generations', rec)
  db.close()
  ctx.prot = await dumpProtection()
  await expectFailClosed(ctx, {}, { phase: 'preview', code: 'manifest-digest' })
})

test('manifest 读回不符：预览后第二次读到的 manifest 不同（回滚点已留） → stage/manifest-divergent', async () => {
  const ctx = await setup()
  const wrap = { catalog: (c) => { let n = 0; return { ...c,
    readManifest: async (id) => { const m = await c.readManifest(id); return n++ === 0 ? m : { ...m, createdAt: m.createdAt + 1 } } } } }
  await expectFailClosed(ctx, { wrap }, { phase: 'stage', code: 'manifest-divergent' }, { rollbackPoint: true })
})

test('未知快照 / 未提交的暂存代 → preview 拒绝', async () => {
  const ctx = await setup()
  await assert.rejects(restoreWith('bk-nope'), (e) => e.phase === 'preview' && e.code === 'snapshot-not-found')
  const db = await openDB(backends.PROTECTION_DB_NAME)
  await db.put('generations', { backupId: 'bk-stg', generation: 9, state: 'staging', createdAt: 1 })
  db.close()
  await assert.rejects(restoreWith('bk-stg'), (e) => e.phase === 'preview' && e.code === 'not-committed')
  assert.deepEqual(await dumpLive(), ctx.cur)
})

test('暂存失败：写第二个附件时抛错 → stage/stage-failed，暂存库已清，现场不变', async () => {
  const ctx = await setup()
  const wrap = { target: (t) => { let n = 0; return { ...t, stageFile: async (...a) => { if (n++ === 1) { throw new Error('boom') } return t.stageFile(...a) } } } }
  await expectFailClosed(ctx, { wrap }, { phase: 'stage', code: 'stage-failed' }, { rollbackPoint: true })
})

test('暂存校验失败：读回的暂存附件被改一字节 → verify-staged', async () => {
  const ctx = await setup()
  const wrap = { target: (t) => ({ ...t, readStagedFile: async (id) => { const b = await t.readStagedFile(id); const c = new Uint8Array(b); c[0] ^= 1; return c } }) }
  await expectFailClosed(ctx, { wrap }, { phase: 'verify-staged' }, { rollbackPoint: true })
})

test('暂存校验失败：暂存会话计数少一条 → verify-staged', async () => {
  const ctx = await setup()
  const wrap = { target: (t) => ({ ...t, listStagedSessionIds: async () => (await t.listStagedSessionIds()).slice(1) }) }
  await expectFailClosed(ctx, { wrap }, { phase: 'verify-staged' }, { rollbackPoint: true })
})

test('commit 失败：现场不变，回滚点（pre-restore，内容=现场）已保留且有效', async () => {
  const ctx = await setup()
  const wrap = { target: (t) => ({ ...t, commitStaged: async () => { throw new Error('commit boom') } }) }
  await expectFailClosed(ctx, { wrap }, { phase: 'commit' }, { rollbackPoint: true })
  const snaps = await withDeps((d, m) => m.listSnapshots({ catalog: d.catalog, hash: d.hash }))
  const point = snaps.find((s) => s.operation === 'pre-restore')
  assert.ok(point?.valid)
  assert.equal(point.sessions, 3, '回滚点记录的是恢复前的现场（s1 s2 s9）')
})

test('配额失败：回滚点写第二个对象时 QuotaExceeded → guard 阶段失败，现场与快照库原样', async () => {
  const ctx = await setup()
  const open = async () => {
    const live = await backends.openIdbLiveSource()
    const real = await backends.openIdbSnapshotStore()
    let n = 0
    const store = { ...real, putObject: async (...a) => {
      if (n++ === 1) { throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' }) }
      return real.putObject(...a)
    } }
    return { port: createIdbSnapshotPort({ live, store, hash: webCryptoSha256 }),
      readLiveCounts: () => readLiveCountsFrom(live), close: () => { live.close(); real.close() } }
  }
  await expectFailClosed(ctx, { guard: guardFor('pre-restore', { open }) }, { phase: 'guard' })
})

test('回滚点校验失败（现场计数与快照不符）→ guard 阶段失败，不提交', async () => {
  const ctx = await setup()
  const open = async () => {
    const live = await backends.openIdbLiveSource()
    const store = await backends.openIdbSnapshotStore()
    return { port: createIdbSnapshotPort({ live, store, hash: webCryptoSha256 }),
      readLiveCounts: async () => ({ sessions: 99, files: 0, assets: 0 }), close: () => { live.close(); store.close() } }
  }
  await expectFailClosed(ctx, { guard: guardFor('pre-restore', { open }) }, { phase: 'guard' })
})

test('target 提交原子性：事务中途 put 失败 → 整体回滚，现场不变（EMU：fake-indexeddb）', async () => {
  const ctx = await setup()
  await withDeps(async (d) => {
    await d.target.clearStaging()
    await d.target.stageSession('only', { id: 'only', title: 'x', createdAt: 1, updatedAt: 1, messages: [] })
    const proto = IDBObjectStore.prototype
    const orig = proto.put
    let n = 0
    proto.put = function (...a) { if (this.name === 'files' || n++ > 0) { throw new Error('put boom') } return orig.apply(this, a) }
    try { await assert.rejects(d.target.commitStaged()) } finally { proto.put = orig }
    await d.target.discardStaging()
  })
  assert.deepEqual(await dumpLive(), ctx.cur)
})

test('对照：corruptLive 之后的失败场景同样不触碰现场（破坏态也受保护）', async () => {
  const ctx = await setup()
  await corruptLive()
  ctx.cur = await dumpLive()
  await tamperObject('|file:f1')
  ctx.prot = await dumpProtection()
  await expectFailClosed(ctx, {}, { phase: 'preview', code: 'object-missing' })
})

test('阶段二 sha：预览之后附件第二次读取被改（长度不变）→ stage/hash-mismatch，回滚点已留', async () => {
  const ctx = await setup()
  const wrap = { catalog: (c) => { const reads = new Map(); return { ...c, readObject: async (id, oid) => {
    const n = (reads.get(oid) ?? 0) + 1; reads.set(oid, n)
    const b = await c.readObject(id, oid)
    if (oid === 'file:f1' && n >= 2) { const x = new Uint8Array(b); x[3] ^= 0x55; return x }
    return b
  } } } }
  await expectFailClosed(ctx, { wrap }, { phase: 'stage', code: 'hash-mismatch' }, { rollbackPoint: true })
})

test('伪造缺失对象：暂存里多出缺图 fx 的字节 → verify-staged 拒绝（缺图只能保持缺图）', async () => {
  const ctx = await setup()
  const wrap = { target: (t) => ({ ...t, stageFile: async (id, b, m) => { await t.stageFile(id, b, m); if (id === 'f1') { await t.stageFile('fx', new Uint8Array([1]), '') } } }) }
  await expectFailClosed(ctx, { wrap }, { phase: 'verify-staged' }, { rollbackPoint: true })
})
