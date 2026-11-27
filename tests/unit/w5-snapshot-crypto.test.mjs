// [layer: unit | 依赖: 无（纯 Node 密码学：node:crypto 端口 + WebCrypto 端口 + fake SecureStore） | 耗时: <15s]
// W5-4 / B13：本地快照存储的认证加密与密钥轮换。
// 证据等级 **L0**：本机没有真机、没有 Android Keystore / iOS Keychain 后端（package.json 无相关插件），
// 全部密码学跑在 Node（`node:crypto` 端口与 `globalThis.crypto.subtle` 各一套，互相对账），
// 密钥来源是内存 fake 的 SecureStorePort。**这不等于真机通过。**
//
// 四项负控（任务点名的）：错误密钥必拒 / 篡改密文必拒 / 篡改 AAD 必拒 / 轮换后可读；
// 另把"旧文件副本 + 旧密钥仍能解"这个取舍钉成断言（不只是写在文档里）。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w5-snapshot-crypto.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

// 动态 import：`snapshotCrypto.ts` 里有跨模块的**值**导入（`../history/encryptedArchive.js` 的迭代次数常量），
// 需要先装 `.js → .ts` 解析钩子（静态 import 会被提升到钩子之前，所以必须用 await import）。
const seal = await import('../../src/services/chat/protection/snapshotCrypto.ts')
const web = await import('../../src/services/chat/history/encryptedArchiveWebCrypto.ts')
const { createFakeSecureStore } = await import('../../src/services/platform/secureStoreFake.ts')
const { canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')
const { verifySnapshot } = await import('../../src/services/chat/protection/verifySnapshot.ts')

/** 用 P3-g 的迭代下限跑，测试才是秒级；下限本身由 P3-g 的用例守。 */
const ITER = 100_000
const MANIFEST_SUBJECT = seal.SNAPSHOT_MANIFEST_SUBJECT
const OBJ_A = 'session:s1'
const OBJ_B = 'file:f1'
const nodeCrypto = createNodePort()
const webCrypto = web.createWebCryptoPort()
const same = (a, b, message) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), message)
const sha256Hex = async (data) => createHash('sha256').update(data).digest('hex')

/** 建 store：materials 是 {版本 → 密钥材料}，current 是"当前使用的版本"。 */
const storeWith = async ({ current = null, materials = {} } = {}) => {
  const store = createFakeSecureStore()
  for (const [version, material] of Object.entries(materials)) {
    await store.set(`snapshot.keyMaterial.${version}`, material)
  }
  if (current !== null) {
    await store.set('snapshot.keyVersion', current)
  }
  return store
}

const depsOf = async (options, crypto = nodeCrypto) => ({ store: await storeWith(options), crypto })

/** 返回 'OK' 或错误类别；类别之外的抛错直接判失败（保证"拒绝"是受控拒绝）。 */
const kindOf = async (run) => {
  try {
    await run()
    return 'OK'
  } catch (error) {
    assert.ok(error instanceof seal.SnapshotCryptoError, String(error && error.stack))
    return error.kind
  }
}

const flip = (bytes, at) => {
  const copy = Uint8Array.from(bytes)
  copy[at] ^= 0x01
  return copy
}

const manifestBytes = canonicalBytes({
  formatVersion: 1,
  schemaVersion: 12,
  backupId: 'backup-1',
  generation: 1,
  scopeId: 'device',
  encryption: { algorithm: 'none', keyVersion: null },
})
const objectA = canonicalBytes({ id: 's1', title: 'alpha', messages: [{ id: 1, text: 'hi' }] })
const objectB = new Uint8Array([0, 1, 2, 250, 251, 255])

