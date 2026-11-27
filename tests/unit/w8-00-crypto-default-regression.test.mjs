// [layer: unit | 依赖: fake-indexeddb（devDependencies 已声明；缺失即失败，不 skip）+ node:crypto 端口 | 耗时: <10s]
//
// W8-00 回归钉：W7-1 让快照认证加密在**生产上默认开机**之后，"Node 里没有宿主存储"必须**失败关闭**，
// 且一个明文对象都不许写。
//
// 这条钉子存在的唯一理由：防止未来有人为了让旧用例变绿，去把生产默认放宽成
// 「取不到 localStorage 就退回明文」——那等于把 B13 的认证加密整个关掉，而且是静默的。
// 所以这里断的不是"某条路径能跑通"，而是"没有密钥时**什么都不发生**"，并配两条对照：
//   - 补上宿主存储（唯一差异）⇒ 同一条默认链路就能开机，说明失败确实来自缺宿主存储；
//   - 注入测试密钥端口 ⇒ 同一份现场数据能提交且落盘是信封、搜不到明文探针；
//   - 而"不注入密钥端口"的 DP-2 后端写的就是明文字节、探针一定搜得到 —— 证明探针断言有鉴别力。
//
// 证据等级 L0：fake-indexeddb 不是真机 IDB；真机 Keystore / Keychain 取密钥、强杀 / 断电仍是 NOT_RUN。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-00-crypto-default-regression.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createSnapshotCryptoFixture } from '../helpers/snapshot-crypto-fixture.mjs'

installTsResolve()
await import('fake-indexeddb/auto') // 缺依赖 → 抛错 → 本文件失败（不静默 skip）

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const guardMod = await import('../../src/services/chat/protection/guard.ts')
const keysMod = await import('../../src/services/chat/protection/snapshotKeyManager.ts')
const seal = await import('../../src/services/chat/protection/snapshotCrypto.ts')
const { canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')

const LIVE = backends.LIVE_DB_NAME
const PROTECTION = backends.PROTECTION_DB_NAME
const PROBE = 'W8-00-PLAINTEXT-PROBE-4c7e'

/** 探针在字节流里的位置（-1 = 没有；按字节搜，避免解码差异）。 */
const probeAt = (bytes, probe = PROBE) => Buffer.from(bytes).indexOf(Buffer.from(probe))

const wipe = (name) =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = resolve
    request.onerror = resolve
    request.onblocked = resolve
  })

const dbNames = async () => (await indexedDB.databases()).map((db) => db.name)

/** 现场一条会话，标题与正文都带探针 —— 明文落盘时一定能搜到。 */
const sessionWithProbe = () => ({
  id: 's1',
  title: PROBE,
  messages: [{ id: 'm1', role: 'user', content: PROBE, files: [] }],
})

const seedLive = async () => {
  const db = await openDB(LIVE, 12, {
    upgrade(d) {
      d.createObjectStore('sessions', { keyPath: 'id' })
      d.createObjectStore('files', { keyPath: 'id' })
    },
  })
  await db.put('sessions', sessionWithProbe())
  db.close()
}

/** 直接读快照库里的对象原始字节（攻击者 / 磁盘视角）。 */
const rawObjects = async () => {
  const db = await openDB(PROTECTION)
  try {
    return await db.getAll('objects')
  } finally {
    db.close()
  }
}

/** 宿主 `localStorage` 的内存替身（对照用：证明失败来自"没有它"，不是别的偶然原因）。 */
const memoryStorage = () => {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
    clear: () => map.clear(),
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size
    },
  }
}

const isUnavailableKeyStore = (error) =>
  error?.name === 'SecureStoreError' && error?.kind === 'unavailable' && /localStorage/.test(String(error?.message))

test('前提：本进程没有宿主 localStorage（整组断言的前提，缺了它这里的"失败关闭"会变成假绿）', () => {
  assert.equal(
    typeof globalThis.localStorage,
    'undefined',
    'Node 里不应有宿主 localStorage；若将来 Node 内置了它，本文件的失败关闭断言要换成"注入一个会抛错的存储"'
  )
})

