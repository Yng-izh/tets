// [layer: unit | 依赖: fake-indexeddb（devDependencies 已声明；缺失则失败，不 skip）+ node:crypto 端口 + fake SecureStore | 耗时: <20s]
// W6-A：把 W5-4 的快照认证加密真正接进 IDB 后端，并修掉「一个对象一次 PBKDF2」的性能悬崖。
//
// 证据等级 **L0**：fake-indexeddb 不是真机 IDB；真机（Android WebView 的 IndexedDB、Keystore 取密钥、
// 强杀/断电/磁盘满）全部 **NOT_RUN**。密钥材料是内存 fake 的 SecureStorePort，不是 Keystore/Keychain。
//
// 七条断言（前五条是 B13 的行为，第六条是 W6-A 的性能指标，第七条是向后兼容门槛）：
//   1. 启用密钥后落进 IDB 的 object 原始字节里搜不到明文探针；
//   2. 把对象 A 的密文挪到对象 B 的位置 → 认证失败（AAD 绑 subject）；
//   3. 把上一代的 blob 放进这一代 → 认证失败（AAD 绑 generation + expectedGeneration）；
//   4. manifest 被改成「重算 manifestSha256」的伪造版本 → 认证失败（摘要不再是唯一防线）；
//   5. 剥掉密封副本 manifestSealed → 该代变 manifest-unreadable（防「删字段降级」）；
//   6. 同代 N 个对象只派生 1 次 KEK（写入与读回都不再重复派生），并给出实测耗时/次数；
//   7. 不注入密钥端口（以及注入了但密钥环没有 snapshot.keyVersion）时，落盘字节与接线前逐字节相同。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w6a-snapshot-crypto-idb.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
await import('fake-indexeddb/auto') // 缺依赖 → 抛错 → 本文件失败（不静默 skip）

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const restoreIdb = await import('../../src/services/chat/protection/restoreIdb.ts')
const seal = await import('../../src/services/chat/protection/snapshotCrypto.ts')
const canonical = await import('../../src/services/chat/protection/canonical.ts')
const { createFakeSecureStore } = await import('../../src/services/platform/secureStoreFake.ts')

/** 迭代次数取下限（100k）：用例才是秒级；下限本身由 P3-g / W5-4 的用例守。 */
const ITER = 100_000
const MATERIAL_V1 = 'w6a-material-v1-0123456789abcdef'
const PROBE = 'W6A-PLAINTEXT-PROBE-6b1d'
const OBJECT_A = 'session:s1'
const OBJECT_B = 'file:f1'

const same = (a, b, message) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), message)

/** 探针在字节流里的位置（-1 = 没有；按字节搜，避免解码差异）。 */
const probeAt = (bytes, probe = PROBE) => Buffer.from(bytes).indexOf(Buffer.from(probe))

const wipe = (name) =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = resolve
    request.onerror = resolve
    request.onblocked = resolve
  })

/** 计数端口：包一层，只为数 PBKDF2 / 加解密到底跑了几次（算法本身来自 node:crypto 端口）。 */
const countedPort = ({ cacheKdf = false } = {}) => {
  const base = createNodePort({ cacheKdf })
  const counts = { pbkdf2: 0, encrypt: 0, decrypt: 0 }
  return {
    counts,
    port: {
      getRandomBytes: (length) => base.getRandomBytes(length),
      pbkdf2Sha256: (passphrase, salt, iterations, length) => {
        counts.pbkdf2 += 1
        return base.pbkdf2Sha256(passphrase, salt, iterations, length)
      },
      aesGcmEncrypt: (key, nonce, plain, aad) => {
        counts.encrypt += 1
        return base.aesGcmEncrypt(key, nonce, plain, aad)
      },
      aesGcmDecrypt: (key, nonce, data, aad) => {
        counts.decrypt += 1
        return base.aesGcmDecrypt(key, nonce, data, aad)
      },
      sha256: (data) => base.sha256(data),
    },
  }
}

/** 密钥环：materials = {版本 → 材料}，current = 当前版本（null = 没有配置，走直通）。 */
const storeWith = async ({ current = 'v1', materials = { v1: MATERIAL_V1 } } = {}) => {
  const store = createFakeSecureStore()
  for (const [version, material] of Object.entries(materials)) {
    await store.set(`${seal.SNAPSHOT_KEY_MATERIAL_PREFIX}${version}`, material)
  }
  if (current !== null) {
    await store.set(seal.SNAPSHOT_KEY_VERSION_STORE_KEY, current)
  }
  return store
}

const cryptoOptions = async (port, options = {}) => ({
  store: await storeWith(options.keyring),
  crypto: port,
  iterations: ITER,
})

