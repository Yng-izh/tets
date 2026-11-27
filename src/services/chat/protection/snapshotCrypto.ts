/**
 * 本地快照存储的认证加密与密钥轮换（W5-4 / B13）。
 *
 * 现状（`documents/.../t3-data-safety.md` 的 B13）：快照只有 sha256 完整性校验 —— 攻击者改完对象
 * 重算 `sha256`、改完 manifest 重算 `manifestSha256`，`verifySnapshot` 是发现不了的（摘要不是认证）。
 * 本文件补上"认证"这一层，做法**同构于 P3-g 加密归档**，不新造密码学：
 *
 *   密钥材料（SecureStorePort，按版本取）
 *     →(PBKDF2-HMAC-SHA256，每信封随机盐)→ KEK
 *     →(AES-256-GCM)→ 包裹随机 CEK
 *     →(AES-256-GCM，AAD 绑定对象 id + 代数)→ 单个 blob
 *
 * 逐条对齐 P3-g 的口径：
 *   - 原语与端口：直接用 `history/encryptedArchive.ts` 的 `CryptoPort`；迭代次数上下限直接 import
 *     那三个常量（**没有第二套 KDF**）；
 *   - 头部版本化：魔数 / 头部版本 / 头长 / 算法标识 / KDF 标识 / KDF 参数长度，未知版本 →
 *     `unsupported-version` 且不跑 KDF；算法/KDF 升级靠标识位，布局要变才提版本；
 *   - 结构校验全部先于 KDF；密钥材料 NFKC 归一后 UTF-8 编码；
 *   - 错误类别同义（错密钥/篡改统一一个类别与文案，不当密钥预言机）；
 *   - 轮换只重包内容密钥、密文段逐字节不变，因此**"旧文件副本 + 旧密钥仍能解"**这个取舍与归档
 *     完全一致 —— 要吊销旧副本必须"解密再重新加密"（换 CEK）。
 *
 * 与归档的必要差异（快照是一个 blob 集合）：一个 blob 一个信封，AAD 里多绑 `subject`（对象 id）
 * 与 `generation`（代数）。于是「把对象 A 的密文挪到对象 B 的位置」「把上一代的 blob 放进这一代」
 * 都会在认证处失败 —— 这正是 B13 要求的行为。
 *
 * 可选能力：密钥环里没有当前版本（`snapshot.keyVersion` 缺省）时，`sealSnapshotBlob` 原样返回明文字节，
 * `openSnapshotBlob` 对非信封字节原样返回 —— 既有 sha256-only 路径与 `dp*` / `p3f-*` 行为不变。
 *
 * W6-A 补上的两块（都在本文件里，接线层直接用）：
 *   1. **KEK 派生缓存**（`createSnapshotKekCache`）：按 `(keyVersion, salt, iterations)` 复用 PBKDF2 结果，
 *      容量有上界、换版本必然失效。原因见 `snapshotCryptoTypes.ts` 的 `SnapshotKekCache` 注释。
 *   2. **按代复用的封装会话**（`createSnapshotSealSession` / `createSnapshotCryptoWiring`）：同一代共用
 *      一个盐，于是同代 N 个对象只派生 1 次 KEK；manifest 也过同一个信封（`sealSnapshotManifest`）。
 *
 * 本文件不 import 任何碰 IO 的运行时模块（唯一的运行时 import 是迭代次数常量与纯序列化
 * `canonicalBytes`），不碰 localStorage / 原生插件 / IndexedDB / 时钟 / 随机数：密钥来源与随机数全部经注入端口。
 */

import type { CryptoPort } from '../history/encryptedArchive.js'
import {
  DEFAULT_PBKDF2_ITERATIONS,
  MAX_PBKDF2_ITERATIONS,
  MIN_PBKDF2_ITERATIONS,
} from '../history/encryptedArchive.js'
import type { SecureStorePort } from '../../platform/secureStore.js'
import { canonicalBytes } from './canonical.js'
import type { SnapshotManifest } from './types.js'
import type {
  SnapshotBlobHeader,
  SnapshotCryptoDeps,
  SnapshotCryptoErrorKind,
  SnapshotCryptoOptions,
  SnapshotCryptoWiring,
  SnapshotKekCache,
  SnapshotKeyRing,
  SnapshotOpenContext,
  SnapshotRewrapContext,
  SnapshotSealContext,
  SnapshotSealSession,
} from './snapshotCryptoTypes.js'
import { SNAPSHOT_MANIFEST_SUBJECT, SNAPSHOT_SEAL_HEADER_VERSION } from './snapshotCryptoTypes.js'

export type {
  SnapshotBlobHeader,
  SnapshotCryptoDeps,
  SnapshotCryptoErrorKind,
  SnapshotCryptoOptions,
  SnapshotCryptoWiring,
  SnapshotKekCache,
  SnapshotKekCacheStats,
  SnapshotKeyRing,
  SnapshotOpenContext,
  SnapshotRewrapContext,
  SnapshotSealContext,
  SnapshotSealSession,
} from './snapshotCryptoTypes.js'
export { SNAPSHOT_MANIFEST_SUBJECT, SNAPSHOT_SEAL_HEADER_VERSION } from './snapshotCryptoTypes.js'

