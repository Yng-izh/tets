// [layer: unit | 依赖: fake-indexeddb（devDependencies 已声明；缺失即失败，不 skip）+ node:crypto 端口 + 内存宿主存储 | 耗时: <10s]
// W7-1：快照认证加密的**生产默认**口径。这个文件回答的问题只有一个 ——
// "不传任何参数"的那三个生产调用点，落盘字节到底是不是密文？
//
// 证据等级 **L0**：fake-indexeddb 不是真机 IDB；真机（Android WebView 的 IndexedDB、Keystore 取密钥、
// 强杀 / 断电 / 磁盘满 / 无痕模式）全部 **NOT_RUN**。密钥材料这里是内存 fake 的 SecureStorePort
// 或内存 localStorage，不是 Keystore / Keychain。所以本文件证明的是"接线开了"，不是"真机安全"。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w7-snapshot-crypto-default.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { fixtureUrl, installTsResolve, resolveTypescript } from '../helpers/dom-env.mjs'
import { installBuildDefines } from '../fixtures/domain05/hooks.mjs'

installTsResolve({
  onResolve: (specifier, context) => {
    // history/errors.ts 用了 TS 参数属性（裸 Node 的 type-stripping 跑不了），换成语义等价的替身；
    // `backup.ts` 会 re-export 它，所以按「解析后的真实目标」判定，不按说明符字符串拼。
    const target = resolveTypescript(specifier, context.parentURL)
    if (target !== null && target.endsWith('/chat/history/errors.ts')) {
      return fixtureUrl('import-archive-stubs/errors.mjs')
    }
    return undefined
  },
})
await installBuildDefines()

const PROBE = 'W7-1-PLAINTEXT-PROBE-1f4c'
/** 迭代次数取下限（100k）：用例才是秒级；下限本身由 P3-g / W5-4 的用例守。 */
const ITER = 100_000

/**
 * 生产默认路径把密钥写进宿主存储（`apiConfig.readConfigValue / writeConfigValue` → `localStorage`）。
 * Node 没有 `localStorage`：这里装一个内存版，只为"一个参数都不传"那条用例提供宿主存储。
 */
const hostValues = new Map()
globalThis.localStorage = {
  getItem: (key) => (hostValues.has(key) ? hostValues.get(key) : null),
  setItem: (key, value) => {
    hostValues.set(key, String(value))
  },
  removeItem: (key) => {
    hostValues.delete(key)
  },
  clear: () => hostValues.clear(),
  key: (index) => [...hostValues.keys()][index] ?? null,
  get length() {
    return hostValues.size
  },
}

await import('fake-indexeddb/auto') // 缺依赖 → 抛错 → 本文件失败（不静默 skip）

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const restoreIdb = await import('../../src/services/chat/protection/restoreIdb.ts')
const idbAdapter = await import('../../src/services/chat/protection/idbAdapter.ts')
const seal = await import('../../src/services/chat/protection/snapshotCrypto.ts')
const keyManager = await import('../../src/services/chat/protection/snapshotKeyManager.ts')
const restoreList = await import('../../src/services/chat/protection/restoreList.ts')
const canonical = await import('../../src/services/chat/protection/canonical.ts')
const { SecureStoreError } = await import('../../src/services/platform/secureStore.ts')
const { createFakeSecureStore } = await import('../../src/services/platform/secureStoreFake.ts')
const backup = await import('../../src/services/chat/backup.ts')

const hash = canonical.webCryptoSha256

const wipe = (name) =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = resolve
    request.onerror = resolve
    request.onblocked = resolve
  })

/** 现场库（chat-demo）按 db.ts 的 v12 形状建好五个存储：sessions/files + 恢复用的 staging/summaries。 */
const seedLive = async ({ sessions = [], files = [] } = {}) => {
  const db = await openDB(backends.LIVE_DB_NAME, 12, {
    upgrade(d) {
      d.createObjectStore('sessions', { keyPath: 'id' })
      d.createObjectStore('files', { keyPath: 'id' })
      d.createObjectStore('sessionsStaging', { keyPath: 'id' })
      d.createObjectStore('filesStaging', { keyPath: 'id' })
      d.createObjectStore('sessionSummaries', { keyPath: 'id' })
    },
  })
  for (const s of sessions) {
    await db.put('sessions', s)
  }
  for (const f of files) {
    await db.put('files', f)
  }
  db.close()
}

