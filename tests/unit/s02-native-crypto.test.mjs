// [layer: unit | 依赖: 无（真 node:crypto 当原生宿主 + WebCrypto 当对照；内存文件端口） | 耗时: <10s]
//
// S02：原生认证加密适配器（`react-native-quick-crypto` 的 node:crypto 形状 API）+ 能力分级 +
// 临时敏感数据生命周期。钉住七件必须成立的事：
//
//   ① **跨实现互解**：WebCrypto 加密的容器，原生引擎解得开；原生引擎加密的容器，WebCrypto 解得开；
//   ② **格式未变**：容器头字段逐个对齐（`JBK1` / 容器版本 / 算法码 / keyVersion / KDF 版本 /
//      迭代次数 / createdAt / nonce 长度），AAD 与字段名一个字都没改；
//   ③ **密钥版本轮换后旧版可解**（记录格式 v2 起按代存，旧代永不删）；
//   ④ **损坏密钥不覆盖**（轮换 / 首次生成都拒绝，写入次数为 0）；
//   ⑤ **能力缺失时保护点创建被拒、读取仍可用**（读旧归档 + 明文救援导出，不写明文保护点）；
//   ⑥ **staging / 撤销记录有清理**（到期清、关事务即清、超保留条数清、路径受限）；
//   ⑦ **原生自检失败就 fail-closed**（CSPRNG 退化 / 实现不拒篡改 ⇒ unavailable，绝不降级明文）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s02-*.test.mjs
import assert from 'node:assert/strict'
import nodeCrypto from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const cryptoModule = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const keyStoreModule = await loadTsModule('packages/infrastructure/src/backup/key-store.ts')
const nativeGcm = await loadTsModule('packages/infrastructure/src/crypto/native/nativeGcmEngine.ts')
const nativePort = await loadTsModule('packages/infrastructure/src/crypto/native/nativeBackupCrypto.ts')
const secureStore = await loadTsModule('packages/infrastructure/src/crypto/native/secureStoreKeyPorts.ts')
const portable = await loadTsModule('apps/mobile/src/presentation/data-protection/portableArchive.ts')

const T0 = 1_760_000_000_000
/** 测试用迭代次数：取登记区间下限，生产默认仍是 600k（只为让用例几秒内跑完）。 */
const TEST_ITERATIONS = cryptoModule.BACKUP_KDF_VERSIONS[1].minIterations
const utf8 = (text) => new TextEncoder().encode(text)
const bytesEqual = (a, b) => a.length === b.length && a.every((value, index) => value === b[index])
const SALT = Uint8Array.from({ length: 16 }, (_, index) => (index * 37 + 11) & 0xff)
const keyRef = (overrides = {}) => ({
  keyVersion: 1,
  passphrase: 'correct horse battery staple',
  salt: SALT,
  ...overrides,
})

/** 原生宿主：真 `node:crypto`（`react-native-quick-crypto` 就是它的 JSI 移植，同名同参）。 */
const nodeHost = (patch = {}) => ({
  id: nativeGcm.NODE_CRYPTO_HOST_ID,
  api: {
    randomBytes: (size) => new Uint8Array(nodeCrypto.randomBytes(size)),
    pbkdf2Sync: (password, salt, iterations, keylen, digest) =>
      new Uint8Array(nodeCrypto.pbkdf2Sync(Buffer.from(password), Buffer.from(salt), iterations, keylen, digest)),
    createCipheriv: (algorithm, key, iv, options) =>
      nodeCrypto.createCipheriv(algorithm, Buffer.from(key), Buffer.from(iv), options),
    createDecipheriv: (algorithm, key, iv, options) =>
      nodeCrypto.createDecipheriv(algorithm, Buffer.from(key), Buffer.from(iv), options),
    ...patch,
  },
})

const webcryptoPort = (options = {}) =>
  cryptoModule.createBackupCrypto({ iterations: TEST_ITERATIONS, now: () => T0, ...options })
const nativePortOf = (host = nodeHost(), options = {}) =>
  nativePort.createNativeBackupCrypto({ host, iterations: TEST_ITERATIONS, now: () => T0, ...options })

// ───────────────────────── ① 跨实现互解

