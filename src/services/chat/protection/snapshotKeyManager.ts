/**
 * 快照密钥管理器（W7-1）—— 把 W5-4 写好、W6-A 接进后端、但**生产上从来没打开过**的
 * 快照认证加密真正开机。
 *
 * 为什么需要它：`snapshotCrypto` / `idbBackends` / `restoreIdb` 全都已经接受 `SnapshotCryptoOptions`，
 * 而"密钥环里有没有 `snapshot.keyVersion`"决定那条路走加密还是直通明文。此前**没有任何代码写这个
 * key**，于是三个生产调用点（`guard.ts` / `backup.ts` 的 retention 与 restore）虽然都支持加密，
 * 实际执行的是"无参 → `enabled:false` → 逐字节明文"。本模块补的就是缺的那一环：**首次运行生成
 * 32 字节随机密钥并落进 `SecureStorePort`，之后每次只读**。
 *
 * 三条硬口径（对应 W7-1 验收）：
 *
 * 1. **失败关闭，绝不降级**。生成 / 写回 / 读回任何一步不成立都抛错 —— 不许"用空密钥"，
 *    不许"读不到就当没密钥"（那等于静默写明文），也不许"读不出来就重新生成"（那会让所有已落盘的
 *    密封代次永久打不开）。端口故障按 `SecureStorePort` 的失败分类（unavailable / denied / corrupt）
 *    照原样上抛，不吞成"没有密钥"。
 * 2. **不碰宿主能力的全局**。随机字节经注入的 `CryptoPort.getRandomBytes`（Web 端是
 *    `createWebCryptoPort()`），存储经注入的 `SecureStorePort`。只有"生产默认值"这一处
 *    （`openHostSnapshotSecureStore`）会去取宿主 `localStorage`，而且做了一次 `typeof` 判定、
 *    取不到就抛 `unavailable`（失败关闭），**不静默退回明文**。这一处是宿主能力调用点，
 *    `docs/capabilities/host.md` 的口径随之多一行，由文档 WP 重新对齐（见交付报告）。
 *    不借用 `apiConfig` 的出入口：那会把 `api` 层（以及它的构建期 `__API_ORIGIN__`）拖进
 *    快照保护这条路径，而保护层在无宿主存储的环境里必须失败关闭、而不是解析失败。
 * 3. **密钥只以字符串形式经过端口**。材料是 32 字节随机数的十六进制（64 个小写十六进制字符），
 *    不写日志、不进 manifest、不进代码；读回时严格校验格式，格式不对就是 `corrupt`，不猜。
 *
 * ── 与"迁移前的明文代次"的关系（向后兼容的边界，写在这里而不是只写在报告里）───────────────
 *
 * 开机之后，"某一代没有密封副本"有两种解释，必须区分（否则要么老数据读不了，要么删字段就能降级）：
 *
 *   - 早于 {@link SNAPSHOT_SEALED_FROM_STORE_KEY}（`snapshot.sealedFrom`）写下的代次 = 迁移前的明文代次，
 *     照旧按明文读（`requireSealed:false`，非 `JLENCSNP` 字节原样返回，这是模块既有语义）；
 *   - 晚于该标记的代次却没有密封副本 = 认证字段被剥掉，失败关闭（`manifest-unreadable`）。
 *
 * `snapshot.sealedFrom` **只由 {@link SnapshotKeyManager.ensureKey} 写**：直接注入密钥环（不经
 * `ensureKey`）的调用方没有这个标记，口径就回到"凡是没有密封副本就是被剥掉"（W6-A 的既有行为，
 * `w6a-snapshot-crypto-idb` 用例 5 钉着这条）。已知边界：能写 IDB 又能写宿主存储的攻击者可以同时
 * 清掉标记与密封副本，把某一代降级成"迁移前明文"—— 这与"能读到 WebView localStorage 就能拿到密钥"
 * 是同一档的攻击面（见 `platform/secureStoreSelection.ts` 的介质诚实说明），真机上要靠原生
 * Keystore/Keychain 才成立，本机 **NOT_RUN**。
 */

import type { CryptoPort } from '../history/encryptedArchive.js'
import { SecureStoreError, type SecureStorePort } from '../../platform/secureStore.js'
import {
  createSnapshotKeyRing,
  SNAPSHOT_KEY_MATERIAL_PREFIX,
  SNAPSHOT_KEY_VERSION_STORE_KEY,
  SNAPSHOT_SEALED_ALGORITHM,
  SNAPSHOT_SEALED_FROM_STORE_KEY,
  type SnapshotCryptoOptions,
} from './snapshotCrypto.js'

