// [layer: unit | 依赖: fake-indexeddb（devDependencies；缺失即失败，不 skip）| 耗时: <5s]
// P3-f 恢复往返：快照 → 破坏 → 恢复，现场与快照前逐字节一致（会话 canonical 字节、摘要、附件字节与 MIME），
// 含「缺图」状态；恢复前自动留回滚点（pre-restore），回滚点本身可再恢复。fake-indexeddb 非真机，强杀/断电 NOT_RUN。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3f-restore-roundtrip.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { corruptLive, dumpLive, dumpProtection, openDB, reset, seedLive } from '../helpers/p3f-env.mjs'
import { backends, createIdbSnapshotPort, createHistoryCommitGuard, readLiveCountsFrom, webCryptoSha256 } from '../helpers/p3f-env.mjs'
import { restoreWith, takeSnapshot, withDeps } from '../helpers/p3f-restore-env.mjs'

const list = () => withDeps((d, m) => m.listSnapshots({ catalog: d.catalog, hash: d.hash }))

/**
 * 造一代「DP-2 时代」的记录：不带 operation 字段（本文件只验标签回落与事后标注）。
 *
 * 为什么不用 `takeLegacySnapshot`（无参 guard）：W7-1 之后生产默认守卫会先「开机」，密钥落宿主
 * `localStorage`；Node 里没有宿主存储 ⇒ 失败关闭（那是应有的行为，见 w8-00 的回归用例）。
 * 所以这里显式装配 DP-2 那套后端：`openIdbSnapshotStore()` 不传密钥端口 = 明文代次，
 * 与本文件其余用例（同样走无密钥后端）口径一致。
 */
const takeLegacyDp2Snapshot = async (operation) => {
  const live = await backends.openIdbLiveSource()
  const store = await backends.openIdbSnapshotStore()
  const port = createIdbSnapshotPort({ live, store, hash: webCryptoSha256 })
  try {
    await createHistoryCommitGuard(operation, {
      open: async () => ({ port, readLiveCounts: () => readLiveCountsFrom(live), close: () => {} }),
    })(async () => {})
  } finally {
    live.close()
    store.close()
  }
}

test('往返：快照→破坏→恢复，逐字节一致含附件；缺图保持缺图', async () => {
  await reset()
  await seedLive()
  const before = await dumpLive()
  assert.equal(Object.keys(before.files).length, 2)
  await takeSnapshot()
  await corruptLive()
  const broken = await dumpLive()
  assert.notDeepEqual(broken, before, '负控：破坏后现场必须与快照前不同，否则比较没有鉴别力')
  const [snap] = await list()
  const result = await restoreWith(snap.snapshotId)
  assert.equal(result.ok, true)
  assert.deepEqual(await dumpLive(), before)
  assert.equal(before.files.fx, undefined, '缺图不伪造字节')
  assert.equal(result.restored.missingFiles, 1)
  assert.equal(result.restored.sessions, 3)
  assert.equal(result.restored.files, 2)
})

test('往返：重复恢复幂等，不重复会话/附件；暂存库已清空', async () => {
  await reset()
  await seedLive()
  const before = await dumpLive()
  await takeSnapshot()
  const [snap] = await list()
  await restoreWith(snap.snapshotId)
  await restoreWith(snap.snapshotId)
  const after = await dumpLive()
  assert.deepEqual(after, before)
  assert.equal(after.staging, 0)
  assert.equal(Object.keys(after.sessions).length, 3)
})

test('回滚点：恢复前自动做 pre-restore 快照，内容=恢复前现场，且可被再次恢复', async () => {
  await reset()
  await seedLive()
  await takeSnapshot()
  await corruptLive()
  const broken = await dumpLive()
  const [snap] = await list()
  const result = await restoreWith(snap.snapshotId)
  assert.equal(result.rollbackPointIds.length, 1)
  const after = await list()
  const point = after.find((s) => s.snapshotId === result.rollbackPointIds[0])
  assert.equal(point.operation, 'pre-restore')
  assert.equal(point.valid, true)
  assert.equal(point.sessions, 1, '回滚点里是被破坏的现场（1 条垃圾会话）')
  await restoreWith(point.snapshotId)
  assert.deepEqual(await dumpLive(), broken, '恢复回滚点后现场回到破坏态')
})

