// [layer: unit | 依赖: 无（纯 Node：WebCrypto + 内存 FilePort + node:crypto 当摘要端口；不连网络 / IndexedDB） | 耗时: <3s]
//
// Phase 4 备份切片：**认证加密**（FILE-ENGINE-LAYER §4.3 / §4.5、DS05）与**墓碑校验**（DS07 / B12）。
//
// 钉住七件必须成立的事：
//   §1 加解密往返一致；同一明文两次加密的 nonce 与密文都不同（随机唯一 nonce，禁止 Math.random）；
//   §2 篡改密文 1 字节 / 换错密钥 / 宿主无 subtle → 一律**失败关闭**，不返回半截明文、不降级成明文；
//   §3 manifest 在落盘途中被改 → commit 前的读回/认证门必须拒绝，且**不产生 COMMITTED 代次**；
//   §4 墓碑命中的会话在恢复时必须被拒（清单标记的 + 实时墓碑端口，两个来源都要拦）；
//      墓碑读不出来 → 失败关闭，不许当成「本机没删过东西」；
//   §5 新写入默认加密（归档与清单都是 JBK1 密文容器），**明文历史格式仍能读**（向后兼容分支）；
//   §6 `package.json` 的 `./backup/*` 子路径指向真实文件（exports 不许悬空）。
//
//   node --test tests/unit/p4b-backup-crypto.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const cryptoModule = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const {
  BACKUP_CIPHER_ALGO,
  BACKUP_KDF_VERSIONS,
  DEFAULT_BACKUP_KDF_VERSION,
  createBackupCrypto,
  isBackupCipherContainer,
  parseBackupCipherText,
  serializeBackupCipherText,
} = cryptoModule

const {
  createPrivateDirBackupAdapter,
  createFilePortRename,
  parseManifest,
} = await loadTsModule('packages/infrastructure/src/backup/private-dir-adapter.ts')

const { createFakeFilePort } = await loadTsModule('src/services/platform/filePortFake.ts')

const T0 = 1_760_000_000_000
/** 测试用迭代次数：取登记区间的**下限**（100k），生产默认仍是 600k —— 只为让用例在几秒内跑完。 */
const TEST_ITERATIONS = BACKUP_KDF_VERSIONS[1].minIterations
const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const bytesEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

/** 固定盐（同一 keyRef 内稳定 —— 盐是 KDF 的输入，不是 nonce）。 */
const SALT = Uint8Array.from({ length: 16 }, (_, index) => (index * 37 + 11) & 0xff)
const keyRef = (overrides = {}) => ({
  keyVersion: 1,
  passphrase: 'correct horse battery staple',
  salt: SALT,
  ...overrides,
})
const newCrypto = (options = {}) => createBackupCrypto({ iterations: TEST_ITERATIONS, ...options })

const rejectsWithKind = async (promise, kind, label) => {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'BackupCryptoError', `${label}：必须抛 BackupCryptoError（不是普通 Error）`)
    assert.equal(error.kind, kind, `${label}：失败类别应为 ${kind}`)
    return true
  }, `${label}：必须失败关闭`)
}

// ───────────────────────────────────────────────────────── 适配器装配

const documents = [
  { id: 's-1', body: '第一段：中文 + emoji 🙂\n第二段 with newline' },
  { id: 's-2', body: '' },
]
const attachments = [
  { id: 'att-1', mime: 'image/png', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]) },
]

/**
 * 装配一个可观测的适配器。
 *   options.plaintext   —— 不注入 crypto/keyRef（= 未接线的明文过渡态，用来测向后兼容读取）
 *   options.tamper(path)—— 返回 true 时，这次 writeBytes 的内容在「盘上」被改一个字节（长度不变）
 *   options.tombstones / options.deletedSessions / options.resolveKey —— 墓碑与密钥环注入
 */
const setup = (options = {}) => {
  const fake = createFakeFilePort()
  const writes = []
  const ports = {
    readBytes: (target) => fake.readBytes(target),
    writeBytes: async (target, bytes) => {
      if (options.tamper?.(target)) {
        const tampered = bytes.slice()
        tampered[tampered.length - 1] ^= 0xff
        writes.push(target)
        return fake.writeBytes(target, tampered)
      }
      writes.push(target)
      return fake.writeBytes(target, bytes)
    },
    exists: (target) => fake.exists(target),
    remove: (target) => fake.remove(target),
    list: (prefix) => fake.list(prefix),
  }
  const encrypting = options.plaintext !== true
  const adapter = createPrivateDirBackupAdapter({
    files: ports,
    checksum: { sha256Hex },
    now: () => T0,
    rename: createFilePortRename(ports),
    ...(encrypting ? { crypto: options.crypto ?? newCrypto(), keyRef: options.keyRef ?? keyRef() } : {}),
    ...(options.tombstones === undefined ? {} : { tombstones: options.tombstones }),
    ...(options.deletedSessions === undefined ? {} : { deletedSessions: options.deletedSessions }),
    ...(options.resolveKey === undefined ? {} : { resolveKey: options.resolveKey }),
  })
  return { adapter, fake, writes }
}

