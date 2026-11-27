/**
 * NetworkPort 的 Web 适配器：包装全局 fetch。
 * fetch 通过选项注入（测试给假 fetch），默认取全局 fetch；本文件不引用任何浏览器宿主对象。
 */
import { beginCall, headersToRecord, settleJson, settleStream } from './call.js'
import type { RawResponse } from './call.js'
import type { NetworkCallOptions, NetworkPort, NetworkRequest } from './port.js'

export type WebNetworkOptions = {
  /** 缺省用全局 fetch */
  fetch?: typeof fetch
}

export const createWebNetworkPort = (options: WebNetworkOptions = {}): NetworkPort => {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input as string, init))

  /** 发请求并拿到响应头；调用失败时已归一成 NetworkError 并释放守卫 */
  const send = async (request: NetworkRequest, callOptions?: NetworkCallOptions) => {
    const guard = beginCall(request, callOptions?.signal)
    let response: Response
    try {
      response = await doFetch(request.url, {
        method: request.method ?? 'GET',
        headers: request.headers,
        body: request.body as BodyInit | undefined,
        signal: guard.signal,
      })
    } catch (error) {
      guard.release()
      throw guard.classify(error)
    }
    const raw: RawResponse = {
      status: response.status,
      headers: headersToRecord(response.headers),
      body: response.body,
    }
    return { guard, raw }
  }

  return {
    async fetchStream(request, callOptions) {
      const { guard, raw } = await send(request, callOptions)
      return settleStream(guard, raw)
    },
    async fetchJson(request, callOptions) {
      const { guard, raw } = await send(request, callOptions)
      return settleJson(guard, raw)
    },
  }
}
