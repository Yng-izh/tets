import type { HashFn } from './types.js'

/**
 * 稳定的 canonical JSON：对象键按码点排序，`undefined` 属性省略，数组保序。
 * 遇到无法确定表示的值（NaN/Infinity、函数、bigint、symbol、Blob 等非纯数据）直接抛错，
 * 宁可让快照失败也不写出“看起来一致”的错误字节。
 */
export const canonicalJson = (value: unknown): string => serialize(value, new Set<object>())

/** `ancestors` 是当前递归路径上的对象集合（显式环检测）；同一对象被兄弟节点共享引用不算环。 */
const serialize = (value: unknown, ancestors: Set<object>): string => {
  if (value === null) {return 'null'}
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError('canonicalJson: non-finite number')
      }
      return JSON.stringify(value)
    case 'object': {
      if (ancestors.has(value)) {
        throw new TypeError('canonicalJson: circular reference')
      }
      if (Array.isArray(value)) {
        ancestors.add(value)
        try {
          return `[${value.map((item) => (item === undefined ? 'null' : serialize(item, ancestors))).join(',')}]`
        } finally {
          ancestors.delete(value)
        }
      }
      const proto = Object.getPrototypeOf(value) as unknown
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('canonicalJson: non-plain object')
      }
      const record = value as Record<string, unknown>
      const parts: string[] = []
      ancestors.add(value)
      try {
        for (const key of Object.keys(record).sort()) {
          const item = record[key]
          if (item === undefined) {continue}
          parts.push(`${JSON.stringify(key)}:${serialize(item, ancestors)}`)
        }
      } finally {
        ancestors.delete(value)
      }
      return `{${parts.join(',')}}`
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`)
  }
}

const encoder = new TextEncoder()

export const utf8 = (text: string): Uint8Array => encoder.encode(text)

/** 会话等 JSON 对象落成快照对象字节的唯一入口（对账两端必须用同一序列化）。 */
export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalJson(value))

const toHex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/** 默认哈希：Web Crypto SHA-256（浏览器、WebView、Node ≥ 19 通用）。生产与测试都可以换成别的实现。 */
export const webCryptoSha256: HashFn = async (data) => {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Web Crypto SHA-256 is not available')
  }
  // 复制成独立 ArrayBuffer，避免 SharedArrayBuffer / 视图偏移带来的歧义。
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  return toHex(await subtle.digest('SHA-256', copy))
}
