
/**
 * Phase 4 迁移切片：规范化 JSON 与二进制摘要的**确定性序列化**（本切片内部唯一入口）。
 *
 * 为什么这里有一份：`journal` / `state` / `migrator` / `exporter` / `staging` / `reconcile` 六个文件
 * 都要把「同一份数据」序列化成字节再比哈希——两端只要有一处换了序列化口径，对账就会在
 * 「内容其实一样」的情况下报不一致。搬进 `packages/infrastructure` 之后，本包不得再引用
 * `src/services/chat/protection/canonical.ts`（那是根 `src/` 的业务层，跨包相对 import 被
 * MONO-CROSS-PKG-REL 拦死；`packages/infrastructure` 也不得反向依赖 `packages/core`）。
 *
 * 与 `src/services/chat/protection/canonical.ts` 的关系（遗留项，Phase 5 收口）：
 *   · 两份当前**逐字等价**（同一份实现搬过来，只去掉对 protection/types.js 的 `HashFn` 依赖）；
 *   · 正确的终局是把它下沉到 `@jingluo/contracts`（零依赖纯 TS），由保护层与迁移切片共用一份；
 *   · 在那之前本文件是迁移切片的真源，改序列化口径必须两份一起改（tests/unit/p4m-migration-ports.test.mjs
 *     钉住「两份 canonicalJson 对同一输入给出同一文本」，漂移会当场红）。
 */

/** 哈希函数形状（原 `src/services/chat/protection/types.ts` 的 `HashFn`，这里内联以免反向依赖业务层）。 */
export type HashFn = (data: Uint8Array) => Promise<string>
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

// ───────────────────── 二进制（Blob / ArrayBuffer / TypedArray）的确定性摘要分支（W13-01 B） ─────────────────────

/**
 * 二进制值的摘要标记键。
 *
 * 为什么需要它：`canonicalJson` 遇到 `Blob` 一律抛（非纯对象），而旧库里 `appAssets` 的行**真的**
 * 会带 `Blob`（用户设过聊天背景图）—— 于是「设过背景图的用户」迁移必然 `record-corrupt`。
 * 二进制不能进 JSON，但**摘要能**：把字节换成一份确定性描述，规范化序列化照旧可复现。
 *
 * 口径：摘要是**校验用**的，不是替换用的 —— 真实字节仍走 `LegacyExportBlob` 通道搬运
 * （见 `bridgeMigration/exporter.ts`），这里的描述只回答「这份字节是哪一份」（sha256）
 * 与「多大、什么类型」，供对账证明两端是同一份内容。
 */
export const BINARY_MARKER = '__blob' as const

/** 一份二进制字节的确定性描述。字段固定、取值全部由字节本身决定（同一字节序列 → 同一份描述）。 */
export type BinaryDescriptor = {
  readonly __blob: true
  readonly size: number
  readonly type: string
  readonly sha256: string
}

/** 二进制形态：`Blob` / `ArrayBuffer` / `ArrayBufferView`（TypedArray、DataView）。 */
export const isBinaryValue = (value: unknown): boolean => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return true
  }
  if (typeof ArrayBuffer === 'undefined') {
    return false
  }
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

/** 二进制值 → 字节。**复制成独立缓冲**：`ArrayBufferView` 的视图偏移不参与摘要口径。 */
export const binaryBytesOf = async (value: unknown): Promise<Uint8Array> => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer())
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0))
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView
    const copy = new Uint8Array(view.byteLength)
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    return copy
  }
  throw new TypeError('binaryBytesOf: 不是二进制值')
}

/** 二进制值的 MIME 类型；`Blob` 之外（ArrayBuffer / TypedArray）没有类型，统一记空串。 */
export const binaryTypeOf = (value: unknown): string => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return typeof value.type === 'string' ? value.type : ''
  }
  return ''
}

/**
 * 二进制值 → 确定性描述。
 *
 * 三个字段都由字节决定：`size` 是字节数、`sha256` 是字节摘要、`type` 是 Blob 自带的 MIME。
 * 同一份字节每次得到完全相同的描述（对账的前提）；不同字节一定不同（sha256 的用途）。
 */
export const binaryDescriptorOf = (bytes: Uint8Array, type: string, sha256: string): BinaryDescriptor => ({
  __blob: true,
  size: bytes.byteLength,
  type,
  sha256,
})

export type Sha256Fn = (bytes: Uint8Array) => Promise<string>

/** 一处二进制叶子：路径（逐层字段名 / 数组下标）、字节、MIME 与摘要。 */
export type BinaryVisit = {
  readonly path: readonly string[]
  readonly bytes: Uint8Array
  readonly type: string
  readonly sha256: string
}

export type BinaryWalkOptions = {
  /** 每遇到一处二进制回调一次（用于登记「真实字节走哪条通道」，见 bridgeMigration/exporter.ts）。 */
  readonly onBinary?: (visit: BinaryVisit) => void
  /** 递归用：当前路径上的对象集合（外部不要传）。 */
  readonly ancestors?: Set<object>
}

/**
 * 把值里的二进制叶子换成确定性描述，其余部分原样保留，产出一份**可以进 canonicalJson** 的纯数据。
 *
 * 与 `canonicalJson` 的分工：这一步只做「二进制 → 描述」的**结构替换**，不做序列化；
 * 序列化仍然只有 `canonicalJson` 一处（键排序、`undefined` 省略、非纯对象抛错等口径不变）。
 * 非二进制的非纯对象（函数 / symbol / 带原型的宿主对象）照旧抛错 —— 那是真损坏，不在这里兜底。
 *
 * `ancestors` 是当前递归路径上的对象集合（显式环检测），与 `canonicalJson` 同口径：
 * 兄弟节点共享引用不算环，真正的环直接抛。
 */
export const withBinaryDescriptors = async (
  value: unknown,
  sha256: Sha256Fn,
  options: BinaryWalkOptions = {},
): Promise<unknown> =>
  visitBinary(value, sha256, {
    ...options,
    ancestors: options.ancestors ?? new Set<object>(),
    path: [],
  })

const visitBinary = async (
  value: unknown,
  sha256: Sha256Fn,
  options: BinaryWalkOptions & { readonly path: readonly string[] },
): Promise<unknown> => {
  const ancestors = options.ancestors ?? new Set<object>()
  const path = options.path
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (isBinaryValue(value)) {
    const bytes = await binaryBytesOf(value)
    const type = binaryTypeOf(value)
    const digest = await sha256(bytes)
    options.onBinary?.({ path, bytes, type, sha256: digest })
    return binaryDescriptorOf(bytes, type, digest)
  }
  if (ancestors.has(value)) {
    throw new TypeError('canonicalJson: circular reference')
  }
  if (Array.isArray(value)) {
    ancestors.add(value)
    try {
      const out: unknown[] = []
      for (const [index, item] of value.entries()) {
        out.push(
          item === undefined
            ? undefined
            : await visitBinary(item, sha256, { ...options, ancestors, path: [...path, String(index)] }),
        )
      }
      return out
    } finally {
      ancestors.delete(value)
    }
  }
  const proto = Object.getPrototypeOf(value) as unknown
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('canonicalJson: non-plain object')
  }
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  ancestors.add(value)
  try {
    for (const key of Object.keys(record)) {
      const item = record[key]
      if (item === undefined) {
        continue
      }
      out[key] = await visitBinary(item, sha256, { ...options, ancestors, path: [...path, key] })
    }
  } finally {
    ancestors.delete(value)
  }
  return out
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