const MESSAGES: Record<SnapshotCryptoErrorKind, string> = {
  'wrong-key-or-corrupt': 'Snapshot crypto: wrong key or corrupted data',
  'unsupported-version': 'Snapshot crypto: unsupported format version or algorithm',
  'weak-params': 'Snapshot crypto: key-derivation parameters below the minimum',
  truncated: 'Snapshot crypto: data is truncated',
  'no-key': 'Snapshot crypto: no key material for the required version',
  'invalid-input': 'Snapshot crypto: invalid input',
}

export class SnapshotCryptoError extends Error {
  readonly kind: SnapshotCryptoErrorKind

  constructor(kind: SnapshotCryptoErrorKind) {
    super(MESSAGES[kind])
    this.name = 'SnapshotCryptoError'
    this.kind = kind
  }
}

const fail = (kind: SnapshotCryptoErrorKind): never => {
  throw new SnapshotCryptoError(kind)
}

/** ASCII "JLENCSNP"；与 ZIP 的 `PK`、归档的 `JLENCARC` 都不冲突。 */
const MAGIC = Uint8Array.of(0x4a, 0x4c, 0x45, 0x4e, 0x43, 0x53, 0x4e, 0x50)
const CIPHER_AES_256_GCM = 1
const KDF_PBKDF2_SHA256 = 1
const KEY_LENGTH = 32
const NONCE_LENGTH = 12
const TAG_LENGTH = 16
const SALT_LENGTH = 16
/** PBKDF2 的参数块 = 迭代次数(4) + 盐(16)；换 KDF 时这个长度随之变化，解析按长度走、不硬编码偏移。 */
const KDF_PARAMS_LENGTH = 4 + SALT_LENGTH
const WRAPPED_CEK_LENGTH = KEY_LENGTH + TAG_LENGTH
const MAX_KEY_ID_LENGTH = 64
const MAX_SUBJECT_LENGTH = 96
/** 固定头长（魔数 … subjectLen 共 37 字节）；变长部分之后依次是 KDF 参数块、包裹 nonce、包裹后的 CEK。 */
const FIXED_HEADER_LENGTH = 37
/** 头长 = 37 + keyIdLen + subjectLen + 20 + 12 + 48。 */
const headerLengthFor = (keyIdLength: number, subjectLength: number): number =>
  FIXED_HEADER_LENGTH + keyIdLength + subjectLength + KDF_PARAMS_LENGTH + NONCE_LENGTH + WRAPPED_CEK_LENGTH
const MIN_HEADER_LENGTH = headerLengthFor(1, 1)
const MAX_HEADER_LENGTH = headerLengthFor(MAX_KEY_ID_LENGTH, MAX_SUBJECT_LENGTH)

/** SecureStore 里两个逻辑 key 的命名（密钥本身不进代码、不进日志）。 */
export const SNAPSHOT_KEY_VERSION_STORE_KEY = 'snapshot.keyVersion'
export const SNAPSHOT_KEY_MATERIAL_PREFIX = 'snapshot.keyMaterial.'

/**
 * W7-1：密钥"首次可用"的时间点（毫秒）。由 `snapshotKeyManager` 的 `ensureKey()` 写入，本层只读。
 *
 * 为什么需要它：开机之后，一个代次**没有**密封副本有两种完全不同的解释 ——
 *   1. 它是开机**之前**写下的明文代次（迁移期兼容，必须还能读）；
 *   2. 它是开机之后写的，密封副本被攻击者删掉了（必须失败关闭，否则「删字段」就能把读取降级回 sha256-only）。
 * 两者只能靠时间区分：早于本标记 = 1，晚于本标记 = 2。口径的边界写在 `snapshotKeyManager.ts` 的文件头。
 */
export const SNAPSHOT_SEALED_FROM_STORE_KEY = 'snapshot.sealedFrom'

/** 密封代次写进 `manifest.encryption.algorithm` 的值（明文代次仍写 `none`）。 */
export const SNAPSHOT_SEALED_ALGORITHM = 'AES-256-GCM'

/**
 * `manifest.encryption.algorithm` 的合法集合：明文 `none` 与密封 {@link SNAPSHOT_SEALED_ALGORITHM}。
 * `verifySnapshot` 与写入侧共用这一份清单（只改一侧会立刻被对账打红）。
 */
export const SNAPSHOT_ENCRYPTION_ALGORITHMS: readonly string[] = ['none', SNAPSHOT_SEALED_ALGORITHM]

const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const u16 = (value: number): Uint8Array => Uint8Array.of((value >>> 8) & 0xff, value & 0xff)
const u32 = (value: number): Uint8Array =>
  Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff)
const readU16 = (bytes: Uint8Array, at: number): number => ((bytes[at] << 8) | bytes[at + 1]) & 0xffff
const readU32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0

const encoder = new TextEncoder()
const utf8 = (text: string): Uint8Array => encoder.encode(text)
/** 严格解码：非法 UTF-8 直接拒绝，不静默替换成 U+FFFD（否则 keyVersion/subject 会被悄悄改写）。 */
const decoder = new TextDecoder('utf-8', { fatal: true })

const decodeUtf8 = (bytes: Uint8Array): string => {
  try {
    return decoder.decode(bytes)
  } catch {
    return fail('wrong-key-or-corrupt')
  }
}

