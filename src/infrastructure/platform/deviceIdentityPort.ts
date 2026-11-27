/**
 * DeviceIdentityPort —— 设备标识的统一端口（11 §6「DeviceIdentity / Diagnostics」）。
 *
 * 要守住的是一条**诚实性**约束，不是功能约束：
 *
 *   > 不伪造跨平台同一设备指纹。
 *
 * Android 侧历史上有一个自研 `DeviceFingerprintPlugin`（见 README 的迁移表）。把它的硬件字段
 * 直接搬到 Web / iOS，会得到一个「看起来能跨端认出同一台手机」的假指纹：iOS 拿不到 Android 的
 * IMEI/序列号，Web 更拿不到 —— 最后只能靠拼接 UA + 屏幕尺寸去猜，猜错就把两个用户并成一个账号。
 * 所以本端口：
 *   1. 返回类型里 `crossPlatformFingerprint` 是**恒为 false 的字面量**，想返回 true 编译不过；
 *   2. 任何来源（含注入的原生桥）只要带回 `idfv` / `imei` / `androidId` / `serial` 这类
 *      跨平台可关联的硬件字段，{@link assertNoCrossPlatformFingerprint} 直接抛 `forged-fingerprint`；
 *   3. `source` + `scope` 如实说明「这个 id 是什么范围里唯一」：Web 是站点来源内的本地随机值
 *      （清站点数据就丢），原生是安装级密钥。**不把它们说成同一件事**。
 */
import type { Capability } from './capability.js'

export const DEVICE_IDENTITY_PORT = 'deviceIdentityPort'

/** id 的来源。文案与 README 的迁移表一一对应 */
export type DeviceIdentitySource =
  /** 原生平台密钥 / 安装级存储（Android 自研插件迁移后的 Expo Module） */
  | 'platform-keystore'
  /** Web 站点本地存储（localStorage）：不是设备级，换浏览器 / 清站点数据就没了 */
  | 'web-site-storage'

/** 唯一性范围：说清「这个 id 在多大范围里唯一」，避免上层当成设备指纹用 */
export type DeviceIdentityScope =
  /** 安装级：同一台设备的同一次安装 */
  | 'app-install'
  /** 站点来源级：同一浏览器 + 同一 origin */
  | 'site-origin'

export type DeviceIdentity = {
  readonly deviceId: string
  readonly source: DeviceIdentitySource
  readonly scope: DeviceIdentityScope
  /** 恒为 false：本端口不提供、也不允许上游伪造跨平台同一指纹 */
  readonly crossPlatformFingerprint: false
}

export type DeviceIdentityErrorKind =
  /** 能力缺失（既没有原生桥也没有可写存储） */
  | 'blocked'
  /** 来源带回了跨平台硬件指纹字段 */
  | 'forged-fingerprint'
  /** 读到的 / 生成出来的 id 不符合服务端白名单（8–128 位 `[A-Za-z0-9._:-]`） */
  | 'invalid-device-id'
  /** 存储不可写（隐私模式 / 配额满）：设备码丢了就等于丢账号，必须报出来而不是静默重建 */
  | 'storage-unavailable'

export class DeviceIdentityError extends Error {
  readonly kind: DeviceIdentityErrorKind

  constructor(kind: DeviceIdentityErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'DeviceIdentityError'
    this.kind = kind
  }
}

/** 与服务端同一份约束（8–128 位，字符集 `[A-Za-z0-9._:-]`） */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/

/**
 * 禁止出现在设备身份里的字段（归一化后比较：去分隔符、转小写）。
 *
 * 名单只收**跨平台可关联**的硬件/广告标识。`deviceId` 本身不在名单里 —— 那是我们自己的随机值；
 * 一旦出现 `androidId` / `idfv`，就说明有实现想拼一个「同一台设备」的指纹。
 */
export const FORBIDDEN_IDENTITY_KEYS: readonly string[] = [
  'idfv',
  'idfa',
  'advertisingid',
  'adid',
  'oaid',
  'imei',
  'meid',
  'androidid',
  'macaddress',
  'serial',
  'serialnumber',
  'hardwareid',
  'devicefingerprint',
  'fingerprint',
  'udid',
]

const normalizeKey = (key: string): string => key.replace(/[_\-. \s]/g, '').toLowerCase()

const FORBIDDEN_LOOKUP = new Set(FORBIDDEN_IDENTITY_KEYS)

/**
 * 深度扫描：出现任何禁止字段就抛 `forged-fingerprint`。
 *
 * 走一遍整棵对象（不只是顶层）是因为原生桥的返回值常常是 `{ device: { androidId } }` 这种嵌套形状；
 * 只看顶层会漏掉。用 Set 记已访问对象，防止自引用死循环。
 */
export const assertNoCrossPlatformFingerprint = (value: unknown, path = 'identity'): void => {
  const visited = new Set<object>()
  const walk = (node: unknown, where: string): void => {
    if (node === null || typeof node !== 'object') {
      return
    }
    if (visited.has(node)) {
      return
    }
    visited.add(node)
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_LOOKUP.has(normalizeKey(key))) {
        throw new DeviceIdentityError(
          'forged-fingerprint',
          `${where}.${key} 是跨平台可关联的硬件指纹字段；端口不允许采集，也不允许把它拼成「同一台设备」`
        )
      }
      walk(child, `${where}.${key}`)
    }
  }
  walk(value, path)
}

/**
 * 构造身份的**唯一**出口：先校验 id，再用禁止字段扫描兜一遍结果。
 *
 * 为什么扫描自己刚构造出来的对象：`crossPlatformFingerprint: false` 只挡住了「声明」，挡不住
 * 「实现在别处塞了 idfv」。两个检查都留着，成本是一次 15 项比对。
 */
export const makeDeviceIdentity = (input: {
  deviceId: string
  source: DeviceIdentitySource
  scope: DeviceIdentityScope
}): DeviceIdentity => {
  const deviceId = input.deviceId.trim()
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new DeviceIdentityError(
      'invalid-device-id',
      `设备码不符合服务端约束（8–128 位 [A-Za-z0-9._:-]）：${deviceId.slice(0, 16)}`
    )
  }
  const identity: DeviceIdentity = {
    deviceId,
    source: input.source,
    scope: input.scope,
    crossPlatformFingerprint: false,
  }
  assertNoCrossPlatformFingerprint(identity)
  return identity
}

export interface DeviceIdentityPort {
  capability(): Capability
  /** 读（必要时创建）本机设备码。失败一律抛 DeviceIdentityError，不返回空串占位 */
  read(): Promise<DeviceIdentity>
  /** 用户主动重置（换机 / 怀疑泄露）。旧 id 作废，返回新的身份 */
  rotate(): Promise<DeviceIdentity>
}

/** 端口对象上允许出现的方法名 */
export const DEVICE_IDENTITY_PORT_METHODS: readonly string[] = ['capability', 'read', 'rotate']