test('① 跨实现互解：WebCrypto 加密 → 原生解；原生加密 → WebCrypto 解', async () => {
  const plain = utf8('同一份容器，两边都要解得开：一条会话正文 + 一个附件摘要')
  const web = webcryptoPort()
  const native = nativePortOf()

  const sealedByWeb = web.encrypt(plain, keyRef())
  const fromWeb = await sealedByWeb
  assert.deepEqual(await native.decrypt(cryptoModule.parseBackupCipherText(cryptoModule.serializeBackupCipherText(fromWeb)), keyRef()), plain)

  const sealedByNative = await native.encrypt(plain, keyRef())
  const fromNative = cryptoModule.parseBackupCipherText(cryptoModule.serializeBackupCipherText(sealedByNative))
  assert.deepEqual(await web.decrypt(fromNative, keyRef()), plain)

  // 也走一遍「落盘字节 → 解析 → 另一侧解」：证明容器（而不只是内存对象）互通
  assert.deepEqual(await web.decrypt(cryptoModule.parseBackupCipherText(cryptoModule.serializeBackupCipherText(fromWeb)), keyRef()), plain)
  assert.deepEqual(await native.decrypt(fromNative, keyRef()), plain)
})

// ───────────────────────── ② 格式未变（容器头逐字段对齐）

test('② 格式未变：原生与 WebCrypto 的容器头字段逐个对齐，魔数/AAD/字段名一字未改', async () => {
  const plain = utf8('容器头必须逐字段一致')
  const webBytes = cryptoModule.serializeBackupCipherText(await webcryptoPort().encrypt(plain, keyRef()))
  const nativeBytes = cryptoModule.serializeBackupCipherText(await nativePortOf().encrypt(plain, keyRef()))

  assert.equal(String.fromCharCode(...webBytes.slice(0, 4)), 'JBK1')
  assert.equal(String.fromCharCode(...nativeBytes.slice(0, 4)), 'JBK1', '魔数不许变（旧备份的识别口径）')
  assert.equal(nativeBytes[4], 2, '容器版本仍是 2')
  assert.equal(nativeBytes[5], 1, '算法码仍是 1 = aes-256-gcm')

  const webParsed = cryptoModule.parseBackupCipherText(webBytes)
  const nativeParsed = cryptoModule.parseBackupCipherText(nativeBytes)
  assert.equal(nativeParsed.containerVersion, webParsed.containerVersion)
  assert.equal(nativeParsed.algo, webParsed.algo)
  assert.equal(nativeParsed.keyVersion, webParsed.keyVersion)
  assert.equal(nativeParsed.kdf.kdf, webParsed.kdf.kdf)
  assert.equal(nativeParsed.kdf.version, webParsed.kdf.version)
  assert.equal(nativeParsed.kdf.iterations, webParsed.kdf.iterations)
  assert.equal(nativeParsed.createdAt, webParsed.createdAt, 'createdAt（进 AAD 的字段）必须同口径')
  assert.equal(nativeParsed.nonce.length, 12, 'nonce 仍是 12 字节')

  // 头里除 nonce / 密文之外的字节必须逐字节相同（算法码、版本、keyVersion、KDF、createdAt 全一致）
  const headerCompare = (bytes) => [...bytes.slice(0, 16)]
  assert.deepEqual(headerCompare(nativeBytes), headerCompare(webBytes), '前 16 字节（到 createdAt 之前）必须一致')

  // 密文长度 = 明文 + 16 字节 tag（两侧布局一致：密文 || tag）
  assert.equal(nativeBytes.length, webBytes.length, '同一明文两侧产出的容器总长必须相等')
  assert.equal(nativeParsed.cipherBytes.length, plain.length + 16)

  // AAD 口径：改容器头的 createdAt ⇒ 原生侧也必须在认证处失败（AAD 真的绑上了）
  const tampered = nativeBytes.slice()
  new DataView(tampered.buffer, tampered.byteOffset).setFloat64(16, T0 + 1)
  await assert.rejects(
    () => nativePortOf().decrypt(cryptoModule.parseBackupCipherText(tampered), keyRef()),
    (error) => error.kind === 'auth-failed',
  )

  // v1 头（历史备份）在原生侧同样解得开
  const v1 = cryptoModule.serializeBackupCipherText(await webcryptoPort({ containerVersion: 1 }).encrypt(plain, keyRef()))
  assert.equal(v1[4], 1)
  assert.deepEqual(await nativePortOf().decrypt(cryptoModule.parseBackupCipherText(v1), keyRef()), plain, '原生适配器必须能解历史 v1 容器')
})

