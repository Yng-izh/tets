/**
 * 备份的**认证加密端口**（Phase 4 / FILE-ENGINE-LAYER §4.3、§4.5；DS05、DS07）。
 *
 * 为什么要单独一个端口文件，而不是把加解密塞进适配器：
 *   · §4.3 原文要求「manifest 本身必须被**认证加密或签名/认证**；不能仅信任无认证的哈希清单」。
 *     sha256 只证明「和写的时候一样」—— 攻击者改完对象重算 sha256、再改清单重算 `mainArchive.sha256`，
 *     纯摘要校验一点都发现不了。摘要不是认证，认证必须靠带密钥的 MAC/AEAD。
 *   · §4.5 要求「使用受审查的认证加密方案、随机唯一 nonce、独立密钥；**禁用自制密码算法**」，
 *     并要求可移植归档「记录算法与参数版本」。
 *   所以这里只做一件事：把 **AES-256-GCM + PBKDF2-HMAC-SHA256** 的参数版本固定下来，让私有目录备份
 *   （`private-dir-adapter.ts`）和将来的 IDB 备份后端共用同一套口径，**不新造密码学**。
 *
 * 三条纪律（写错了就是安全缺陷，不是风格问题）：
 *
 *   1. **密钥注入，不推导。** 密钥材料经 {@link BackupKeyRef} 由装配层给出。本文件不读设备安全存储、
 *      不 import 任何平台库、**不得**把「设备绑定密钥」硬推成可移植归档的唯一解密方式
 *      （§4.5 明确禁止：设备丢了就等于备份永久打不开，且换机无法恢复）。
 *   2. **nonce 只来自 CSPRNG。** `crypto.getRandomValues(12 字节)`，一个 nonce 只配一把密钥用一次。
 *      禁止 `Math.random`（与 MONO-CORE-PURE 同类纪律：随机数来源必须密码学安全且不可预测，
 *      否则 GCM 的 nonce 复用会直接摧毁认证性 —— 两次加密的 keystream 相同，明文可被异或还原）。
 *   3. **不可用时 fail-closed。** Chrome 83 有 `crypto.subtle`，WebView 79 没有。
 *      缺 `subtle` 就抛 {@link BackupCryptoError} `unavailable`，**绝不静默降级成明文** ——
 *      降级成明文等于把用户的会话正文裸存进私有目录，比不加密更糟：用户以为它是加密的。
 *
 * KDF 参数版本登记（§4.5「记录算法与参数版本」）：
 *
 *   {@link BACKUP_KDF_VERSIONS} 是唯一登记表。新版本只能**新增条目**，旧条目永不修改 ——
 *   改了旧条目 = 历史备份的迭代次数变了 = 老备份当场解不开。
 *   manifest 头里记录 `{ kdf: 'pbkdf2-sha256', iterations, version }`；解密时先用 `version` 查表
 *   拿到该版本的口径与上下限，再按记录里的 `iterations` 派生。因此「调参」只改表里的默认值，
 *   历史备份仍然按它自己记下的迭代次数解开（这也是「旧密钥轮换 / 旧算法读取」的落地方式）。
 *
 * 本文件不碰 IO、不读时钟、不 import 任何平台库：宿主能力（WebCrypto）在**调用时**从
 * `globalThis.crypto` 取，取不到就 fail-closed。
 */

// ───────────────────────────────────────────────────────── 错误

/** 加密失败的四类。调用方据 kind 决定文案与是否重试；**都不许折成「明文继续」**。 */
export type BackupCryptoErrorKind =
  /** 宿主没有 WebCrypto subtle（WebView 79 / 旧 Android WebView）→ 能力缺失，不降级 */
  | 'unavailable'
  /** 入参不合法（空密钥 / 盐太短 / 迭代次数越界 / 容器截断） */
  | 'invalid-input'
  /** 认证失败：错密钥、密钥版本不符、密文被篡改、AAD 不符（统一一类，不当密钥预言机） */
  | 'auth-failed'
  /** 容器 / KDF / 算法的版本不认（不猜参数，fail-closed） */
  | 'unsupported-version'

export class BackupCryptoError extends Error {
  readonly kind: BackupCryptoErrorKind

