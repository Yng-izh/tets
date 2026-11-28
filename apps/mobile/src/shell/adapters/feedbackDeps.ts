/**
 * F06 feedback 的真实端口接线（W15-02 子项 A）。
 *
 * 两块依赖（`FeaturePorts['feedback']`）：
 *   · `preview: PreviewDeps` —— 注入 `FeedbackDiagnosticsPort` + `createRedactorPort(redact)` + `now`；
 *   · `submit: Omit<SubmitDeps, 'preview'>` —— 通过 `NetworkPort.fetchJson` 提交脱敏后的反馈载荷到 `/api/v1/feedback`，
 *     只认服务端返回的非空 `id` 为成功（无回执 id 一律按失败关闭）。
 */
import type {
  FeedbackDiagnosticsPort,
  FeedbackSubmitPort,
  FeedbackUpload,
} from '../../../../../src/features/feedback/index.js'
import { createRedactorPort, type RedactorPort } from '../../../../../src/services/diagnostics/ports.js'
import { redact } from '../../../../../src/services/diagnostics/redact.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import type { FeaturePorts } from '../featurePorts.js'

export const FEEDBACK_SUBMIT_PATH = '/api/v1/feedback'

export const createMobileFeedbackRedactor = (): RedactorPort => createRedactorPort((text) => redact(text))

export const createMobileFeedbackDiagnosticsPort = (
  collectSnapshot?: () => Promise<Record<string, unknown>> | Record<string, unknown>,
): FeedbackDiagnosticsPort => ({
  collect: async () => {
    if (collectSnapshot !== undefined) {
      return await collectSnapshot()
    }
    return {
      runtime: 'mobile-shell',
      collected: true,
    }
  },
})

export type MobileFeedbackSubmitPortInput = {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly path?: string
  readonly readAccessToken?: () => string | null
}

export const createMobileFeedbackSubmitPort = (
  input: MobileFeedbackSubmitPortInput,
): FeedbackSubmitPort => ({
  send: async (request: FeedbackUpload) => {
    const base = input.baseUrl.trim().replace(/\/+$/, '')
    const path = input.path ?? FEEDBACK_SUBMIT_PATH
    const url = `${base}${path.startsWith('/') ? path : `/${path}`}`
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    const token = input.readAccessToken?.()
    if (typeof token === 'string' && token.trim() !== '') {
      headers.Authorization = `Bearer ${token.trim()}`
    }
    try {
      const response = await input.network.fetchJson<Record<string, unknown>>({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        timeoutMs: 30_000,
      })
      const data = response.data
      const id =
        typeof data === 'object' && data !== null
          ? typeof data.id === 'string'
            ? data.id.trim()
            : typeof data.feedbackId === 'string'
              ? data.feedbackId.trim()
              : ''
          : ''
      if (id === '') {
        return { ok: false, error: '服务端未返回反馈回执 id' }
      }
      return { ok: true, id }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  },
})

export type MobileFeedbackDepsInput = MobileFeedbackSubmitPortInput & {
  readonly now?: () => number
  readonly diagnostics?: FeedbackDiagnosticsPort
  readonly collectDiagnostics?: () => Promise<Record<string, unknown>> | Record<string, unknown>
  readonly redactor?: RedactorPort
}

export const createMobileFeedbackDeps = (
  input: MobileFeedbackDepsInput,
): FeaturePorts['feedback'] => {
  const now = input.now ?? Date.now
  const diagnostics = input.diagnostics ?? createMobileFeedbackDiagnosticsPort(input.collectDiagnostics)
  const redactor = input.redactor ?? createMobileFeedbackRedactor()
  return {
    preview: {
      diagnostics,
      redactor,
      now,
    },
    submit: {
      port: createMobileFeedbackSubmitPort(input),
      now,
    },
  }
}
