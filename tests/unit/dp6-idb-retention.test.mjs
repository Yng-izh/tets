// [layer: unit | 依赖: fake-indexeddb（已在 devDependencies 声明；缺失时本文件直接失败，不 skip） | 耗时: <3s]
// D6 / F2 空库快照不挤掉最后一个非空有效点；F3 验证/提交/配额失败时旧有效点绝不被提前淘汰；低② 不创建空 chat-demo。
// fake-indexeddb 不是真机 IDB：强杀 / 断电 / 磁盘满仍是 NOT_RUN。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp6-idb-retention.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
await import('fake-indexeddb/auto') // 缺依赖 → 抛错 → 本文件失败（不静默 skip）

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const { createHistoryCommitGuard } = await import('../../src/services/chat/protection/guard.ts')
const { createIdbSnapshotPort, readLiveCountsFrom } = await import('../../src/services/chat/protection/idbAdapter.ts')
const { webCryptoSha256 } = await import('../../src/services/chat/protection/canonical.ts')

const wipe = (name) => new Promise((resolve) => {
  const r = indexedDB.deleteDatabase(name)
  r.onsuccess = resolve; r.onerror = resolve; r.onblocked = resolve
})
const sess = (id, fileIds = []) => ({
  id, title: id, messages: [{ id: 'm', role: 'user', content: 'hi', files: fileIds.map((f) => ({ id: f })) }],
})
const seedLive = async ({ sessions, files }) => {
  const db = await openDB(backends.LIVE_DB_NAME, 12, {
    upgrade(d) { d.createObjectStore('sessions', { keyPath: 'id' }); d.createObjectStore('files', { keyPath: 'id' }) },
  })
  for (const s of sessions) { await db.put('sessions', s) }
  for (const f of files) { await db.put('files', f) }
  db.close()
}
const emptyLive = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  await db.clear('sessions'); await db.clear('files')
  db.close()
}
const dump = async () => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const gens = (await db.getAll('generations')).sort((a, b) => a.generation - b.generation)
  const keys = (await db.getAllKeys('objects')).map(String).sort()
  db.close()
  return { gens, keys, summary: gens.map((g) => `${g.generation}:${g.state}:${g.manifest?.objects.length}`) }
}
const reset = async () => { await wipe(backends.LIVE_DB_NAME); await wipe(backends.PROTECTION_DB_NAME) }
const goodData = () => ({ sessions: [sess('s1', ['f1']), sess('s2')], files: [{ id: 'f1', blob: new Blob(['hello']) }] })
const guardClear = () => createHistoryCommitGuard('clear-history')(async () => {})

test('F2 清空后连续清空：最后一个非空有效点不被空快照挤掉', async () => {
  await reset()
  await seedLive(goodData())
  await guardClear() // gen1：3 个对象
  await emptyLive()
  for (let i = 0; i < 4; i += 1) { await guardClear() } // gen2..gen5：全是空快照
  const { gens, summary } = await dump()
  assert.ok(gens.some((g) => g.manifest.objects.length === 3), `非空点必须保留：${summary}`)
  assert.ok(gens.length <= 3, `总数不超过 2 代 + 1 个受保护的非空点：${summary}`)
  assert.deepEqual(gens.filter((g) => g.manifest.objects.length === 0).map((g) => g.generation), [4, 5])
})

test('F2 空→非空→空→空：保留最近一代非空点', async () => {
  await reset()
  await seedLive(goodData())
  await emptyLive()
  await guardClear() // gen1 空
  const db = await openDB(backends.LIVE_DB_NAME)
  await db.put('sessions', sess('s9')); db.close()
  await guardClear() // gen2 非空(1 对象)
  await emptyLive()
  await guardClear(); await guardClear() // gen3、gen4 空
  const { gens, summary } = await dump()
  assert.deepEqual(gens.map((g) => g.generation), [2, 3, 4], summary)
  assert.equal(gens[0].manifest.objects.length, 1)
})

test('F2 常规情形不变：最近 2 代都非空时只保留 2 代，旧对象已删', async () => {
  await reset()
  await seedLive(goodData())
  for (let i = 0; i < 3; i += 1) { await guardClear() }
  const { gens, keys } = await dump()
  assert.deepEqual(gens.map((g) => g.generation), [2, 3])
  assert.equal(keys.length, 2 * 3)
})