/** 首次自动生成时使用的密钥版本。轮换 = 换版本号（旧密文按头部记录的版本仍可解）。 */
export const SNAPSHOT_DEFAULT_KEY_VERSION = 'v1'

/** 密钥材料长度（AES-256 的密钥长度；与 `snapshotCrypto` 的 KEY_LENGTH 同值，独立写一份是为了不 import 私有常量）。 */
export const SNAPSHOT_KEY_MATERIAL_BYTES = 32

const MATERIAL_HEX_LENGTH = SNAPSHOT_KEY_MATERIAL_BYTES * 2
const MATERIAL_PATTERN = new RegExp(`^[0-9a-f]{${MATERIAL_HEX_LENGTH}}$`)

/** 密钥环的只读快照（材料不得被调用方修改后写回；本模块只读不写）。 */
export type SnapshotKeyRingView = {
  keyVersion: string
  material: Uint8Array
  /** 密封起点；未写标记时为 `null`（= 调用方没经 `ensureKey`，口径见文件头）。 */
  sealedFrom: number | null
}

export type SnapshotKeyProvisionResult = {
  keyVersion: string
  /** `true` = 本次运行刚生成（首次开机）；`false` = 复用既有材料。 */
  created: boolean
  sealedFrom: number
}

export type SnapshotKeyManager = {
  /** 密钥环里有可用的当前版本 + 材料（端口故障照原样上抛，不吞成 false）。 */
  hasKey(): Promise<boolean>
  /** 读现有密钥；没有就生成一把并落盘。任何一步不成立都抛错（失败关闭）。 */
  ensureKey(): Promise<SnapshotKeyProvisionResult>
  /** 读出当前版本与材料；没有配置返回 `null`。 */
  loadKeyRing(): Promise<SnapshotKeyRingView | null>
}

export type SnapshotKeyManagerDeps = {
  /** 密钥材料来源。真机后端是 Keystore / Keychain，Web 是 `localStorage`（见介质诚实说明）。 */
  store: SecureStorePort
  /** 随机来源：`createWebCryptoPort()`（Web）/ Node 端口（单测）。本模块不直接碰 `crypto`。 */
  crypto: Pick<CryptoPort, 'getRandomBytes'>
  /** 要保证的密钥版本；缺省 {@link SNAPSHOT_DEFAULT_KEY_VERSION}。 */
  keyVersion?: string
  /** 时间来源（写 `snapshot.sealedFrom` 用）；注入以便测试可预期。 */
  now?: () => number
}

/** 生产接线用的一组端口（由调用方注入，便于单测塞替身）。 */
export type SnapshotCryptoProvisionOptions = {
  store?: SecureStorePort
  crypto?: CryptoPort
  keyVersion?: string
  iterations?: number
}

