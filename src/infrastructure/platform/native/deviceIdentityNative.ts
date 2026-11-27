/**
 * DeviceIdentityPort 的 Android 原生适配器 —— 旧 `DeviceFingerprintPlugin.java` 的端口化（W11-04）。
 *
 * 老用户的**账号身份**就钉在这一串十六进制上：
 *
 *     deviceFp = sha256( ANDROID_ID.trim().toLowerCase(Locale.US) + getPackageName() )
 *                → 64 位**小写**十六进制
 *
 * 少一个 `trim()`、把包名拼在 ANDROID_ID 前面、或者输出大写十六进制，都会让**所有老用户
 * 变成新用户**：服务端拿这枚指纹还原账号 / 判「新人」（#243 / #264 / #395）。所以算法在本文件里
 * 是一个**可单独调用的纯函数** {@link javaDeviceFingerprint}，用例按 Java 源码里的算式逐字节核对，
 * 而不是「看起来一样」。另有两条更硬的证据链（`tests/unit/w11-04-android-native-modules.test.mjs`
 * 里用到）：`src/services/invite/fingerprint.ts` 的 `CONSTANT_DEVICE_FP_VALUES` 是**旧实现**
 * 对当前包名算出来的两个固定摘要（空 ANDROID_ID、老设备常量 ANDROID_ID），本文件的算法必须
 * 现算出同样的两串 —— 那两串不是本文件生成的，因此不会跟着本文件的错误一起漂移。
 *
 * 三条与旧插件一致的纪律（照抄注释，语义不改）：
 *   1. **先哈希再出去**：明文 ANDROID_ID 不出现在任何返回值、日志、错误文案里；
 *   2. **拿不到就是拿不到**：缺失 / 老设备常量 / 形状不对 / 常量摘要，一律抛错，不猜、不兜底
 *      （旧插件是 `available:false` + reason；端口没有「没有值」这条路，所以这里换成抛错 +
 *      原因文案 —— 上层照旧走「无指纹 → 纯 IP 限流」的降级，而不是拿到一个假身份）；
 *   3. **MediaDrm 只当强度位**：Widevine 密钥箱状态会随系统升级 / 恢复出厂变化，拌进哈希会让
 *      同一台机器突然变成「新设备」，等于白送一次新人额度。所以它不参与哈希，本文件也不碰它。
 *
 * 原生模块句柄**由组合根注入**（不在本文件 `registerPlugin` / `requireNativeModule`）：
 * 纯 Node 单测能塞假句柄，不需要装 Expo / Capacitor，也不会因为「宿主没装」而在 import 期炸。
 *
 * 两种句柄形状，都支持（同时在的时候**互相校验**，见 {@link createNativeDeviceIdentityPort}）：
 *   · `deviceFingerprint()` —— 旧插件同名方法：原生侧算好摘要，原始 ANDROID_ID 不出原生（**推荐**）；
 *   · `androidId()` —— 迁移期句柄：把原始 ANDROID_ID 交给 TS 侧哈希。它存在的理由只有一个：
 *     让「算法是否逐字节一致」这件事在仓库内可被用例证伪。生产接线应优先实现前者，
 *     后者在 Expo Module 里可以干脆不提供（提供了也只在本进程内用一次，不外传）。
 */
import { isConstantDeviceFp, interpretFingerprint, DEVICE_FP_PATTERN } from '../../../services/invite/fingerprint.js'
import {
  capabilityAvailable,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from '../capability.js'
import {
  assertNoCrossPlatformFingerprint,
  DEVICE_IDENTITY_PORT,
  DeviceIdentityError,
  makeDeviceIdentity,
  type DeviceIdentity,
  type DeviceIdentityPort,
} from '../deviceIdentityPort.js'

/**
 * 老设备（Android 8.0 之前）上人人相同的 ANDROID_ID。
 * 它不是标识而是**常量**：拿它算指纹等于给所有这类机器发同一枚指纹，比没有指纹更坏
 * （#395 的线上事故就是这么来的），所以当「没有」处理。
 */
export const ANDROID_ID_PLACEHOLDER = '9774d56d682e549c'

/** SHA-256 的 64 个轮常量（FIPS 180-4）。手写而不引第三方库：这里不值得为一段哈希多一个依赖。 */
const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits))

