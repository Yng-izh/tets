// [layer: unit | 依赖: guard 部分无；IDB 后端部分用 fake-indexeddb（devDependencies 已声明；缺失则失败，不 skip） | 耗时: <3s]
// DP-2 guard 工厂（失败关闭、readLiveCounts 必传、连接必关）+ IDB 后端（快照库 chat-demo-protection、现场读取 chat-demo）。
// fake-indexeddb 不是真机 IDB：强杀 / 断电 / 磁盘满 / 权限拒绝仍是 NOT_RUN，见 dp-2-report.md。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp2-guard-backend.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createSnapshotCryptoFixture } from '../helpers/snapshot-crypto-fixture.mjs'

installTsResolve()

const { createHistoryCommitGuard } = await import('../../src/services/chat/protection/guard.ts')

const goodBackends = (over = {}) => {
  const calls = []
  return {
    calls,
    open: async () => ({
      port: {
        capture: async () => { throw new Error('capture-not-used') },
        readObject: async () => undefined,
        readManifest: async () => emptyManifest(), // D6/F5
        commit: async () => {},
        discard: async () => {},
      },
      readLiveCounts: async () => { calls.push('live'); return { sessions: 0, files: 0, assets: 0 } },
      close: () => { calls.push('close') },
      ...over,
    }),
  }
}

test('guard：快照后端打不开 → 失败关闭，run 不执行', async () => {
  let ran = false
  const guard = createHistoryCommitGuard('clear-history', { open: async () => { throw new Error('idb unavailable') } })
  await assert.rejects(guard(async () => { ran = true }), /idb unavailable/)
  assert.equal(ran, false)
})

test('guard：capture 失败 → run 不执行，且连接被关闭', async () => {
  const b = goodBackends()
  let ran = false
  await assert.rejects(createHistoryCommitGuard('import-overwrite', b)(async () => { ran = true }), /capture-not-used/)
  assert.equal(ran, false)
  assert.deepEqual(b.calls, ['close'])
})

test('guard：成功路径也关闭连接；readLiveCounts 被传入（空快照无法在缺它时放行）', async () => {
  const b = goodBackends()
  b.open = (orig => async () => {
    const x = await orig()
    return { ...x, port: { ...x.port, capture: async () => emptyManifest() } }
  })(b.open)
  assert.equal(await createHistoryCommitGuard('clear-history', b)(async () => 'done'), 'done')
  assert.deepEqual(b.calls, ['live', 'close'])
})