const startsWithMagic = (bytes: Uint8Array, count: number): boolean => {
  for (let i = 0; i < count; i += 1) {
    if (bytes[i] !== MAGIC[i]) {
      return false
    }
  }
  return true
}

/** 密钥材料按口令口径处理：NFKC 归一后 UTF-8（与归档一致，跨平台输入法组合形式不同也能互通）。 */
const materialBytes = (material: string | undefined): Uint8Array => {
  if (material === undefined || material.length === 0) {
    return fail('no-key')
  }
  const bytes = utf8(material.normalize('NFKC'))
  return bytes.length === 0 ? fail('no-key') : bytes
}

const checkIterations = (value: number | undefined): number => {
  const iterations = value === undefined ? DEFAULT_PBKDF2_ITERATIONS : value
  if (!Number.isInteger(iterations)) {
    return fail('invalid-input')
  }
  if (iterations < MIN_PBKDF2_ITERATIONS) {
    return fail('weak-params')
  }
  return iterations > MAX_PBKDF2_ITERATIONS ? fail('invalid-input') : iterations
}

const checkGeneration = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    return fail('invalid-input')
  }
  return value
}

/** 调用方给出的盐必须是恰好一个盐长（16 字节）的字节串；长度不对直接按参数错误拒绝。 */
const checkSalt = (value: unknown): Uint8Array => {
  if (!isBytes(value) || value.length !== SALT_LENGTH) {
    return fail('invalid-input')
  }
  return value
}

/** 密钥版本标识：非空、≤64 字节、只允许标识符字符（它会成为 SecureStore 的逻辑 key 的一部分）。 */
const checkKeyVersion = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    return fail('invalid-input')
  }
  return value
}

/** 对象 id（manifest 用 `manifest`）：非空、≤96 字节、可打印、不含控制字符。 */
const subjectBytes = (value: unknown): Uint8Array => {
  if (typeof value !== 'string' || value.length === 0) {
    return fail('invalid-input')
  }
  const bytes = utf8(value)
  if (bytes.length === 0 || bytes.length > MAX_SUBJECT_LENGTH) {
    return fail('invalid-input')
  }
  for (const byte of bytes) {
    if (byte < 0x20 || byte === 0x7f) {
      return fail('invalid-input')
    }
  }
  return bytes
}

/**
 * 内容 GCM 的 AAD：魔数、头部版本、算法、内容 nonce、代数、明文长度、subject 长度、subject。
 * 与归档同一条纪律 —— **不含** KDF / 包裹字段（密钥版本、迭代次数、盐、包裹 nonce），
 * 所以轮换换密钥版本时不必重加密内容。subject 用的是**调用方给出的位置**（不是头部里那份），
 * 于是"把 A 对象的密文放到 B 对象的位置"必然认证失败。
 */
const contentAad = (
  contentNonce: Uint8Array,
  generation: number,
  plainLength: number,
  subject: Uint8Array
): Uint8Array =>
  concat(
    MAGIC,
    u16(SNAPSHOT_SEAL_HEADER_VERSION),
    Uint8Array.of(CIPHER_AES_256_GCM),
    contentNonce,
    u32(generation),
    u32(plainLength),
    Uint8Array.of(subject.length),
    subject
  )

/** 包裹 GCM 的 AAD：头部里除"包裹后的 CEK"之外的全部字节，再加内容 tag（把包裹与这份密文绑死）。 */
const wrapAad = (prefix: Uint8Array, contentTag: Uint8Array): Uint8Array => concat(prefix, contentTag)

const tagOf = (bytes: Uint8Array): Uint8Array => bytes.subarray(bytes.length - TAG_LENGTH)

/** 头部中"包裹后 CEK 之前"的部分；seal 与 rewrap 共用这一个拼装函数，保证布局只有一处。 */
const buildPrefix = (
  contentNonce: Uint8Array,
  generation: number,
  plainLength: number,
  keyVersion: Uint8Array,
  subject: Uint8Array,
  iterations: number,
  salt: Uint8Array,
  wrapNonce: Uint8Array
): Uint8Array =>
  concat(
    MAGIC,
    u16(SNAPSHOT_SEAL_HEADER_VERSION),
    u16(headerLengthFor(keyVersion.length, subject.length)),
    Uint8Array.of(CIPHER_AES_256_GCM),
    contentNonce,
    u32(generation),
    u32(plainLength),
    Uint8Array.of(KDF_PBKDF2_SHA256, KDF_PARAMS_LENGTH, keyVersion.length, subject.length),
    keyVersion,
    subject,
    u32(iterations),
    salt,
    wrapNonce
  )

type ParsedHeader = {
  headerLength: number
  contentNonce: Uint8Array
  generation: number
  plainLength: number
  iterations: number
  salt: Uint8Array
  wrapNonce: Uint8Array
  wrappedCek: Uint8Array
  keyVersion: string
  subject: string
}

