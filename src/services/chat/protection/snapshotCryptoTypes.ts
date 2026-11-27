/**
 * 本地快照存储的认证加密（W5-4 / B13）—— 类型、端口与常量。零运行时依赖。
 *
 * 口径**同构于 P3-g 加密归档**（见 `src/services/chat/history/README.md` 末尾「加密归档封装格式」）：
 *   - 同一套原语：AES-256-GCM 二级信封 + PBKDF2-HMAC-SHA256 派生 KEK（`CryptoPort` 直接复用
 *     `history/encryptedArchive.ts` 的类型，迭代次数上下限也直接 import 那三个常量，**不另写一套 KDF**）；
 *   - 同一套头部版本化写法：魔数 / 头部版本 / 头长 / 算法标识 / KDF 标识 / KDF 参数长度，
 *     未知版本一律 `unsupported-version` 且不跑 KDF；
 *   - 同一条纪律：全部结构校验先于昂贵的 KDF，口令（此处是密钥材料）NFKC 归一后 UTF-8 编码。
 *
 * 与归档的两处**必要**差异，都是"快照是一个 blob 集合"这个形状决定的：
 *   1. 一个 blob 一个信封（manifest 一份、每个对象一份），内容 AAD 额外绑定 **对象 id + 代数**，
 *      所以对象之间互换位置、跨代重放都会在认证处失败；
 *   2. 密钥不来自用户输入的口令，而来自注入的 `SecureStorePort`（真机后端是 Android Keystore /
 *      iOS Keychain，见 `src/services/platform/secureStore.ts`），因此头部要记 **密钥版本 keyVersion**：
 *      轮换 = 换成另一个版本的材料重新包裹内容密钥，密文段逐字节不动。
 *
 * 本层不碰 `localStorage` / 原生插件 / IndexedDB / 时钟 / 随机数：密钥来源与字节存取都由调用方注入。
 */

import type { CryptoPort } from '../history/encryptedArchive.js'
import type { SecureStorePort } from '../../platform/secureStore.js'

/** 封装头的格式版本（与归档的头部版本各自独立演进）。 */
export const SNAPSHOT_SEAL_HEADER_VERSION = 1

/** manifest 记录在 AAD 里的 subject 名字；对象记录用 `session:<id>` / `file:<id>` / `asset:<key>`。 */
export const SNAPSHOT_MANIFEST_SUBJECT = 'manifest'

/**
 * 错误类别。错密钥与任何篡改一律是 `wrong-key-or-corrupt`（同类别同文案，不向调用方区分，
 * 避免变成"这个密钥对不对"的预言机）；其余类别只描述结构或调用方参数，不携带明文信息。
 *
 * 与 P3-g `EncryptedArchiveError.kind` 的对应：`wrong-key-or-corrupt` 承担归档那边
 * `wrong-passphrase-or-corrupt` 的角色，`unsupported-version` / `weak-params` / `truncated` /
 * `invalid-input` 同名同义。
 */
export type SnapshotCryptoErrorKind =
  | 'wrong-key-or-corrupt'
  | 'unsupported-version'
  | 'weak-params'
  | 'truncated'
  | 'no-key'
  | 'invalid-input'

/**
 * KEK 派生缓存（W6-A）。
 *
 * 为什么要有它：一个 blob 一个信封，而盐是 PBKDF2 的输入 —— 同代 N 个对象若各用随机盐，就要跑
 * N 次「60 万次 PBKDF2」（W5-4 报告 §残余 点名的性能悬崖：50 个对象 = 数十秒）。
 * 接线层给**一代一个盐** + 一个缓存实例，于是同一代内 N → 1 次派生。
 *
 * 键含 `keyVersion`：换版本必然 miss，旧版本的 KEK 不可能被新版本误用（"换版本必失效"靠这个，
 * 而不是靠人记得调 `clear()`）。容量有上界，见 `createSnapshotKekCache`。
 */
export type SnapshotKekCache = {
  /** 命中返回同一个 KEK 字节数组（调用方**不得修改**）；未命中返回 `undefined`。 */
  get(key: string): Uint8Array | undefined
  /** 登记一次派生结果；超过容量时淘汰最旧一条。 */
  set(key: string, kek: Uint8Array): void
  /** 清空（并把缓存里的 KEK 就地清零）。 */
  clear(): void
  /** 观测值（诊断与证据用）：实际派生次数、命中次数、当前条目数。 */
  stats(): SnapshotKekCacheStats
}

export type SnapshotKekCacheStats = { derived: number; hits: number; entries: number }

/** 密码学与密钥来源两个端口。同一次封装的 seal/open/rewrap 必须用同一对端口。 */
export type SnapshotCryptoDeps = {
  /** 密钥来源：当前版本 + 按版本取材料。真机后端见 `platform/secureStore*`。 */
  store: SecureStorePort
  /** 密码学原语：Web 端 `createWebCryptoPort()`，测试用 Node 端口。 */
  crypto: CryptoPort
  /** 可选：KEK 派生缓存。缺省 = 每次封装/解封都真跑一次 PBKDF2（W5-4 口径，仅用于对照）。 */
  kekCache?: SnapshotKekCache
}

