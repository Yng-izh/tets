/**
 * 原生（Android Keystore / iOS Keychain，经 `expo-secure-store`）安全存储端口的真实现。
 *
 * 端口契约在 `services/platform/secureStore.ts`（kind 只有 `unavailable` / `denied` / `corrupt`），
 * 本文件只负责「把 Keystore 的形状接进那个契约」，**不新增端口错误种类**。
 *
 * 三件必须在适配器这一层做的事（少一件就是假成功）：
 *
 * 1. **单值上限显式报错，绝不截断**。SecureStore 对单个值有实现上限（约 2KB 量级）；超限时它
 *    自己抛的是平台异常，且不同版本措辞不同。适配器先用 UTF-8 字节数（不是字符数 —— 中文一个字
 *    3 字节）判一次，超限抛 {@link SecureValueTooLargeError}。**不 slice、不 '…' 省略**：静默截断
 *    会把一个坏 Key 写进 Keystore，之后读出来的是「看起来正常」的另一个值。
 *    为什么它不是 `SecureStoreError`：超限是**调用方违约**（要分批 / 换介质），重试永远不会成功，
 *    与 `secureStore.ts` 里「非法参数抛 TypeError」同一档，属编程错误而非介质故障。
 * 2. **不可用必须抛**。Android 模拟器没有硬件 Keystore、部分设备锁屏未解锁时 Keystore 暂时不可用，
 *    `isAvailableAsync()` 会给 false —— 这时每一次读写都抛 `unavailable`，**不**返回 null / 空值
 *    让上层以为「还没有存过」。
 * 3. **`keys()` 没有原生枚举**。`expo-secure-store` 不提供「列出所有 key」的 API，所以不能返回
 *    空数组假装「一个都没有」。唯一的正经做法是调用方注入一个与写入同步的键索引（`listKeys`），
 *    没有就抛 `unavailable` 并把原因写清楚。
 *
 * `keychainAccessible`：Android 用 Keystore + AES，条目天然绑定本机、没有 iCloud 同步这一说，
 * 所以只允许 `*_THIS_DEVICE_ONLY` 一组取值（见 {@link NATIVE_KEYCHAIN_ACCESSIBLE_VALUES}）：
 * iOS 侧才真正读它，但两侧语义统一成「只在本机、锁屏保护下可用」，不会出现「Android 上看起来加密、
 * iOS 上同步到 iCloud」这种双平台不一致。
 *
 * 依赖注入：原生模块从构造参数进来（`openDatabase` 的同一套做法），单测注入替身即可；
 * `expo-secure-store` 的 import **只在本文件出现一处**。
 *
 * 真机 / 模拟器验证：**NOT_RUN**（见 W11-03-REPORT.md）。
 */
import * as ExpoSecureStore from 'expo-secure-store'

import {
  SecureStoreError,
  assertSecureKey,
  assertSecureValue,
  classifyStorageFault,
} from '../../../services/platform/secureStore.js'
import type { SecureStorePort } from '../../../services/platform/secureStore.js'

/**
 * 单个值的字节上限。SecureStore 的实现限制在 2KB 量级（Android 侧是 Keystore 加密后的条目，
 * iOS 侧是 Keychain 项）；这里取保守的 2048 字节，只作**拒绝**依据，不作截断依据。
 */
export const NATIVE_SECURE_VALUE_MAX_BYTES = 2048

/** 允许的 `keychainAccessible` 取值：只留 device-only 的一组（理由见文件头） */
export const NATIVE_KEYCHAIN_ACCESSIBLE_VALUES = [
  'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  'WHEN_PASSCODE_SET_THIS_DEVICE_ONLY',
] as const

export type NativeKeychainAccessible = (typeof NATIVE_KEYCHAIN_ACCESSIBLE_VALUES)[number]

/** 默认取值：解锁后可用、只在本机（iOS 的 Keychain 与 Android 的 Keystore 在这一档语义一致） */
export const DEFAULT_KEYCHAIN_ACCESSIBLE: NativeKeychainAccessible = 'WHEN_UNLOCKED_THIS_DEVICE_ONLY'