// ───────────────────────────────────────────────────────── §1 加解密往返 / nonce 唯一

test('§1 加解密往返：明文 → JBK1 容器 → 明文，逐字节一致', async () => {
  const port = newCrypto()
  const key = keyRef()
  const plain = utf8('敏感正文：会话标题 + 消息 + 附件名')

  const sealed = await port.encrypt(plain, key)
  assert.equal(sealed.algo, BACKUP_CIPHER_ALGO, '算法固定为 aes-256-gcm（不自制密码学）')
  assert.equal(sealed.keyVersion, 1)
  assert.equal(sealed.nonce.length, 12, 'GCM nonce 必须是 12 字节')
  assert.deepEqual(sealed.kdf, { kdf: 'pbkdf2-sha256', iterations: TEST_ITERATIONS, version: DEFAULT_BACKUP_KDF_VERSION })

  const container = serializeBackupCipherText(sealed)
  assert.equal(isBackupCipherContainer(container), true, '落盘形态是自描述容器（魔数 JBK1）')
  // 真加密：密文里不许出现明文片段。
  assert.equal(Buffer.from(container).includes(Buffer.from('敏感正文')), false, '容器里不许有明文正文')

  const reopened = await port.decrypt(parseBackupCipherText(container), key)
  assert.equal(bytesEqual(reopened, plain), true, '解出来的字节必须与原文一模一样')
})

test('§1 同一明文两次加密：nonce 与密文都不同（随机唯一 nonce，且来源不是 Math.random）', async () => {
  const port = newCrypto()
  const key = keyRef()
  const plain = utf8('同样的正文，加密两次')

  const first = await port.encrypt(plain, key)
  const second = await port.encrypt(plain, key)
  assert.equal(bytesEqual(first.nonce, second.nonce), false, 'GCM nonce 复用会直接摧毁认证性：必须每次不同')
  assert.equal(bytesEqual(first.cipherBytes, second.cipherBytes), false, '固定 nonce 才会得到相同密文')
  assert.equal(bytesEqual(await port.decrypt(first, key), await port.decrypt(second, key)), true)

  // 非空 also：两次都能各自解回原文
  assert.equal(bytesEqual(await port.decrypt(second, key), plain), true)

  // 随机数来源纪律：禁止 Math.random（会退化成可预测 nonce）。
  // 只看**可执行代码**：文件头注释里会提到 Math.random（说明为什么禁用），那不是用法。
  const source = await readFile(path.join(ROOT, 'packages/infrastructure/src/backup/crypto.ts'), 'utf8')
  const code = source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return !(trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//'))
    })
    .join('\n')
  assert.equal(/Math\s*\.\s*random/.test(code), false, 'crypto.ts 的代码里不许出现 Math.random')
  assert.match(code, /getRandomValues/, 'nonce 必须来自 CSPRNG（crypto.getRandomValues）')
})

// ───────────────────────────────────────────────────────── §2 失败关闭

test('§2 篡改密文 1 字节 → 解密必须认证失败（失败关闭，不给半截明文）', async () => {
  const port = newCrypto()
  const key = keyRef()
  const sealed = await port.encrypt(utf8('这段密文会被改一个字节'), key)

  const tamperedCipher = sealed.cipherBytes.slice()
  tamperedCipher[Math.floor(tamperedCipher.length / 2)] ^= 0x01
  await rejectsWithKind(
    port.decrypt({ ...sealed, cipherBytes: tamperedCipher }, key),
    'auth-failed',
    '密文被改 1 字节',
  )

  // 改 nonce 同样过不了（tag 依赖 IV 派生的 J0）。
  const tamperedNonce = sealed.nonce.slice()
  tamperedNonce[0] ^= 0xff
  await rejectsWithKind(port.decrypt({ ...sealed, nonce: tamperedNonce }, key), 'auth-failed', 'nonce 被改')

  // 改容器头里的 keyVersion（AAD 绑定）同样失败 —— 拦的是「把别的代/别的版本的密文挪过来」。
  const container = serializeBackupCipherText(sealed)
  const forged = container.slice()
  new DataView(forged.buffer).setUint32(6, 9)
  await rejectsWithKind(
    port.decrypt(parseBackupCipherText(forged), keyRef({ keyVersion: 9 })),
    'auth-failed',
    '容器头 keyVersion 被改',
  )
})