const session = (id, content) => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
  messages: [{ id: `${id}-m`, role: 'user', content, files: [] }],
})

const protectionRows = async () => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  try {
    const stores = [...db.objectStoreNames]
    return {
      generations: stores.includes('generations') ? await db.getAll('generations') : [],
      objects: stores.includes('objects') ? await db.getAll('objects') : [],
    }
  } finally {
    db.close()
  }
}

const liveSessionIds = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  const ids = (await db.getAllKeys('sessions')).map(String)
  db.close()
  return ids.sort()
}

const fresh = async () => {
  await wipe(backends.LIVE_DB_NAME)
  await wipe(backends.PROTECTION_DB_NAME)
}

/**
 * 1) 生产默认：**一个参数都不传**的 `createClearHistorySnapshotGuard()`。
 *
 * 这是 W7-1 要的核心事实：以前这条路径是 `openIdbSnapshotStore()`（无密钥 ⇒ 逐字节明文），
 * 现在它先 `ensureKey()` 再开后端。所以断言不是"代码里写了 AES"，而是**落盘的原始字节**里
 * 搜不到明文探针、且每一条都是 `JLENCSNP` 信封；manifest 的密封副本与 `encryption` 声明也要据实。
 */
test('1) 生产默认（不传参数）：落盘对象是信封、无明文探针、manifest 有密封副本且声明 AES-256-GCM', async () => {
  await fresh()
  await seedLive({
    sessions: [session('s1', PROBE)],
    files: [{ id: 'f1', blob: new Blob(['attachment-bytes-w7-1']) }],
  })

  const ran = []
  await backup.createClearHistorySnapshotGuard()(async () => {
    ran.push('clear-history')
  })
  assert.deepEqual(ran, ['clear-history'], '密钥就绪时守卫必须放行（否则说明开机把生产写废了）')

  const rows = await protectionRows()
  assert.ok(rows.objects.length >= 2, '快照应至少落两个对象（1 会话 + 1 文件）')
  for (const bytes of rows.objects) {
    assert.equal(Buffer.from(bytes).indexOf(Buffer.from(PROBE)), -1, '落盘对象里出现了明文探针')
    assert.ok(seal.isSealedSnapshot(bytes), '落盘对象不是 JLENCSNP 信封')
  }

  const committed = rows.generations.filter((g) => g.state === 'committed')
  assert.equal(committed.length, 1)
  const rec = committed[0]
  assert.ok(rec.manifestSealed instanceof Uint8Array, '开机后必须落密封 manifest 副本')
  assert.equal(rec.manifest.encryption.algorithm, 'AES-256-GCM', 'manifest.encryption 必须据实写');
  assert.equal(rec.manifest.encryption.keyVersion, 'v1', 'manifest.encryption 必须带密钥版本号')

  // 密钥确实落在宿主存储的命名空间里（而不是"读不到密钥所以走了明文"）
  const stored = [...hostValues.keys()]
  assert.ok(stored.some((k) => k.endsWith('snapshot.keyVersion')), `宿主存储里没有版本指针：${stored.join(',')}`)
  assert.ok(stored.some((k) => k.includes('snapshot.keyMaterial.v1')), `宿主存储里没有密钥材料：${stored.join(',')}`)
  assert.ok(stored.some((k) => k.endsWith('snapshot.sealedFrom')), `宿主存储里没有密封起点：${stored.join(',')}`)
})

/**
 * 2) 篡改落盘字节 / 剥掉密封副本 → 认证失败，且**现场数据一字不动**。
 *
 * (a) 改一个密文的最后一个字节（GCM tag 坏掉）；(b) 删掉 `manifestSealed`（"删字段降级"）。
 * 两种都必须让这一代读不出来，而现场的 sessions 不能被碰。
 */
