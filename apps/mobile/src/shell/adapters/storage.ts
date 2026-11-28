/**
 * 同步键值存储（`StorageLike`）的**最小实现**。
 *
 * 为什么在壳里自己写一份而不是直接用 `localStorage`：本包不许 import 宿主全局，
 * 而「公告已读 id」「更新渠道」这两处只需要 getItem / setItem / removeItem 三个动作。
 * 于是这里给一个纯内存实现（可选初值），由装配入口决定背后接什么
 * （真机：SecureStore 之外的普通键值文件；Web：localStorage）。
 *
 * 口径：**存不进去要抛**（不静默），读不到返回 `null`（= 没有这个键，不等于空串）。
 */
export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export const createMemoryStorage = (seed: Readonly<Record<string, string>> = {}): StorageLike => {
  const entries = new Map<string, string>(Object.entries(seed))
  return {
    getItem: (key) => {
      const value = entries.get(key)
      return value === undefined ? null : value
    },
    setItem: (key, value) => {
      if (typeof value !== 'string') {
        throw new TypeError(`StorageLike.setItem：${key} 只接受字符串`)
      }
      entries.set(key, value)
    },
    removeItem: (key) => {
      entries.delete(key)
    },
  }
}
