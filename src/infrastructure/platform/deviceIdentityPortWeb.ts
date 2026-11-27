/**
 * DeviceIdentityPort 的 Web 实现：站点本地存储 + （可选）原生桥。
 *
 * 刻意**不复用** `services/invite/device.ts` 的 `localStorageDeviceIdStorage()`：
 * 那份实现写入失败时静默吞掉（隐私模式 / 配额满），注释里写着「下次启动会重新生成」。
 * 对会话列表可以接受，对设备码不行 —— 设备码丢了等于丢账号。所以这里换成会抛
 * `storage-unavailable` 的存储，key 与生成算法仍复用同一份（`DEVICE_ID_STORAGE_KEY` /
 * `createDeviceId` / `isDeviceId`），不另立一份前缀。
 */
import {
  DEVICE_ID_STORAGE_KEY,
  createDeviceId,
  isDeviceId,
  type RandomBytes,
} from '../../services/invite/device.js'
import {
  DEVICE_IDENTITY_PORT,
  DeviceIdentityError,
  assertNoCrossPlatformFingerprint,
  makeDeviceIdentity,
  type DeviceIdentity,
  type DeviceIdentityPort,
} from './deviceIdentityPort.js'
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from './capability.js'

/** 身份存储的最小形状（`write` 允许同步抛错：localStorage 的配额错误就是抛出来的） */
export type IdentityStorage = {
  read(): string | null
  write(value: string): void | Promise<void>
}

/** 原生身份源：迁移后的 Expo Module（见 README 的迁移表）。`rotate` 表示要求换新 id */
export type NativeIdentitySource = (input: { rotate: boolean }) => Promise<unknown>

export type WebDeviceIdentityOptions = {
  /** undefined = 用 localStorage；null = 没有可写存储（能力 blocked） */
  storage?: IdentityStorage | null
  /** 原生身份源；undefined / null = 纯 Web（走站点存储） */
  nativeIdentity?: NativeIdentitySource | null
  /** 生成用的随机源（测试注入确定性实现） */
  randomBytes?: RandomBytes
}

/** localStorage 存储：读取失败当没有；**写入失败必须抛**（设备码属于账号凭据） */
export const browserIdentityStorage = (): IdentityStorage | null => {
  const store = (globalThis as { localStorage?: { getItem?: unknown; setItem?: unknown } }).localStorage
  if (store === undefined || typeof store.getItem !== 'function' || typeof store.setItem !== 'function') {
    return null
  }
  const localStorageLike = store as Pick<Storage, 'getItem' | 'setItem'>
  return {
    read: () => {
      try {
        return localStorageLike.getItem(DEVICE_ID_STORAGE_KEY)
      } catch {
        return null
      }
    },
    write: (value) => {
      try {
        localStorageLike.setItem(DEVICE_ID_STORAGE_KEY, value)
      } catch (error) {
        throw new DeviceIdentityError(
          'storage-unavailable',
          '设备码写不进本地存储（隐私模式或空间已满）。设备码丢失等于丢账号，请先备份当前设备码',
          error
        )
      }
    },
  }
}

/** 从原生桥返回值里取 deviceId：形状认不出来就是 invalid-device-id，不猜字段名 */
const deviceIdOfNative = (raw: unknown): string => {
  assertNoCrossPlatformFingerprint(raw, 'nativeIdentity')
  const deviceId = (raw as { deviceId?: unknown } | null)?.deviceId
  if (typeof deviceId !== 'string') {
    throw new DeviceIdentityError('invalid-device-id', '原生身份源没有返回字符串 deviceId')
  }
  return deviceId
}

/**
 * 桥这次没给身份（null / undefined）≠ 桥坏了：回落到本地存储就好。
 * 只有「给了东西但形状不对 / 带了硬件字段」才算失败 —— 那两种情况必须抛。
 */
const fromNativeOrNull = async (
  requireNative: () => NativeIdentitySource,
  rotate: boolean
): Promise<DeviceIdentity | null> => {
  const raw = await requireNative()({ rotate })
  if (raw === null || raw === undefined) {
    return null
  }
  return makeDeviceIdentity({
    deviceId: deviceIdOfNative(raw),
    source: 'platform-keystore',
    scope: 'app-install',
  })
}

export const createWebDeviceIdentityPort = (
  options: WebDeviceIdentityOptions = {}
): DeviceIdentityPort => {
  const storage = options.storage === undefined ? browserIdentityStorage() : options.storage
  const nativeIdentity = options.nativeIdentity ?? null
  const capability = (): Capability => {
    if (nativeIdentity !== null) {
      return capabilityAvailable('原生安装级密钥')
    }
    return storage === null
      ? capabilityBlocked('missing-bridge', '没有可写的本地存储，设备码无处安放')
      : capabilityAvailable('站点本地存储（不是设备级，清站点数据会丢）')
  }
  const requireNative = (): NativeIdentitySource => {
    if (nativeIdentity === null) {
      throw new DeviceIdentityError('blocked', '原生身份源未注入')
    }
    return nativeIdentity
  }
  const requireStorage = (): IdentityStorage => {
    if (storage === null) {
      throw new DeviceIdentityError('blocked', '本地存储不可用，设备码无处安放')
    }
    return storage
  }
  /**
   * 写设备码：任何存储实现的失败都收敛成 `storage-unavailable`。
   * 不这样做的话，注入的存储（或未来换掉的实现）抛什么，调用方就看到什么 —— 而上层只认端口错误种类；
   * 更糟的是有人会顺手 catch 掉当成「写过了」。设备码丢了等于账号丢了，必须一路抛到界面。
   */
  const writeDeviceId = async (store: IdentityStorage, value: string): Promise<void> => {
    try {
      await store.write(value)
    } catch (error) {
      throw new DeviceIdentityError('storage-unavailable', `设备码写不进去: ${String(error)}`, error)
    }
  }
  return {
    capability,
    async read(): Promise<DeviceIdentity> {
      requireCapability(DEVICE_IDENTITY_PORT, capability())
      if (nativeIdentity !== null) {
        const fromKeystore = await fromNativeOrNull(requireNative, false)
        if (fromKeystore !== null) {
          return fromKeystore
        }
      }
      const store = requireStorage()
      const stored = (store.read() ?? '').trim()
      if (isDeviceId(stored)) {
        return makeDeviceIdentity({ deviceId: stored, source: 'web-site-storage', scope: 'site-origin' })
      }
      // 没有 / 被改坏：重建并**写回去**。写失败会抛 storage-unavailable（不静默重建）
      const created = createDeviceId(options.randomBytes)
      await writeDeviceId(store, created)
      return makeDeviceIdentity({ deviceId: created, source: 'web-site-storage', scope: 'site-origin' })
    },
    async rotate(): Promise<DeviceIdentity> {
      requireCapability(DEVICE_IDENTITY_PORT, capability())
      if (nativeIdentity !== null) {
        const fromKeystore = await fromNativeOrNull(requireNative, true)
        if (fromKeystore !== null) {
          return fromKeystore
        }
      }
      const store = requireStorage()
      const created = createDeviceId(options.randomBytes)
      await writeDeviceId(store, created)
      return makeDeviceIdentity({ deviceId: created, source: 'web-site-storage', scope: 'site-origin' })
    },
  }
}