test('2) 篡改密文 / 剥掉密封副本 → 该代读不出来，现场数据不变', async () => {
  const liveBefore = await liveSessionIds()

  // (a) 篡改一个对象的最后一个字节（认证标签）
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const objectKeys = await db.getAllKeys('objects')
  const victimKey = objectKeys[0]
  const original = await db.get('objects', victimKey)
  const tampered = new Uint8Array(original.byteLength)
  tampered.set(original)
  tampered[tampered.length - 1] ^= 0xff
  await db.put('objects', tampered, victimKey)
  db.close()

  const runtime = await backup.openRestoreRuntime()
  try {
    const list = await runtime.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].valid, false, '被篡改的代不得判为有效')
    assert.ok(
      list[0].invalidReasons.some((r) => r.startsWith('object-read-error')),
      `原因应是对象认证失败，实际：${list[0].invalidReasons.join(' | ')}`
    )
    const rejected = await runtime.restore(list[0].snapshotId)
    assert.equal(rejected.ok, false, '认证失败的代不得被恢复')
  } finally {
    runtime.close()
  }
  assert.deepEqual(await liveSessionIds(), liveBefore, '现场数据不得被改动')

  // (b) 剥掉密封副本：该代必须变成 manifest-unreadable（防「删字段降级」）
  const db2 = await openDB(backends.PROTECTION_DB_NAME)
  const records = await db2.getAll('generations')
  const oldest = records.filter((r) => r.state === 'committed').sort((a, b) => a.generation - b.generation)[0]
  delete oldest.manifestSealed
  await db2.put('generations', oldest)
  db2.close()

  const catalog = await restoreIdb.openIdbSnapshotCatalog(await keyManager.openSnapshotCryptoOptions())
  try {
    const gens = await catalog.listGenerations()
    const stripped = gens.find((g) => g.backupId === oldest.backupId)
    assert.ok(stripped, '这一代不应消失')
    assert.equal(stripped.manifest, undefined, '剥掉密封副本后这一代必须读不出 manifest')
    const list = await restoreList.listSnapshots({ catalog, hash })
    const info = list.find((i) => i.snapshotId === oldest.backupId)
    assert.equal(info.valid, false)
    assert.ok(info.invalidReasons.includes('manifest-unreadable'), `实际原因：${info.invalidReasons.join(' | ')}`)
  } finally {
    catalog.close()
  }
})

/**
 * 3) 向后兼容：**开机之前**写下的明文代次，开机之后仍要能列出、能恢复。
 *
 * 复现顺序就是真机升级顺序：先用接线前口径（不注入密钥端口）写一代明文，之后才首次 `ensureKey()`。
 * 时间判据（`snapshot.sealedFrom`）让这一代走 `requireSealed:false` 的旧读法。
 */
test('3) 迁移前的明文代次：listSnapshots 仍有效、restoreSnapshot 仍能恢复', async () => {
  await fresh()
  await seedLive({ sessions: [session('legacy-1', 'legacy-plaintext-body')] })

  // 接线前口径：不注入密钥端口 = 明文代次，manifest.encryption = none
  const store = await backends.openIdbSnapshotStore()
  const live = await backends.openIdbLiveSource()
  let legacyId
  try {
    const port = idbAdapter.createIdbSnapshotPort({ live, store, hash })
    const manifest = await port.capture({ operation: 'clear-history' })
    legacyId = manifest.backupId
    assert.equal(manifest.encryption.algorithm, 'none', '接线前的 manifest 必须是 none')
    await port.commit(legacyId)
  } finally {
    live.close()
    store.close()
  }

  const legacyRec = (await protectionRows()).generations.find((r) => r.backupId === legacyId)
  assert.equal(legacyRec.manifestSealed, undefined, '明文代次没有密封副本')

  // 之后才开机：密钥首次可用时间必须晚于这一代的 createdAt，否则它会被误判成"被剥掉"
  const secure = createFakeSecureStore()
  const nodePort = createNodePort({ cacheKdf: false })
  const manager = keyManager.createSnapshotKeyManager({ store: secure, crypto: nodePort })
  const provision = await manager.ensureKey()
  assert.equal(provision.created, true)
  assert.equal(provision.keyVersion, 'v1')
  assert.ok(provision.sealedFrom > legacyRec.createdAt, 'sealedFrom 必须晚于迁移前那一代的 createdAt')

  // 现场再变一次，再用"开机后"的口径把那一代恢复回来
  await seedLive({ sessions: [session('legacy-1', 'legacy-plaintext-body'), session('after-1', 'newer')] })
  const crypto = { store: secure, crypto: nodePort, keyVersion: 'v1', iterations: ITER }
  const runtime = await backup.openRestoreRuntime({ crypto })
  try {
    const list = await runtime.list()
    const info = list.find((i) => i.snapshotId === legacyId)
    assert.equal(info.valid, true, `迁移前的明文代次必须仍然有效：${info.invalidReasons.join(' | ')}`)
    const restored = await runtime.restore(legacyId)
    assert.equal(restored.ok, true, `迁移前的明文代次必须还能恢复：${JSON.stringify(restored)}`)
  } finally {
    runtime.close()
  }
  assert.deepEqual(await liveSessionIds(), ['legacy-1'], '恢复后现场应回到那一代的内容')
})