test('listSnapshots：元信息（时间/操作名/会话数/对象数/missing 数/有效）与篡改后 valid=false', async () => {
  await reset()
  await seedLive()
  await takeSnapshot('import-overwrite')
  const [snap] = await list()
  assert.equal(snap.operation, 'import-overwrite', '操作名随快照落盘')
  assert.equal(snap.sessions, 3)
  assert.equal(snap.files, 2)
  assert.equal(snap.objects, 5)
  assert.equal(snap.missing, 1)
  assert.equal(snap.valid, true)
  assert.equal(typeof snap.createdAt, 'number')
  assert.equal(snap.state, 'committed')
  const db = await openDB('chat-demo-protection')
  const key = (await db.getAllKeys('objects')).map(String).find((k) => k.endsWith('|file:f1'))
  await db.put('objects', new Uint8Array([1, 2, 3]), key)
  db.close()
  const [bad] = await list()
  assert.equal(bad.valid, false)
  assert.ok(bad.invalidReasons.some((r) => r.startsWith('length-mismatch') || r.startsWith('hash-mismatch')))
  assert.deepEqual((await dumpProtection()).gens.length, 1)
})

test('旧 guard 产生的快照没有操作名：显示回落值 guard-snapshot，可事后标注，不伪造', async () => {
  await reset()
  await seedLive()
  await takeLegacyDp2Snapshot('import-overwrite')
  const [snap] = await list()
  assert.equal(snap.operation, 'guard-snapshot')
  await withDeps((d) => d.catalog.setOperation(snap.snapshotId, 'import-overwrite'))
  assert.equal((await list())[0].operation, 'import-overwrite')
})

test('previewRestore：只读；给出与现场的差异；对象 sha 全部核对', async () => {
  await reset()
  await seedLive()
  await takeSnapshot()
  await corruptLive()
  const [snap] = await list()
  const liveBefore = await dumpLive()
  const protBefore = await dumpProtection()
  const p = await withDeps((d, m) => m.previewRestore(snap.snapshotId, { catalog: d.catalog, hash: d.hash, live: d.live }))
  assert.equal(p.checkedObjects, 5)
  assert.deepEqual(p.counts, { sessions: 3, files: 2, missing: 1, messages: 2 })
  assert.deepEqual(p.diff.sessions, { added: 3, removed: 1, changed: 0, same: 0 })
  assert.deepEqual(p.diff.files, { added: 2, removed: 0, changed: 0, same: 0 })
  assert.deepEqual(await dumpLive(), liveBefore, '预览不写现场')
  assert.deepEqual(await dumpProtection(), protBefore, '预览不写快照库')
  const noLive = await withDeps((d, m) => m.previewRestore(snap.snapshotId, { catalog: d.catalog, hash: d.hash }))
  assert.equal(noLive.diff, null, '未提供现场端口时不给差异，不猜')
})

test('恢复最旧的快照：回滚点提交时的剪枝不得把源快照挤掉（源被临时保护，结束后还原标记）', async () => {
  await reset()
  await seedLive()
  await takeSnapshot()
  await takeSnapshot()
  const snaps = await list()
  const oldest = snaps[snaps.length - 1]
  assert.equal(snaps.length, 2)
  const before = await dumpLive()
  await corruptLive()
  const result = await restoreWith(oldest.snapshotId)
  assert.equal(result.ok, true)
  assert.deepEqual(await dumpLive(), before)
  const after = await list()
  assert.ok(after.every((s) => s.protected === false), '临时保护已还原')
  assert.ok(after.some((s) => s.operation === 'pre-restore'))
})

test('残留暂存（上次中断的导入/恢复）不会混进恢复结果', async () => {
  await reset()
  await seedLive()
  await takeSnapshot()
  const before = await dumpLive()
  const db = await openDB('chat-demo')
  await db.put('sessionsStaging', { id: 'ghost', title: 'ghost', createdAt: 1, updatedAt: 1, messages: [] })
  await db.put('filesStaging', { id: 'ghostf', blob: new Blob(['x']) })
  db.close()
  const [snap] = await list()
  await restoreWith(snap.snapshotId)
  assert.deepEqual(await dumpLive(), before)
})