/** 先结构后密码学：全部校验在昂贵的 KDF 之前完成，且顺序与归档一致（truncated / 版本 / 参数 / 迭代）。 */
const parseHeader = (bytes: Uint8Array): ParsedHeader => {
  const n = bytes.length
  if (n < MAGIC.length) {
    // 空输入与魔数前缀视为截断；其余短输入不是本格式
    return fail(startsWithMagic(bytes, n) ? 'truncated' : 'wrong-key-or-corrupt')
  }
  if (!startsWithMagic(bytes, MAGIC.length)) {
    return fail('wrong-key-or-corrupt')
  }
  if (n < 12) {
    return fail('truncated')
  }
  if (readU16(bytes, 8) !== SNAPSHOT_SEAL_HEADER_VERSION) {
    return fail('unsupported-version')
  }
  const headerLength = readU16(bytes, 10)
  if (headerLength > n) {
    return fail('truncated')
  }
  if (headerLength < MIN_HEADER_LENGTH || headerLength > MAX_HEADER_LENGTH) {
    return fail('wrong-key-or-corrupt')
  }
  if (bytes[12] !== CIPHER_AES_256_GCM || bytes[33] !== KDF_PBKDF2_SHA256) {
    return fail('unsupported-version')
  }
  if (bytes[34] !== KDF_PARAMS_LENGTH) {
    return fail('unsupported-version')
  }
  const keyIdLength = bytes[35]
  const subjectLength = bytes[36]
  if (keyIdLength < 1 || keyIdLength > MAX_KEY_ID_LENGTH || subjectLength < 1 || subjectLength > MAX_SUBJECT_LENGTH) {
    return fail('wrong-key-or-corrupt')
  }
  if (headerLengthFor(keyIdLength, subjectLength) !== headerLength) {
    return fail('wrong-key-or-corrupt')
  }
  const paramsAt = FIXED_HEADER_LENGTH + keyIdLength + subjectLength
  const iterations = readU32(bytes, paramsAt)
  if (iterations < MIN_PBKDF2_ITERATIONS) {
    return fail('weak-params')
  }
  if (iterations > MAX_PBKDF2_ITERATIONS) {
    return fail('unsupported-version')
  }
  const plainLength = readU32(bytes, 29)
  const cipherLength = n - headerLength
  if (cipherLength < plainLength + TAG_LENGTH) {
    return fail('truncated')
  }
  if (cipherLength > plainLength + TAG_LENGTH) {
    return fail('wrong-key-or-corrupt')
  }
  const wrapAt = paramsAt + KDF_PARAMS_LENGTH
  return {
    headerLength,
    contentNonce: bytes.slice(13, 25),
    generation: readU32(bytes, 25),
    plainLength,
    iterations,
    salt: bytes.slice(paramsAt + 4, wrapAt),
    wrapNonce: bytes.slice(wrapAt, wrapAt + NONCE_LENGTH),
    wrappedCek: bytes.slice(headerLength - WRAPPED_CEK_LENGTH, headerLength),
    keyVersion: decodeUtf8(bytes.subarray(FIXED_HEADER_LENGTH, FIXED_HEADER_LENGTH + keyIdLength)),
    subject: decodeUtf8(bytes.subarray(FIXED_HEADER_LENGTH + keyIdLength, paramsAt)),
  }
}

/** 密钥环：读 SecureStore 的两个逻辑 key。只读 —— 装密钥/换版本是接线层的事，本层不写 store。 */
export const createSnapshotKeyRing = (store: SecureStorePort): SnapshotKeyRing => ({
  currentKeyVersion: async () => {
    const raw = await store.get(SNAPSHOT_KEY_VERSION_STORE_KEY)
    return raw === null || raw === '' ? null : raw
  },
  readKeyMaterial: async (version) => {
    const raw = await store.get(`${SNAPSHOT_KEY_MATERIAL_PREFIX}${version}`)
    return raw === null ? undefined : raw
  },
})

// ───────────────────────── KEK 派生缓存（W6-A 性能修复） ─────────────────────────

/** 缓存默认容量（条）：一次会话里同时滞留的代数 ≈ 保留代数（2）+ 保护点为 1 第三代。 */
export const DEFAULT_KEK_CACHE_ENTRIES = 4
/** 容量硬上限：再多说明调用方没按代回收，直接钳住，避免缓存长成无界 Map。 */
export const MAX_KEK_CACHE_ENTRIES = 32

const hex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * 缓存键：`keyVersion | iterations | 盐(hex)`。
 *
 * - 含 **keyVersion** ⇒ 换版本必然 miss（"换版本必失效"靠这个，不靠调用方记得 `clear()`）；
 * - 含 **盐** ⇒ 不同盐绝不共用同一条目（否则就是密码学错误，不是性能优化）；
 * - 含**迭代次数** ⇒ 迁移期新旧迭代数并存也不会串；
 * - **不含密钥材料**：材料只由 keyVersion 决定（轮换 = 换版本号；就地改材料不受支持）。
 */
export const kekCacheKey = (keyVersion: string, salt: Uint8Array, iterations: number): string =>
  `${keyVersion}|${iterations}|${hex(salt)}`