/** 一个能通过 verifySnapshot 的最小 manifest（对象只有 session:s1）。 */
const verifiableManifest = async (objectId, objectB2) => {
  const draft = {
    formatVersion: 1,
    schemaVersion: 12,
    backupId: 'backup-1',
    parentBackupId: null,
    generation: 1,
    scopeId: 'device',
    sourceAppVersion: '1.0.0',
    createdAt: 1_730_000_000_000,
    snapshotRevision: 3,
    lastDurableSequence: null,
    recordCounts: { sessions: 1, messages: 0, files: 0, assets: 0 },
    objects: [
      {
        id: objectId,
        kind: 'session',
        byteLength: objectB2.length,
        sha256: await sha256Hex(objectB2),
        dependsOn: [],
      },
    ],
    encryption: { algorithm: 'none', keyVersion: null },
    verification: { state: 'verified' },
    manifestSha256: '',
  }
  draft.manifestSha256 = await sha256Hex(canonicalBytes({ ...draft, manifestSha256: '' }))
  return draft
}

const KEY1 = { current: 'k1', materials: { k1: 'snapshot-secret-one' } }
/** 两代材料都在：当前仍是 k1，用来演"轮换到 k2"。 */
const KEY1_AND_2 = { current: 'k1', materials: { k1: 'snapshot-secret-one', k2: 'snapshot-secret-two' } }

// ── 可选能力：没有密钥时保持既有 sha256-only 行为 ─────────────────────────────

test('未配置密钥版本：seal/open 原样直通，既有 sha256-only 对账一行不用改', async () => {
  const deps = await depsOf({}) // 没有 snapshot.keyVersion
  assert.equal(await deps.store.get('snapshot.keyVersion'), null)

  const sealed = await seal.sealSnapshotBlob(manifestBytes, MANIFEST_SUBJECT, { generation: 1 }, deps)
  assert.equal(seal.isSealedSnapshot(sealed), false, '无密钥时不得产生信封')
  same(sealed, manifestBytes, '直通必须逐字节等于明文')

  const opened = await seal.openSnapshotBlob(sealed, MANIFEST_SUBJECT, {}, deps)
  same(opened, manifestBytes, '明文输入的 open 也是直通')

  const rewrapped = await seal.rewrapSnapshotBlob(sealed, { toKeyVersion: 'k9' }, deps)
  same(rewrapped, manifestBytes, '明文没有需要轮换的东西')

  // 既有对账路径（sha256-only）在不装信封的数据上照旧成立
  const manifest = await verifiableManifest(OBJ_A, objectA)
  const result = await verifySnapshot(manifest, { readObject: async () => objectA }, { hash: sha256Hex })
  assert.equal(result.ok, true, JSON.stringify(result.failures))
})

// ── 正向往返 ────────────────────────────────────────────────────────────────

test('有密钥时 manifest 与对象都成为信封；Node 端口与 WebCrypto 端口互解，明文逐字节一致', async () => {
  const deps = await depsOf(KEY1)
  const sealedManifest = await seal.sealSnapshotBlob(manifestBytes, MANIFEST_SUBJECT, { generation: 1, iterations: ITER }, deps)
  const sealedA = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, deps)
  const sealedB = await seal.sealSnapshotBlob(objectB, OBJ_B, { generation: 1, iterations: ITER }, deps)

  for (const [blob, subject, plain] of [
    [sealedManifest, MANIFEST_SUBJECT, manifestBytes],
    [sealedA, OBJ_A, objectA],
    [sealedB, OBJ_B, objectB],
  ]) {
    assert.equal(seal.isSealedSnapshot(blob), true, `${subject} 应当是信封`)
    assert.equal(Buffer.from(blob).indexOf(Buffer.from(plain)), -1, `${subject} 不得残留明文`)
    same(await seal.openSnapshotBlob(blob, subject, {}, deps), plain, `${subject} node 端口往返`)
    const webDeps = { store: deps.store, crypto: webCrypto }
    same(await seal.openSnapshotBlob(blob, subject, {}, webDeps), plain, `${subject} WebCrypto 端口往返`)
  }

  // 反方向：WebCrypto 端口封、Node 端口解
  const viaWeb = await seal.sealSnapshotBlob(objectB, OBJ_B, { generation: 2, iterations: ITER }, { store: deps.store, crypto: webCrypto })
  same(await seal.openSnapshotBlob(viaWeb, OBJ_B, { expectedGeneration: 2 }, deps), objectB, 'WebCrypto 封 / Node 解')

  const header = seal.describeSealedSnapshot(sealedA)
  assert.equal(header.headerVersion, 1)
  assert.equal(header.cipher, 'aes-256-gcm')
  assert.equal(header.kdf, 'pbkdf2-sha256')
  assert.equal(header.keyVersion, 'k1')
  assert.equal(header.subject, OBJ_A)
  assert.equal(header.generation, 1)
  assert.equal(header.plainLength, objectA.length)
  assert.equal(header.iterations, ITER)
  assert.equal(header.headerLength, 117 + 'k1'.length + OBJ_A.length)
})

