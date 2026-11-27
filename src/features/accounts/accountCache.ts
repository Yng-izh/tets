/**
 * 账号级缓存的内存实现（F05）。
 *
 * 为什么需要一个「带归属」的缓存：会话列表、草稿索引、首屏余额这些都是**上一个账号的派生数据**，
 * 切号 / 退出之后必须清干净。普通 `Map` 只能整体清空，清空又会连「账号无关的公共数据」一起干掉，
 * 所以每条记录带 `ownerAccountId`：
 *   - owner 等于当前账号 → 该账号私有；
 *   - owner 为 null → 从当前会话派生出来的共享条目（例如「上次打开的会话」），切号必须一起清，
 *     否则下一个人会看到上一个人上次打开的会话 id。
 * 这两个都必须清，所以 `clearAccount` 的谓词是 `owner === accountId || owner === null`。
 */

export interface CacheEntry {
  readonly key: string
  readonly ownerAccountId: string | null
  readonly value: unknown
  readonly writtenAtMs: number
}

export interface AccountCache {
  put(key: string, ownerAccountId: string | null, value: unknown, writtenAtMs: number): void
  read(key: string): unknown
  keys(): readonly string[]
  size(): number
  entries(): readonly CacheEntry[]
  clearAccount(accountId: string): Promise<number>
  clearAll(): Promise<number>
}

export const createAccountCache = (): AccountCache => {
  const store = new Map<string, CacheEntry>()
  return {
    put(key: string, ownerAccountId: string | null, value: unknown, writtenAtMs: number): void {
      store.set(key, { key, ownerAccountId, value, writtenAtMs })
    },
    read(key: string): unknown {
      const entry = store.get(key)
      return entry === undefined ? null : entry.value
    },
    keys(): readonly string[] {
      return [...store.keys()]
    },
    size(): number {
      return store.size
    },
    entries(): readonly CacheEntry[] {
      return [...store.values()]
    },
    async clearAccount(accountId: string): Promise<number> {
      let cleared = 0
      for (const [key, entry] of store) {
        if (entry.ownerAccountId === accountId || entry.ownerAccountId === null) {
          store.delete(key)
          cleared += 1
        }
      }
      return cleared
    },
    async clearAll(): Promise<number> {
      const cleared = store.size
      store.clear()
      return cleared
    },
  }
}