  constructor(kind: BackupCryptoErrorKind, detail: string) {
    super(`backup crypto (${kind}): ${detail}`)
    this.name = 'BackupCryptoError'
    this.kind = kind
  }
}

export const isBackupCryptoError = (error: unknown): error is BackupCryptoError =>
  error instanceof BackupCryptoError

// ───────────────────────────────────────────────────────── 算法与参数登记

/** 唯一加密算法（§4.5：受审查的认证加密方案，不自制）。 */
export const BACKUP_CIPHER_ALGO = 'aes-256-gcm'
/** 唯一 KDF（§4.5：经审查的 KDF）。 */
export const BACKUP_KDF = 'pbkdf2-sha256'
/** GCM nonce 长度：12 字节是 GCM 的原生长度（96 bit），**不可复用**。 */
export const BACKUP_NONCE_BYTES = 12
/** GCM tag 长度：128 bit 全长度，不截断（截断 tag 会削弱认证性）。 */
const GCM_TAG_BITS = 128

export type BackupKdfParams = {
  readonly kdf: typeof BACKUP_KDF
  readonly iterations: number
  readonly version: number
}

/** 登记表条目：除了「默认值」，还带该版本允许的迭代次数区间（防止有人手改 manifest 降迭代次数）。 */
export type BackupKdfRegistryEntry = BackupKdfParams & {
  readonly minIterations: number
  readonly maxIterations: number
}

/**
 * KDF 参数版本登记表。**只增不改**：version 是写进 manifest / 容器头的永久标签。
 *
 * 版本 1 取 600,000 次（与 P3-g 加密归档同一口径，不出现第二套 KDF 参数）。
 * 上下限的作用：manifest 是「可能被动过」的输入，若允许任意 iterations，攻击者把 600k 改成 1
 * 就能把「错密钥」的验证成本降到 1 次；下限保证暴力破解成本不被人为调低。
 */
export const BACKUP_KDF_VERSIONS: Readonly<Record<number, BackupKdfRegistryEntry>> = Object.freeze({
  1: Object.freeze({
    kdf: BACKUP_KDF,
    iterations: 600_000,
    version: 1,
    minIterations: 100_000,
    maxIterations: 4_000_000,
  }),
})

export const DEFAULT_BACKUP_KDF_VERSION = 1

/** 按版本取参数口径。未登记的版本直接抛（**不**回退到默认值 —— 那会让新备份用错 KDF 参数）。 */
export const resolveBackupKdfParams = (version: number): BackupKdfRegistryEntry => {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new BackupCryptoError('unsupported-version', `KDF 版本不是安全整数：${String(version)}`)
  }
  const entry = BACKUP_KDF_VERSIONS[version]
  if (entry === undefined) {
    throw new BackupCryptoError('unsupported-version', `未登记的 KDF 版本 ${version}（不猜参数，fail-closed）`)
  }
  return entry
}

// ───────────────────────────────────────────────────────── 端口

/**
 * 一份备份密钥的引用。**全部由装配层注入**：
 *
 *   · `keyVersion` —— 密钥轮换的轴。manifest 与容器头都记它，解密时按它取密钥；
 *   · `passphrase` —— 用户掌握的恢复口令或恢复密钥（NFKC 归一后 UTF-8 编码）；
 *   · `salt`       —— PBKDF2 盐，**同一 keyRef 内保持不变**（否则同一条口令每次都派生出不同 KEK，
 *                    历史备份就解不开了）。换盐 = 换 keyVersion；
 *   · `kdfVersion` —— 登记表版本，缺省 {@link DEFAULT_BACKUP_KDF_VERSION}。
 *
 * 注意这里没有 `deviceKeyId` 之类的字段，是刻意的：§4.5 禁止设备绑定密钥成为唯一解密方式。
 */
export type BackupKeyRef = {
  readonly keyVersion: number
  readonly passphrase: string
  readonly salt: Uint8Array
  readonly kdfVersion?: number
}

/** `encrypt` 的产出。`nonce` 与 `cipherBytes` 分开给，是为了让容器格式由调用方决定。 */
export type BackupEncryptResult = {
  readonly cipherBytes: Uint8Array
  readonly nonce: Uint8Array
  readonly algo: string
  readonly keyVersion: number
  /** 本次所用的 KDF 参数（含版本）—— 原样写进 manifest 头。 */
  readonly kdf: BackupKdfParams
}