const emptyManifest = async () => {
  const { canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')
  const { createHash } = await import('node:crypto')
  const m = {
    formatVersion: 1, schemaVersion: 12, backupId: 'g1', parentBackupId: null, generation: 1, scopeId: 'device-global',
    sourceAppVersion: 't', createdAt: 1, snapshotRevision: 1, lastDurableSequence: null,
    recordCounts: { sessions: 0, messages: 0, files: 0, assets: 0 }, objects: [],
    encryption: { algorithm: 'none', keyVersion: null }, verification: { state: 'unverified' }, manifestSha256: '',
  }
  m.manifestSha256 = createHash('sha256').update(canonicalBytes(m)).digest('hex')
  return m
}

test('静态钉：DB 名与版本与建库源一致（W13-01 起为 15）', () => {
  // 建库语句已随 9d2b350 从 src/services/chat/db.ts 下沉到 IDB 仓储（db.ts 现在只是门面）。
  // 库名也从字面量改成了常量 CHAT_DB_NAME：这里既钉常量的值，也钉 openDB 真的用了它（不只是声明了）。
  const dbSrc = readFileSync(
    new URL('../../packages/infrastructure/src/storage/idb/idbSessionRepository.ts', import.meta.url),
    'utf8',
  )
  assert.match(dbSrc, /const DB_VERSION = 15\b/)
  assert.match(dbSrc, /export const CHAT_DB_NAME = 'chat-demo'/)
  assert.match(dbSrc, /openDB<[^>]+>\(CHAT_DB_NAME, DB_VERSION/)
})

// ───────────── IDB 后端（fake-indexeddb） ─────────────
// D6/F4：fake-indexeddb 已在 devDependencies 声明；缺依赖时这里抛错使本文件失败，不再静默 skip。
await import('fake-indexeddb/auto')
const skip = false

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const seal = await import('../../src/services/chat/protection/snapshotCrypto.ts')

const seedLive = async ({ sessions, files, withFilesStore = true }) => {
  const db = await openDB(backends.LIVE_DB_NAME, 12, {
    upgrade(d) {
      d.createObjectStore('sessions', { keyPath: 'id' })
      if (withFilesStore) { d.createObjectStore('files', { keyPath: 'id' }) }
    },
  })
  for (const s of sessions) { await db.put('sessions', s) }
  for (const f of files) { await db.put('files', f) }
  db.close()
}
const sess = (id, fileIds = []) => ({
  id, title: id, messages: [{ id: 'm', role: 'user', content: 'hi', files: fileIds.map((f) => ({ id: f })) }],
})
const dumpProtection = async () => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const out = { gens: await db.getAll('generations'), objectKeys: await db.getAllKeys('objects') }
  db.close()
  return out
}

test('IDB 后端：真实 guard 走 fake IDB，快照提交、对象可读、保留最近 2 代', { skip }, async () => {
  await seedLive({
    sessions: [sess('s1', ['f1']), sess('s2')],
    files: [{ id: 'f1', blob: new Blob(['hello']) }, { id: 'f2', blob: new Blob(['orphan']) }],
  })
  // W7-1 之后生产默认守卫会先「开机」（密钥落宿主 localStorage）；Node 里没有宿主存储 ⇒ 失败关闭。
  // 本用例断的全是与信封无关的语义（代次数 / 对象数 / state / parentBackupId），所以注入测试密钥端口。
  const keys = await createSnapshotCryptoFixture()
  const ran = []
  for (let i = 0; i < 3; i += 1) {
    await createHistoryCommitGuard('clear-history', { crypto: keys.options })(async () => { ran.push(i) })
  }
  assert.deepEqual(ran, [0, 1, 2])
  const { gens, objectKeys } = await dumpProtection()
  assert.equal(gens.length, 2, '只保留最近 2 个已提交代')
  assert.ok(gens.every((g) => g.state === 'committed'))
  assert.deepEqual(gens.map((g) => g.generation).sort(), [2, 3])
  assert.equal(objectKeys.length, 2 * 4, '每代 2 会话 + 2 文件；被剪枝代的对象已删')
  assert.equal(gens.find((g) => g.generation === 3).manifest.parentBackupId, gens.find((g) => g.generation === 2).backupId)
  // 负向对照：注入的密钥端口真的生效 —— 落盘对象必须是 JLENCSNP 信封。
  // 少了这条，将来「注入了端口但端口没被用上」会让上面所有断言在明文语义下静默成立。
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const sampleKey = (await db.getAllKeys('objects'))[0]
  const storedObject = await db.get('objects', sampleKey)
  db.close()
  assert.ok(seal.isSealedSnapshot(storedObject), '注入密钥端口后落盘对象必须是信封（否则断言是在明文语义下成立的）')
})

test('IDB 后端：现场缺 files 存储 → 失败关闭，run 不执行', { skip }, async () => {
  await new Promise((resolve) => { const r = indexedDB.deleteDatabase(backends.LIVE_DB_NAME); r.onsuccess = resolve; r.onerror = resolve })
  await seedLive({ sessions: [sess('s1')], files: [], withFilesStore: false })
  // 注入密钥端口，让「拒绝」只能来自现场缺 files 存储，而不是来自缺宿主 localStorage（两者都失败关闭，原因不同）。
  const keys = await createSnapshotCryptoFixture()
  let ran = false
  await assert.rejects(createHistoryCommitGuard('clear-history', { crypto: keys.options })(async () => { ran = true }), /files/)
  assert.equal(ran, false)
})

test('IDB 后端：commit 校验对象数与 manifest 一致；陈旧暂存代在新 capture 开始时被清理', { skip }, async () => {
  const store = await backends.openIdbSnapshotStore()
  try {
    await store.begin('stale')
    await store.begin('fresh')
    let db = await openDB(backends.PROTECTION_DB_NAME)
    assert.equal(await db.get('generations', 'stale'), undefined, 'begin 清理其它暂存代')
    db.close()
    const manifest = { backupId: 'fresh', objects: [{ id: 'session:a' }, { id: 'session:b' }] }
    await store.putObject('fresh', 'session:a', new Uint8Array([1]))
    await store.putManifest('fresh', manifest)
    await assert.rejects(store.commit('fresh'), /object count/)
    await store.putObject('fresh', 'session:b', new Uint8Array([2]))
    await store.commit('fresh')
    assert.deepEqual([...(await store.getObject('fresh', 'session:b'))], [2])
    await assert.rejects(store.commit('nope'))
    await store.discard('fresh')
    assert.equal(await store.getObject('fresh', 'session:b'), undefined)
  } finally {
    store.close()
  }
})
