// [layer: unit | 依赖: fake-indexeddb | 耗时: <20s]
// T4 · P3 跨模块集成链路 3：快照恢复链路
//   写数据 → 快照 → 破坏 → P3-f restoreSnapshot → 数据逐字节还原；pre-restore 回滚点存在且可用；
//   恢复后的数据必须能被 P3-a 的存储端口（真实 db.ts）读到同一份内容。
//   node --experimental-transform-types --import ./tests/helpers/injected.mjs --test tests/unit/t4-restore-chain.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { corruptLive, dumpLive, reset, sampleSessions, seedLive } from '../helpers/p3f-env.mjs'
import { restoreWith, takeSnapshot, withDeps } from '../helpers/p3f-restore-env.mjs'

const list = () => withDeps((d, m) => m.listSnapshots({ catalog: d.catalog, hash: d.hash }))

test('链路3-a 写→快照→破坏→restoreSnapshot：现场逐字节还原（会话/摘要/附件 MIME+字节）', async () => {
  await reset()
  await seedLive()
  const before = await dumpLive()
  assert.equal(Object.keys(before.sessions).length, 3)
  assert.equal(Object.keys(before.files).length, 2)
  await takeSnapshot()
  await corruptLive()
  assert.notDeepEqual(await dumpLive(), before, '负控：破坏后必须与快照前不同')
  const [snap] = await list()
  const result = await restoreWith(snap.snapshotId)
  assert.equal(result.ok, true)
  assert.deepEqual(await dumpLive(), before, '恢复后现场必须与快照前逐字节一致')
})

test('链路3-b 恢复前的 pre-restore 回滚点存在、有效，且能把被破坏的现场原样恢复回来', async () => {
  await reset()
  await seedLive()
  await takeSnapshot()
  await corruptLive()
  const broken = await dumpLive()
  const [snap] = await list()
  const result = await restoreWith(snap.snapshotId)
  assert.equal(result.rollbackPointIds.length, 1, '每次恢复必须留且只留一个回滚点')
  const point = (await list()).find((s) => s.snapshotId === result.rollbackPointIds[0])
  assert.ok(point, '回滚点必须出现在快照目录里')
  assert.equal(point.operation, 'pre-restore')
  assert.equal(point.valid, true, '回滚点自身必须通过校验')
  // 可用性：拿回滚点再恢复一次，现场必须回到「被破坏时」的样子
  const back = await restoreWith(point.snapshotId)
  assert.equal(back.ok, true)
  assert.deepEqual(await dumpLive(), broken, '回滚点必须能还原恢复前的现场')
})

// 放在最后：一旦 db.ts 打开了自己的 IDB 连接，后面的 reset() 会被 blocked，所以这之后不再 reset。
test('链路3-c 恢复结果能被存储端口（db.ts）读到同一份内容与附件字节', async () => {
  await reset()
  await seedLive()
  const before = await dumpLive()
  await takeSnapshot()
  await corruptLive()
  const [snap] = await list()
  await restoreWith(snap.snapshotId)
  assert.deepEqual(await dumpLive(), before)

  const { openDB } = await import('idb')
  const real = await import('../../src/services/chat/db.ts')
  const ids = sampleSessions().map((s) => s.id)
  const summaries = await real.loadSessionSummaries()
  assert.deepEqual(summaries.map((s) => s.id).sort(), [...ids].sort(), '端口必须列出恢复后的全部会话')
  for (const id of ids) {
    const loaded = await real.loadSession(id)
    assert.ok(loaded, `端口读不到 ${id}`)
  }
  const s1 = await real.loadSession('s1')
  assert.equal(s1.title, '会话一 ✓')
  assert.equal(s1.messages[0].content, '带两个附件 🐋')
  assert.deepEqual(s1.messages[0].files.map((f) => f.id), ['f1', 'f2'], '附件引用必须完整还原')
  const f2 = await real.loadFile('f2')
  assert.ok(f2, '端口必须能取回被恢复的附件')
  const raw = await openDB('chat-demo')
  const storedF2 = await raw.get('files', 'f2')
  raw.close()
  assert.deepEqual(
    Buffer.from(new Uint8Array(await f2.arrayBuffer())),
    Buffer.from(new Uint8Array(await storedF2.blob.arrayBuffer())),
    '端口取回的附件字节必须与库里存的逐字节一致'
  )
  assert.equal(f2.size, 70000)
})