// ───────────────────────── ③ 密钥版本轮换后旧版可解

test('③ 密钥版本轮换后旧版可解：旧代凭旧密文头里的 keyVersion 取回密钥', async () => {
  let stored = null
  const writes = []
  const store = keyStoreModule.createBackupKeyStore({
    read: async () => stored,
    write: async (value) => {
      writes.push(value)
      stored = value
    },
    now: () => T0,
  })

  const first = await store.provisionFirstRun({ passphrase: 'gen-1', salt: SALT, keyVersion: 1 })
  assert.equal(first.ok, true)
  assert.equal(first.record.activeKeyVersion, 1)
  assert.equal(keyStoreModule.BACKUP_KEY_RECORD_VERSION, 2, '当前记录格式是多代记录（v2）')

  const plain = utf8('轮换之前写出去的备份')
  const oldCipher = await nativePortOf().encrypt(plain, await store.resolveKey(1))

  const SALT2 = Uint8Array.from({ length: 16 }, (_, index) => (index * 7 + 3) & 0xff)
  const rotated = await store.rotate({ passphrase: 'gen-2', salt: SALT2, keyVersion: 2 })
  assert.equal(rotated.ok, true)
  assert.equal(rotated.record.activeKeyVersion, 2, '轮换后写入用新代')
  assert.deepEqual(
    rotated.record.keys.map((entry) => entry.keyVersion),
    [1, 2],
    '旧代必须保留：删了它旧备份就永久解不开',
  )

  // 默认取当前代 = 2；旧密文头里记的是 1 ⇒ 按 1 取回旧代密钥，仍然解得开
  assert.equal((await store.resolveKey()).keyVersion, 2)
  const oldRef = await store.resolveKey(1)
  assert.equal(oldRef.keyVersion, 1)
  assert.deepEqual(await nativePortOf().decrypt(oldCipher, oldRef), plain, '轮换后旧版必须仍然可解')

  // 新写入的备份用第 2 代：容器头 keyVersion = 2，且旧代密钥解不开它（不会「借当前代硬试」）
  const newCipher = await nativePortOf().encrypt(plain, await store.resolveKey())
  assert.equal(newCipher.keyVersion, 2)
  await assert.rejects(
    () => nativePortOf().decrypt(newCipher, oldRef),
    (error) => error.kind === 'auth-failed',
    '密钥版本不符必须失败（不当密钥预言机）',
  )
  // 重复代次必须被拒
  const duplicate = await store.rotate({ passphrase: 'again', salt: SALT2, keyVersion: 2 })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.issue.code, 'present')
})

// ───────────────────────── ④ 损坏密钥不覆盖

test('④ 损坏密钥不覆盖：轮换与首次生成都拒绝，写入次数必须为 0', async () => {
  const writes = []
  let stored = '{"schema":"jingluo.backup.keyRef","version":2,'
  const store = keyStoreModule.createBackupKeyStore({
    read: async () => stored,
    write: async (value) => {
      writes.push(value)
      stored = value
    },
    now: () => T0,
  })
  const loaded = await store.load()
  assert.equal(loaded.ok, false)
  assert.equal(loaded.issue.code, 'corrupted')
  assert.equal(loaded.issue.rebuildForbidden, true)

  const rotated = await store.rotate({ passphrase: 'x', salt: SALT, keyVersion: 2 })
  assert.equal(rotated.ok, false)
  const provisioned = await store.provisionFirstRun({ passphrase: 'x', salt: SALT, keyVersion: 1 })
  assert.equal(provisioned.ok, false)
  assert.equal(writes.length, 0, '损坏记录一个字节都不许被覆盖（覆盖 = 旧备份永久打不开）')
  await assert.rejects(() => store.resolveKey(1), (error) => error.kind === 'unavailable')

  // SecureStore 适配器同样把「写空值」当错误（空值等于「没有记录」，会掩盖已有记录）
  const memStore = new Map()
  const ports = secureStore.createSecureStoreKeyPorts({
    store: {
      getItemAsync: async (key) => (memStore.has(key) ? memStore.get(key) : null),
      setItemAsync: async (key, value) => memStore.set(key, value),
      deleteItemAsync: async (key) => memStore.delete(key),
    },
    key: 'test-key',
    now: () => T0,
  })
  await assert.rejects(() => ports.write(''), /拒绝写入空密钥记录/)
})