test('解封后的 manifest 与对象仍然能过 verifySnapshot（认证层不改对账口径）', async () => {
  const deps = await depsOf(KEY1)
  const manifest = await verifiableManifest(OBJ_A, objectA)
  const sealedManifest = await seal.sealSnapshotBlob(canonicalBytes(manifest), MANIFEST_SUBJECT, { generation: 1, iterations: ITER }, deps)
  const sealedObject = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, deps)
  const openedManifest = JSON.parse(new TextDecoder().decode(await seal.openSnapshotBlob(sealedManifest, MANIFEST_SUBJECT, { expectedGeneration: 1 }, deps)))
  const openedObject = await seal.openSnapshotBlob(sealedObject, OBJ_A, {}, deps)
  assert.deepEqual(openedManifest, manifest)
  const result = await verifySnapshot(openedManifest, { readObject: async () => openedObject }, { hash: sha256Hex })
  assert.equal(result.ok, true, JSON.stringify(result.failures))
})

// ── 负控 1：错误密钥必拒 ────────────────────────────────────────────────────

test('负控①：错误密钥必拒（同版本换了材料 / 缺材料 / 缺版本），不返回任何明文', async () => {
  const sealed = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, await depsOf(KEY1))

  const wrongMaterial = await depsOf({ current: 'k1', materials: { k1: 'snapshot-secret-OTHER' } })
  assert.equal(await kindOf(() => seal.openSnapshotBlob(sealed, OBJ_A, {}, wrongMaterial)), 'wrong-key-or-corrupt')
  assert.equal(
    await kindOf(() => seal.rewrapSnapshotBlob(sealed, { toKeyVersion: 'k1' }, wrongMaterial)),
    'wrong-key-or-corrupt',
    '旧密钥不对时轮换也必须拒绝'
  )

  const noMaterial = await depsOf({ current: 'k1', materials: {} })
  assert.equal(await kindOf(() => seal.openSnapshotBlob(sealed, OBJ_A, {}, noMaterial)), 'no-key')

  // 装信封时缺材料：拒绝而不是悄悄写明文
  assert.equal(await kindOf(() => seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, noMaterial)), 'no-key')
})

// ── 负控 2：篡改密文必拒 ────────────────────────────────────────────────────