/** 有界 KEK 缓存：FIFO 淘汰最旧一条，被淘汰的 KEK 就地清零（不留在堆里等 GC）。 */
export const createSnapshotKekCache = (options: { maxEntries?: number } = {}): SnapshotKekCache => {
  const requested = options.maxEntries ?? DEFAULT_KEK_CACHE_ENTRIES
  const limit =
    Number.isFinite(requested) && requested >= 1
      ? Math.min(Math.trunc(requested), MAX_KEK_CACHE_ENTRIES)
      : DEFAULT_KEK_CACHE_ENTRIES
  const entries = new Map<string, Uint8Array>()
  let derived = 0
  let hits = 0
  const evictOldest = (): void => {
    const oldest = entries.keys().next()
    if (oldest.done === true) {
      return
    }
    entries.get(oldest.value)?.fill(0)
    entries.delete(oldest.value)
  }
  return {
    get: (key) => {
      const hit = entries.get(key)
      if (hit !== undefined) {
        hits += 1
      }
      return hit
    },
    set: (key, kek) => {
      if (!entries.has(key) && entries.size >= limit) {
        evictOldest()
      }
      entries.set(key, kek)
      derived += 1
    },
    clear: () => {
      for (const kek of entries.values()) {
        kek.fill(0)
      }
      entries.clear()
    },
    stats: () => ({ derived, hits, entries: entries.size }),
  }
}

/**
 * 派生 KEK：有缓存就按 `(keyVersion, salt, iterations)` 复用，没有缓存就每次都真跑 PBKDF2。
 * 返回的字节数组**不得被调用方修改**（它可能正躺在缓存里）。
 */
const deriveKek = async (
  pass: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyVersion: string,
  deps: SnapshotCryptoDeps
): Promise<Uint8Array> => {
  const cache = deps.kekCache
  if (cache === undefined) {
    return deps.crypto.pbkdf2Sha256(pass, salt, iterations, KEY_LENGTH)
  }
  const key = kekCacheKey(keyVersion, salt, iterations)
  const cached = cache.get(key)
  if (cached !== undefined) {
    return cached
  }
  const kek = await deps.crypto.pbkdf2Sha256(pass, salt, iterations, KEY_LENGTH)
  cache.set(key, kek)
  return kek
}

type WrapCekArgs = {
  cek: Uint8Array
  material: string | undefined
  iterations: number
  contentNonce: Uint8Array
  generation: number
  plainLength: number
  keyVersion: Uint8Array
  /** 缓存键要的是版本**文本**（与头部里那份逐字符同源，避免重复解码出错）。 */
  keyVersionText: string
  subject: Uint8Array
  contentTag: Uint8Array
  salt: Uint8Array
  wrapNonce: Uint8Array
}

/** 用密钥材料派生 KEK 并包裹 CEK，返回完整头部（前缀 + 包裹后的 CEK）。 */
const wrapCek = async (args: WrapCekArgs, deps: SnapshotCryptoDeps): Promise<Uint8Array> => {
  const pass = materialBytes(args.material)
  const prefix = buildPrefix(
    args.contentNonce,
    args.generation,
    args.plainLength,
    args.keyVersion,
    args.subject,
    args.iterations,
    args.salt,
    args.wrapNonce
  )
  const kek = await deriveKek(pass, args.salt, args.iterations, args.keyVersionText, deps)
  const wrapped = await deps.crypto.aesGcmEncrypt(kek, args.wrapNonce, args.cek, wrapAad(prefix, args.contentTag))
  return concat(prefix, wrapped)
}

/** 校验密钥材料并解出 CEK。包裹认证失败（密钥错、头部或内容 tag 被改）统一成同一个类别。 */
const unwrapCek = async (
  bytes: Uint8Array,
  header: ParsedHeader,
  material: string | undefined,
  deps: SnapshotCryptoDeps
): Promise<Uint8Array> => {
  const pass = materialBytes(material)
  try {
    const kek = await deriveKek(pass, header.salt, header.iterations, header.keyVersion, deps)
    const prefix = bytes.subarray(0, header.headerLength - WRAPPED_CEK_LENGTH)
    const cek = await deps.crypto.aesGcmDecrypt(kek, header.wrapNonce, header.wrappedCek, wrapAad(prefix, tagOf(bytes)))
    if (cek.length === KEY_LENGTH) {
      return cek
    }
  } catch {
    // 端口抛出的任何错误（WebCrypto OperationError 等）都不外泄细节，也不区分"密钥错"与"被改"
  }
  return fail('wrong-key-or-corrupt')
}

/** 解析并解开一个信封：open 与 rewrap 共用。 */
const openEnvelope = async (
  bytes: Uint8Array,
  subject: string,
  context: SnapshotOpenContext,
  deps: SnapshotCryptoDeps
): Promise<{ header: ParsedHeader; cek: Uint8Array }> => {
  const header = parseHeader(bytes)
  if (header.subject !== subject) {
    // 位置与头部记录不一致：说明这份密文被挪到了别的对象位置上（AAD 绑定即为此）
    return fail('wrong-key-or-corrupt')
  }
  if (context.expectedGeneration !== undefined && header.generation !== checkGeneration(context.expectedGeneration)) {
    return fail('wrong-key-or-corrupt')
  }
  const ring = createSnapshotKeyRing(deps.store)
  const material = await ring.readKeyMaterial(header.keyVersion)
  const cek = await unwrapCek(bytes, header, material, deps)
  return { header, cek }
}

/**
 * 加密单个快照 blob（manifest 一份、每个对象一份）。
 *
 * 未配置密钥版本（`context.keyVersion` 缺省且密钥环没有当前版本）时**原样返回明文** ——
 * 这就是"可选能力"：既有 sha256-only 的写入路径一行不用改。
 *
 * 随机数取用顺序：CEK(32)、盐(16)、包裹 nonce(12)、内容 nonce(12)。
 */