// ───────────────────────── ⑤ 能力分级：缺加密仍能救援读，但禁止明文保护点

test('⑤ 加密不可用 ⇒ 只能救援读 + 明文导出；保护点创建被拒（绝不写明文保护点）', async () => {
  const blocked = portable.resolvePortableCapability({
    cryptoAvailable: false,
    cryptoReason: 'no-subtle',
    packAndDeliverAvailable: true,
  })
  assert.equal(blocked.level, 'read-only-rescue')
  assert.equal(blocked.rights.readArchive, true, '旧备份必须仍然可读（那是用户的退路）')
  assert.equal(blocked.rights.plaintextRescueExport, true, '可以导出明文自保')
  assert.equal(blocked.rights.createProtectionPoint, false, '绝不允许创建明文保护点')
  assert.equal(blocked.rights.encryptedExport, false)
  assert.equal(blocked.rights.importArchive, false)

  assert.throws(
    () => portable.assertPortableProtectionPoint(blocked),
    (error) => error.code === 'crypto-unavailable',
    '保护点闸门必须抛（漏一个入口就会写出明文保护点）',
  )
  assert.throws(() => portable.assertPortableExportAllowed(blocked, 'encrypted'), (error) => error.code === 'crypto-unavailable')
  assert.doesNotThrow(() => portable.assertPortableExportAllowed(blocked, 'plaintext-rescue'))

  const full = portable.resolvePortableCapability({ cryptoAvailable: true, packAndDeliverAvailable: true })
  assert.equal(full.level, 'full')
  assert.doesNotThrow(() => portable.assertPortableProtectionPoint(full))
  assert.throws(() => portable.assertPortableExportAllowed(full, 'plaintext-rescue'), /crypto-unavailable/)

  const dead = portable.resolvePortableCapability({ cryptoAvailable: false, packAndDeliverAvailable: false })
  assert.equal(dead.level, 'blocked')
  assert.equal(dead.rights.plaintextRescueExport, false, '连打包都做不到时不画饼')
  assert.equal(dead.rights.createProtectionPoint, false)
})

// ───────────────────────── ⑥ staging / 撤销记录的生命周期与访问限制

/** 内存文件端口（只需要暂存区/撤销记录用到的五个方法）。 */
const memoryFiles = () => {
  const files = new Map()
  return {
    readBytes: async (path) => {
      const bytes = files.get(path)
      if (bytes === undefined) {
        throw new Error(`not found: ${path}`)
      }
      return bytes
    },
    writeBytes: async (path, bytes) => {
      files.set(path, bytes.slice())
    },
    exists: async (path) => files.has(path),
    remove: async (path) => {
      files.delete(path)
    },
    list: async (prefix) => [...files.keys()].filter((path) => path.startsWith(prefix)),
    paths: () => [...files.keys()].sort(),
    size: () => files.size,
  }
}