test('负控②：篡改密文/标签/截断必拒', async () => {
  const deps = await depsOf(KEY1)
  const sealed = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, deps)
  const headerLength = seal.describeSealedSnapshot(sealed).headerLength
  const last = sealed.length - 1

  for (const at of [headerLength, headerLength + 1, Math.floor((headerLength + last) / 2), last - 16, last]) {
    assert.equal(await kindOf(() => seal.openSnapshotBlob(flip(sealed, at), OBJ_A, {}, deps)), 'wrong-key-or-corrupt', `@${at}`)
  }
  // 位翻转 0xFF 同样拒绝（不只 0x01）
  for (const at of [headerLength, last]) {
    const bad = Uint8Array.from(sealed)
    bad[at] ^= 0xff
    assert.equal(await kindOf(() => seal.openSnapshotBlob(bad, OBJ_A, {}, deps)), 'wrong-key-or-corrupt', `0xff @${at}`)
  }
  // 截断：一个字节都不能少（`requireSealed` = 这一代必须是密封的）
  for (const length of [0, 1, 8, headerLength - 1, headerLength, sealed.length - 1]) {
    const bad = sealed.subarray(0, length)
    assert.notEqual(await kindOf(() => seal.openSnapshotBlob(bad, OBJ_A, { requireSealed: true }, deps)), 'OK', `len=${length}`)
  }
  // 不足魔数长度时默认是"直通"（新旧数据共存）—— 这些字节按明文返回，由 sha256 对账层发现长度/哈希不符
  same(await seal.openSnapshotBlob(sealed.subarray(0, 3), OBJ_A, {}, deps), sealed.subarray(0, 3), '亚魔数截断默认直通')
  // 追加多余字节也不算合法（长度必须精确）
  const longer = new Uint8Array(sealed.length + 1)
  longer.set(sealed)
  assert.equal(await kindOf(() => seal.openSnapshotBlob(longer, OBJ_A, {}, deps)), 'wrong-key-or-corrupt')
})

test('负控②补充：头部逐字节篡改全部拒绝（魔数/版本/头长/算法/KDF/版本号/代数/长度/盐/nonce/包裹）', async () => {
  const deps = await depsOf(KEY1)
  const sealed = await seal.sealSnapshotBlob(manifestBytes, MANIFEST_SUBJECT, { generation: 7, iterations: ITER }, deps)
  const headerLength = seal.describeSealedSnapshot(sealed).headerLength
  let rejected = 0
  for (let at = 0; at < headerLength; at += 1) {
    assert.notEqual(
      await kindOf(() => seal.openSnapshotBlob(flip(sealed, at), MANIFEST_SUBJECT, { requireSealed: true }, deps)),
      'OK',
      `header@${at}`
    )
    rejected += 1
  }
  assert.equal(rejected, headerLength, '头部每个字节都覆盖到了')
  // 原字节未被就地修改
  assert.equal(seal.describeSealedSnapshot(sealed).generation, 7)
})

// ── 负控 3：篡改 AAD 必拒（对象 id + 代数绑定） ──────────────────────────────

test('负控③：AAD 绑定对象 id —— 把 A 的密文放到 B 的位置必拒', async () => {
  const deps = await depsOf(KEY1)
  const sealedA = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, deps)
  const sealedB = await seal.sealSnapshotBlob(objectB, OBJ_B, { generation: 1, iterations: ITER }, deps)

  assert.equal(await kindOf(() => seal.openSnapshotBlob(sealedA, OBJ_B, {}, deps)), 'wrong-key-or-corrupt', 'A 放到 B 的位置')
  assert.equal(await kindOf(() => seal.openSnapshotBlob(sealedB, OBJ_A, {}, deps)), 'wrong-key-or-corrupt', 'B 放到 A 的位置')
  assert.equal(await kindOf(() => seal.openSnapshotBlob(sealedA, MANIFEST_SUBJECT, {}, deps)), 'wrong-key-or-corrupt', '对象放到 manifest 的位置')
  // 头部里的 subject 字段被改：与调用方给的位置不一致，同样拒绝
  const subjectAt = 37 + 'k1'.length
  assert.equal(await kindOf(() => seal.openSnapshotBlob(flip(sealedA, subjectAt), 'session:s2', {}, deps)), 'wrong-key-or-corrupt')

  same(await seal.openSnapshotBlob(sealedA, OBJ_A, {}, deps), objectA, '原位置当然还能解')
})