/** `decrypt` 的入参：既能来自 {@link parseBackupCipherText}，也能由调用方手工拼。 */
export type BackupDecryptInput = {
  readonly cipherBytes: Uint8Array
  readonly nonce: Uint8Array
  readonly algo: string
  readonly keyVersion: number
  readonly kdf: BackupKdfParams
}

/**
 * 备份认证加密端口。
 *
 * `encrypt` / `decrypt` 对**任何字节**都适用：归档（ZIP 明文进、容器出）与 manifest 走同一对方法，
 * 于是「manifest 认证」不需要第二套 HMAC 实现 —— GCM 的 tag 就是认证标签。
 */
export type BackupCryptoPort = {
  /** 本实例写入时使用的 KDF 参数（写进 manifest 头的那一份）。 */
  readonly kdf: BackupKdfParams
  encrypt(plainBytes: Uint8Array, keyRef: BackupKeyRef): Promise<BackupEncryptResult>
  decrypt(cipher: BackupDecryptInput, keyRef: BackupKeyRef): Promise<Uint8Array>
}

// ───────────────────────────────────────────────────────── 宿主能力（fail-closed）

/** 取宿主 `crypto`（只要求 `getRandomValues` —— 它比 subtle 的支持面广得多）。 */
const requireCryptoHost = (): Crypto => {
  const host = (globalThis as { crypto?: Partial<Crypto> }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    throw new BackupCryptoError('unavailable', '宿主没有 crypto.getRandomValues：无法生成随机 nonce/盐')
  }
  return host as Crypto
}

/**
 * 取宿主 `crypto.subtle`。**取不到就抛 `unavailable`**，绝不返回一个「假装能加密」的空实现。
 *
 * Chrome 83 起有 `crypto.subtle`；Android WebView 79（本仓 `browserslist` 下限之下的旧壳）
 * 只有 `crypto.getRandomValues` 没有 `subtle`。回退策略按 §4.5 的 fail-closed：
 * 备份写入直接失败并给出「本机不支持加密备份」的具体理由，由装配层提示用户，
 * **不允许**退回明文 ZIP（用户以为备份是加密的，实际裸存正文 —— 那是更严重的安全缺陷）。
 */
const requireSubtle = (): SubtleCrypto => {
  const subtle = requireCryptoHost().subtle
  if (
    subtle === undefined ||
    typeof subtle.encrypt !== 'function' ||
    typeof subtle.decrypt !== 'function' ||
    typeof subtle.importKey !== 'function' ||
    typeof subtle.deriveKey !== 'function'
  ) {
    throw new BackupCryptoError(
      'unavailable',
      '宿主没有 WebCrypto subtle（WebView 79 及更旧的壳）：加密备份在此设备上不可用，拒绝降级为明文',
    )
  }
  return subtle
}

/** CSPRNG 随机字节 —— nonce 与盐的**唯一**来源（禁止 Math.random）。 */
const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length)
  requireCryptoHost().getRandomValues(bytes)
  return bytes
}

/**
 * TS 7 起 `Uint8Array` 带 buffer 类型参数：`Uint8Array<ArrayBufferLike>`（含 SharedArrayBuffer）
 * 不能直接当 `BufferSource` 传。运行时是同一个对象，所以这里**只做类型断言、不复制字节**
 * （与仓内同类适配器 `archive/encryptedArchiveWebCrypto.ts` 同一写法；复制一份大归档就是几十 MB）。
 */
const asBufferSource = (bytes: Uint8Array): BufferSource => bytes as unknown as BufferSource

// ───────────────────────────────────────────────────────── 入参校验

const invalid = (detail: string): never => {
  throw new BackupCryptoError('invalid-input', detail)
}