const manifestFor = (backupId, generation, objects) => ({
  formatVersion: 1,
  schemaVersion: 12,
  backupId,
  parentBackupId: null,
  generation,
  scopeId: 'device-global',
  sourceAppVersion: 'test',
  createdAt: 1_700_000_000_000,
  snapshotRevision: generation,
  lastDurableSequence: null,
  recordCounts: { sessions: objects.length, messages: 1, files: 0, assets: 0, missingFiles: 0 },
  objects,
  missingObjects: [],
  encryption: { algorithm: 'none', keyVersion: null },
  verification: { state: 'unverified' },
  manifestSha256: 'f'.repeat(64),
})

const entryOf = (id, bytes) => ({ id, kind: id.startsWith('session:') ? 'session' : 'file', byteLength: bytes.byteLength, sha256: 'a'.repeat(64), dependsOn: [] })

/** 开一代写满对象并提交（提交要求对象数与 manifest 一致）。 */
const writeGeneration = async (store, backupId, objects) => {
  const { generation } = await store.begin(backupId)
  const entries = []
  for (const [objectId, bytes] of objects) {
    await store.putObject(backupId, objectId, bytes)
    entries.push(entryOf(objectId, bytes))
  }
  await store.putManifest(backupId, manifestFor(backupId, generation, entries))
  await store.commit(backupId)
  return generation
}

// ── 直接读原始 IDB（绕过后端 = 攻击者视角：能改磁盘上的任何字节） ──
const rawWith = async (fn) => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  try {
    return await fn(db)
  } finally {
    db.close()
  }
}
const rawObject = (backupId, objectId) => rawWith((db) => db.get('objects', `${backupId}|${objectId}`))
const rawPutObject = (backupId, objectId, bytes) => rawWith((db) => db.put('objects', bytes, `${backupId}|${objectId}`))
const rawRecord = (backupId) => rawWith((db) => db.get('generations', backupId))
const rawPutRecord = (record) => rawWith((db) => db.put('generations', record))

const objectBytes = canonical.canonicalBytes({ id: 's1', title: PROBE, messages: [{ id: 'm', role: 'user', content: PROBE }] })
const fileBytes = Uint8Array.of(0, 1, 2, 250, 251, 255)

test('1) 启用密钥后：IDB 里的对象原始字节是信封，搜不到明文探针', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const { port } = countedPort()
  const store = await backends.openIdbSnapshotStore(await cryptoOptions(port))
  try {
    await store.begin('bk-1')
    await store.putObject('bk-1', OBJECT_A, objectBytes)

    const stored = await rawObject('bk-1', OBJECT_A)
    assert.ok(stored instanceof Uint8Array, '对象应已落盘')
    assert.equal(probeAt(stored), -1, 'IDB 原始字节里不得出现明文探针')
    assert.ok(seal.isSealedSnapshot(stored), '落盘字节应是 JLENCSNP 信封')
    const header = seal.describeSealedSnapshot(stored)
    assert.equal(header.subject, OBJECT_A)
    assert.equal(header.keyVersion, 'v1')
    assert.equal(header.iterations, ITER)

    // 后端读回仍然是原文（认证通过）
    same(await store.getObject('bk-1', OBJECT_A), objectBytes, '后端读回必须还原成原始字节')
  } finally {
    store.close()
  }
})

test('2) 把对象 A 的密文挪到对象 B 的位置 → 认证失败（AAD 绑 subject）', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const { port } = countedPort()
  const store = await backends.openIdbSnapshotStore(await cryptoOptions(port))
  try {
    await store.begin('bk-1')
    await store.putObject('bk-1', OBJECT_A, objectBytes)
    await store.putObject('bk-1', OBJECT_B, fileBytes)

    // 攻击者把 A 的整份密文写到 B 的位置上
    await rawPutObject('bk-1', OBJECT_B, await rawObject('bk-1', OBJECT_A))

    await assert.rejects(
      () => store.getObject('bk-1', OBJECT_B),
      (error) => error instanceof seal.SnapshotCryptoError && error.kind === 'wrong-key-or-corrupt',
      '换了位置必须以 wrong-key-or-corrupt 拒绝'
    )
    same(await store.getObject('bk-1', OBJECT_A), objectBytes, 'A 本身仍可读（拒绝的是被换位的 B）')
  } finally {
    store.close()
  }
})

