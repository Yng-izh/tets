import {
  FilePortError,
  assertBytes,
  classifyFileFault,
  isUnderPrefix,
  normalizeLogicalPath,
  type FilePort,
} from '@jingluo/contracts/files'

/**
 * 字节存储后端（由调用方注入）：键是已校验过的逻辑路径。
 * get 对不存在返回 undefined；返回的值若不是 Uint8Array，适配器按 corrupt 处理。
 * 内存实现见 filePortFake.ts，IDB 实现见 filePortIdb.ts。
 */
export interface ByteStore {
  get(path: string): Promise<unknown>
  put(path: string, bytes: Uint8Array): Promise<void>
  delete(path: string): Promise<void>
  keys(): Promise<string[]>
  /** 可选：不读取内容就判断存在（大文件的 exists 走这里） */
  has?(path: string): Promise<boolean>
}

export type WebFilePortOptions = {
  /** null/undefined 表示宿主没有可用后端：所有操作报 unavailable */
  store: ByteStore | null | undefined
}

export const createWebFilePort = (options: WebFilePortOptions): FilePort => {
  const { store } = options
  // 所有操作串行：后发的写一定后落地
  let tail: Promise<unknown> = Promise.resolve()
  const run = <T>(task: (target: ByteStore) => Promise<T>): Promise<T> => {
    const result = tail.then(async () => {
      if (!store) {
        throw new FilePortError('unavailable', 'no file store available')
      }
      try {
        return await task(store)
      } catch (error) {
        throw classifyFileFault(error)
      }
    })
    tail = result.catch(() => undefined)
    return result
  }
  return {
    readBytes: async (path) => {
      const name = normalizeLogicalPath(path)
      return run(async (s) => {
        const value = await s.get(name)
        if (value === undefined) {
          throw new FilePortError('not_found', `no such file: ${name}`)
        }
        if (!(value instanceof Uint8Array)) {
          throw new FilePortError('corrupt', `file is corrupt: ${name}`)
        }
        return value.slice()
      })
    },
    writeBytes: async (path, bytes) => {
      const name = normalizeLogicalPath(path)
      const copy = assertBytes(bytes).slice()
      return run((s) => s.put(name, copy))
    },
    exists: async (path) => {
      const name = normalizeLogicalPath(path)
      return run(async (s) => (s.has ? s.has(name) : (await s.get(name)) !== undefined))
    },
    remove: async (path) => {
      const name = normalizeLogicalPath(path)
      return run((s) => s.delete(name))
    },
    list: async (prefix) => {
      const dir = prefix === undefined || prefix === '' ? '' : normalizeLogicalPath(prefix)
      return run(async (s) => (await s.keys()).filter((key) => isUnderPrefix(key, dir)).sort())
    },
  }
}