// ───────── F3：验证 / 提交 / 配额失败时，旧有效点绝不被提前淘汰（杀「剪枝提前到 begin」的变异） ─────────
const openWith = (wrap, liveOver = {}) => async () => {
  const live = await backends.openIdbLiveSource()
  const store = wrap(await backends.openIdbSnapshotStore())
  return {
    port: createIdbSnapshotPort({ live, store, hash: webCryptoSha256 }),
    readLiveCounts: async () => ({ ...(await readLiveCountsFrom(live)), ...liveOver }),
    close: () => { live.close(); store.close() },
  }
}
const twoGoodGenerations = async () => {
  await reset()
  await seedLive(goodData())
  await guardClear(); await guardClear()
  const before = await dump()
  assert.deepEqual(before.gens.map((g) => g.generation), [1, 2])
  return before
}
const expectBlockedKeepsOld = async (name, open, before, errPattern) => {
  let ran = false
  await assert.rejects(createHistoryCommitGuard('clear-history', { open })(async () => { ran = true }), errPattern, name)
  assert.equal(ran, false, `${name}: 破坏性操作不得执行`)
  const after = await dump()
  assert.deepEqual(after.gens, before.gens, `${name}: 旧两代记录必须原样（含 manifest）`)
  assert.deepEqual(after.keys, before.keys, `${name}: 旧两代对象必须原样，暂存代已清`)
}

test('F3 验证失败（对象被篡改）：旧两代原样，未被提前淘汰', async () => {
  const before = await twoGoodGenerations()
  const tamper = (s) => ({ ...s, getObject: async (b, o) => {
    const v = await s.getObject(b, o)
    if (v && o === 'session:s1') { const c = new Uint8Array(v); c[0] ^= 1; return c }
    return v
  } })
  await expectBlockedKeepsOld('tamper', openWith(tamper), before, /hash-mismatch/)
})

test('F3 验证失败（现场计数对不上）：旧两代原样', async () => {
  const before = await twoGoodGenerations()
  await expectBlockedKeepsOld('live', openWith((s) => s, { sessions: 99 }), before, /live-mismatch/)
})

test('F3 配额失败（第 2 次写对象抛错）：旧两代原样', async () => {
  const before = await twoGoodGenerations()
  let n = 0
  const quota = (s) => ({ ...s, putObject: async (b, o, v) => {
    n += 1
    if (n === 2) { throw new Error('QuotaExceededError (injected)') }
    return s.putObject(b, o, v)
  } })
  await expectBlockedKeepsOld('quota', openWith(quota), before, /QuotaExceeded/)
})

test('F3 提交失败（真实 commit 的对象数校验）：旧两代原样', async () => {
  const before = await twoGoodGenerations()
  const sabotage = (s) => ({ ...s, commit: async (b) => {
    const db = await openDB(backends.PROTECTION_DB_NAME)
    const key = (await db.getAllKeys('objects')).map(String).find((k) => k.startsWith(`${b}|`))
    await db.delete('objects', key); db.close()
    return s.commit(b)
  } })
  await expectBlockedKeepsOld('commit', openWith(sabotage), before, /object count mismatch/)
})

// ───────── 低②：现场库不存在时只读探测，不得创建空 chat-demo@1 ─────────
const dbNames = async () => (await indexedDB.databases()).map((d) => d.name)

test('低② 现场库不存在：失败关闭，且不创建空 chat-demo', async () => {
  await reset()
  assert.ok(!(await dbNames()).includes(backends.LIVE_DB_NAME))
  await assert.rejects(backends.openIdbLiveSource(), /does not exist/)
  assert.ok(!(await dbNames()).includes(backends.LIVE_DB_NAME), 'openIdbLiveSource 不得创建 chat-demo')
  let ran = false
  await assert.rejects(createHistoryCommitGuard('clear-history')(async () => { ran = true }))
  assert.equal(ran, false)
  await assert.rejects(backends.openIdbMergePreview(), /does not exist/)
  assert.ok(!(await dbNames()).includes(backends.LIVE_DB_NAME), 'openIdbMergePreview 不得创建 chat-demo')
})