/**
 * 4) 密钥拿不到 → 失败关闭：破坏性操作不执行，也不留半代快照。
 *
 * 这是"开机"最容易出事故的一条：拿不到密钥就退回明文，用户以为有保护、实际没有。
 */
test('4) 密钥生成 / 落盘失败 → 守卫失败关闭，破坏性操作不执行，也不退回明文', async () => {
  await fresh()
  await seedLive({ sessions: [session('s1', PROBE)] })

  const nodePort = createNodePort({ cacheKdf: false })
  const failing = {
    get: async () => null, // 一开始什么都没有 → 会去生成
    set: async () => {
      throw new SecureStoreError('unavailable', 'host storage refused the write')
    },
    remove: async () => {},
    keys: async () => [],
  }

  const before = await protectionRows()
  let ran = false
  await assert.rejects(
    backup.createClearHistorySnapshotGuard({
      crypto: { store: failing, crypto: nodePort, keyVersion: 'v1', iterations: ITER },
    })(async () => {
      ran = true
    }),
    /unavailable|refused the write/
  )
  assert.equal(ran, false, '密钥拿不到时破坏性操作不得执行')

  const after = await protectionRows()
  assert.equal(after.generations.length, before.generations.length, '失败关闭不得留下半代快照')
  assert.equal(after.objects.length, before.objects.length, '失败关闭不得留下对象')
  assert.deepEqual(await liveSessionIds(), ['s1'], '现场数据不得被改动')
})

/**
 * 5) 性能门槛：同一代 N 个对象只派生 1 次 KEK（走生产守卫这条真实路径）。
 *
 * 少了共享 KEK 缓存，600k 次 PBKDF2 会按对象数重复，清空历史这种操作会直接卡死。
 */
test('5) 同一代 3 个对象只派生 1 次 KEK（生产守卫路径）', async () => {
  await fresh()
  await seedLive({
    sessions: [session('s1', 'a'), session('s2', 'b')],
    files: [{ id: 'f1', blob: new Blob(['file-bytes']) }],
  })

  const base = createNodePort({ cacheKdf: false })
  let derivations = 0
  const counted = {
    ...base,
    pbkdf2Sha256: (...args) => {
      derivations += 1
      return base.pbkdf2Sha256(...args)
    },
  }
  const secure = createFakeSecureStore()
  await backup.createClearHistorySnapshotGuard({
    crypto: { store: secure, crypto: counted, keyVersion: 'v1', iterations: ITER },
  })(async () => {})

  const committed = (await protectionRows()).generations.filter((g) => g.state === 'committed')
  assert.equal(committed.length, 1)
  assert.equal(committed[0].manifest.objects.length, 3, '这一代应有 3 个对象（2 会话 + 1 文件）')
  assert.ok(committed[0].manifestSealed instanceof Uint8Array, '密封副本必须落盘')
  assert.equal(derivations, 1, `同一代 N 个对象只应派生 1 次 KEK，实际 ${derivations} 次`)
})