export const sealSnapshotBlob = async (
  plain: Uint8Array,
  subject: string,
  context: SnapshotSealContext,
  deps: SnapshotCryptoDeps
): Promise<Uint8Array> => {
  if (!isBytes(plain)) {
    return fail('invalid-input')
  }
  const subjectValue = subjectBytes(subject)
  const generation = checkGeneration(context.generation)
  const ring = createSnapshotKeyRing(deps.store)
  const keyVersion = context.keyVersion === undefined ? await ring.currentKeyVersion() : checkKeyVersion(context.keyVersion)
  if (keyVersion === null) {
    return plain
  }
  const keyVersionBytes = utf8(checkKeyVersion(keyVersion))
  const iterations = checkIterations(context.iterations)
  if (plain.length > 0xffffffff - TAG_LENGTH) {
    return fail('invalid-input')
  }
  const material = await ring.readKeyMaterial(keyVersion)
  if (material === undefined) {
    return fail('no-key')
  }
  const cek = deps.crypto.getRandomBytes(KEY_LENGTH)
  const salt = context.salt === undefined ? deps.crypto.getRandomBytes(SALT_LENGTH) : checkSalt(context.salt)
  const wrapNonce = deps.crypto.getRandomBytes(NONCE_LENGTH)
  const contentNonce = deps.crypto.getRandomBytes(NONCE_LENGTH)
  const content = await deps.crypto.aesGcmEncrypt(
    cek,
    contentNonce,
    plain,
    contentAad(contentNonce, generation, plain.length, subjectValue)
  )
  const header = await wrapCek(
    {
      cek,
      material,
      iterations,
      contentNonce,
      generation,
      plainLength: plain.length,
      keyVersion: keyVersionBytes,
      keyVersionText: keyVersion,
      subject: subjectValue,
      contentTag: tagOf(content),
      salt,
      wrapNonce,
    },
    deps
  )
  return concat(header, content)
}

/**
 * 解密单个快照 blob。非信封字节（`isSealedSnapshot` 为 false）原样返回 —— 迁移期新旧数据可以共存，
 * 旧的 sha256-only 数据继续按老路径对账。
 *
 * 已加密但缺密钥**不降级**：抛 `no-key`（返回密文等于把损坏数据当成功）。
 */
export const openSnapshotBlob = async (
  bytes: Uint8Array,
  subject: string,
  context: SnapshotOpenContext,
  deps: SnapshotCryptoDeps
): Promise<Uint8Array> => {
  if (!isBytes(bytes)) {
    return fail('invalid-input')
  }
  if (!isSealedSnapshot(bytes)) {
    // 直通是"可选能力"的另一半：迁移期新旧数据共存。但调用方声明了这一代必须密封时，
    // 非信封输入（含"魔数被剥掉"）一律拒绝 —— 否则删掉魔数就能把读取降级成 sha256-only。
    return context.requireSealed === true ? fail('wrong-key-or-corrupt') : bytes
  }
  const { header, cek } = await openEnvelope(bytes, subject, context, deps)
  const subjectValue = subjectBytes(subject)
  try {
    const content = bytes.subarray(header.headerLength)
    const aad = contentAad(header.contentNonce, header.generation, header.plainLength, subjectValue)
    const plain = await deps.crypto.aesGcmDecrypt(cek, header.contentNonce, content, aad)
    if (plain.length === header.plainLength) {
      return plain
    }
  } catch {
    // 同上：不区分"密文被改"与"密钥错"
  }
  return fail('wrong-key-or-corrupt')
}

/**
 * 密钥轮换：用旧版本材料解出 CEK，用新版本材料（新盐、新包裹 nonce）重新包裹，**密文段逐字节不变**。
 * 语义与 `rewrapArchive` 完全一致，取舍也一样：
 *
 *   ⚠️ 已知取舍：CEK 没变，所以拿着**旧文件副本 + 旧版本密钥材料**的人仍然能解出内容。
 *   轮换能做的是"新写入与新副本用新密钥"；要吊销已泄露的旧副本，必须**解密再重新加密**（换 CEK）。
 *   `tests/unit/w5-snapshot-crypto.test.mjs` 把这个取舍钉成了断言，不只是文档。
 *
 * 只校验头部与内容 tag（包裹认证绑定了两者），不解密内容主体。
 */