test('§2 错误密钥 → 失败关闭（错口令 / 错版本 / 空口令 / 未知 KDF 版本 / 宿主无 subtle 都不许降级成明文）', async () => {
  const port = newCrypto()
  const sealed = await port.encrypt(utf8('口令错就解不开'), keyRef())

  await rejectsWithKind(
    port.decrypt(sealed, keyRef({ passphrase: 'wrong horse battery staple' })),
    'auth-failed',
    '错口令',
  )
  await rejectsWithKind(port.decrypt(sealed, keyRef({ keyVersion: 2 })), 'auth-failed', '错密钥版本')
  await rejectsWithKind(port.encrypt(utf8('x'), keyRef({ passphrase: '' })), 'invalid-input', '空口令')
  await rejectsWithKind(
    port.encrypt(utf8('x'), keyRef({ salt: Uint8Array.from([1, 2, 3]) })),
    'invalid-input',
    '盐太短',
  )
  await rejectsWithKind(
    port.decrypt({ ...sealed, kdf: { kdf: 'pbkdf2-sha256', iterations: TEST_ITERATIONS, version: 99 } }, keyRef()),
    'unsupported-version',
    '未登记的 KDF 版本',
  )
  await rejectsWithKind(
    port.decrypt({ ...sealed, kdf: { kdf: 'pbkdf2-sha256', iterations: 1, version: 1 } }, keyRef()),
    'unsupported-version',
    '迭代次数被手改到区间外',
  )

  // 宿主没有 WebCrypto subtle（WebView 79）：必须报 unavailable，**不许**退回明文。
  const original = globalThis.crypto
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: original.getRandomValues.bind(original) },
    configurable: true,
    writable: true,
  })
  try {
    await rejectsWithKind(port.encrypt(utf8('x'), keyRef()), 'unavailable', '宿主无 subtle')
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true, writable: true })
  }
})

// ───────────────────────────────────────────────────────── §3 commit 前的 manifest 门

test('§3 manifest 落盘时被篡改 → commit 前的校验必须拒绝，且不产生 COMMITTED 代次', async () => {
  const { adapter, fake } = setup({ tamper: (target) => target.endsWith('.manifest.json') })
  const result = await adapter.createBackupSet({ documents, attachments })

  assert.equal(result.ok, false, '清单读回对不上就不许报成功')
  assert.equal(result.reason, 'verify-failed', '这是「门没过」，不是写失败')

  // COMMITTED 的唯一标记 = 清单。它必须被撤回：目录里不能留下一份对不上的清单。
  assert.equal(await fake.exists(`backups/b-${T0}.manifest.json`), false, '不许留下 COMMITTED 清单')
  const listed = await adapter.listBackupSets()
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.sets, [], '没有 COMMITTED 代次 ⇒ 列表里一份有效备份都没有')
  assert.equal((await adapter.restoreFromSet(`b-${T0}`)).reason, 'not-found', '更不许能恢复它')
})

test('§3 盘上的清单被事后篡改 → 恢复必须认证失败（摘要不是认证，tag 才是）', async () => {
  const { adapter, fake } = setup()
  const created = await adapter.createBackupSet({ documents })
  assert.equal(created.ok, true)

  const original = await fake.readBytes(created.paths.manifest)
  assert.equal(isBackupCipherContainer(original), true, '新写入的清单本身就是密文容器')
  const tampered = original.slice()
  tampered[tampered.length - 1] ^= 0xff
  await fake.writeBytes(created.paths.manifest, tampered)

  const restored = await adapter.restoreFromSet(created.id)
  assert.equal(restored.ok, false, '被改过的清单不许拿来恢复')
  assert.equal(restored.reason, 'corrupt-manifest', '清单层就失败关闭')
  assert.equal('documents' in restored, false, '失败时不许带出半截正文')

  const listed = await adapter.listBackupSets()
  assert.equal(listed.sets.length, 0, '认证不过的清单不算有效备份')
  assert.equal(listed.rejected.length, 1, '但要如实说清它为什么不算（不静默丢）')
  assert.match(listed.rejected[0].detail, /清单/)
})