/**
 * 字符串 → UTF-8 字节。手写而不用 `TextEncoder`：Hermes / 老 WebView 上它不一定存在，
 * 而这段代码是「用来保证跨实现逐字节一致」的，不能依赖运行时的新 API。
 */
const utf8Bytes = (text: string): number[] => {
  const bytes: number[] = []
  // for...of 按码点迭代：代理对不会被拆成两个「半个字符」，UTF-8 编码才不会错。
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      )
    }
  }
  return bytes
}

/**
 * SHA-256 → 64 位小写十六进制。
 *
 * 与 Java 的 `Character.forDigit(unsigned >>> 4, 16)` 等价（都是小写）：大写会被
 * `DEVICE_FP_PATTERN` 与旧 JS 侧的 `normalizeDeviceFp` 一起当「形状不对」丢掉，
 * 表现是「所有老用户突然没有指纹」—— 一个非常安静的故障。
 */
export const sha256Hex = (text: string): string => {
  const bytes = utf8Bytes(text)
  const bitLength = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) {
    bytes.push(0)
  }
  // 64 位大端长度。ANDROID_ID（16 字符）+ 包名永远远小于 2^32 位，高 32 位恒为 0。
  bytes.push(
    0,
    0,
    0,
    0,
    (bitLength >>> 24) & 0xff,
    (bitLength >>> 16) & 0xff,
    (bitLength >>> 8) & 0xff,
    bitLength & 0xff
  )
  const h: number[] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]
  const w = new Array<number>(64).fill(0)
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] =
        (bytes[offset + i * 4] << 24) |
        (bytes[offset + i * 4 + 1] << 16) |
        (bytes[offset + i * 4 + 2] << 8) |
        bytes[offset + i * 4 + 3]
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h[0]
    let b = h[1]
    let c = h[2]
    let d = h[3]
    let e = h[4]
    let f = h[5]
    let g = h[6]
    let hh = h[7]
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) | 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) | 0
      hh = g
      g = f
      f = e
      e = (d + temp1) | 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) | 0
    }
    h[0] = (h[0] + a) | 0
    h[1] = (h[1] + b) | 0
    h[2] = (h[2] + c) | 0
    h[3] = (h[3] + d) | 0
    h[4] = (h[4] + e) | 0
    h[5] = (h[5] + f) | 0
    h[6] = (h[6] + g) | 0
    h[7] = (h[7] + hh) | 0
  }
  return h.map((value) => (value >>> 0).toString(16).padStart(8, '0')).join('')
}

/** 只含可见 ASCII：只有这种输入才能保证 JS 与 Java `Locale.US` 的小写映射逐字节相同 */
const ASCII_PRINTABLE = /^[!-~]*$/

/**
 * **旧 Java 插件的设备指纹算法** —— 这一行就是老用户的身份，改一个字符都不行。
 *
 * Java 原文（`DeviceFingerprintPlugin.java` 的 `deviceFingerprint`）：
 *   `raw.trim().toLowerCase(Locale.US)` → `sha256Hex(androidId + getContext().getPackageName())`
 *
 * 三条注意：
 *   · `trim()` 在哈希**之前**：带空白的 ANDROID_ID 与不带的必须算成同一枚（旧实现如此）；
 *   · 小写化只对 ASCII 的等价性有保证。非 ASCII 输入上 JS 的 `toLowerCase()` 与
 *     Java 的 `Locale.US` 映射可能差一个字符 —— 那就不是「同一枚指纹」了，所以**拒绝**而不是猜；
 *   · 包名不参与大小写归一（Java 侧是原样拼接）。
 */