test('负控③补充：AAD 绑定代数 —— 上一代的 blob 不得在这一代被当成合法的', async () => {
  const deps = await depsOf(KEY1)
  const gen1 = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, deps)
  assert.equal(await kindOf(() => seal.openSnapshotBlob(gen1, OBJ_A, { expectedGeneration: 2 }, deps)), 'wrong-key-or-corrupt')
  same(await seal.openSnapshotBlob(gen1, OBJ_A, { expectedGeneration: 1 }, deps), objectA)

  // 同一份明文、不同代 → 密文不同（代数进了 AAD，也就进了认证）
  const gen2 = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 2, iterations: ITER }, deps)
  assert.notEqual(Buffer.from(gen2).toString('hex'), Buffer.from(gen1).toString('hex'))
  assert.equal(seal.describeSealedSnapshot(gen2).generation, 2)
})

// ── 负控 4：轮换后可读 + 取舍 ────────────────────────────────────────────────

test('负控④：轮换后可读；密文段逐字节不变、只重包了内容密钥；旧版本对新文件失效', async () => {
  const deps = await depsOf(KEY1_AND_2) // k1 与 k2 都有材料，当前仍是 k1
  const before = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 3, iterations: ITER }, deps)
  const after = await seal.rewrapSnapshotBlob(before, { toKeyVersion: 'k2' }, deps)

  same(await seal.openSnapshotBlob(after, OBJ_A, {}, deps), objectA, '轮换后新密钥可读')
  same(await seal.openSnapshotBlob(after, OBJ_A, { expectedGeneration: 3 }, { store: deps.store, crypto: webCrypto }), objectA, 'WebCrypto 端口同样可读')

  // 密文段（头部之后）逐字节不变；内容摘要相同 → 没有重新加密
  const headerBefore = seal.describeSealedSnapshot(before).headerLength
  const headerAfter = seal.describeSealedSnapshot(after).headerLength
  same(after.subarray(headerAfter), before.subarray(headerBefore), '密文段必须不变')
  same(await seal.snapshotContentDigest(after, nodeCrypto), await seal.snapshotContentDigest(before, nodeCrypto), '内容摘要不变')

  // 内容相关的头部字段不变：魔数/版本、算法/内容 nonce/代数/明文长度
  same(after.subarray(0, 10), before.subarray(0, 10))
  same(after.subarray(12, 33), before.subarray(12, 33))
  assert.equal(seal.describeSealedSnapshot(after).subject, OBJ_A)
  assert.equal(seal.describeSealedSnapshot(after).generation, 3)
  assert.equal(seal.describeSealedSnapshot(after).keyVersion, 'k2')
  assert.equal(seal.describeSealedSnapshot(after).iterations, ITER, '缺省沿用头部迭代次数，不静默降级')

  // 旧版本对新文件失效：只剩 k1 时无 k2 材料（no-key）；把 k2 指向旧材料时认证失败
  const k1Only = await depsOf({ current: 'k1', materials: { k1: 'snapshot-secret-one' } })
  assert.equal(await kindOf(() => seal.openSnapshotBlob(after, OBJ_A, {}, k1Only)), 'no-key')
  const k2Stale = await depsOf({ current: 'k2', materials: { k2: 'snapshot-secret-one', k1: 'snapshot-secret-one' } })
  assert.equal(await kindOf(() => seal.openSnapshotBlob(after, OBJ_A, {}, k2Stale)), 'wrong-key-or-corrupt')
})