const assertKeyRef = (keyRef: BackupKeyRef): BackupKeyRef => {
  if (keyRef === null || typeof keyRef !== 'object') {
    return invalid('keyRef 必须是对象（密钥只能由装配层注入）')
  }
  if (!Number.isSafeInteger(keyRef.keyVersion) || keyRef.keyVersion < 0) {
    return invalid(`keyRef.keyVersion 必须是非负安全整数：${String(keyRef.keyVersion)}`)
  }
  if (typeof keyRef.passphrase !== 'string' || keyRef.passphrase === '') {
    return invalid('keyRef.passphrase 为空：密钥必须注入，本层不从设备绑定密钥硬推（§4.5）')
  }
  if (!(keyRef.salt instanceof Uint8Array) || keyRef.salt.length < 8) {
    return invalid('keyRef.salt 必须是至少 8 字节的 Uint8Array（PBKDF2 盐不可复用、不可为空）')
  }
  return keyRef
}

const assertIterations = (iterations: number, registered: BackupKdfRegistryEntry): number => {
  if (!Number.isSafeInteger(iterations) || iterations < 1) {
    return invalid(`PBKDF2 迭代次数不是正整数：${String(iterations)}`)
  }
  if (iterations < registered.minIterations || iterations > registered.maxIterations) {
    // 超出登记区间 ⇒ 参数不像本仓写出来的（或被手改过）⇒ 不认，而不是「按范围夹一下」。
    throw new BackupCryptoError(
      'unsupported-version',
      `PBKDF2 迭代次数 ${iterations} 超出 KDF 版本 ${registered.version} 的允许区间 ` +
        `[${registered.minIterations}, ${registered.maxIterations}]`,
    )
  }
  return iterations
}

const assertNonce = (nonce: Uint8Array): Uint8Array => {
  if (!(nonce instanceof Uint8Array) || nonce.length !== BACKUP_NONCE_BYTES) {
    return invalid(`nonce 必须是 ${BACKUP_NONCE_BYTES} 字节的 Uint8Array`)
  }
  return nonce
}

/**
 * AAD：把「算法 + 密钥版本 + KDF 版本」绑进 GCM 的附加认证数据。
 *
 * 作用：把 A 代备份的密文搬到 B 代、或把旧密钥版本的文件挂到新版本名下，都会在认证处失败。
 * AAD 必须能在解密时**原样重建**，所以这里只放双方都有的公开字段，不放 salt / 时间戳。
 */
const aadOf = (kdfVersion: number, keyVersion: number): Uint8Array =>
  new TextEncoder().encode(`${BACKUP_CIPHER_ALGO}|kv=${keyVersion}|kdf=${kdfVersion}`)

// ───────────────────────────────────────────────────────── 端口实现

export type BackupCryptoOptions = {
  /** KDF 登记版本，缺省 {@link DEFAULT_BACKUP_KDF_VERSION}。 */
  readonly kdfVersion?: number
  /**
   * 覆盖该版本的默认迭代次数（仍受登记区间的上下限约束）。
   * 生产装配不要传这个字段 —— 它存在只是为了单测能在几十毫秒内跑完 PBKDF2。
   */
  readonly iterations?: number
}

/**
 * 造一个认证加密端口。
 *
 * 使用方（`private-dir-adapter.ts`）只依赖 {@link BackupCryptoPort} 接口：换算法 = 新增一个端口实现，
 * 不动适配器与 manifest 结构（`algo` / `kdf.version` 已经在头部登记）。
 */