const toHex = (bytes: Uint8Array): string => {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

const fromHex = (text: string): Uint8Array => {
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

const assertMaterial = (raw: string, keyVersion: string): Uint8Array => {
  if (!MATERIAL_PATTERN.test(raw)) {
    // 不猜、不修补、不重新生成：读出来不是我们写下的形状，说明介质被改过或写坏了。
    throw new SecureStoreError('corrupt', `snapshot key material for "${keyVersion}" is not ${SNAPSHOT_KEY_MATERIAL_BYTES} bytes of hex`)
  }
  return fromHex(raw)
}

/**
 * 生成 32 字节密钥材料。
 *
 * 失败关闭：随机源抛错照原样上抛；返回长度不对或全零（`getRandomValues` 被替身写坏时才会出现）
 * 一律抛错 —— **不允许**在这里"补一个空密钥"继续往下走。
 */
const generateMaterial = (crypto: Pick<CryptoPort, 'getRandomBytes'>): string => {
  const bytes = crypto.getRandomBytes(SNAPSHOT_KEY_MATERIAL_BYTES)
  if (!(bytes instanceof Uint8Array) || bytes.length !== SNAPSHOT_KEY_MATERIAL_BYTES) {
    throw new SecureStoreError('unavailable', 'snapshot key generation returned the wrong number of bytes')
  }
  let nonZero = false
  for (const byte of bytes) {
    if (byte !== 0) {
      nonZero = true
      break
    }
  }
  if (!nonZero) {
    throw new SecureStoreError('unavailable', 'snapshot key generation returned an all-zero key')
  }
  return toHex(bytes)
}

export const createSnapshotKeyManager = (deps: SnapshotKeyManagerDeps): SnapshotKeyManager => {
  const targetVersion = deps.keyVersion ?? SNAPSHOT_DEFAULT_KEY_VERSION
  const now = deps.now ?? Date.now
  const materialKeyOf = (version: string): string => `${SNAPSHOT_KEY_MATERIAL_PREFIX}${version}`

  const readVersion = async (): Promise<string | null> => {
    const raw = await deps.store.get(SNAPSHOT_KEY_VERSION_STORE_KEY)
    return raw === null || raw === '' ? null : raw
  }

  const readMaterial = async (version: string): Promise<Uint8Array | null> => {
    const raw = await deps.store.get(materialKeyOf(version))
    return raw === null ? null : assertMaterial(raw, version)
  }

  const readSealedFrom = async (): Promise<number | null> => {
    const raw = await deps.store.get(SNAPSHOT_SEALED_FROM_STORE_KEY)
    if (raw === null || raw === '') {
      return null
    }
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  }

  /** 写材料并读回确认。写失败 / 读回不一致都抛错 —— 绝不"当它写成功了"继续跑。 */
  const writeMaterial = async (version: string, hex: string): Promise<void> => {
    await deps.store.set(materialKeyOf(version), hex)
    const readBack = await readMaterial(version)
    if (readBack === null || toHex(readBack) !== hex) {
      throw new SecureStoreError('unavailable', `snapshot key material for "${version}" did not persist`)
    }
  }

  const writeSealedFrom = async (): Promise<number> => {
    const stamp = now()
    await deps.store.set(SNAPSHOT_SEALED_FROM_STORE_KEY, String(stamp))
    const readBack = await readSealedFrom()
    if (readBack === null) {
      throw new SecureStoreError('unavailable', 'snapshot seal epoch did not persist')
    }
    return readBack
  }

  const loadKeyRing = async (): Promise<SnapshotKeyRingView | null> => {
    const version = await readVersion()
    if (version === null) {
      return null
    }
    const material = await readMaterial(version)
    if (material === null) {
      throw new SecureStoreError('corrupt', `snapshot key version "${version}" has no key material`)
    }
    return { keyVersion: version, material, sealedFrom: await readSealedFrom() }
  }

  const hasKey = async (): Promise<boolean> => (await loadKeyRing()) !== null

  const ensureKey = async (): Promise<SnapshotKeyProvisionResult> => {
    const current = await readVersion()
    if (current !== null) {
      const existing = await readMaterial(current)
      if (existing === null) {
        // 指针在、材料不在：介质被改过 / 写到一半。**不重新生成**（否则既有密封代次全部作废）。
        throw new SecureStoreError('corrupt', `snapshot key version "${current}" has no key material`)
      }
      const sealedFrom = (await readSealedFrom()) ?? (await writeSealedFrom())
      return { keyVersion: current, created: false, sealedFrom }
    }
    // 版本指针缺失但目标版本的材料在：说明上次写完材料就中断了。复用材料（缺失指针 ≠ 缺密钥），
    // 材料才是密钥的身份；重新生成会让已经落盘的密封代次永久打不开。
    const orphan = await readMaterial(targetVersion)
    const hex = orphan === null ? generateMaterial(deps.crypto) : toHex(orphan)
    if (orphan === null) {
      await writeMaterial(targetVersion, hex)
    }
    // 先材料、后指针：任何中间崩溃都只会留下"有材料没指针"，下次按上面那条复用，不会出现"有指针没材料"。
    await deps.store.set(SNAPSHOT_KEY_VERSION_STORE_KEY, targetVersion)
    const pointerBack = await readVersion()
    if (pointerBack !== targetVersion) {
      throw new SecureStoreError('unavailable', 'snapshot key version pointer did not persist')
    }
    const sealedFrom = (await readSealedFrom()) ?? (await writeSealedFrom())
    return { keyVersion: targetVersion, created: orphan === null, sealedFrom }
  }

  return { hasKey, ensureKey, loadKeyRing }
}

// ─────────────────────────────── 生产接线：端口 + manifest 声明 ───────────────────────────────

/** 宿主 `localStorage` 的形状（`createWebSecureStore` 要的 `StorageLike`）。 */
type HostStorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key(index: number): string | null
  readonly length: number
}

/**
 * 取宿主 `localStorage`，取不到就抛 `unavailable`（**不静默退回明文**）。
 *
 * 覆盖的情形：Node / SSR（没有全局）、隐私模式与策略禁用（先有对象后抛错）、宿主把它换成空壳
 * （方法缺失）。只做一次 `typeof` + 方法存在性判定，不去 `window` 上绕，也不 try/catch 之后
 * 当成"没有密钥"——那等于静默写明文，是本模块最不能犯的错。
 */
const hostStorage = (): HostStorageLike => {
  const candidate = (globalThis as { localStorage?: Partial<HostStorageLike> }).localStorage
  if (
    candidate === undefined ||
    typeof candidate.getItem !== 'function' ||
    typeof candidate.setItem !== 'function' ||
    typeof candidate.removeItem !== 'function' ||
    typeof candidate.key !== 'function'
  ) {
    throw new SecureStoreError('unavailable', 'host localStorage is not available for snapshot keys')
  }
  return candidate as HostStorageLike
}

/**
 * 生产默认的密钥存储：宿主 `localStorage` + 快照密钥命名空间（`chat-demo:secure:snapshot.*`）。
 *
 * 命名空间与全应用共用一份（`SECURE_STORE_PREFIX`）：以后换 Keystore / Keychain 后端时，
 * 快照密钥跟着一起搬，不需要再改调用点。
 *
 * `keys()` 明确抛 `unavailable` 而不是返回空数组：本端口没有枚举能力，返回 `[]` 会撒谎
 * （"当前没有逻辑 key"），而快照路径也从不需要枚举。
 */
export const openHostSnapshotSecureStore = async (): Promise<SecureStorePort> => {
  const storage = hostStorage()
  const [{ createWebSecureStore }, { SECURE_STORE_PREFIX }] = await Promise.all([
    import('../../platform/secureStoreWeb.js'),
    import('../../platform/secureStoreSelection.js'),
  ])
  const port = createWebSecureStore({ storage, prefix: SECURE_STORE_PREFIX })
  return {
    get: (key) => port.get(key),
    set: (key, value) => port.set(key, value),
    remove: (key) => port.remove(key),
    keys: async () => {
      throw new SecureStoreError('unavailable', 'snapshot key store cannot enumerate host storage keys')
    },
  }
}

const webCryptoPort = async (): Promise<CryptoPort> => {
  const { createWebCryptoPort } = await import('../history/encryptedArchiveWebCrypto.js')
  return createWebCryptoPort()
}

/**
 * 生产入口：**先确保密钥存在**，再返回可直接塞进 `SnapshotCryptoOptions` 的端口包。
 *
 * 调用方（`guard.ts` / `backup.ts`）拿到它就算"开机"：后端看到密钥环里有 `snapshot.keyVersion`
 * 就会给这一代生成盐、封对象、落 `manifestSealed`，并把 `manifest.encryption` 写成 `AES-256-GCM`。
 * 拿不到密钥时本函数抛错 —— 破坏性操作因此不会执行（失败关闭），而不是退回明文。
 */
export const openSnapshotCryptoOptions = async (
  options: SnapshotCryptoProvisionOptions = {}
): Promise<SnapshotCryptoOptions> => {
  const crypto = options.crypto ?? (await webCryptoPort())
  const store = options.store ?? (await openHostSnapshotSecureStore())
  const manager = createSnapshotKeyManager({ store, crypto, keyVersion: options.keyVersion })
  const { keyVersion } = await manager.ensureKey()
  return options.iterations === undefined
    ? { store, crypto, keyVersion }
    : { store, crypto, keyVersion, iterations: options.iterations }
}

/**
 * 一代 manifest 的 `encryption` 声明（**据实**写，不是装饰）。
 *
 * `openIdbSnapshotPort` 的 `encryption` 依赖项就收这个惰性取值函数：写 manifest 时先读密钥环的
 * 当前版本 —— 有版本就是密封代次（`AES-256-GCM` / 该版本），没有就是明文（`none` / `null`）。
 * 读不出来（端口故障）照原样上抛：那一代会 capture 失败并丢弃，不会写下一份说谎的 manifest。
 */
export const snapshotEncryptionDeclaration = (
  options: SnapshotCryptoOptions
): (() => Promise<{ algorithm: string; keyVersion: string | null }>) => {
  return async () => {
    const version = options.keyVersion ?? (await createSnapshotKeyRing(options.store).currentKeyVersion())
    return version === null
      ? { algorithm: 'none', keyVersion: null }
      : { algorithm: SNAPSHOT_SEALED_ALGORITHM, keyVersion: version }
  }
}