export const rewrapSnapshotBlob = async (
  bytes: Uint8Array,
  context: SnapshotRewrapContext,
  deps: SnapshotCryptoDeps
): Promise<Uint8Array> => {
  if (!isBytes(bytes)) {
    return fail('invalid-input')
  }
  if (!isSealedSnapshot(bytes)) {
    // 明文（未启用加密）没有需要轮换的东西；原样返回，保持"可选能力"的直通语义
    return bytes
  }
  const toKeyVersion = checkKeyVersion(context.toKeyVersion)
  const header = parseHeader(bytes)
  const fromKeyVersion = context.fromKeyVersion === undefined ? header.keyVersion : checkKeyVersion(context.fromKeyVersion)
  const iterations = checkIterations(context.iterations === undefined ? header.iterations : context.iterations)
  const ring = createSnapshotKeyRing(deps.store)
  const cek = await unwrapCek(bytes, header, await ring.readKeyMaterial(fromKeyVersion), deps)
  const material = await ring.readKeyMaterial(toKeyVersion)
  if (material === undefined) {
    return fail('no-key')
  }
  const content = bytes.subarray(header.headerLength)
  const salt = deps.crypto.getRandomBytes(SALT_LENGTH)
  const wrapNonce = deps.crypto.getRandomBytes(NONCE_LENGTH)
  const newHeader = await wrapCek(
    {
      cek,
      material,
      iterations,
      contentNonce: header.contentNonce,
      generation: header.generation,
      plainLength: header.plainLength,
      keyVersion: utf8(toKeyVersion),
      keyVersionText: toKeyVersion,
      subject: subjectBytes(header.subject),
      contentTag: tagOf(bytes),
      salt,
      wrapNonce,
    },
    deps
  )
  return concat(newHeader, content)
}

// ───────────────────────── 按代复用的封装会话（接线层用） ─────────────────────────

/** 同时滞留的会话上限（一代一个会话；配合 KEK 缓存一起钳住内存）。 */
export const MAX_SEAL_SESSIONS = 4

/**
 * 造一代的封装会话：**同一代共用同一个盐与同一条 KEK 缓存条目**。
 *
 * 为什么可以整代共用一个盐（安全取舍，明写在这里而不是只写在报告里）：
 *   - 盐复用只削掉「每个对象独立加盐」这一层：对手对**一个代**做一次 PBKDF2，就能拿同一个 KEK
 *     去试这一代的**每一个**信封 —— 从"每对象 1 次"降到"每代 1 次"。代价可接受的前提是：
 *     这里的"口令"是 **32 字节随机密钥材料**（不是人记得住的口令），弱口令字典攻击本来就不成立，
 *     盐的防预计算价值在这里几乎为零；真正挡住攻击者的是"拿不到密钥材料"。
 *   - **内容不会撞**：每个信封的 CEK 仍然独立随机（AES-256-GCM 密钥从不复用），内容 nonce 独立随机；
 *     AAD 里还绑了 `subject` + `generation`，所以同盐下不同对象的密文既不可互换也不可跨代重放。
 *   - **盐随代轮换**：换代 = 新盐 = 新缓存条目（缓存键含盐），一代泄露不影响另一代。
 *   - 想回到"每对象一个盐"：不传 `salt` 即可 —— `sealSnapshotBlob` 的缺省仍是随机盐（W5-4 口径）。
 *
 * 未配置密钥版本时返回**直通会话**（`requireSealed:false`），`seal`/`open` 走上层同一个入口，
 * 于是"无密钥"这条路上写出来的字节与接线前逐字节相同。
 */
export const createSnapshotSealSession = async (
  generation: number,
  deps: SnapshotCryptoDeps,
  options: { keyVersion?: string; iterations?: number; requireSealed?: boolean } = {}
): Promise<SnapshotSealSession> => {
  const gen = checkGeneration(generation)
  const ring = createSnapshotKeyRing(deps.store)
  const keyVersion = options.keyVersion === undefined ? await ring.currentKeyVersion() : checkKeyVersion(options.keyVersion)
  if (keyVersion === null) {
    return {
      generation: gen,
      keyVersion: null,
      salt: new Uint8Array(0),
      requireSealed: false,
      seal: (plain, subject) => sealSnapshotBlob(plain, subject, { generation: gen, iterations: options.iterations }, deps),
      open: (bytes, subject) => openSnapshotBlob(bytes, subject, { expectedGeneration: gen }, deps),
    }
  }
  const salt = deps.crypto.getRandomBytes(SALT_LENGTH)
  // W7-1：`requireSealed` 缺省 true（这一代既然有密钥就必须是信封）。接线层在**明确知道**这一代是
  // 迁移前的明文代次（早于 `snapshot.sealedFrom`）时传 false —— 那时代里没有信封是正常的，
  // 不是被剥掉了。反过来，晚于标记的代次一律 true，删字段的降级路径照旧失败关闭。
  const requireSealed = options.requireSealed ?? true
  return {
    generation: gen,
    keyVersion,
    salt,
    requireSealed,
    seal: (plain, subject) =>
      sealSnapshotBlob(plain, subject, { generation: gen, keyVersion, iterations: options.iterations, salt }, deps),
    open: (bytes, subject) =>
      openSnapshotBlob(bytes, subject, { expectedGeneration: gen, requireSealed }, deps),
  }
}

/**
 * 从接线选项造出封装依赖（与 `createSnapshotCryptoWiring` 用同一个 KEK 缓存实例）。
 *
 * 接线层为什么要它：除了走 wiring 的会话封/解之外，「迁移期明文代次」的读回也必须有同一对端口
 * （那一代不该再跑一次 PBKDF2，更不该另建一份缓存）。
 */
export const snapshotCryptoDeps = (options: SnapshotCryptoOptions): SnapshotCryptoDeps => ({
  store: options.store,
  crypto: options.crypto,
  kekCache: options.kekCache ?? createSnapshotKekCache({ maxEntries: options.kekCacheEntries }),
})