test('3) 把上一代的 blob 放进这一代 → 认证失败（AAD 绑 generation）', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const { port } = countedPort()
  const store = await backends.openIdbSnapshotStore(await cryptoOptions(port))
  try {
    const generation1 = await writeGeneration(store, 'bk-1', [[OBJECT_A, objectBytes]])
    const generation2 = await writeGeneration(store, 'bk-2', [[OBJECT_A, objectBytes]])
    assert.equal(generation1, 1)
    assert.equal(generation2, 2)

    // 攻击者把第 1 代的 blob 搬到第 2 代的同名对象位置上（跨代重放）
    const replay = await rawObject('bk-1', OBJECT_A)
    await rawPutObject('bk-2', OBJECT_A, replay)

    await assert.rejects(
      () => store.getObject('bk-2', OBJECT_A),
      (error) => error instanceof seal.SnapshotCryptoError && error.kind === 'wrong-key-or-corrupt',
      '跨代重放必须以 wrong-key-or-corrupt 拒绝'
    )
    same(await store.getObject('bk-1', OBJECT_A), objectBytes, '第 1 代自身仍可读')
  } finally {
    store.close()
  }
})

test('4) manifest 被改成「重算 manifestSha256」的伪造版本 → 认证失败（摘要不再是唯一防线）', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const { port } = countedPort()
  const options = await cryptoOptions(port)
  const store = await backends.openIdbSnapshotStore(options)
  await writeGeneration(store, 'bk-1', [[OBJECT_A, objectBytes]])
  store.close()

  // 攻击者：改 manifest 内容 → 删掉旧摘要 → 重算 manifestSha256（sha256-only 时代这一步就够骗过校验）
  const record = await rawRecord('bk-1')
  assert.ok(record.manifestSealed instanceof Uint8Array, '启用密钥后必须落密封副本')
  const forgedDraft = { ...record.manifest, recordCounts: { ...record.manifest.recordCounts, sessions: 999 } }
  delete forgedDraft.manifestSha256
  const forged = { ...forgedDraft, manifestSha256: await canonical.webCryptoSha256(canonical.canonicalBytes(forgedDraft)) }
  await rawPutRecord({ ...record, manifest: forged })

  const catalog = await restoreIdb.openIdbSnapshotCatalog(options)
  try {
    assert.equal(await catalog.readManifest('bk-1'), undefined, '伪造 manifest 必须认证失败（readManifest 不再吐它）')
    const [only] = await catalog.listGenerations()
    assert.equal(only.manifest, undefined, '列表里的这一代也必须是 manifest-unreadable，而不是伪造内容')
    // 对象没被改，仍然读得回来 —— 说明失败点确实是 manifest 认证，而不是别的偶然原因
    same(await catalog.readObject('bk-1', OBJECT_A), objectBytes, '对象字节未被改，仍应可读')
  } finally {
    catalog.close()
  }
})

test('5) 对照：同样的伪造在未启用加密的后端上照样被当成合法 manifest（证明摘要不是认证）', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const store = await backends.openIdbSnapshotStore() // 不注入密钥端口 = 明文（接线前行为）
  await writeGeneration(store, 'bk-1', [[OBJECT_A, objectBytes]])
  store.close()

  const record = await rawRecord('bk-1')
  assert.equal(record.manifestSealed, undefined, '明文后端不得落密封副本')
  const forgedDraft = { ...record.manifest, recordCounts: { ...record.manifest.recordCounts, sessions: 999 } }
  delete forgedDraft.manifestSha256
  const forged = { ...forgedDraft, manifestSha256: await canonical.webCryptoSha256(canonical.canonicalBytes(forgedDraft)) }
  await rawPutRecord({ ...record, manifest: forged })

  const catalog = await restoreIdb.openIdbSnapshotCatalog()
  try {
    const readBack = await catalog.readManifest('bk-1')
    assert.equal(readBack.recordCounts.sessions, 999, 'B13 的攻击面：明文后端读回的就是伪造值')
  } finally {
    catalog.close()
  }
})

test('6) 剥掉密封副本 manifestSealed → 该代变 manifest-unreadable（防「删字段降级」）', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const { port } = countedPort()
  const options = await cryptoOptions(port)
  const store = await backends.openIdbSnapshotStore(options)
  await writeGeneration(store, 'bk-1', [[OBJECT_A, objectBytes]])
  store.close()

  const record = await rawRecord('bk-1')
  delete record.manifestSealed // 攻击者：只删认证字段，保留（可能被改过的）明文 manifest
  record.manifest.recordCounts.sessions = 999
  await rawPutRecord(record)

  const catalog = await restoreIdb.openIdbSnapshotCatalog(options)
  try {
    assert.equal(await catalog.readManifest('bk-1'), undefined, '没有密封副本的一代必须失败关闭')
    const [only] = await catalog.listGenerations()
    assert.equal(only.manifest, undefined, '列表同样不得回落到明文 manifest')
  } finally {
    catalog.close()
  }
})