test('生产默认密钥入口：没有宿主存储 ⇒ SecureStoreError(unavailable)，不吐出"能用"的端口包', async () => {
  await assert.rejects(keysMod.openSnapshotCryptoOptions(), isUnavailableKeyStore)
  // 端口故障也不许被吞成"没有密钥，那就走明文"：既没有返回值，也没有降级路径。
  let produced = null
  try {
    produced = await keysMod.openSnapshotCryptoOptions()
  } catch {
    produced = null
  }
  assert.equal(produced, null, '取不到宿主存储时不得返回任何端口包')
})

test('生产默认 guard：Node 里失败关闭，run 不执行，且一个对象都没写（快照库根本没被创建）', async () => {
  await wipe(LIVE)
  await wipe(PROTECTION)
  await seedLive()
  assert.ok(!(await dbNames()).includes(PROTECTION), '前置：快照库此刻还不存在')

  let ran = false
  await assert.rejects(keysMod.openSnapshotCryptoOptions(), isUnavailableKeyStore)
  await assert.rejects(
    guardMod.createHistoryCommitGuard('clear-history')(async () => {
      ran = true
    }),
    isUnavailableKeyStore,
    '生产默认 guard 必须以"缺少密钥存储"失败关闭'
  )
  assert.equal(ran, false, '破坏性操作不得执行')
  assert.ok(!(await dbNames()).includes(PROTECTION), '失败关闭后不得留下快照库（也就没有任何明文对象）')

  // 现场也一个字都没被动过（失败关闭 = 什么都不发生，不是"写一半"）。
  const db = await openDB(LIVE)
  const sessions = await db.getAll('sessions')
  db.close()
  assert.deepEqual(sessions.map((session) => session.id), ['s1'], '现场会话必须原样')
})

test('对照（只补宿主存储，其余不变）：同一条生产默认链路就能开机，且落盘是信封、搜不到明文探针', async () => {
  assert.equal(typeof globalThis.localStorage, 'undefined', '前置：前一条用例没有把替身漏到这里')
  globalThis.localStorage = memoryStorage()
  try {
    await guardMod.createHistoryCommitGuard('clear-history')(async () => {})
    const stored = await rawObjects()
    assert.ok(stored.length > 0, '补上宿主存储后应能提交一代')
    assert.ok(stored.every((value) => seal.isSealedSnapshot(value)), '默认链路开机后落盘必须是 JLENCSNP 信封')
    assert.ok(stored.every((value) => probeAt(value) === -1), '信封里不得出现明文探针')
  } finally {
    delete globalThis.localStorage
    await wipe(PROTECTION)
  }
})

test('注入测试密钥端口：同一现场能提交、落盘是信封；而明文后端能搜到探针（证明探针断言有鉴别力）', async () => {
  await wipe(PROTECTION)
  const keys = await createSnapshotCryptoFixture()
  await guardMod.createHistoryCommitGuard('clear-history', { crypto: keys.options })(async () => {})
  const sealedObjects = await rawObjects()
  assert.ok(sealedObjects.length > 0, '注入了密钥端口应能提交一代')
  assert.ok(sealedObjects.every((value) => seal.isSealedSnapshot(value)), '注入密钥端口后落盘必须是信封')
  assert.ok(sealedObjects.every((value) => probeAt(value) === -1), '信封里搜不到明文探针')

  // 负控：同一份现场数据、同一个探针，走"不注入密钥端口"的 DP-2 口径写进去，探针必然出现在原始字节里。
  await wipe(PROTECTION)
  const plain = await backends.openIdbSnapshotStore()
  try {
    await plain.begin('bk-plain')
    await plain.putObject('bk-plain', 'session:s1', canonicalBytes(sessionWithProbe()))
  } finally {
    plain.close()
  }
  const plainObjects = await rawObjects()
  assert.ok(
    plainObjects.some((value) => probeAt(value) >= 0),
    '（负控）明文后端必须能搜到探针，否则上面那些 -1 说明不了任何事'
  )
})