export const javaDeviceFingerprint = (androidId: string, packageName: string): string => {
  const normalized = androidId.trim().toLowerCase()
  if (!ASCII_PRINTABLE.test(normalized)) {
    throw new DeviceIdentityError(
      'blocked',
      'ANDROID_ID 含非 ASCII 字符：无法保证与 Java toLowerCase(Locale.US) 逐字节一致，拒绝据此生成设备身份'
    )
  }
  return sha256Hex(normalized + packageName)
}

/** 原生指纹模块的最小形状（对应旧 `DeviceFingerprint` 插件 → Expo Module） */
export type DeviceFingerprintModule = {
  /** 旧插件同名方法：`{ available, deviceFp, strength, source }` 或 `{ available: false, reason }` */
  deviceFingerprint?(): Promise<unknown>
  /** 迁移期句柄：原始 ANDROID_ID（只在本进程内哈希一次，不进返回值 / 日志 / 错误文案） */
  androidId?(): Promise<unknown>
  /** 换新身份（只有未来的 Expo Module 才可能有；旧插件没有这个方法） */
  rotate?(): Promise<unknown>
}

export type NativeDeviceIdentityOptions = {
  /** null = 没有注入原生指纹模块（能力 blocked，不猜、不兜底） */
  module: DeviceFingerprintModule | null
  /**
   * 包名（`config/appIdentity.json` 的 `applicationId`，全仓唯一真源），由组合根注入。
   * 它参与哈希：**猜错包名等于换掉所有老用户的账号身份**，所以缺 / 非法一律阻断。
   */
  packageName: string
}

/** Android 包名：至少两段、每段字母开头（`com.example.app`）。猜不得。 */
const PACKAGE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

const requirePackageName = (packageName: string): string => {
  const value = packageName.trim()
  if (!PACKAGE_NAME_PATTERN.test(value)) {
    throw new DeviceIdentityError(
      'blocked',
      `包名不合法或缺失（${value === '' ? '空串' : value}）：设备指纹里含包名，猜错等于把所有老用户换成新用户`
    )
  }
  return value
}

/** 摘要校验：形状 + 常量两道；过不了就当「没有身份」，绝不把占位值当身份交出去 */
const requireDigest = (value: unknown, where: string): string => {
  const fp = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!DEVICE_FP_PATTERN.test(fp)) {
    throw new DeviceIdentityError('invalid-device-id', `${where} 不是 64 位小写十六进制摘要：拒绝当作设备身份`)
  }
  if (isConstantDeviceFp(fp)) {
    throw new DeviceIdentityError(
      'invalid-device-id',
      `${where} 是常量摘要（所有同类设备相同）：拒绝当作设备身份，否则会把无关设备并成一个账号`
    )
  }
  return fp
}

/** 摘要 → 端口身份。唯一出口走 `makeDeviceIdentity`（它自己还会扫一遍禁止字段）。 */
const identityOf = (digest: string): DeviceIdentity =>
  makeDeviceIdentity({ deviceId: digest, source: 'platform-keystore', scope: 'app-install' })

/** 旧插件形状的返回 → 身份 */
const identityOfPluginShape = (raw: unknown): DeviceIdentity => {
  // 原生桥返回值一律当**不可信数据**：先查它有没有偷偷带回 androidId / imei / idfv 之类
  assertNoCrossPlatformFingerprint(raw, 'deviceFingerprint')
  const read = interpretFingerprint(raw)
  if (!read.available) {
    throw new DeviceIdentityError(
      'blocked',
      `原生指纹不可用（${read.reason}）：按「没有指纹」处理，不猜、不兜底`
    )
  }
  return identityOf(read.fp)
}

/** 原始 ANDROID_ID → 身份（TS 侧按 Java 算法哈希） */
const identityOfAndroidId = (raw: unknown, packageName: string): DeviceIdentity => {
  const androidId = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (androidId === '') {
    throw new DeviceIdentityError('blocked', '系统没给 ANDROID_ID（android_id_missing）：按没有指纹处理')
  }
  if (androidId === ANDROID_ID_PLACEHOLDER) {
    throw new DeviceIdentityError(
      'blocked',
      'ANDROID_ID 是老设备上人人相同的常量（android_id_placeholder）：拿它算指纹会把这类机器发成同一枚，比没有更坏'
    )
  }
  return identityOf(requireDigest(javaDeviceFingerprint(androidId, packageName), 'TS 侧算出的摘要'))
}

