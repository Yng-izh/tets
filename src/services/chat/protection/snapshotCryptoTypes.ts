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

/** 密码学与密钥来源两个端口。同一次封装的 seal/open/rewrap 必须用同一对端口。 */
export type SnapshotCryptoDeps = {
  /** 密钥来源：当前版本 + 按版本取材料。真机后端见 `platform/secureStore*`。 */
  store: SecureStorePort
  /** 密码学原语：Web 端 `createWebCryptoPort()`，测试用 Node 端口。 */
  crypto: CryptoPort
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