test('⑥ staging / 撤销记录：到期清、关事务即清、超保留条数清，路径与事务 id 受限于本账号目录', async () => {
  const files = memoryFiles()
  let now = T0
  const staging = portable.createPortableStagingArea({
    files,
    root: 'staging/portable',
    scopeId: 'user-a',
    now: () => now,
    ttlMs: 1000,
    maxEntries: 2,
  })

  const entry = await staging.open('tx-1')
  assert.match(entry.dir, /^staging\/portable\/user-a-/)
  const path = await staging.write('tx-1', 'object-0001.bin', utf8('暂存的会话正文'))
  assert.equal(files.size(), 1)
  assert.deepEqual(await staging.read('tx-1', 'object-0001.bin'), utf8('暂存的会话正文'))

  // 访问限制：跨 scope 读不到（目录不同），路径穿越与非法事务 id 一律拒
  const otherScope = portable.createPortableStagingArea({ files, root: 'staging/portable', scopeId: 'user-b', now: () => now })
  await assert.rejects(() => otherScope.read('tx-1', 'object-0001.bin'), /没有在暂存区登记/)
  await assert.rejects(() => staging.open('../escape'), /事务 id 不合法/)
  await assert.rejects(() => staging.write('tx-1', '../evil.bin', utf8('x')), /暂存文件名不合法/)

  // 到期即清（sweep 把过期事务的目录整个删掉）
  now += 2000
  assert.equal(await staging.sweep(), 1)
  assert.equal(await files.exists(path), false, '过期暂存文件必须被删掉')
  await assert.rejects(() => staging.write('tx-1', 'late.bin', utf8('x')), /没有在暂存区登记|已过期/)

  // 关事务立即清（提交/回滚都走 close，不留残渣过夜）
  await staging.open('tx-2')
  await staging.write('tx-2', 'a.bin', utf8('a'))
  const removed = await staging.close('tx-2')
  assert.equal(removed >= 1, true)
  assert.deepEqual(files.paths(), [], '关事务之后暂存区必须干净')

  // 撤销记录：到期失效、提交后立即删、超保留条数按旧→新丢
  const undo = portable.createPortableUndoJournal({
    files,
    root: 'staging/portable',
    scopeId: 'user-a',
    now: () => now,
    ttlMs: 1000,
    retention: 2,
  })
  await undo.write({ txId: 'tx-3', entries: [{ id: 'session:s1', kind: 'session', previous: null }] })
  const record = await undo.read('tx-3')
  assert.equal(record.entries.length, 1)
  assert.equal(record.scopeId, 'user-a')
  now += 2000
  assert.equal(await undo.read('tx-3'), null, '过期的前像不能再用来回滚')
  assert.equal(await undo.sweep(), 1, '过期撤销记录要被清掉')
  assert.deepEqual(await undo.list(), [])

  for (const txId of ['u1', 'u2', 'u3']) {
    await undo.write({ txId, entries: [] })
    now += 1
  }
  assert.equal(await undo.sweep(), 1, '超出保留条数的最旧一条要被清掉')
  assert.equal((await undo.list()).length, 2)

  await undo.clear('u3')
  assert.equal((await undo.list()).includes('staging/portable/' + portable.portableScopeKey('user-a') + '/undo/u3.undo.json'), false)
})

// ───────────────────────── ⑦ 原生自检失败 ⇒ fail-closed

test('⑦ 原生自检失败（CSPRNG 退化 / 实现不拒篡改）⇒ unavailable，绝不降级明文', async () => {
  // CSPRNG 退化：randomBytes 每次返回同一串字节 ⇒ nonce 复用会摧毁 GCM 认证性
  const frozenRandom = nativePortOf(
    nodeHost({ randomBytes: () => new Uint8Array(12).fill(7) }),
  )
  await assert.rejects(
    () => frozenRandom.encrypt(utf8('x'), keyRef()),
    (error) => error.kind === 'unavailable' && /randomBytes/.test(error.message),
  )

  // 缺方法：装配层把不完整的宿主对象塞进来 ⇒ 构造时就点名报缺
  assert.throws(
    () => nativeGcm.createNativeAesGcmEngine({ id: 'broken', api: { randomBytes: () => new Uint8Array(12) } }),
    (error) => error.kind === 'unavailable' && /pbkdf2Sync/.test(error.message),
  )

  // 认证性缺失：解密实现不校验 tag（直接返回明文）⇒ 自检必须判定不可用
  const noAuth = nativePortOf(
    nodeHost({
      createDecipheriv: () => ({
        setAAD: () => undefined,
        setAuthTag: () => undefined,
        update: (input) => input,
        final: () => new Uint8Array(0),
      }),
    }),
  )
  await assert.rejects(
    () => noAuth.encrypt(utf8('x'), keyRef()),
    (error) => error.kind === 'unavailable' && /认证性|篡改|往返明文不一致/.test(error.message),
  )

  // 对照：同一个引擎在正常宿主上可用（上面的失败不是因为「原生根本跑不起来」）
  const ok = await nativePortOf().encrypt(utf8('x'), keyRef())
  assert.equal(ok.cipherBytes.length, 1 + 16)
})