/** 密钥环：把"当前用哪个版本、某版本的材料是什么"从 SecureStore 的逻辑 key 里读出来。 */
export type SnapshotKeyRing = {
  /** `null` = 没有配置密钥版本，此时加密整体直通（保持既有 sha256-only 行为）。 */
  currentKeyVersion(): Promise<string | null>
  /** 材料不存在返回 `undefined`（端口故障照原样上抛，不吞成"没有密钥"）。 */
  readKeyMaterial(version: string): Promise<string | undefined>
}

export type SnapshotSealContext = {
  /** 快照代数（manifest.generation）；写进头部并参与 AAD，用于挡跨代重放。 */
  generation: number
  /** 缺省用密钥环的当前版本；显式给出用于迁移或测试。 */
  keyVersion?: string
  /** 缺省 `DEFAULT_PBKDF2_ITERATIONS`；低于下限按 `weak-params` 拒绝。 */
  iterations?: number
  /**
   * 显式给出的派生盐（16 字节）。接线层按**代**生成一个盐并复用，配合 `kekCache` 让
   * N 个对象只派生 1 次 KEK（W6-A）。缺省 = 每次封装一个新的随机盐（W5-4 口径）。
   * 盐复用的安全取舍见 `snapshotCrypto.ts` 的 `createSnapshotSealSession` 注释。
   */
  salt?: Uint8Array
}

export type SnapshotOpenContext = {
  /** 给出时必须与头部记录一致，否则拒绝 —— 代数被换过的密文不得在新代里被当成合法的。 */
  expectedGeneration?: number
  /**
   * `true` = 这一代必须是密封的：非信封字节（含"魔数被剥掉"）一律拒绝。
   * 缺省 `false` = 直通（迁移期新旧数据共存）。接线层知道自己这一代开了加密时应当传 `true`，
   * 否则攻击者把魔数删掉就能把读取打回 sha256-only 路径（见 w5-4 报告的已知边界）。
   */
  requireSealed?: boolean
}

export type SnapshotRewrapContext = {
  /** 新密钥版本（必填）。 */
  toKeyVersion: string
  /** 旧密钥版本；缺省取头部记录的那个（正常路径都走缺省）。 */
  fromKeyVersion?: string
  /** 缺省沿用头部记录的迭代次数，避免轮换顺手降级。 */
  iterations?: number
}

/**
 * 一代的封装会话（W6-A 接线层用）：**同一代的全部 blob 共用同一个盐与同一条 KEK 缓存条目**。
 * 由 `createSnapshotSealSession` 造出来，不直接对外暴露构造细节。
 */
export type SnapshotSealSession = {
  readonly generation: number
  /** `null` = 密钥环里没有当前版本：全部直通明文（字节与接线前完全一致）。 */
  readonly keyVersion: string | null
  /** 本代共用的盐；未启用密钥时为空数组。 */
  readonly salt: Uint8Array
  /** `true` = 这一代必须密封：读回时非信封字节一律拒绝（防"删掉魔数降级成 sha256-only"）。 */
  readonly requireSealed: boolean
  seal(plain: Uint8Array, subject: string): Promise<Uint8Array>
  open(bytes: Uint8Array, subject: string): Promise<Uint8Array>
}

/** 接线层交给 IDB 后端的密钥端口（`SecureStorePort` + `CryptoPort`，两者都由调用方注入）。 */
export type SnapshotCryptoOptions = {
  /** 密钥材料来源；**不从本模块读 localStorage**。 */
  store: SecureStorePort
  /** 密码学原语。 */
  crypto: CryptoPort
  /** 显式指定密钥版本（缺省读密钥环的当前版本）。 */
  keyVersion?: string
  /** 缺省 `DEFAULT_PBKDF2_ITERATIONS`。 */
  iterations?: number
  /** 复用外部 KEK 缓存（多个后端共享同一份 KEK 时用）；缺省每次接线建一个新的。 */
  kekCache?: SnapshotKekCache
  /** 新建缓存时的条目上界。 */
  kekCacheEntries?: number
}

/** 按代取封装会话 + 观测值。未注入密钥端口时 `enabled=false`（全层直通明文）。 */
export type SnapshotCryptoWiring = {
  readonly enabled: boolean
  session(scope: string, generation: number): Promise<SnapshotSealSession>
  /** 丢弃某个 scope（backupId）的会话；提交 / 丢弃 / 换代后调用，保证会话表有界。 */
  forget(scope: string): void
  stats(): SnapshotKekCacheStats & { sessions: number }
}

/** 信封头部的可读视图（`describeSealedSnapshot` 的返回，不含任何密钥材料）。 */
export type SnapshotBlobHeader = {
  headerVersion: number
  cipher: 'aes-256-gcm'
  kdf: 'pbkdf2-sha256'
  iterations: number
  keyVersion: string
  /** 这份 blob 绑定的对象 id（manifest 记录是 {@link SNAPSHOT_MANIFEST_SUBJECT}）。 */
  subject: string
  generation: number
  plainLength: number
  /** 头部字节数（密文段从它开始）。 */
  headerLength: number
}
