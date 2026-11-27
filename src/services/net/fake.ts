/**
 * NetworkPort 的 fake 适配器：按脚本回放响应（测试 / fixture 回放用，不碰网络）。
 * 与 Web 适配器共用 call.ts，timeout / aborted / http-status 口径一致。
 */
import { beginCall, settleJson, settleStream } from './call.js'
import type { CallGuard, RawResponse } from './call.js'
import type { NetworkPort, NetworkRequest } from './port.js'

/** 正文脚本的一步：产出一片 / 等待 / 流出错（模拟断开）/ 挂起直到被取消 */
export type FakeStep = Uint8Array | string | { delayMs: number } | { error: Error } | { hang: true }

export type FakeResponse = {
  status?: number
  headers?: Record<string, string>
  steps?: FakeStep[]
  /**
   * 底层有没有正文（缺省 true）。置 false 用来复现「200 + 响应体为 null」这种现场
   * （真实 fetch 下 `new Response(null, { status: 200 })` 的形态）——端口会照实回 `hadBody: false`，
   * 接线层因此仍然分得清「上游没给正文」与「正文是空的」（G4）。
   */
  hadBody?: boolean
  /** 连接阶段（响应头之前）的行为 */
  connect?: { delayMs?: number; error?: Error; hang?: true }
}

export type FakeNetworkPort = {
  port: NetworkPort
  /** 收到的请求（按顺序；调用前就已取消的请求不会进来） */
  requests: NetworkRequest[]
}

const encoder = new TextEncoder()

/** 等待 ms 毫秒（ms 为 undefined 表示一直等）；被中止时以 reason 拒绝 */
const waitOrAbort = (ms: number | undefined, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = ms === undefined ? undefined : setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

const stepsToStream = (steps: FakeStep[], signal: AbortSignal): ReadableStream<Uint8Array> => {
  let index = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          const step = steps[index]
          index += 1
          if (step === undefined) {
            controller.close()
            return
          }
          if (step instanceof Uint8Array || typeof step === 'string') {
            controller.enqueue(typeof step === 'string' ? encoder.encode(step) : step)
            return
          }
          if ('delayMs' in step) {
            await waitOrAbort(step.delayMs, signal)
          } else if ('error' in step) {
            controller.error(step.error)
            return
          } else {
            await waitOrAbort(undefined, signal)
          }
        }
      },
    },
    { highWaterMark: 0 }
  )
}

const respond = async (script: FakeResponse, guard: CallGuard): Promise<RawResponse> => {
  const connect = script.connect
  if (connect?.error) {
    throw connect.error
  }
  if (connect?.hang) {
    await waitOrAbort(undefined, guard.signal)
  } else if (connect?.delayMs) {
    await waitOrAbort(connect.delayMs, guard.signal)
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(script.headers ?? {})) {
    headers[key.toLowerCase()] = value
  }
  return {
    status: script.status ?? 200,
    headers,
    body: script.hadBody === false ? null : stepsToStream(script.steps ?? [], guard.signal),
  }
}

export const createFakeNetworkPort = (
  handler: (request: NetworkRequest) => FakeResponse | Promise<FakeResponse>
): FakeNetworkPort => {
  const requests: NetworkRequest[] = []
  const start = async (request: NetworkRequest, signal?: AbortSignal) => {
    const guard = beginCall(request, signal)
    requests.push(request)
    try {
      return { guard, raw: await respond(await handler(request), guard) }
    } catch (error) {
      guard.release()
      throw guard.classify(error)
    }
  }
  const port: NetworkPort = {
    async fetchStream(request, options) {
      const { guard, raw } = await start(request, options?.signal)
      return settleStream(guard, raw)
    },
    async fetchJson(request, options) {
      const { guard, raw } = await start(request, options?.signal)
      return settleJson(guard, raw)
    },
  }
  return { port, requests }
}