test('已知取舍钉成断言：轮换前留下的旧副本 + 旧密钥仍能解；吊销必须解密再重新加密', async () => {
  const deps = await depsOf(KEY1_AND_2)
  const oldCopy = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 4, iterations: ITER }, deps)
  const rotated = await seal.rewrapSnapshotBlob(oldCopy, { toKeyVersion: 'k2' }, deps)

  // 取舍 A：旧副本本身没变，旧密钥（k1）仍然解得出 —— 这正是 README 写的"要吊销得解密再加密"
  same(await seal.openSnapshotBlob(oldCopy, OBJ_A, {}, deps), objectA, '旧副本 + 旧密钥仍可解（已知取舍）')
  // 取舍 B：内容密钥（CEK）没变，所以密文段完全相同 —— 攻击者手里的旧副本就是这份内容的另一把钥匙
  same(await seal.snapshotContentDigest(oldCopy, nodeCrypto), await seal.snapshotContentDigest(rotated, nodeCrypto))

  // 真正的吊销：解密后用新版本重新封装（新 CEK），旧副本与旧密钥对新副本都无效
  const resealed = await seal.sealSnapshotBlob(await seal.openSnapshotBlob(rotated, OBJ_A, {}, deps), OBJ_A, { generation: 4, iterations: ITER, keyVersion: 'k2' }, deps)
  same(await seal.openSnapshotBlob(resealed, OBJ_A, {}, deps), objectA)
  assert.notEqual(
    Buffer.from(await seal.snapshotContentDigest(resealed, nodeCrypto)).toString('hex'),
    Buffer.from(await seal.snapshotContentDigest(oldCopy, nodeCrypto)).toString('hex'),
    '重新加密换了 CEK，密文段必须不同'
  )
  const k1Only = await depsOf({ current: 'k1', materials: { k1: 'snapshot-secret-one' } })
  assert.equal(await kindOf(() => seal.openSnapshotBlob(resealed, OBJ_A, {}, k1Only)), 'no-key', '旧密钥连材料都拿不到')
})

// ── 结构与参数校验（与 P3-g 同一套纪律：结构先于 KDF） ──────────────────────

test('结构校验：未知头部版本 unsupported-version、迭代低于下限 weak-params、魔数错 wrong-key-or-corrupt', async () => {
  const deps = await depsOf(KEY1)
  const sealed = await seal.sealSnapshotBlob(objectA, OBJ_A, { generation: 1, iterations: ITER }, deps)

  const badVersion = Uint8Array.from(sealed)
  badVersion[9] = 2
  assert.equal(await kindOf(() => seal.openSnapshotBlob(badVersion, OBJ_A, {}, deps)), 'unsupported-version')

  const badCipher = Uint8Array.from(sealed)
  badCipher[12] = 9
  assert.equal(await kindOf(() => seal.openSnapshotBlob(badCipher, OBJ_A, {}, deps)), 'unsupported-version')

  const weak = Uint8Array.from(sealed)
  const paramsAt = 37 + 'k1'.length + OBJ_A.length
  new DataView(weak.buffer, weak.byteOffset).setUint32(paramsAt, ITER - 1)
  assert.equal(await kindOf(() => seal.openSnapshotBlob(weak, OBJ_A, {}, deps)), 'weak-params', '降级迭代即使认证得上也拒绝')

  const badMagic = flip(sealed, 0)
  assert.equal(await kindOf(() => seal.openSnapshotBlob(badMagic, OBJ_A, { requireSealed: true }, deps)), 'wrong-key-or-corrupt')
  // 默认直通：魔数坏掉就被当成明文，由 sha256 对账层兜底 —— 所以"这一代开了加密"的读取必须带 requireSealed
  same(await seal.openSnapshotBlob(badMagic, OBJ_A, {}, deps), badMagic, '默认直通语义')
  assert.equal(seal.isSealedSnapshot(sealed), true)
  assert.equal(seal.isSealedSnapshot('not bytes'), false)
  assert.equal(seal.describeSealedSnapshot(new Uint8Array(4)), null)
})