export const createBackupCrypto = (options: BackupCryptoOptions = {}): BackupCryptoPort => {
  const kdfVersion = options.kdfVersion ?? DEFAULT_BACKUP_KDF_VERSION
  const registered = resolveBackupKdfParams(kdfVersion)
  const iterations = assertIterations(options.iterations ?? registered.iterations, registered)
  const kdf: BackupKdfParams = Object.freeze({ kdf: BACKUP_KDF, iterations, version: kdfVersion })

  const deriveAesKey = async (
    subtle: SubtleCrypto,
    keyRef: BackupKeyRef,
    params: BackupKdfParams,
    usage: 'encrypt' | 'decrypt',
  ): Promise<CryptoKey> => {
    // 口令 NFKC 归一后 UTF-8 编码：同一句口令在不同输入法 / 组合字符下必须派生出同一把 KEK。
    const material = new TextEncoder().encode(keyRef.passphrase.normalize('NFKC'))
    const baseKey = await subtle.importKey('raw', asBufferSource(material), 'PBKDF2', false, ['deriveKey'])
    return subtle.deriveKey(
      { name: 'PBKDF2', salt: asBufferSource(keyRef.salt), iterations: params.iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage],
    )
  }

  const encrypt = async (
    plainBytes: Uint8Array,
    keyRef: BackupKeyRef,
  ): Promise<BackupEncryptResult> => {
    if (!(plainBytes instanceof Uint8Array)) {
      return invalid('plainBytes 必须是 Uint8Array')
    }
    const key = assertKeyRef(keyRef)
    const subtle = requireSubtle()
    // 每次加密一个新 nonce：**唯一的随机性来源**，不缓存、不计数器、不可预测。
    const nonce = randomBytes(BACKUP_NONCE_BYTES)
    const aes = await deriveAesKey(subtle, key, kdf, 'encrypt')
    const cipherBytes = new Uint8Array(
      await subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: asBufferSource(nonce),
          additionalData: asBufferSource(aadOf(kdf.version, key.keyVersion)),
          tagLength: GCM_TAG_BITS,
        },
        aes,
        asBufferSource(plainBytes),
      ),
    )
    return { cipherBytes, nonce, algo: BACKUP_CIPHER_ALGO, keyVersion: key.keyVersion, kdf }
  }

  const decrypt = async (cipher: BackupDecryptInput, keyRef: BackupKeyRef): Promise<Uint8Array> => {
    if (cipher === null || typeof cipher !== 'object') {
      return invalid('cipher 必须是对象')
    }
    if (cipher.algo !== BACKUP_CIPHER_ALGO) {
      throw new BackupCryptoError('unsupported-version', `不支持的加密算法 ${String(cipher.algo)}`)
    }
    const key = assertKeyRef(keyRef)
    if (cipher.keyVersion !== key.keyVersion) {
      // 错密钥版本与错口令共用同一类错误与文案：不做密钥预言机。
      throw new BackupCryptoError('auth-failed', '解密失败：密钥版本不符或口令错误')
    }
    if (!(cipher.cipherBytes instanceof Uint8Array) || cipher.cipherBytes.length === 0) {
      return invalid('cipherBytes 必须是非空 Uint8Array')
    }
    const nonce = assertNonce(cipher.nonce)
    // 按**记录在密文头里的版本**选 KDF 参数；未知版本抛 unsupported-version（不猜、不夹）。
    const registered = resolveBackupKdfParams(cipher.kdf?.version ?? Number.NaN)
    const iterations = assertIterations(cipher.kdf.iterations, registered)
    const params: BackupKdfParams = { kdf: BACKUP_KDF, iterations, version: registered.version }

    const subtle = requireSubtle()
    const aes = await deriveAesKey(subtle, key, params, 'decrypt')
    try {
      const plain = await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: asBufferSource(nonce),
          additionalData: asBufferSource(aadOf(params.version, key.keyVersion)),
          tagLength: GCM_TAG_BITS,
        },
        aes,
        asBufferSource(cipher.cipherBytes),
      )
      return new Uint8Array(plain)
    } catch {
      // 篡改 1 个字节 / 错口令 / AAD 不符都会被 GCM tag 挡住，且**不返回任何明文片段**。
      throw new BackupCryptoError('auth-failed', '认证失败：密文被篡改，或密钥错误（已失败关闭）')
    }
  }

  return { kdf, encrypt, decrypt }
}

// ───────────────────────────────────────────────────────── 密文容器（落盘形态）

/**
 * 文件里存的不是「裸密文」，而是一个自描述容器：
 *
 * ```
 * 偏移  长度  内容
 * 0     4     魔数 'JBK1'
 * 4     1     容器版本（1）
 * 5     1     算法码（1 = aes-256-gcm）
 * 6     4     keyVersion（uint32 BE，密钥轮换的轴）
 * 10    2     KDF 版本（uint16 BE）
 * 12    4     迭代次数（uint32 BE —— 与版本成对登记；**必须随密文走**，否则清单本身解不开：
 *             「按版本查表」只能拿到默认值，而写出时可能是该版本区间内的其它值）
 * 16    12    nonce
 * 28    ..    AES-256-GCM 密文（末 16 字节是 tag）
 * ```
 *
 * 为什么 nonce 要进容器：解密方拿到的只有文件字节，nonce 必须随之走；它被 GCM tag 覆盖
 * （tag 依赖 IV 派生的 J0），改 nonce 等于认证失败，所以不需要额外的完整性保护。
 * `algo` / `keyVersion` / `kdf.version` 进 AAD，因此「换算法码」「换版本号」同样过不了认证。
 */