test('7) KEK 派生计数：同代 N 个对象只派生 1 次（写入 + 读回）', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  const counted = countedPort()
  const store = await backends.openIdbSnapshotStore(await cryptoOptions(counted.port))
  const OBJECTS = 8
  const payload = (index) => canonical.canonicalBytes({ id: `s${index}`, title: `${PROBE}-${index}` })
  try {
    const startedAt = Date.now()
    await store.begin('bk-1')
    for (let index = 0; index < OBJECTS; index += 1) {
      await store.putObject('bk-1', `session:s${index}`, payload(index))
    }
    await store.putManifest('bk-1', manifestFor('bk-1', 1, [])) // 只为把 manifest 也密封（计数口径 N+1 个 blob）
    const sealedMs = Date.now() - startedAt
    assert.equal(counted.counts.pbkdf2, 1, `${OBJECTS} 个对象 + manifest 只应派生 1 次 KEK`)

    // 读回同一代：盐与版本都命中缓存，不应再派生
    for (let index = 0; index < OBJECTS; index += 1) {
      same(await store.getObject('bk-1', `session:s${index}`), payload(index), `第 ${index} 个对象应能还原`)
    }
    const readManifest = await store.getManifest('bk-1')
    assert.equal(readManifest.recordCounts.sessions, 0, 'manifest 也应能认证读回')
    assert.equal(counted.counts.pbkdf2, 1, '读回不得引入新的派生')

    // 对照组：不传 kekCache 时（W5-4 原口径 + 每次随机盐），每个 blob 各派生一次
    const control = countedPort()
    const deps = { store: await storeWith(), crypto: control.port }
    const controlStartedAt = Date.now()
    for (let index = 0; index < OBJECTS; index += 1) {
      await seal.sealSnapshotBlob(payload(index), `session:s${index}`, { generation: 1, iterations: ITER }, deps)
    }
    const controlMs = Date.now() - controlStartedAt
    assert.equal(control.counts.pbkdf2, OBJECTS, `无缓存时每个对象各派生一次（期望 ${OBJECTS}）`)

    console.log(
      `[w6a] KEK 派生：同代共盐 ${OBJECTS} 个对象 = ${1} 次 PBKDF2（${sealedMs} ms）；` +
        `每对象随机盐无缓存 = ${control.counts.pbkdf2} 次（${controlMs} ms）；迭代次数 ${ITER}`
    )
  } finally {
    store.close()
  }
})

test('8) 无密钥回归：不注入端口 / 端口没有 snapshot.keyVersion 时，字节与接线前逐字节相同', async () => {
  await wipe(backends.PROTECTION_DB_NAME)
  // 对照组：接线前的后端（不传任何密钥端口）
  const plainStore = await backends.openIdbSnapshotStore()
  await plainStore.begin('bk-plain')
  await plainStore.putObject('bk-plain', OBJECT_A, objectBytes)
  await plainStore.putManifest('bk-plain', manifestFor('bk-plain', 1, [entryOf(OBJECT_A, objectBytes)]))
  const plainStored = await rawObject('bk-plain', OBJECT_A)
  const plainRecord = await rawRecord('bk-plain')
  same(await plainStore.getObject('bk-plain', OBJECT_A), objectBytes, '明文后端读回原样')
  plainStore.close()

  // 实验组：注入了端口，但密钥环里没有 snapshot.keyVersion（模块设计的"可选能力"）
  const { port, counts } = countedPort()
  const keylessStore = await backends.openIdbSnapshotStore(await cryptoOptions(port, { keyring: { current: null, materials: {} } }))
  await keylessStore.begin('bk-keyless')
  await keylessStore.putObject('bk-keyless', OBJECT_A, objectBytes)
  await keylessStore.putManifest('bk-keyless', manifestFor('bk-keyless', 1, [entryOf(OBJECT_A, objectBytes)]))
  const keylessStored = await rawObject('bk-keyless', OBJECT_A)
  const keylessRecord = await rawRecord('bk-keyless')
  same(await keylessStore.getObject('bk-keyless', OBJECT_A), objectBytes, '无密钥时读回原样')
  keylessStore.close()

  same(keylessStored, plainStored, '两组落盘字节必须逐字节相同')
  same(keylessStored, objectBytes, '无密钥时落盘的就是明文字节本身')
  assert.equal(keylessRecord.manifestSealed, undefined, '无密钥时不得多写密封副本')
  assert.equal(plainRecord.manifestSealed, undefined, '接线前的记录也没有密封副本')
  const normalize = (manifest) => canonical.canonicalBytes({ ...manifest, backupId: 'normalized', generation: 1 })
  same(normalize(keylessRecord.manifest), normalize(plainRecord.manifest), '两组的 manifest 明文内容必须一致')
  assert.equal(counts.pbkdf2, 0, '无密钥时一次 PBKDF2 都不该跑')
  assert.ok(probeAt(keylessStored) >= 0, '（对照）无密钥时明文探针就在落盘字节里 —— 这正是启用密钥要解决的事')
})