/** SecureStore 的 key 只接受这些字符；组合后的名字（前缀 + 逻辑 key）必须整体合法 */
const SECURE_KEY_SHAPE = /^[A-Za-z0-9._-]+$/

export type NativeSecureStoreCall = {
  keychainAccessible?: NativeKeychainAccessible
  keychainService?: string
  requireAuthentication?: boolean
}

/**
 * 注入点：`expo-secure-store` 的模块形状（只写本端口用到的四个成员）。
 * 真模块结构上满足它；单测的替身也只要这四个方法。
 */
export type NativeSecureStoreModule = {
  getItemAsync(key: string, options?: NativeSecureStoreCall): Promise<string | null>
  setItemAsync(key: string, value: string, options?: NativeSecureStoreCall): Promise<void>
  deleteItemAsync(key: string, options?: NativeSecureStoreCall): Promise<void>
  /** 缺省表示「不做预检」，此时只能靠真实读写的失败来暴露不可用 */
  isAvailableAsync?(): Promise<boolean>
}

export type NativeSecureStoreOptions = {
  /** 缺省用真 `expo-secure-store`；`null` = 宿主没有这个能力（每次调用都抛 unavailable） */
  module?: NativeSecureStoreModule | null
  /** 命名空间前缀，默认 `jingluo.secure`（SecureStore 的名字只允许字母数字与 `._-`） */
  prefix?: string
  /** 单值字节上限，默认 {@link NATIVE_SECURE_VALUE_MAX_BYTES} */
  maxValueBytes?: number
  /** iOS 取值，Android 侧忽略（但语义上仍是「只在本机」） */
  keychainAccessible?: NativeKeychainAccessible
  keychainService?: string
  /**
   * `keys()` 的唯一可行来源：调用方维护的、与写入同步的**逻辑** key 索引。
   * 不注入 → `keys()` 抛 `unavailable`（SecureStore 没有枚举 API，不返回空数组）。
   */
  listKeys?: () => Promise<string[]>
}

/**
 * 值超过介质单值上限。
 *
 * 继承 `TypeError` 而不是 `SecureStoreError`：这是调用方违约（该分批存或换介质），重试无意义；
 * 与 `secureStore.ts` 里「非法参数抛 TypeError」同一档，不污染端口的三档介质故障。
 */
export class SecureValueTooLargeError extends TypeError {
  /** 实际字节数（UTF-8） */
  readonly bytes: number
  /** 上限（字节） */
  readonly limit: number

  constructor(bytes: number, limit: number) {
    super(
      `secure value is ${bytes} bytes, over the ${limit}-byte single-value limit (split it; this port never truncates)`
    )
    this.name = 'SecureValueTooLargeError'
    this.bytes = bytes
    this.limit = limit
  }
}

const byteLength = (value: string): number => new TextEncoder().encode(value).byteLength

const assertKeychainAccessible = (value: unknown): NativeKeychainAccessible => {
  if (value === undefined) {
    return DEFAULT_KEYCHAIN_ACCESSIBLE
  }
  if (
    typeof value !== 'string' ||
    !(NATIVE_KEYCHAIN_ACCESSIBLE_VALUES as readonly string[]).includes(value)
  ) {
    throw new TypeError(
      `keychainAccessible must be one of ${NATIVE_KEYCHAIN_ACCESSIBLE_VALUES.join(' / ')} (device-only values only)`
    )
  }
  return value as NativeKeychainAccessible
}

/** 真模块结构上满足 {@link NativeSecureStoreModule}；转换一次，避免把 SDK 类型漏进端口 */
const defaultModule = ExpoSecureStore as unknown as NativeSecureStoreModule

