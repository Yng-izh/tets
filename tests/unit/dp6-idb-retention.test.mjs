// [layer: unit | 依赖: fake-indexeddb（已在 devDependencies 声明；缺失时本文件直接失败，不 skip） | 耗时: <3s]
// D6 / F2 空库快照不挤掉最后一个非空有效点；F3 验证/提交/配额失败时旧有效点绝不被提前淘汰；低② 不创建空 chat-demo。
// fake-indexeddb 不是真机 IDB：强杀 / 断电 / 磁盘满仍是 NOT_RUN。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp6-idb-retention.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createSnapshotCryptoFixture, isSnapshotAuthFailure } from '../helpers/snapshot-crypto-fixture.mjs'

installTsResolve()
await import('fake-indexeddb/auto') // 缺依赖 → 抛错 → 本文件失败（不静默 skip）

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const { createHistoryCommitGuard } = await import('../../src/services/chat/protection/guard.ts')
const { createIdbSnapshotPort, readLiveCountsFrom } = await import('../../src/services/chat/protection/idbAdapter.ts')
const { webCryptoSha256 } = await import('../../src/services/chat/protection/canonical.ts')
const { snapshotEncryptionDeclaration } = await import('../../src/services/chat/protection/snapshotKeyManager.ts')
const restoreIdb = await import('../../src/services/chat/protection/restoreIdb.ts')

/**
 * 一份测试密钥端口（全文件共用：同一次运行里所有 store / catalog / guard 必须看到同一把密钥，
 * 否则封得开不得）。W7-1 之后生产默认会开机（密钥落宿主 localStorage），Node 里没有宿主存储 ⇒ 失败关闭，
 * 所以这里显式注入 —— 本文件断的是与信封无关的语义（代次数 / state / 保留策略 / 受保护点）。
 */
const KEYS = await createSnapshotCryptoFixture()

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
const guardClear = () => createHistoryCommitGuard('clear-history', { crypto: KEYS.options })(async () => {})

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
  // 与 guardClear 同一把测试密钥：注入后落盘对象是信封，读回经认证（篡改 ⇒ 认证失败）。
  const store = wrap(await backends.openIdbSnapshotStore(KEYS.options))
  return {
    port: createIdbSnapshotPort({ live, store, hash: webCryptoSha256, encryption: snapshotEncryptionDeclaration(KEYS.options) }),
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
  // 期望值口径与加密无关：篡改在明文期是 hash-mismatch / length-mismatch，在信封期是认证失败
  // （SnapshotCryptoError）。这里要的是「必须失败、且旧点原样」，不是某个具体 reason 前缀。
  await expectBlockedKeepsOld('tamper', openWith(tamper), before, isSnapshotAuthFailure)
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

// ───────── N3（review-dp-2-rereview）：3 代已提交 + 第 4 代注入失败，配额淘汰必须认受保护点（杀变异 M13a）─────────
// 变异 M13a = `planRetention` 的配额淘汰不认 `protected`（applyQuota 里少判 g.protected）：
// 旧用例只有「最近 N 代 + 最后一个非空点」，没有「已提交代里有受保护点」这个组合，所以 M13a 存活。
// 这里走生产接线 restoreIdb.openRetentionGuardBackends（commitWithRetention → planRetention），
// 配额按实测字节数算（B*2+1：3 代超限、任意 2 代不超限），让淘汰真的发生。
const retentionOpen = (opts = {}, failCommitOn) => {
  let calls = 0
  return async () => {
    calls += 1
    const b = await restoreIdb.openRetentionGuardBackends({ crypto: KEYS.options, ...opts })
    return calls === failCommitOn
      ? { ...b, port: { ...b.port, commit: async () => { throw new Error('injected commit failure (N3)') } } }
      : b
  }
}
const genBytes = (g) => g.manifest.objects.reduce((n, o) => n + o.byteLength, 0)
const retentionGuard = (opts, failCommitOn) => createHistoryCommitGuard('clear-history', { open: retentionOpen(opts, failCommitOn) })
const markProtected = async (backupId) => {
  const catalog = await restoreIdb.openIdbSnapshotCatalog(KEYS.options)
  try { await catalog.setProtected(backupId, true) } finally { catalog.close() }
}

test('N3 3 代已提交（其中一代受保护）+ 第 4 代提交失败：配额淘汰不得删掉受保护代', async () => {
  await reset()
  await seedLive(goodData())
  // gen1 / gen2：先不给配额，拿同一份现场数据的稳定字节数 B（配额按实测值算，不拍脑袋写大数）
  await retentionGuard()(async () => {})
  await retentionGuard()(async () => {})
  const before = await dump()
  assert.deepEqual(before.gens.map((g) => g.generation), [1, 2])
  const B = genBytes(before.gens[0])
  assert.equal(genBytes(before.gens[1]), B, '同一份现场数据的每代字节数必须相同，配额才算得出')
  await markProtected(before.gens[0].backupId) // 用户把最旧那代标成保护点（恢复页的操作）
  const quota = B * 2 + 1 // 3 代 > 配额，任意 2 代 ≤ 配额
  // gen3：配额淘汰只能从「可淘汰点」里挑 → 受保护的 gen1 必须活着，被淘汰的是 gen2
  await retentionGuard({ quotaBytes: quota })(async () => {})
  const after3 = await dump()
  assert.deepEqual(after3.gens.map((g) => g.generation), [1, 3], `配额淘汰删错了代（受保护点被删 = 变异 M13a）：${after3.summary}`)
  assert.equal(after3.gens[0].protected, true, `受保护标记必须还在：${after3.summary}`)
  // gen4：提交失败 → 已提交代原样；受保护代仍在，配额淘汰没有删掉它
  let ran = false
  await assert.rejects(retentionGuard({ quotaBytes: quota }, 1)(async () => { ran = true }), /injected commit failure/)
  assert.equal(ran, false, '提交失败时破坏性操作不得执行')
  const after4 = await dump()
  assert.deepEqual(after4.gens, after3.gens, '第 4 代提交失败后已提交代必须原样（受保护代未被配额淘汰删掉）')
  assert.deepEqual(after4.keys, after3.keys, '对象也必须原样')
})

// ───────── 低②：现场库不存在时只读探测，不得创建空 chat-demo@1 ─────────
const dbNames = async () => (await indexedDB.databases()).map((d) => d.name)

test('低② 现场库不存在：失败关闭，且不创建空 chat-demo', async () => {
  await reset()
  assert.ok(!(await dbNames()).includes(backends.LIVE_DB_NAME))
  await assert.rejects(backends.openIdbLiveSource(), /does not exist/)
  assert.ok(!(await dbNames()).includes(backends.LIVE_DB_NAME), 'openIdbLiveSource 不得创建 chat-demo')
  let ran = false
  await assert.rejects(createHistoryCommitGuard('clear-history', { crypto: KEYS.options })(async () => { ran = true }), /does not exist/)
  assert.equal(ran, false)
  await assert.rejects(backends.openIdbMergePreview(), /does not exist/)
  assert.ok(!(await dbNames()).includes(backends.LIVE_DB_NAME), 'openIdbMergePreview 不得创建 chat-demo')
})