// ───────────────────────────────────────────────────────── §4 tombstone 防复活

test('§4 墓碑命中的会话在恢复时必须被拒（实时墓碑端口 + 清单标记，两个来源都拦）', async () => {
  const { adapter } = setup({
    plaintext: true,
    tombstones: { listDeletedSessionIds: async () => new Set(['s-2']) },
  })
  const created = await adapter.createBackupSet({ documents })
  assert.equal(created.ok, true)

  const restored = await adapter.restoreFromSet(created.id)
  assert.equal(restored.ok, false, '含已永久删除会话的备份不许整份装回来')
  assert.equal(restored.reason, 'tombstone-blocked', 'DS07 / B12：永久删除的会话不可复活')
  assert.match(restored.detail, /s-2/, '要说清是哪个会话（不许静默跳过那几条）')
  assert.equal('documents' in restored, false, '拒绝时不许带回剩余正文')

  // 清单自己标记过的删除（备份时就已删除）同样拦得住。
  const marked = setup({ plaintext: true, deletedSessions: ['s-1'] })
  const second = await marked.adapter.createBackupSet({ documents })
  assert.equal(second.ok, true)
  const blocked = await marked.adapter.restoreFromSet(second.id)
  assert.equal(blocked.reason, 'tombstone-blocked')
  assert.match(blocked.detail, /s-1/)
})

test('§4 墓碑读不出来 → 恢复必须失败关闭（不折成「本机没删过东西」）', async () => {
  const boom = {
    listDeletedSessionIds: async () => {
      throw new Error('tombstone-unreadable: idb closed')
    },
  }
  const { adapter } = setup({ plaintext: true, tombstones: boom })
  const created = await adapter.createBackupSet({
    documents,
    // 备份时点读不到墓碑也不许折成空集：直接在 create 阶段就失败关闭。
  })
  assert.equal(created.ok, false, '备份时读不到墓碑就不能假装「没有删除记录」')
  assert.equal(created.reason, 'tombstone-unreadable')

  // 备份期墓碑正常、恢复期坏掉：恢复照样拒绝。
  const healthy = setup({ plaintext: true })
  const good = await healthy.adapter.createBackupSet({ documents })
  assert.equal(good.ok, true)
  const broken = createPrivateDirBackupAdapter({
    files: {
      readBytes: (target) => healthy.fake.readBytes(target),
      writeBytes: (target, bytes) => healthy.fake.writeBytes(target, bytes),
      exists: (target) => healthy.fake.exists(target),
      remove: (target) => healthy.fake.remove(target),
      list: (prefix) => healthy.fake.list(prefix),
    },
    checksum: { sha256Hex },
    now: () => T0,
    rename: createFilePortRename(healthy.fake),
    tombstones: boom,
  })
  const restored = await broken.restoreFromSet(good.id)
  assert.equal(restored.ok, false)
  assert.equal(restored.reason, 'tombstone-unreadable', '读不出来 = 判不了 = 不许恢复')
})

// ───────────────────────────────────────────────────────── §5 默认加密 + 明文向后兼容