export const createNativeSecureStore = (
  options: NativeSecureStoreOptions = {}
): SecureStorePort => {
  const prefix = options.prefix ?? 'jingluo.secure'
  const maxValueBytes = options.maxValueBytes ?? NATIVE_SECURE_VALUE_MAX_BYTES
  if (!SECURE_KEY_SHAPE.test(prefix)) {
    throw new TypeError(`secure store prefix must match ${SECURE_KEY_SHAPE.source}: ${prefix}`)
  }
  if (!Number.isInteger(maxValueBytes) || maxValueBytes < 1) {
    throw new TypeError(`maxValueBytes must be a positive integer, got ${String(maxValueBytes)}`)
  }
  const keychainAccessible = assertKeychainAccessible(options.keychainAccessible)
  const native = options.module === undefined ? defaultModule : options.module
  const nativeCall: NativeSecureStoreCall = {
    keychainAccessible,
    ...(options.keychainService === undefined ? {} : { keychainService: options.keychainService }),
  }
  // 同一实例上的写操作按调用顺序生效（端口约定）；串行化后后发的写一定后落地
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task)
    tail = result.catch(() => undefined)
    return result
  }

  const composeKey = (key: string): string => {
    const name = `${prefix}.${key}`
    if (!SECURE_KEY_SHAPE.test(name)) {
      throw new TypeError(`secure store key "${key}" does not compose to a valid SecureStore name`)
    }
    return name
  }

  /**
   * 预检 Keystore 是否可用：不缓存结果（锁屏状态 / 首次解锁会变），每次操作问一次。
   * 模块没提供探测函数时放行 —— 那种情况下真实的读写失败会自己抛，仍然不是假成功。
   */
  const ensureAvailable = async (mod: NativeSecureStoreModule): Promise<void> => {
    const probe = mod.isAvailableAsync
    if (typeof probe !== 'function') {
      return
    }
    let usable = false
    try {
      usable = await probe.call(mod)
    } catch (error) {
      throw classifyStorageFault(error)
    }
    if (!usable) {
      throw new SecureStoreError(
        'unavailable',
        'Keystore is not available on this device (emulator without hardware keystore, or device still locked)'
      )
    }
  }

  const guarded = async <T>(
    what: string,
    task: (mod: NativeSecureStoreModule) => Promise<T>
  ): Promise<T> => {
    if (native === null) {
      throw new SecureStoreError('unavailable', `secure store module is not installed (cannot ${what})`)
    }
    await ensureAvailable(native)
    try {
      return await task(native)
    } catch (error) {
      throw classifyStorageFault(error)
    }
  }

  return {
    async get(key) {
      const name = assertSecureKey(key)
      const composite = composeKey(name)
      return enqueue(() => guarded('read', (mod) => mod.getItemAsync(composite, nativeCall)))
    },

    async set(key, value) {
      const name = assertSecureKey(key)
      const text = assertSecureValue(value)
      const composite = composeKey(name)
      const bytes = byteLength(text)
      if (bytes > maxValueBytes) {
        // 失败关闭：超限直接抛，绝不截断（见文件头第 1 条）
        throw new SecureValueTooLargeError(bytes, maxValueBytes)
      }
      await enqueue(() =>
        guarded('write', (mod) => mod.setItemAsync(composite, text, nativeCall))
      )
    },

    async remove(key) {
      const name = assertSecureKey(key)
      const composite = composeKey(name)
      // 删不存在的 key 视为成功（端口约定；deleteItemAsync 本身就是幂等的）
      await enqueue(() => guarded('delete', (mod) => mod.deleteItemAsync(composite, nativeCall)))
    },

    async keys() {
      const listKeys = options.listKeys
      if (listKeys === undefined) {
        throw new SecureStoreError(
          'unavailable',
          'expo-secure-store cannot enumerate keys; inject listKeys (a write-synchronized index) to use keys()'
        )
      }
      return enqueue(async () => {
        const listed = await listKeys()
        const out: string[] = []
        for (const key of listed) {
          if (typeof key === 'string' && SECURE_KEY_SHAPE.test(`${prefix}.${key}`)) {
            out.push(key)
          }
        }
        return out.slice().sort()
      })
    },
  }
}