/**
 * 接线层用的入口：把"注入密钥端口"变成"按代取会话"。
 *
 * `enabled=false`（没传 `options`）= 与接线前完全一样（明文、无缓存、无额外字段），
 * 所以 `guard.ts` / `backup.ts` 里那些 `openIdbSnapshotStore()` 调用一行都不用改。
 */
export const createSnapshotCryptoWiring = (options?: SnapshotCryptoOptions): SnapshotCryptoWiring => {
  if (options === undefined) {
    return {
      enabled: false,
      session: async () => fail('no-key'),
      forget: () => {},
      stats: () => ({ derived: 0, hits: 0, entries: 0, sessions: 0 }),
    }
  }
  const cache = options.kekCache ?? createSnapshotKekCache({ maxEntries: options.kekCacheEntries })
  const deps: SnapshotCryptoDeps = { store: options.store, crypto: options.crypto, kekCache: cache }
  const sessions = new Map<string, { generation: number; ready: Promise<SnapshotSealSession> }>()
  return {
    enabled: true,
    session: async (scope, generation) => {
      const hit = sessions.get(scope)
      if (hit !== undefined && hit.generation === generation) {
        return hit.ready
      }
      if (sessions.size >= MAX_SEAL_SESSIONS) {
        const oldest = sessions.keys().next()
        if (oldest.done !== true) {
          sessions.delete(oldest.value)
        }
      }
      const ready = createSnapshotSealSession(generation, deps, {
        keyVersion: options.keyVersion,
        iterations: options.iterations,
      })
      sessions.set(scope, { generation, ready })
      try {
        return await ready
      } catch (err) {
        sessions.delete(scope) // 建会话失败（密钥环读不出来）不留在表里，下次重试
        throw err
      }
    },
    forget: (scope) => {
      sessions.delete(scope)
    },
    stats: () => ({ ...cache.stats(), sessions: sessions.size }),
  }
}

// ───────────────────────── manifest 的密封 / 认证（接线层共用） ─────────────────────────

/**
 * manifest 也过同一个信封：序列化口径与 `manifestSha256` 完全一致（`canonicalBytes`），
 * subject 用 {@link SNAPSHOT_MANIFEST_SUBJECT}，代数是 AAD 的一部分。
 *
 * 于是 B13 的"改完 manifest 再重算 `manifestSha256`"在认证处失败 —— 摘要不再是唯一防线。
 * 未配置密钥时返回的是**明文 canonical 字节**（接线层据此决定要不要落密封副本）。
 */
export const sealSnapshotManifest = (manifest: SnapshotManifest, session: SnapshotSealSession): Promise<Uint8Array> =>
  session.seal(canonicalBytes(manifest), SNAPSHOT_MANIFEST_SUBJECT)

/**
 * 认证并解出 manifest。`expected` 给出时还要求**与记录里的明文副本逐字节相同**
 * （明文副本是既有消费者 restoreList / verifySnapshot 读的字段；它被改过就整代不可信）。
 */
export const openSnapshotManifest = async (
  sealed: Uint8Array,
  session: SnapshotSealSession,
  expected?: SnapshotManifest
): Promise<SnapshotManifest> => {
  const plain = await session.open(sealed, SNAPSHOT_MANIFEST_SUBJECT)
  const manifest = snapshotManifestFromBytes(plain)
  if (expected !== undefined && !sameBytes(canonicalBytes(expected), plain)) {
    return fail('wrong-key-or-corrupt')
  }
  return manifest
}

/** 严格解码 canonical JSON：非法 UTF-8 / 非 JSON / 非普通对象一律 `wrong-key-or-corrupt`，不静默修补。 */
export const snapshotManifestFromBytes = (bytes: Uint8Array): SnapshotManifest => {
  let parsed: unknown
  try {
    parsed = JSON.parse(decodeUtf8(bytes))
  } catch {
    return fail('wrong-key-or-corrupt')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('wrong-key-or-corrupt')
  }
  return parsed as SnapshotManifest
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

/** 仅按魔数判断（不校验其余结构）。 */
export const isSealedSnapshot = (bytes: unknown): boolean =>
  isBytes(bytes) && bytes.length >= MAGIC.length && startsWithMagic(bytes, MAGIC.length)

/** 头部可读视图；不是信封或头部结构不合法返回 null（只做结构校验，不碰密钥）。 */
export const describeSealedSnapshot = (bytes: unknown): SnapshotBlobHeader | null => {
  if (!isSealedSnapshot(bytes)) {
    return null
  }
  try {
    const header = parseHeader(bytes as Uint8Array)
    return {
      headerVersion: SNAPSHOT_SEAL_HEADER_VERSION,
      cipher: 'aes-256-gcm',
      kdf: 'pbkdf2-sha256',
      iterations: header.iterations,
      keyVersion: header.keyVersion,
      subject: header.subject,
      generation: header.generation,
      plainLength: header.plainLength,
      headerLength: header.headerLength,
    }
  } catch {
    return null
  }
}

/** 密文段（头部之后）的 SHA-256：轮换前后保持不变，可作为内容身份写进备份清单。 */
export const snapshotContentDigest = async (bytes: Uint8Array, crypto: CryptoPort): Promise<Uint8Array> =>
  crypto.sha256(bytes.subarray(parseHeader(bytes).headerLength))
