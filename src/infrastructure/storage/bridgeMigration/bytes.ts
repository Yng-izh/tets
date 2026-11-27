/**
 * W8-12：字节与哈希的小工具（导出器、staging、对账都要用同一份，避免三处换算不一致）。
 *
 * 为什么不直接用 `new TextEncoder()` 散在各文件：对账的含义是「两端逐字节相同」，
 * 一旦某处用了别的方式（例如 `String.length` 估字节数），两端的量纲就不一样了。
 */

const encoder = new TextEncoder()

/** 规范化 JSON 文本 → UTF-8 字节。哈希与体积估算都走这一条。 */
export const utf8Bytes = (text: string): Uint8Array => encoder.encode(text)

/**
 * 把旧库里「原件」的位置值转成字节。
 *
 * 三种都要认，因为同一份旧数据在不同壳里落成的形状不同：
 *  · `Blob`：WebView 里 `idb` 写进去的就是 Blob；
 *  · `Uint8Array` / `ArrayBuffer`：部分升级路径或测试夹具直接存字节。
 * 认不出来就返回 undefined —— 由调用方判损坏，**不许**当成空文件放过去。
 */
export const originalBytes = async (value: unknown): Promise<Uint8Array | undefined> => {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer())
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value)
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value)
  }
  return undefined
}
