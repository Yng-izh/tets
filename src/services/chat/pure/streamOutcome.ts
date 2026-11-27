import type { AssistantMessage, ApiErrorKind, KeyFailure, TranslationMessage } from '../types.js'

/**
 * 流结局判定（P2-7c）：一轮请求失败后「要不要重试」「界面说什么」「落盘存什么」。
 *
 * 纯模块：ApiError / classifyApiError / classifyKeyFailure 都在 api/ 下，它们的传递依赖里有
 * Capacitor 和 i18n，pure/ 不能碰，所以这里只认结构（ApiErrorLike）并由 store 注入判定函数。
 */

/** 本轮失败后要怎么办：继续重试、按用户停止收尾、还是把原始报错展示出来 */
export type StreamRetryDecision = 'retry' | 'aborted' | 'final'

/**
 * 统一的重试口径（#105）。以前只有「附件失效补传」会重试，断网 / 5xx / 超时直接报错；
 * 现在把可自愈的失败也算进来，但都受同一个上限约束：
 * - 用户点了停止：abort 不是可重试错误，最高优先级，一次都不再发；
 * - 已经收到过内容块（含被丢弃的客户端工具调用）：重发会答两遍，不再重试；
 * - 重试次数到 limit（store 注入 STREAM_RETRY_LIMIT）就放弃，把原始报错交给界面；
 * - 可重试分类交给 isRetryable（store 注入 isRetryableApiError：网络 / 超时 / 断流 / 限流 / 5xx）；
 * - 附件失效是 400，本身不可重试，但补传成功后可以再来一次，由 fileRecovered 兜住。
 */
export const createStreamRetryDecider =
  ({ limit, isRetryable }: { limit: number; isRetryable: (error: unknown) => boolean }) =>
  ({
    error,
    attempt,
    receivedContent,
    aborted,
    fileRecovered,
  }: {
    error: unknown
    /** 已经重试过几次（首次请求为 0） */
    attempt: number
    receivedContent: boolean
    aborted: boolean
    fileRecovered: boolean
  }): StreamRetryDecision => {
    if (aborted) {
      return 'aborted'
    }
    if (receivedContent || attempt >= limit) {
      return 'final'
    }
    return isRetryable(error) || fileRecovered ? 'retry' : 'final'
  }

/** ApiError 的结构形状（只列这里用到的字段） */
export type ApiErrorLike = {
  kind: ApiErrorKind
  message: string
  status?: number
  code?: string
  localMessage?: TranslationMessage
  detail?: string
  upstreamCode?: string
}

type ReplyError = NonNullable<AssistantMessage['error']>

/** 已收到 message_delta 的结束原因、只缺结尾 message_stop 的断流：按正常结束收尾 */
export const isCompletedInterruption = (
  error: unknown,
  stopReason: unknown,
  isApiError: (error: unknown) => error is ApiErrorLike
): boolean => isApiError(error) && error.kind === 'interrupted' && Boolean(stopReason)

export type FailureDeps<TCondition extends string> = {
  /** 当前配置的 Key：只有请求层知道，失败当次用它判 Key 失效的细分（#374） */
  apiKey: string | undefined
  classifyApiError: (error: unknown) => TCondition
  classifyKeyFailure: (input: {
    status?: number
    code?: string
    message?: string
    apiKey?: string
  }) => KeyFailure
  isApiError: (error: unknown) => error is ApiErrorLike
}

/**
 * 失败怎么展示、怎么落盘：
 * - condition：条件分类，同时是日志里的 ui.condition；
 * - notice：界面固定文案（上下文超限 / 额度不足 / 401），否则沿用 ApiError 自带的 localMessage；
 * - replyError：写进回复的 error（刷新 / 换设备后仍要认得出，字段一个都不能少：
 *   upstreamCode（#299）、code 与 detail（#434）、keyFailure（#374）、localMessage）。
 */
export const classifyFailure = <TCondition extends string>(
  error: unknown,
  deps: FailureDeps<TCondition>
): { condition: TCondition; notice: TranslationMessage | undefined; replyError: ReplyError } => {
  // 上下文超长（#122）：和普通失败分开，界面换成能照着做的固定文案，上游原文只进日志
  const condition = deps.classifyApiError(error)
  const apiError = deps.isApiError(error) ? error : null
  const notice: TranslationMessage | undefined =
    condition === 'contextLimit'
      ? { key: 'replyContextLimit' }
      : condition === 'insufficientBalance'
        ? // 额度不足（#299）：界面文案固定（不认上游英文原文）
          { key: 'replyInsufficientBalance' }
        : apiError && apiError.status === 401
          ? // 401（#303 问题 3）：上游说 Key 无效，界面就说同一件事
            { key: 'apiKeyRejected' }
          : apiError
            ? apiError.localMessage
            : undefined
  if (!apiError) {
    return {
      condition,
      notice,
      replyError: {
        kind: 'protocol',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
  return {
    condition,
    notice,
    replyError: {
      kind: apiError.kind,
      message: apiError.message,
      status: apiError.status,
      // 上游 code 一并存下来：刷新 / 换设备后仍能认出「额度不足」（#299）
      ...(apiError.upstreamCode ? { upstreamCode: apiError.upstreamCode } : {}),
      // 客户端错误码（#434）：`upstream_returned_html` 这个结论只有请求层知道，
      // 不落盘的话重新渲染会退回「空响应」文案。
      ...(apiError.code ? { code: apiError.code } : {}),
      // 上游给的原文摘要（#434）：折叠区刷新后还要在，所以随消息落盘
      ...(apiError.detail ? { detail: apiError.detail } : {}),
      // Key 失效的细分（#374）：**当次**就判好，连同 Key 尾号一起存下来。
      // 只用当前配置的 Key 判格式，历史回看没有它就跳过本地判定。
      ...(condition === 'unauthorized'
        ? {
            keyFailure: deps.classifyKeyFailure({
              status: apiError.status,
              code: apiError.upstreamCode,
              message: apiError.message,
              apiKey: deps.apiKey || undefined,
            }),
          }
        : {}),
      localMessage: notice,
    },
  }
}