const CONTAINER_MAGIC = [0x4a, 0x42, 0x4b, 0x31] as const // 'JBK1'
export const BACKUP_CIPHER_CONTAINER_VERSION = 1
const ALGO_CODE: Readonly<Record<string, number>> = Object.freeze({ [BACKUP_CIPHER_ALGO]: 1 })
const ALGO_BY_CODE: Readonly<Record<number, string>> = Object.freeze({ 1: BACKUP_CIPHER_ALGO })
const CONTAINER_HEADER_BYTES = 28
/** GCM tag 16 字节：短于这个长度的「密文」必然是被截断的。 */
const GCM_TAG_BYTES = 16

/** 这段字节是不是本仓的密文容器（明文历史备份的 ZIP 以 'PK' 开头，不会误判）。 */
export const isBackupCipherContainer = (bytes: Uint8Array): boolean =>
  bytes instanceof Uint8Array &&
  bytes.length >= CONTAINER_MAGIC.length &&
  CONTAINER_MAGIC.every((code, index) => bytes[index] === code)

/** `encrypt` 的产出 → 落盘字节。 */
export const serializeBackupCipherText = (cipher: BackupEncryptResult): Uint8Array => {
  const algoCode = ALGO_CODE[cipher.algo]
  if (algoCode === undefined) {
    throw new BackupCryptoError('unsupported-version', `未知算法 ${String(cipher.algo)}，无法写容器头`)
  }
  const nonce = assertNonce(cipher.nonce)
  const out = new Uint8Array(CONTAINER_HEADER_BYTES + cipher.cipherBytes.length)
  out.set(CONTAINER_MAGIC, 0)
  const view = new DataView(out.buffer)
  view.setUint8(4, BACKUP_CIPHER_CONTAINER_VERSION)
  view.setUint8(5, algoCode)
  view.setUint32(6, cipher.keyVersion)
  view.setUint16(10, cipher.kdf.version)
  view.setUint32(12, cipher.kdf.iterations)
  out.set(nonce, 16)
  out.set(cipher.cipherBytes, CONTAINER_HEADER_BYTES)
  return out
}

/** 落盘字节 → `decrypt` 的入参。未知容器/算法/KDF 版本一律抛，不猜。 */
export const parseBackupCipherText = (bytes: Uint8Array): BackupDecryptInput => {
  if (!(bytes instanceof Uint8Array)) {
    return invalid('容器必须是 Uint8Array')
  }
  if (!isBackupCipherContainer(bytes)) {
    return invalid('不是 JBK 密文容器（明文历史格式请走向后兼容分支）')
  }
  if (bytes.length < CONTAINER_HEADER_BYTES + GCM_TAG_BYTES) {
    return invalid(`密文容器被截断：${bytes.length} 字节`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const containerVersion = view.getUint8(4)
  if (containerVersion !== BACKUP_CIPHER_CONTAINER_VERSION) {
    throw new BackupCryptoError('unsupported-version', `未知容器版本 ${containerVersion}`)
  }
  const algo = ALGO_BY_CODE[view.getUint8(5)]
  if (algo === undefined) {
    throw new BackupCryptoError('unsupported-version', `未知算法码 ${view.getUint8(5)}`)
  }
  const keyVersion = view.getUint32(6)
  const kdfVersion = view.getUint16(10)
  const registered = resolveBackupKdfParams(kdfVersion)
  // 迭代次数必须落在该版本的登记区间内：低于下限就是把暴力破解成本人为调低，一律不认。
  const iterations = assertIterations(view.getUint32(12), registered)
  return {
    cipherBytes: bytes.slice(CONTAINER_HEADER_BYTES),
    nonce: bytes.slice(16, 16 + BACKUP_NONCE_BYTES),
    algo,
    keyVersion,
    kdf: { kdf: BACKUP_KDF, iterations, version: registered.version },
  }
}