test('参数校验：非法代数/空 subject/非法密钥版本/低于下限迭代/未知版本材料', async () => {
  const deps = await depsOf(KEY1)
  const sealIt = (subject = OBJ_A, context = { generation: 1, iterations: ITER }) => seal.sealSnapshotBlob(objectA, subject, context, deps)

  assert.equal(await kindOf(() => sealIt(OBJ_A, { generation: -1, iterations: ITER })), 'invalid-input')
  assert.equal(await kindOf(() => sealIt(OBJ_A, { generation: 1.5, iterations: ITER })), 'invalid-input')
  assert.equal(await kindOf(() => sealIt('')), 'invalid-input')
  assert.equal(await kindOf(() => sealIt('session:\u0000bad')), 'invalid-input')
  assert.equal(await kindOf(() => sealIt(OBJ_A, { generation: 1, iterations: ITER - 1 })), 'weak-params')
  assert.equal(await kindOf(() => sealIt(OBJ_A, { generation: 1, iterations: 10_000_001 })), 'invalid-input')
  assert.equal(await kindOf(() => sealIt(OBJ_A, { generation: 1, iterations: ITER, keyVersion: 'bad version!' })), 'invalid-input')
  assert.equal(await kindOf(() => sealIt(OBJ_A, { generation: 1, iterations: ITER, keyVersion: 'k9' })), 'no-key')
  assert.equal(await kindOf(() => seal.sealSnapshotBlob('nope', OBJ_A, { generation: 1 }, deps)), 'invalid-input')

  const sealed = await sealIt()
  assert.equal(await kindOf(() => seal.rewrapSnapshotBlob(sealed, { toKeyVersion: '' }, deps)), 'invalid-input')
  assert.equal(await kindOf(() => seal.rewrapSnapshotBlob(sealed, { toKeyVersion: 'k9' }, deps)), 'no-key')
  assert.equal(await kindOf(() => seal.rewrapSnapshotBlob(sealed, { toKeyVersion: 'k1', fromKeyVersion: 'k2' }, deps)), 'no-key')
})

test('轮换链 A→B→C：只有最后版本可解，密文段始终不变，可顺带调整迭代次数', async () => {
  const deps = await depsOf({ current: 'a', materials: { a: 'secret-a', b: 'secret-b', c: 'secret-c' } })
  const sealed = await seal.sealSnapshotBlob(objectB, OBJ_B, { generation: 5, iterations: ITER }, deps)
  const b = await seal.rewrapSnapshotBlob(sealed, { toKeyVersion: 'b' }, deps)
  const c = await seal.rewrapSnapshotBlob(b, { toKeyVersion: 'c', iterations: ITER + 5000 }, deps)

  assert.equal(seal.describeSealedSnapshot(c).keyVersion, 'c')
  assert.equal(seal.describeSealedSnapshot(c).iterations, ITER + 5000)
  same(c.subarray(seal.describeSealedSnapshot(c).headerLength), sealed.subarray(seal.describeSealedSnapshot(sealed).headerLength))
  same(await seal.openSnapshotBlob(c, OBJ_B, {}, deps), objectB)
  // b 换到 c 之后，b 版本对新文件不再有效
  const bOnly = await depsOf({ current: 'b', materials: { b: 'secret-b' } })
  assert.equal(await kindOf(() => seal.openSnapshotBlob(c, OBJ_B, {}, bOnly)), 'no-key')
  // 中间那一版自己仍然自洽
  assert.equal(seal.describeSealedSnapshot(b).keyVersion, 'b')
  same(await seal.openSnapshotBlob(b, OBJ_B, {}, deps), objectB)
})

test('复用 P3-g 的口径：迭代次数常量是同一组，缺省值一致（没有第二套 KDF）', async () => {
  const history = await import('../../src/services/chat/history/encryptedArchive.ts')
  assert.equal(history.MIN_PBKDF2_ITERATIONS, 100_000)
  assert.equal(history.DEFAULT_PBKDF2_ITERATIONS, 600_000)
  assert.equal(history.MAX_PBKDF2_ITERATIONS, 10_000_000)
  // 密钥存储位置是本层约定的两个逻辑 key；值不进代码、不进日志
  assert.equal(seal.SNAPSHOT_KEY_VERSION_STORE_KEY, 'snapshot.keyVersion')
  assert.equal(seal.SNAPSHOT_KEY_MATERIAL_PREFIX, 'snapshot.keyMaterial.')
  assert.equal(MANIFEST_SUBJECT, 'manifest')
})