export const createNativeDeviceIdentityPort = (options: NativeDeviceIdentityOptions): DeviceIdentityPort => {
  const module = options.module
  /** 每次现算：包名 / 模块可能在组合根里被换过（测试与多 profile 拼装都会） */
  const capability = (): Capability => {
    if (module === null) {
      return capabilityBlocked('missing-bridge', '没有注入 DeviceFingerprint 原生模块：取不到稳定设备身份')
    }
    if (!PACKAGE_NAME_PATTERN.test(options.packageName.trim())) {
      return capabilityBlocked('missing-bridge', '没有注入合法包名（config/appIdentity.json 的 applicationId）')
    }
    if (typeof module.deviceFingerprint !== 'function' && typeof module.androidId !== 'function') {
      return capabilityBlocked('missing-bridge', '原生模块既没有 deviceFingerprint() 也没有 androidId()')
    }
    return capabilityAvailable('指纹来源：Settings.Secure.ANDROID_ID + 包名（sha256，64 位小写十六进制）')
  }
  const readIdentity = async (): Promise<DeviceIdentity> => {
    requireCapability(DEVICE_IDENTITY_PORT, capability())
    if (module === null) {
      // 走不到（capability 已挡），保留这一跳是为了不写非空断言
      throw new DeviceIdentityError('blocked', '没有注入 DeviceFingerprint 原生模块')
    }
    const packageName = requirePackageName(options.packageName)
    const found: { readonly where: string; readonly digest: string }[] = []
    if (typeof module.deviceFingerprint === 'function') {
      const raw = await module.deviceFingerprint()
      found.push({ where: '原生 deviceFingerprint()', digest: identityOfPluginShape(raw).deviceId })
    }
    if (typeof module.androidId === 'function') {
      const raw = await module.androidId()
      found.push({ where: 'TS 侧 sha256(ANDROID_ID + 包名)', digest: identityOfAndroidId(raw, packageName).deviceId })
    }
    if (found.length === 0) {
      throw new DeviceIdentityError('blocked', '原生模块没有提供任何可用来源：取不到设备身份')
    }
    // 两条来源都在时必须**一致**：不一致说明算法已经漂移（或有人换了包名），
    // 这种时候无论挑哪一个都可能把老用户变成新用户，所以拒绝而不是二选一。
    const first = found[0]
    for (const item of found) {
      if (item.digest !== first.digest) {
        throw new DeviceIdentityError(
          'invalid-device-id',
          `两条来源的摘要不一致（${first.where} ≠ ${item.where}）：算法漂移，拒绝用其中一个冒充老用户身份`
        )
      }
    }
    return identityOf(first.digest)
  }
  return {
    capability,
    read: readIdentity,
    async rotate(): Promise<DeviceIdentity> {
      requireCapability(DEVICE_IDENTITY_PORT, capability())
      if (module === null) {
        throw new DeviceIdentityError('blocked', '没有注入 DeviceFingerprint 原生模块')
      }
      const rotateFromNative = module.rotate
      if (rotateFromNative === undefined) {
        // 旧插件没有这条能力，而且**不该**在客户端伪造：指纹由系统 ANDROID_ID 派生，
        // 客户端「换一个」等于凭空造一个新账号。「换机 / 怀疑泄露」走服务端解绑。
        throw new DeviceIdentityError(
          'blocked',
          '设备指纹由系统 ANDROID_ID 派生，客户端无法重置；换机或怀疑泄露请走服务端解绑，不要在这里伪造新身份'
        )
      }
      const raw = await rotateFromNative()
      if (typeof raw === 'string') {
        return identityOf(requireDigest(raw, '原生 rotate()'))
      }
      return identityOfPluginShape(raw)
    },
  }
}
