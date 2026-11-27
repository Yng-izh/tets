/**
 * NetworkPort：流式网络的端口（P3-c）。
 *
 * 只描述「发请求、拿按字节的流 / JSON」和「出错时长什么样」，不含任何平台代码。
 * 适配器：web.ts（包装注入的 fetch）、fake.ts（回放脚本 / fixture，供测试）。
 * 合同见 tests/helpers/network-port-contract.mjs，两个适配器必须同时通过。
 */

/** 统一错误分类：network 连接/读取失败；timeout 超预算；aborted 调用方取消；http-status 非 2xx；protocol 响应体不是约定格式 */
export type NetworkErrorKind = 'network' | 'timeout' | 'aborted' | 'http-status' | 'protocol'

/** http-status 错误里保留的响应正文预览上限（字节）；防止把整个错误页读进内存 */
export const BODY_PREVIEW_LIMIT = 8192

export type NetworkErrorInit = {
  /** 仅 http-status：状态码 */
  status?: number
  /** 仅 http-status：响应头（键小写） */
  headers?: Record<string, string>
  /** 仅 http-status：响应正文的前 BODY_PREVIEW_LIMIT 字节（UTF-8 解码，读不到为空串） */
  bodyText?: string
  original?: unknown
}

export class NetworkError extends Error {
  readonly kind: NetworkErrorKind
  /** 底层原始错误。不用 Error 的 cause 构造选项：它被能力盘点登记为高于 WebView 83 基线的 API（docs/capabilities/api.md） */
  override readonly cause?: unknown
  readonly status?: number
  readonly headers?: Record<string, string>
  readonly bodyText?: string

  constructor(kind: NetworkErrorKind, message: string, init: NetworkErrorInit = {}) {
    super(message)
    this.name = 'NetworkError'
    this.kind = kind
    this.status = init.status
    this.headers = init.headers
    this.bodyText = init.bodyText
    this.cause = init.original
  }
}

export const isNetworkError = (value: unknown): value is NetworkError => value instanceof NetworkError

export type NetworkRequest = {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Record<string, string>
  body?: string | Uint8Array
  /**
   * 预算（毫秒）。fetchStream 只覆盖「到响应头」，之后长回答的正文不受它限制（空闲超时由 SSE 层负责）；
   * fetchJson 覆盖到正文读完。不传 / 非正数表示不设限。
   */
  timeoutMs?: number
}

export type NetworkCallOptions = {
  /** 调用方取消：请求前就已 aborted 直接抛 aborted；正文读取阶段 abort 让读取以 aborted 失败 */
  signal?: AbortSignal
}

export type NetworkStreamResponse = {
  status: number
  /** 响应头，键小写 */
  headers: Record<string, string>
  /** 按字节的正文；读取失败以 NetworkError（network / aborted）拒绝；cancel 会断开连接 */
  body: ReadableStream<Uint8Array>
}

export type NetworkJsonResponse<T> = {
  status: number
  headers: Record<string, string>
  /** 空正文为 null */
  data: T | null
}

export interface NetworkPort {
  /** 只在 2xx 时返回；非 2xx 抛 http-status（带 status / headers / bodyText）。 */
  fetchStream(request: NetworkRequest, options?: NetworkCallOptions): Promise<NetworkStreamResponse>
  /** 同 fetchStream 的错误口径；正文不是合法 JSON 抛 protocol。 */
  fetchJson<T = unknown>(
    request: NetworkRequest,
    options?: NetworkCallOptions
  ): Promise<NetworkJsonResponse<T>>
}