test('§5 新写入默认加密：归档与清单都是密文容器；明文历史备份仍能列、能恢复', async () => {
  const encrypted = setup()
  const created = await encrypted.adapter.createBackupSet({ documents, attachments })
  assert.equal(created.ok, true)
  assert.equal(created.encrypted, true, '注入了密钥 ⇒ 新写入默认加密')
  assert.equal(created.manifest.encrypted, true)
  assert.deepEqual(created.manifest.crypto, {
    algo: BACKUP_CIPHER_ALGO,
    keyVersion: 1,
    kdf: { kdf: 'pbkdf2-sha256', iterations: TEST_ITERATIONS, version: 1 },
  }, 'KDF 参数版本必须写进清单头')

  for (const target of [created.paths.main, created.paths.attachments, created.paths.manifest]) {
    const bytes = await encrypted.fake.readBytes(target)
    assert.equal(isBackupCipherContainer(bytes), true, `${target} 应是 JBK1 密文容器`)
  }
  // 正文没有以明文落在盘上（这是本单的核心诉求）。
  const rawArchive = await encrypted.fake.readBytes(created.paths.main)
  assert.equal(Buffer.from(rawArchive).includes(Buffer.from('中文')), false, '归档里不许有明文正文')

  const restored = await encrypted.adapter.restoreFromSet(created.id)
  assert.equal(restored.ok, true, '加密备份必须能自己恢复')
  assert.deepEqual(restored.documents, documents, '正文逐字节还原')
  assert.deepEqual(
    restored.attachments.map((item) => ({ id: item.id, mime: item.mime, bytes: [...item.bytes] })),
    attachments.map((item) => ({ id: item.id, mime: item.mime, bytes: [...item.bytes] })),
    '原件字节与 MIME 一起回来',
  )
  const listed = await encrypted.adapter.listBackupSets({ verifyBytes: true })
  assert.equal(listed.sets[0].encrypted, true)
  assert.equal(listed.sets[0].complete, true)

  // ── 向后兼容：明文历史备份（本单之前的产物形态）照样能读 ──
  const legacy = setup({ plaintext: true })
  const old = await legacy.adapter.createBackupSet({ documents, attachments })
  assert.equal(old.ok, true)
  assert.equal(old.encrypted, false, '未注入密钥 ⇒ 明文过渡态，结果里如实标注')
  const oldManifestText = new TextDecoder().decode(await legacy.fake.readBytes(old.paths.manifest))
  const oldManifest = JSON.parse(oldManifestText)
  assert.equal(oldManifest.encrypted, false, '明文档清单里 encrypted 必须是 false（区分两种形态的判据）')
  assert.equal(oldManifest.crypto, null)
  assert.equal(oldManifest.schemaVersion, 1, '清单版本不因新增字段而 bump（旧代码读不崩）')
  assert.equal(isBackupCipherContainer(await legacy.fake.readBytes(old.paths.main)), false, '明文归档仍是 ZIP')

  const oldRestored = await legacy.adapter.restoreFromSet(old.id)
  assert.equal(oldRestored.ok, true, '明文历史备份必须仍可恢复（向后兼容分支）')
  assert.deepEqual(oldRestored.documents, documents)
  const oldListed = await legacy.adapter.listBackupSets({ verifyBytes: true })
  assert.equal(oldListed.sets[0].encrypted, false, '列表要标出「未加密」，不静默混同')

  // 旧清单（没有 encrypted / crypto / deletedSessions 三个新字段）也必须能解析。
  const parsed = parseManifest(
    JSON.stringify({
      schemaVersion: 1,
      id: 'b-legacy',
      createdAt: 1,
      mainArchive: { path: 'backups/b-legacy.zip', bytes: 3, sha256: 'aa' },
      attachmentsArchive: null,
      counts: { documents: 1, attachments: 0 },
      documents: [{ id: 's-1', entry: 'documents/0001.txt', bytes: 3, sha256: 'bb' }],
      attachments: [],
    }),
  )
  assert.equal(parsed.ok, true, '缺新字段的旧清单必须仍被接受')
  assert.equal(parsed.manifest.encrypted, false, 'encrypted 缺省按 false（= 明文历史格式）')
  assert.equal(parsed.manifest.crypto, null)
  assert.deepEqual(parsed.manifest.deletedSessions, [])
})

// ───────────────────────────────────────────────────────── §6 exports 不悬空

test('§6 package.json 的 ./backup/* 子路径都指向真实文件', async () => {
  const manifestText = await readFile(path.join(ROOT, 'packages/infrastructure/package.json'), 'utf8')
  const exportsMap = JSON.parse(manifestText).exports
  for (const subpath of ['./backup/private-dir', './backup/crypto']) {
    const target = exportsMap[subpath]
    assert.equal(typeof target, 'string', `exports 缺少 ${subpath}`)
    const absolute = path.join(ROOT, 'packages/infrastructure', target)
    const source = await readFile(absolute, 'utf8')
    assert.ok(source.length > 0, `${subpath} → ${target} 必须是真的实现文件`)
  }
  assert.equal(exportsMap['./backup/private-dir'], './src/backup/private-dir-adapter.ts')
  assert.equal(exportsMap['./backup/crypto'], './src/backup/crypto.ts')

  // 过渡期门面必须只是转发，不许把实现再抄一份回到根 src（Phase 5 收口时直接删）。
  const facade = await readFile(path.join(ROOT, 'src/infrastructure/backup/privateDirBackupAdapter.ts'), 'utf8')
  const codeLines = facade
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('*') && !line.startsWith('/**') && !line.startsWith('//'))
  assert.equal(codeLines.length, 1, `门面应当只有一行 export，实际：${JSON.stringify(codeLines)}`)
  assert.match(codeLines[0], /^export \* from '\.\.\/\.\.\/\.\.\/packages\/infrastructure\/src\/backup\/private-dir-adapter\.js'$/)
})
