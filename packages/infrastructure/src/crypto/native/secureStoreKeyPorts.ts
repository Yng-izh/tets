/**
 * S02：备份密钥记录的 **SecureStore** 端口适配（设备内密钥由系统安全存储管）。
 *
 * 为什么需要这一层：`packages/infrastructure/src/backup/key-store.ts` 只认三个函数
 * （`read` / `write` / `now`），它**不碰平台**。把「到底存哪」抽成这个适配器之后：
 *   · 生产 = `expo-secure-store`（经 `@jingluo/infrastructure/security/native` 的 `createNativeSecureStore()`
 *     或直接注入 expo 的 `SecureStore` 对象 —— 本文件不 import 它，遵守 MONO-PLATFORM-ISOLATION）；
 *   · 单测 = 内存 Map，不需要真机、不需要权限。
 *
 * 三条口径：
 *   1. **键名固定、带版本**：{@link BACKUP_KEY_STORE_KEY} 里带记录格式的代号，换存储介质时不会
 *      把旧键当成新键读出来（读不到 = missing，那是「本机没备份过」，不是「可以覆盖」）。
 *   2. **写入即可见性不可假定**：`write` 之后不缓存内存副本 —— 每次 `read` 都回存储读，
 *      这样 SecureStore 故障（读失败）不会被我们自己的缓存掩盖成「有记录」。
 *   3. **删除只给显式接口**：`key-store` 的语义是「绝不重建」，所以本适配器**不**对外暴露
 *      「清空」给业务路径；{@link createSecureStoreKeyPorts} 只提供 `read` / `write` / `now`，
 *      额外导出的 `removeStoredKey` 仅供用户主动「退出并清除本机密钥」这种显式动作使用。
 */

import type { BackupKeyStorePorts } from '../../backup/key-store.js'

/**
 * expo-secure-store 的最小形状（只用到这三个方法）。
 *
 * 形状对齐 expo 的 `SecureStore`：`getItemAsync` / `setItemAsync` / `deleteItemAsync`。
 */
export type SecureStoreLike = {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

/** 备份密钥记录的存储键（同名键在 SecureStore 里唯一）。 */
export const BACKUP_KEY_STORE_KEY = 'jingluo.backup.keyRef.v2'

export type SecureStoreKeyPortsOptions = {
  readonly store: SecureStoreLike
  /** 存储键（缺省 {@link BACKUP_KEY_STORE_KEY}；单测可换成独立键互不干扰）。 */
  readonly key?: string
  /** 时钟（`createdAt`），缺省 `Date.now`。 */
  readonly now?: () => number
}

/**
 * 把 SecureStore 包成 `key-store.ts` 要的端口。
 *
 * 注意 `read` **不吞异常**：读失败要如实抛给 `createBackupKeyStore`，由它翻成
 * `read-failed`（「暂时读不到」绝不能变成「没有记录 ⇒ 重建一把」）。
 */
export const createSecureStoreKeyPorts = (options: SecureStoreKeyPortsOptions): BackupKeyStorePorts => {
  const key = options.key ?? BACKUP_KEY_STORE_KEY
  const now = options.now ?? (() => Date.now())
  return {
    read: async () => {
      const value = await options.store.getItemAsync(key)
      return value === undefined ? null : value
    },
    write: async (value: string) => {
      if (typeof value !== 'string' || value === '') {
        // 空值是「没有记录」的表示，不该由写入路径制造出来（会把已有记录伪装成空）。
        throw new Error('拒绝写入空密钥记录：空值等于「本机没有密钥」，会掩盖已有记录')
      }
      await options.store.setItemAsync(key, value)
    },
    now,
  }
}

/** 用户主动「退出并清除本机密钥」时才调用（不是业务路径的默认动作）。 */
export const removeStoredKey = async (
  options: Pick<SecureStoreKeyPortsOptions, 'store' | 'key'>,
): Promise<void> => {
  await options.store.deleteItemAsync(options.key ?? BACKUP_KEY_STORE_KEY)
}
