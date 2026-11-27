/**
 * 请求生命周期编排器（W8-05）：send / stop / regenerate / continue / 补传重试与整条流。
 *
 * 为什么单独一层：这段代码是 store.ts 里最长、最不该和别人混在一起的部分——它同时管
 * 附件补齐、请求组装、SSE 消费、失败分级、退避重试、计时打点、等待提示与自动标题。
 * 它读写的会话状态（`updateSession` / `persist`）与「能不能开始新一轮」的守卫都来自共享运行时，
 * 用例语义来自 `pure/chatPlans.ts`，请求体来自 `requestBody.ts`/`reply.ts`——本文件只做编排。
 *
 * 零行为变更的边界：
 *   - 读取顺序保持原样（设置/模型/时间/id 在 plan 内需要时才读，`spec` 一轮只取一次）；
 *   - 等待提示的阶段切换**不在这里直接写**，而是调用注入的端口（装配在 store.ts，因为
 *     `tests/unit/chat-wait-stage.test.mjs` 把「阶段与挂表调用的字面位置」钉在 store.ts）；
 *   - 计时与打点的顺序、日志字段一个都不改。
 */
import { ApiError, streamMessage } from '../../api/client.js'
import { getApiKey, getBaseUrl } from '../../api/apiConfig.js'
import { classifyApiError, extractFileIds, getFileErrorCode, isRetryableApiError } from '../../api/errors.js'
import { classifyKeyFailure } from '../../api/keyFailure.js'
import { requestGates } from '../../api/providers.js'
import { cancelUpload, describeUploadError, uploadAttachment, useUploads } from '../../attachments.js'
import { buildMeta, endpointKeyFromUrl, type EndpointKey } from '../../diagnostics/fields.js'
import { createStreamMeter, streamTimingMeta, type StreamTiming } from '../../diagnostics/timing.js'
import { generateSessionTitle } from '../autoTitle.js'
import {
  collectServerFileIds as planCollectServerFileIds,
  invalidateFiles,
} from '../pure/attachmentPlan.js'
import {
  planContinue,
  planEdit,
  planRegenerate,
  planRetryUpload,
  planSend,
  type RoundPlan,
} from '../pure/chatPlans.js'
import {
  classifyFailure,
  createStreamRetryDecider,
  isCompletedInterruption,
} from '../pure/streamOutcome.js'
import {
  applyEvent,
  foldReminders,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from '../reply.js'
import { assembleRequest, buildMessageBody, SYSTEM_PROMPT } from '../requestBody.js'
import { utf8 } from '../protection/canonical.js'
import type { StreamCheckpointSink } from '../protection/streamCheckpointWiring.js'
import type { SessionRepositoryWithFiles } from '../storage/sessionRepository.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
} from '../types.js'
import type { ChatRuntime } from '../slices/runtime.js'
import type { DraftSlice } from '../slices/draftSlice.js'
import type { MessagesSlice } from '../slices/messagesSlice.js'
import type { SettingsSlice } from '../slices/settingsSlice.js'
import type { ChatDiagnostics, RoundRequest, StoreGet, StoreSet } from '../slices/types.js'

/**
 * 运行期阈值的注入口：自动重试上限与退避基数都由装配处（store.ts）从 `limits.ts` 取。
 * 编排器不自己读阈值文件——阈值只有一个出处，装配处是唯一绑定点（原有分工不变）。
 */
export type StreamRetryConfig = {
  /** 自动重试的最多次数（不含首次请求）：附件补传、断网、5xx、超时共用这一个上限 */
  limit: number
  /** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
  baseDelayMs: number
}

/**
 * 等待提示的端口（装配在 store.ts）：编排器只说「现在进入哪个阶段」，
 * 分档规则、定时器与写入 state.waitHints 都在装配侧，编排器不认识 `WaitStage` 的取值表。
 */
export type StreamWaitPorts = {
  /** 从点发送那一刻开始等待（附件补齐也算在这一段里） */
  arm: (sessionId: string, startedAt: number) => void
  /** 附件补齐前的阶段：还有附件没上到服务端 → 正在上传，否则正在准备 */
  preparing: (sessionId: string, request: RoundRequest) => void
  /** 附件补齐完成、请求即将发出 */
  connecting: (sessionId: string) => void
  /** 已连上、还没出字 */
  awaitingFirstToken: (sessionId: string) => void
  /** 首字是思考块：提示不撤，改成「模型正在思考」 */
  thinking: (sessionId: string) => void
  /** 正在第 N 次重试 */
  retrying: (sessionId: string, retry: { attempt: number; limit: number }) => void
  /** 收到首字或本轮结束：撤下提示 */
  clear: (sessionId: string) => void
}

/**
 * 首字埋点的上报载荷（母单 #301 / 维度 1「发送 → 首字」关键链路）。
 *
 * 为什么把数字算在这里、把日志写在装配处：`durationMs` 只有在**首 token 到达的那一刻**
 * 才知道（`Date.now() - startedAt`，startedAt 是点发送那一刻），这个时刻只有编排器看得到；
 * 而写日志必须只有一处入口（`store.ts` 是唯一 import 采集器的文件，见 `ChatDiagnostics`）。
 * 于是编排器只报「首字到了、从点发送到现在花了多少毫秒」，字段拼装与 `recordEvent` 留在装配处。
 *
 * `durationMs` 必须是真实差值：恒等于 0 / 常量的耗时字段比没有更糟——它让「首字慢」永远查不出来，
 * 却看起来有数据。
 */
export type FirstTokenReport = {
  /** 点发送 → 首个内容块的真实毫秒差值（不许写 0 或常量） */
  durationMs: number
  /** 本轮是第几次尝试（重试会递增）：第一次就慢 与 重试后才成 必须分得开 */
  attempt: number
  /** 端点键（只写 config/endpoints.json 的键，不写完整 URL） */
  endpointKey: EndpointKey
  /** 分段计时快照（prepMs / ttfbMs / firstTokenMs / chunks，取不到的为 null） */
  timing: StreamTiming
  /** 本轮模型名（可切片：按模型比首字耗时） */
  model: string
}

/** 首字耗时的埋点写入口（装配在 store.ts，见 `FirstTokenReport` 的说明） */
export type StreamFirstTokenReporter = (report: FirstTokenReport) => void

/**
 * 编排器眼里的检查点端口（W10-03）：只有「一轮开一个句柄」这一件事。
 *
 * `open` 允许返回 `null`：装配处此刻没接检查点（`store.ts` 的 `configureStreamCheckpoint(null)`），
 * 此时本轮**不落盘、也不声称已保存**。加这个返回值是为了让「整条链路不接」成为一种真的运行期状态，
 * 而不是靠「装配处别传这个字段」——后者在组合根只有一个实例时做不到按需切换。
 */
export type StreamCheckpointPort = {
  open(input: { readonly messageId: string }): StreamCheckpointSink | null
}

export type StreamOrchestratorPorts = {
  get: StoreGet
  set: StoreSet
  runtime: ChatRuntime
  messages: MessagesSlice
  drafts: DraftSlice
  settings: SettingsSlice
  wait: StreamWaitPorts
  /** 当前生效的会话存储实现（读取附件原件用） */
  repository: () => SessionRepositoryWithFiles
  /** 诊断写入口（注入，见 slices/types.ts 的 ChatDiagnostics） */
  diagnostics: ChatDiagnostics
  /**
   * 首字耗时埋点（母单 #301 / 维度 1）：编排器只报「首字到了、从点发送到现在多久」，
   * 写日志留在装配处（`store.ts` 是唯一 import 采集器的地方）。见 `FirstTokenReport`。
   */
  firstToken: StreamFirstTokenReporter
  /** 重试阈值（装配处从 limits.ts 取出后传入） */
  retry: StreamRetryConfig
  /**
   * L2 流式检查点端口（W9-02，09 §5.4 / A19）：装配处传 `createStreamCheckpointWiring(deps).ports`。
   *
   * 可选是刻意的：装配处没接这一条时，本轮**不做**检查点、也一个字的「已保存」都不声称
   * （不伪造 `savedChars`、不写终态）。真正的失败关闭在端口内部：一旦落盘失败就抛错，
   * 编排器让整轮按 error 收尾，不会静默继续往后吐字。
   */
  checkpoint?: StreamCheckpointPort
}

/**
 * 当前已收到的正文全文（只算 `text` 块）。
 * 思考块不算「已保存的字」：用户能数出来的是正文，把思考也算进去会让「有 N 字已保存」这个
 * 数字在恢复后对不上（A19：数字必须来自实际保存的正文）。
 */
const replyText = (reply: AssistantMessage): string =>
  reply.blocks.reduce((total, block) => (block.type === 'text' ? total + block.text : total), '')

/**
 * 重试判定的纯逻辑在 pure/streamOutcome.ts；这里只把「上限」与「可重试分类」注入进去，
 * 对外仍是原来的 decideStreamRetry({ error, attempt, receivedContent, aborted, fileRecovered })。
 * （isRetryableApiError 经 errors.ts → client.ts 依赖 Capacitor / i18n，不能让 pure/ 直接引用。）
 */
export type { StreamRetryDecision } from '../pure/streamOutcome.js'

/** ApiError 的类型守卫：classifyFailure 只认结构，instanceof 留在编排器这一侧 */
const isApiError = (error: unknown): error is ApiError => error instanceof ApiError

export const createStreamOrchestrator = (ports: StreamOrchestratorPorts) => {
  const { get, set, runtime, messages, drafts, settings, wait, repository, diagnostics } = ports
  const { record, recordEvent, recordAction, captureStateSnapshot, errorMeta } = diagnostics
  const reportFirstToken = ports.firstToken
  const retryLimit = ports.retry.limit
  /**
   * 重试判定的纯逻辑在 pure/streamOutcome.ts；这里只把「上限」与「可重试分类」注入进去，
   * 对外仍是原来的 decideStreamRetry({ error, attempt, receivedContent, aborted, fileRecovered })。
   * （isRetryableApiError 经 errors.ts → client.ts 依赖 Capacitor / i18n，不能让 pure/ 直接引用。）
   */
  const decideStreamRetry = createStreamRetryDecider({
    limit: retryLimit,
    isRetryable: isRetryableApiError,
  })

  /** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
  const waitForRetry = (attempt: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      function onAbort() {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        ports.retry.baseDelayMs * 2 ** attempt
      )
      signal.addEventListener('abort', onAbort, { once: true })
    })

  /**
   * 服务端刚判失效、等着本轮重传的附件（本地 id → 附件）。
   * 只有「本来就有 file_id、被服务端判失效」的附件会登记在这里：原件在我们手上、当初上传成功过，
   * 重传是自愈（换服务地址后旧 file_id 全失效就是这条路径），不属于「重传历史记录」。
   * 导入会话的历史附件从来没上传成功过（`serverId` 一律是 null，见 `history/toLocal.ts`），
   * 永远进不了这个集合 —— 这正是 #379 的隔离点。
   */
  const recoveringFiles = new Map<string, FileAttachment>()

  /** 一轮请求的收尾：写入计划算出的新会话 → 落盘 → 开始流式请求 */
  const commitRound = (sessionId: string, plan: RoundPlan) => {
    runtime.updateSession(sessionId, () => plan.session)
    runtime.persist(sessionId)
    void streamReply(sessionId, plan.reply, {
      history: plan.history,
      question: plan.question,
      prefix: plan.prefix,
    })
  }

  const stopReply = (sessionId: string) => runtime.getStreamController(sessionId)?.abort()

  /**
   * 主记录落盘，并**等到它真的写完**（W9-02）。
   *
   * `runtime.persist` 是发起即返回（void）——检查点的清理必须排在主记录持久化之后，
   * 否则「先清检查点、主记录后到」中间崩一次，唯一的正文副本就没了（09 §5.3 的顺序要求）。
   * 所以这里自己再等一次 `saveSession`：交出去的 `writeMainRecord` 因此是可以 await 的。
   */
  const persistMainRecord = async (sessionId: string): Promise<void> => {
    const session = runtime.getSession(sessionId)
    if (!session) {
      // 会话已经不在了（流式途中被删除 / 被导入替换）：主记录写不进去，检查点就不许清。
      throw new Error('stream-checkpoint: 主记录不存在，检查点不清')
    }
    runtime.persist(sessionId)
    await repository().saveSession(session, runtime.pendingFiles.get(sessionId))
  }

  /**
   * 中断 / 失败收尾（W9-02）：把已经显示出来的正文强制落最后一笔，检查点**保留**。
   *
   * 这里**不重抛**，因为本轮已经以 stopped / error 收尾（绝不可能是 done），再抛出去只会变成
   * `void streamReply(...)` 的未处理 rejection；但也不装作成功：落一条 error 诊断，并把
   * 「未保存」写进结构化字段（09 §5.4 要求失败时界面能显示未保存状态，而不是显示「已保存」）。
   */
  const suspendCheckpoint = async (
    sink: StreamCheckpointSink | null,
    reply: AssistantMessage,
    path: 'stopped' | 'error'
  ): Promise<void> => {
    if (!sink) {
      return
    }
    try {
      const outcome = await sink.suspend({ text: replyText(reply) })
      // 一个字都没落过盘时不打点：那种轮次什么也没保存，报「0 字已保存」只是噪音
      if (outcome.forced || outcome.notice.savedChars > 0) {
        record('chat_send', 'info', 'stream checkpoint suspended', {
          reason: path,
          'checkpoint.status': outcome.notice.status,
          'checkpoint.savedChars': outcome.notice.savedChars,
          'checkpoint.seq': outcome.savedSeq,
        })
      }
    } catch (error) {
      record('chat_send', 'error', 'stream checkpoint flush failed', {
        reason: path,
        'checkpoint.unsaved': true,
        'error.msg': error instanceof Error ? error.message : 'unknown',
      })
    }
  }

  /**
   * 提交指定会话的最新草稿；null 表示新建会话。
   * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
   */
  const sendMessage = (targetSessionId: string | null) => {
    if (get().importingHistory || !get().ready) {
      return false
    }
    const prepared = drafts.prepareDraft(targetSessionId)
    if (!prepared) {
      return false
    }
    const { text, files } = prepared
    // 关键业务动作：只记字符数、附件数与本轮模式，正文绝不进日志
    // （模式进日志是为了 issue #25 的取证口径：用户反馈「专家模式和快速没区别」时能直接对上）
    recordAction('chat_send', 'send-message', {
      chars: text.length,
      files: files.length,
      mode: settings.read().chatMode,
      ...buildMeta({
        flow: 'chat',
        stage: 'chat.send',
        attempt: 1,
        endpointKey: endpointKeyFromUrl(getBaseUrl()),
      }),
      model: settings.model(),
    })
    void captureStateSnapshot('after-chat-send')
    const existing = targetSessionId === null ? null : (runtime.canStartRound(targetSessionId) ?? null)
    if (targetSessionId !== null && !existing) {
      return false
    }
    const plan = planSend({ session: existing, text, files }, settings.planPorts)
    const sessionId = plan.session.id
    const created = plan.created
    if (created) {
      runtime.touchSession(created.id)
      set((state) => ({
        sessions: [toSessionSummary(created), ...state.sessions],
        sessionCache: { ...state.sessionCache, [created.id]: created },
        activeId: created.id,
      }))
    }
    runtime.updateSession(sessionId, () => plan.session)
    drafts.registerPendingFiles(sessionId, files)
    runtime.persist(sessionId)
    drafts.commitDraft(targetSessionId)
    void streamReply(sessionId, plan.reply, { history: plan.history, question: plan.question })
    return true
  }

  /** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
  const regenerateReply = (sessionId: string, messageId?: string) => {
    const session = runtime.canStartRound(sessionId)
    const plan = session && planRegenerate(session, messageId, settings.planPorts)
    if (plan) {
      commitRound(sessionId, plan)
    }
  }

  /** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
  const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
    const session = runtime.canStartRound(sessionId)
    const plan = session && planEdit(session, messageId, content, settings.planPorts)
    if (!plan) {
      return false
    }
    commitRound(sessionId, plan)
    return true
  }

  /** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
  const continueReply = (sessionId: string, messageId: string) => {
    const session = runtime.canStartRound(sessionId)
    const plan = session && planContinue(session, messageId, settings.continuePorts)
    if (plan) {
      commitRound(sessionId, plan)
    }
  }

  /** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
  const retryUpload = (sessionId: string, messageId: string) => {
    const session = runtime.canStartRound(sessionId)
    const plan = session && planRetryUpload(session, messageId)
    if (plan) {
      commitRound(sessionId, plan)
    }
  }

  /**
   * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
   * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
   */
  const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
    if (file.serverId) {
      return file.serverId
    }
    const task = useUploads.getState().tasks[file.id]
    if (task?.status === 'done') {
      return task.serverId
    }
    const blob = await repository().loadFile(file.id)
    if (!blob) {
      return null
    }
    return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
  }

  /**
   * 发送前补齐附件的 serverId。
   * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
   * - **历史轮次的附件默认不补传**（#379）：它们属于既有消息记录，发新消息不该触发上传。
   *   导入会话的历史附件 `serverId` 一律是 null（`history/toLocal.ts` 的 `toFile`），旧代码每轮都
   *   拿本地原件重传一次；导入的文档没有原件则静默跳过，导入的图片有原件就真的打一次 Files API，
   *   失败态写进上传任务表、被卡片读成「上传失败」——纯文字消息也跟着背锅。
   *   现在没有 serverId 的历史附件由 `toFileBlocks` 自然排除在请求之外：只展示，不重传、不阻断发送。
   * - 例外：服务端判失效、由 `reuploadInvalidatedFiles` 登记进 `recoveringFiles` 的附件仍会重传一次
   *   （它们本来有 file_id，原件也在本机，重传是自愈；换服务地址后历史附件靠这条路径恢复）。
   */
  const prepareFiles = async (
    sessionId: string,
    snapshot: RoundRequest,
    signal: AbortSignal
  ): Promise<RoundRequest> => {
    const epoch = runtime.currentEpoch()
    // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
    // 否则快照里仍是旧 id，补传会直接复用它。
    let request = messages.refreshRequest(sessionId, snapshot)
    const apiKey = getApiKey()
    const serverIds = new Map<string, string>()
    // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const uploads = Promise.allSettled(
      request.question.files.map(async (file) => {
        const serverId = await ensureServerId(apiKey, file)
        if (serverId) {
          serverIds.set(file.id, serverId)
        }
      })
    )
    void uploads.then(() => {
      if (epoch === runtime.currentEpoch()) {
        messages.saveServerIds(sessionId, serverIds)
      }
    })
    const results = await Promise.race([uploads, aborted])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) {
      throw failed.reason
    }

    // 历史附件不补传（#379）：它们属于既有消息记录，发新消息不该触发上传。
    // 唯一的例外是服务端刚判失效、由 reuploadInvalidatedFiles 登记的附件（recoveringFiles）：
    // 那种附件本来有 file_id，重传是自愈，不是「重传历史记录」。
    const skipped = new Set<string>()
    for (const [user] of getContextRounds(request.history)) {
      for (const file of user.files) {
        if (file.serverId || serverIds.has(file.id)) {
          continue
        }
        const recovering = recoveringFiles.get(file.id)
        if (!recovering) {
          skipped.add(file.id)
          continue
        }
        // 一次请求只用一次：失败也不再排队重来，避免把失败态留在卡片上
        recoveringFiles.delete(file.id)
        signal.throwIfAborted()
        try {
          const serverId = await Promise.race([ensureServerId(apiKey, recovering), aborted])
          if (serverId) {
            serverIds.set(file.id, serverId)
            messages.saveServerIds(sessionId, new Map([[file.id, serverId]]))
          }
        } catch {
          signal.throwIfAborted()
          // 自愈失败也不许把「上传失败」写进历史附件的卡片（#379 的症状就是这个）
          cancelUpload(file.id)
          record('chat_send', 'warn', 'history attachment recovery failed', {
            reason: 'history',
            status: 'error',
          })
        }
      }
    }
    if (skipped.size > 0) {
      record('chat_send', 'info', 'history attachments not re-uploaded', {
        count: skipped.size,
        reason: 'history',
      })
    }

    // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
    const session = runtime.getSession(sessionId)
    const resolve = <T extends Message>(message: T): T =>
      (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
    return {
      history: request.history.map(resolve),
      question: resolve(request.question),
      prefix: request.prefix,
    }
  }

  /** 本次请求实际会用到的服务端 file_id */
  const collectServerFileIds = (request: RoundRequest): Set<string> =>
    planCollectServerFileIds(
      request,
      getContextRounds(request.history).map(([user]) => user)
    )

  /**
   * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
   * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
   * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
   */
  const reuploadInvalidatedFiles = (
    sessionId: string,
    request: RoundRequest,
    error: unknown
  ): boolean => {
    if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
      return false
    }
    const mentioned = extractFileIds(error.message)
    // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
    const targets =
      mentioned.length > 0
        ? new Set(mentioned)
        : collectServerFileIds(messages.refreshRequest(sessionId, request))
    const session = runtime.getSession(sessionId)
    if (targets.size === 0 || !session) {
      return false
    }
    const { messages: invalidated, localIds, recovering } = invalidateFiles(session.messages, targets)
    if (localIds.length === 0) {
      return false
    }
    // 登记待重传：历史轮次的附件平时不补传（#379），只有这里登记过的才允许重传一次
    recovering.forEach((attachment, id) => recoveringFiles.set(id, attachment))
    runtime.updateSession(sessionId, (current) => ({ ...current, messages: invalidated }))
    // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
    localIds.forEach(cancelUpload)
    runtime.persist(sessionId)
    return true
  }

  /**
   * 首轮回答正常结束后补一个会话标题（只在没有原生标题的协议上做，见 autoTitle.ts）。
   *
   * 触发规则沿用现有的 titleRequests 语义：
   * - 会话已有标题（含用户手动改名）→ 不触发、不覆盖；
   * - 同一会话只触发一次（autoTitleDone），失败回退后也算处理过；
   * - 异步执行，不阻塞 UI；失败只回退到本地截取，不向用户报错。
   */
  const scheduleAutoTitle = (sessionId: string) => {
    if (settings.usesLocalTitle()) {
      // DeepSeek 官方模式：服务端在 message_delta 里返回 title，本地不生成
      return
    }
    if (runtime.autoTitleDone.has(sessionId)) {
      return
    }
    const session = runtime.getSession(sessionId)
    if (!session || session.title) {
      return
    }
    // 只喂第一条人类消息（不要问答对）
    const first = session.messages.find((message) => message.role === 'user')
    const text = first?.content?.trim() ?? ''
    runtime.autoTitleDone.add(sessionId)
    if (!text) {
      return
    }
    const task = new AbortController()
    runtime.autoTitleTasks.set(sessionId, task)
    void generateSessionTitle(text, task.signal)
      .then((title) => {
        if (!title || task.signal.aborted) {
          return
        }
        if (get().importingHistory || runtime.deletingSessions.has(sessionId)) {
          return
        }
        // 「只写一次」：期间用户改名了就保留用户的标题
        runtime.updateSession(sessionId, (current) => (current.title ? current : { ...current, title }))
        runtime.persist(sessionId)
      })
      .catch(() => {
        // 标题永远不影响对话：任何异常都吞掉
      })
      .finally(() => {
        if (runtime.autoTitleTasks.get(sessionId) === task) {
          runtime.autoTitleTasks.delete(sessionId)
        }
      })
  }

  /**
   * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
   * 补传失败时回复记为 upload 错误，可重试。
   * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
   */
  const streamReply = async (
    sessionId: string,
    initial: AssistantMessage,
    request: RoundRequest
  ) => {
    const controller = new AbortController()
    /** 本轮开始时间：chat_first_token / chat_done / 中止都用它算耗时（老口径，保持不变） */
    const startedAt = Date.now()
    /**
     * 本轮分段计时（#306 / #101）：附件补齐 → 请求发出 → 响应头 → 首字 → 吐字，
     * 每一段都能单独比较。老口径的 startedAt 在附件补齐**之前**，混了上传耗时，
     * 所以「上游排队慢」和「弱网吐字慢」在旧日志里是同一个数。
     */
    const meter = createStreamMeter()
    /** 本轮是第几次尝试（重试会递增）：第一次就慢 与 重试后才成 必须分得开 */
    let attemptNo = 1
    /** 端点键（只写 config/endpoints.json 的键，不写完整 URL） */
    const endpointKey = () => endpointKeyFromUrl(getBaseUrl())
    /** 是否已记过第一个 token（只记一次） */
    let firstTokenLogged = false
    if (!runtime.getSession(sessionId)?.title) {
      runtime.titleRequests.add(controller)
    }
    set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
    let reply = initial
    let frame = 0
    /** 本轮是否正常收尾（stop）：只有正常结束才补会话标题 */
    let finished = false
    const flush = () => {
      cancelAnimationFrame(frame)
      frame = 0
      messages.applyReply(sessionId, reply)
    }
    runtime.streamFlushes.set(sessionId, flush)
    /**
     * 本轮 L2 检查点句柄（W9-02）：装配处没接 `checkpoint` 端口时为 null，
     * 之后所有检查点动作整体跳过 —— 不落盘，也**不**对外声称「已保存 N 字」。
     */
    const checkpoint = ports.checkpoint?.open({ messageId: initial.id }) ?? null
    /** 本轮检查点是否已经收过尾（commit / suspend 都算）；`finally` 只补漏，不重做 */
    let checkpointSettled = false
    /**
     * 完成路径的提交：补落最后一笔 → 在**同一事务**里先写主记录、再清检查点。
     * 抛错交给调用方定性：正常结束路径让它冒到 catch（整轮按 error 收尾，失败关闭）。
     */
    const commitCheckpoint = async (
      sink: StreamCheckpointSink,
      settled: AssistantMessage
    ): Promise<void> => {
      await sink.commit({
        text: replyText(settled),
        writeMainRecord: async () => {
          messages.applyReply(sessionId, settled)
          await persistMainRecord(sessionId)
        },
      })
    }
    /**
     * 完成路径的提交（W10-03 接线时补）：**先让可见状态落地，再把提交交给受管 promise**。
     *
     * 为什么不 await：主记录写可能很慢（IDB 卡住 / 存储排队），把本轮收尾押在它上面，界面就一直停在
     * 「流式中」，等于拿「卡住」冒充「保存中」。顺序与失败关闭一点不放松：`journal.commitWith`
     * 保证「先主记录、后清检查点」，提交没确认完成就**不清**检查点；一旦失败，这里把这一轮翻成
     * error 并留「未保存」诊断（09 §5.4）。停在半截的那条检查点由启动恢复认领。
     */
    const commitInBackground = (sink: StreamCheckpointSink, settled: AssistantMessage): void => {
      // 可见状态先落地（`writeMainRecord` 里还会再 apply 一次，幂等）
      messages.applyReply(sessionId, settled)
      void commitCheckpoint(sink, settled).catch((error: unknown) => {
        const failed = settleReply(settled, 'error', Date.now())
        messages.applyReply(sessionId, failed)
        runtime.persist(sessionId)
        record('chat_send', 'error', 'stream checkpoint commit failed', {
          reason: 'main-record-write-failed',
          'checkpoint.unsaved': true,
          'error.msg': error instanceof Error ? error.message : 'unknown',
        })
      })
    }
    // 等待提示从「点发送」就开始计时（#328）：附件补齐也在这段里，不再等请求发出才挂表
    wait.arm(sessionId, startedAt)

    try {
      for (let attempt = 0; ; attempt += 1) {
        /** 1 起计：日志里的 attempt 就是「第几次尝试」 */
        attemptNo = attempt + 1
        /** 附件补齐前出错属于上传失败，请求还没有发出 */
        let preparing = true
        let receivedContent = false
        try {
          wait.preparing(sessionId, request)
          const prepared = await prepareFiles(sessionId, request, controller.signal)
          preparing = false
          // 附件补齐完成、请求即将发出：阶段切到「正在连接上游」（秒数继续累加，不归零）
          wait.connecting(sessionId)
          // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
          const latestReminder = prepared.prefix
            ? prepared.prefix.latestReminder
            : settings.latestReminder()
          reply = { ...reply, latestReminder }
          messages.applyReply(sessionId, reply)
          runtime.persist(sessionId)
          const spec = settings.spec()
          // 协议不支持思考（caps.thinking=false，由 reasoningParam 派生）时请求侧也不开，
          // 避免历史里带思考块回传
          const thinking = (initial.thinking ?? false) && spec.caps.thinking
          const { system, messages: requestMessages } = assembleRequest({
            supportsLatestReminder: requestGates(spec).latest_reminder,
            systemPrompt: SYSTEM_PROMPT,
            messages: toRequestMessages(
              prepared.history,
              prepared.question,
              prepared.prefix,
              thinking,
              latestReminder,
              // 裁剪边界跟着会话走（#345）：同一会话的后续轮次沿用同一个边界，
              // 请求前缀逐字节稳定，上游上下文缓存才会命中
              { anchorKey: sessionId }
            ),
            fold: foldReminders,
          })
          // 附件已补齐、请求即将发出：prepMs 到此为止，后面的耗时才是「等上游」
          meter.markRequest()
          // 字段发不发由 requestBody.ts 里的 REQUEST_GATES 决定，这里只把本轮信息传进去
          const body = buildMessageBody(spec, {
            model: initial.model ?? settings.model(),
            system,
            messages: requestMessages,
            thinking,
            search: initial.search ?? false,
            title: runtime.titleRequests.has(controller),
          })
          const events = streamMessage(getApiKey(), body, controller.signal, {
            // 只接「响应头到手」这一个时刻：首字与分段的间隔在下面的事件循环里记（要带字符数）
            onHeaders: () => {
              meter.markHeaders()
              // 已连上、还没出字：「等首字」与「还没连上」在界面上要能分开（#328 G2/G3）
              wait.awaitingFirstToken(sessionId)
            },
          })
          const blockIndexes = new Map<number, number>()
          for await (const event of events) {
            receivedContent ||= event.type === 'content_block_start'
            if (
              event.type === 'message_delta' &&
              (event.delta.stop_reason === 'end_turn' ||
                event.delta.stop_reason === 'max_tokens') &&
              event.delta.title?.trim() &&
              runtime.titleRequests.has(controller) &&
              !controller.signal.aborted &&
              !get().importingHistory
            ) {
              const title = event.delta.title.trim()
              runtime.updateSession(sessionId, (session) =>
                session.title ? session : { ...session, title }
              )
              runtime.titleRequests.delete(controller)
            }
            // 分段计时：只在**内容事件**上打点。message_start / ping 不是「首字」，
            // 拿它们当首字会把「建连完成」记成「用户看到第一个字」。
            if (event.type === 'content_block_start' || event.type === 'content_block_delta') {
              meter.markEvent(
                event.type === 'content_block_delta' && event.delta.type === 'text_delta'
                  ? event.delta.text.length
                  : 0
              )
            }
            if (
              !firstTokenLogged &&
              (event.type === 'content_block_start' || event.type === 'content_block_delta')
            ) {
              firstTokenLogged = true
              /**
               * 首字到了（#328）：第一个块是**思考**时提示不撤，改成「模型正在思考」——
               * 思考期可能几十秒没有正文（hidden 档连思考块都不显示），撤掉就成了无文案干等；
               * 正文/工具块才是「用户看到内容」，那时才撤。
               */
              if (event.type === 'content_block_start' && event.content_block.type === 'thinking') {
                wait.thinking(sessionId)
              } else {
                wait.clear(sessionId)
              }
              /**
               * 首字耗时埋点（母单 #301 / 维度 1）：耗时在这里算——`startedAt` 是点发送那一刻，
               * `Date.now()` 是首 token 到达这一刻，差值是真实的「发送 → 首字」。
               * 日志本身由装配处写（`ports.firstToken` → `store.ts` 的 `recordEvent`）。
               */
              reportFirstToken({
                durationMs: Date.now() - startedAt,
                attempt: attemptNo,
                endpointKey: endpointKey(),
                timing: meter.snapshot(),
                model: initial.model ?? settings.model(),
              })
            }
            // 思考块之后开始吐正文/工具块：思考期的等待提示到此结束
            if (
              firstTokenLogged &&
              event.type === 'content_block_start' &&
              event.content_block.type !== 'thinking'
            ) {
              wait.clear(sessionId)
            }
            reply = applyEvent(reply, event, Date.now(), blockIndexes)
            /**
             * L2 检查点（W9-02，09 §5.4）：每个**正文** chunk 到达后过一遍判定
             * （1 秒或 4 KiB 先到者落盘）。字节数按 UTF-8 真实字节算，与「4 KiB」同一个单位。
             *
             * 这里 `await` 是刻意的：落盘失败必须让本轮失败（异常冒到 catch ⇒ 按 error 收尾），
             * 不许「这次写不进去、接着往后吐字、最后显示成完成」。
             */
            if (
              checkpoint &&
              event.type === 'content_block_delta' &&
              event.delta.type === 'text_delta' &&
              event.delta.text.length > 0
            ) {
              await checkpoint.onChunk({
                text: replyText(reply),
                bytes: utf8(event.delta.text).length,
              })
            }
            if (document.visibilityState === 'hidden') {
              flush()
            } else {
              frame ||= requestAnimationFrame(flush)
            }
          }
          const settledDone = settleReply(reply, 'done', Date.now())
          reply = settledDone
          if (checkpoint) {
            // 正常结束（路径①）：补落最后一笔，再按「主记录 → 清检查点」的顺序提交（见 commitInBackground）
            commitInBackground(checkpoint, settledDone)
            checkpointSettled = true
          }
          const timing = meter.snapshot()
          recordEvent('chat_done', `chat done in ${Date.now() - startedAt}ms`, {
            ...buildMeta({
              flow: 'chat',
              stage: 'chat.settle',
              attempt: attemptNo,
              status: 'ok',
              endpointKey: endpointKey(),
              ...streamTimingMeta(timing),
              // 以最终渲染出来的正文长度为准（meter 只累加增量，丢帧时会少算）
              chars: reply.blocks.reduce(
                (total, block) => total + (block.type === 'text' ? block.text.length : 0),
                0
              ),
            }),
            model: initial.model ?? settings.model(),
          })
          finished = true
          break
        } catch (error) {
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            // 用户中断（路径②）：强制 flush 已收正文，检查点保留 —— 重启后按「中断、有 N 字已保存」恢复，
            // 这条路径**绝不**写终态（半截正文不许标成完成，A19）。
            await suspendCheckpoint(checkpoint, reply, 'stopped')
            checkpointSettled = true
            const abortedTiming = meter.snapshot()
            recordEvent('chat_abort', `chat aborted after ${Date.now() - startedAt}ms`, {
              ...buildMeta({
                flow: 'chat',
                stage: 'chat.settle',
                attempt: attemptNo,
                status: 'aborted',
                endpointKey: endpointKey(),
                durationMs: Date.now() - startedAt,
                ...(abortedTiming.ttfbMs === null ? {} : { ttfbMs: abortedTiming.ttfbMs }),
                ...(abortedTiming.firstTokenMs === null
                  ? {}
                  : { firstTokenMs: abortedTiming.firstTokenMs }),
                chunks: abortedTiming.chunks,
                chars: abortedTiming.chars,
              }),
              // 与兄弟事件 chat_first_token / chat_done 同口径（#315）：中断也要能按模型切片
              model: initial.model ?? settings.model(),
            })
            break
          }
          // 条件分类 + 界面固定文案 + 落盘的 error 载荷，口径见 pure/streamOutcome.ts
          const { condition, notice, replyError } = classifyFailure(error, {
            apiKey: getApiKey(),
            classifyApiError,
            classifyKeyFailure,
            isApiError,
          })
          // 失败必录：请求阶段、HTTP 状态、耗时、错误原文一次记全
          const failedTiming = meter.snapshot()
          const apiFailure = error instanceof ApiError ? error : null
          // 上游状态码：有就写真实码（400 / 422 / 502 …），没有（请求没到达）才写 'error'。
          // 这样失败日志里 `status` 一眼能看出「到底是上游回了个码，还是根本没连上」（#324）
          const failedStatus =
            apiFailure && typeof apiFailure.status === 'number' ? apiFailure.status : 'error'
          // 是否发生在 SSE 流里（error 帧 / 断流 / 空闲超时）：排查「上游有没有开始流」的第一分界
          const failedInStream =
            apiFailure !== null &&
            (apiFailure.kind === 'stream' ||
              apiFailure.kind === 'interrupted' ||
              apiFailure.kind === 'idle')
          // idle 触发标记（#150）：超时阈值原样落盘，便于和 streamIdleTimeoutMs 对账
          const idleMs = /no data (?:received )?for (\d+)ms/.exec(apiFailure?.detail ?? '')?.[1]
          record('error', 'error', 'chat stream failed', {
            ...buildMeta({
              flow: 'chat',
              stage: preparing ? 'chat.upload' : 'chat.stream',
              attempt: attemptNo,
              status: failedStatus,
              endpointKey: endpointKey(),
              durationMs: Date.now() - startedAt,
              ...(failedTiming.prepMs === null ? {} : { prepMs: failedTiming.prepMs }),
              ...(failedTiming.ttfbMs === null ? {} : { ttfbMs: failedTiming.ttfbMs }),
              ...(failedTiming.firstTokenMs === null
                ? {}
                : { firstTokenMs: failedTiming.firstTokenMs }),
              chunks: failedTiming.chunks,
              // 上游短码（error.code / error.type）：官方端点所有 400 都是 invalid_request_error，
              // 只有它和 message 能区分「模型不存在 / 参数错 / 内容拦截」（#324）
              ...(apiFailure?.upstreamCode ? { upstreamCode: apiFailure.upstreamCode } : {}),
            }),
            // 上游是不是已经开始了流（SSE）：true = 断在流里，false = 流开始前就失败
            streaming: failedInStream,
            ...(idleMs ? { 'idle.ms': Number(idleMs) } : {}),
            // 用户在界面上会看到什么：条件分类 + i18n 文案 key（用来核实「到底有没有提示」）
            'ui.condition': condition,
            ...(notice
              ? { 'ui.notice': notice.key }
              : { 'ui.notice': error instanceof ApiError ? error.kind : 'unknown' }),
            // 额度不足单独打标（#299）：诊断层不新增枚举，用结构化字段统计，
            // 这样「余额不足次数」能被单独筛出来，不会混进网络/限流错误里。
            ...(condition === 'insufficientBalance'
              ? {
                  'billing.quota': 'exhausted',
                  ...(error instanceof ApiError && error.upstreamCode
                    ? { 'billing.quota.code': error.upstreamCode }
                    : {}),
                }
              : {}),
            // 断流等情况的原始报错原文：只进日志，界面上给固定文案
            ...(error instanceof ApiError && error.detail ? { 'error.detail': error.detail } : {}),
            ...errorMeta(error),
          })
          void captureStateSnapshot('after-chat-error')
          if (preparing) {
            reply = settleReply(reply, 'error', Date.now(), {
              kind: 'upload',
              message: '',
              localMessage: describeUploadError(error),
              retryable: isRetryableApiError(error),
            })
            // 附件补传失败：请求都没发出，检查点里通常一个字都没有；照样走一次收尾，
            // 免得「已经有过一次中断的检查点 + 这一轮失败」这种组合漏掉 flush（幂等，0 字节不写）。
            await suspendCheckpoint(checkpoint, reply, 'error')
            checkpointSettled = true
            break
          }
          // 附件失效是 400（补传后才可自愈）：先确认「本来就要再发一次」再补传，避免白清 serverId。
          // 收到过内容块（含丢弃的客户端工具）后不自动重发。
          const mayRetry =
            attempt < retryLimit && !receivedContent && !controller.signal.aborted
          const fileRecovered =
            mayRetry &&
            !isRetryableApiError(error) &&
            reuploadInvalidatedFiles(sessionId, request, error)
          const decision = decideStreamRetry({
            error,
            attempt,
            receivedContent,
            aborted: controller.signal.aborted,
            fileRecovered,
          })
          if (decision === 'retry') {
            // 让用户看见「正在第 N 次重试」，而不是静默卡住；秒数从点发送累计，不因重试归零（#328 G6）
            wait.retrying(sessionId, { attempt: attempt + 1, limit: retryLimit })
            await waitForRetry(attempt, controller.signal)
            if (controller.signal.aborted) {
              reply = settleReply(reply, 'stopped', Date.now())
              await suspendCheckpoint(checkpoint, reply, 'stopped')
              checkpointSettled = true
              break
            }
            continue
          }
          if (isCompletedInterruption(error, reply.stopReason, isApiError)) {
            // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop：这是完成
            const settledDone = settleReply(reply, 'done', Date.now())
            reply = settledDone
            if (checkpoint) {
              // 提交失败由 commitInBackground 翻成 error（09 §5.4「失败显示未保存状态」）
              commitInBackground(checkpoint, settledDone)
              checkpointSettled = true
            }
          } else {
            reply = settleReply(reply, 'error', Date.now(), replyError)
            // 网络错误 / 断流（路径③）：同用户中断 —— 强制 flush，检查点保留，不写终态。
            await suspendCheckpoint(checkpoint, reply, 'error')
            checkpointSettled = true
          }
          break
        }
      }
      // 首轮回答正常结束后异步补标题（不阻塞 UI；没有原生标题的协议才走本地生成）
      if (finished) {
        scheduleAutoTitle(sessionId)
      }
    } finally {
      /**
       * 三条收尾路径各自都会收检查点；这里只补「一条都没走过」的漏网情况
       * （例如循环被外面的异常打断）。补的是 suspend，不是 commit：没确认完成就不许清检查点。
       */
      if (checkpoint && !checkpointSettled) {
        await suspendCheckpoint(checkpoint, reply, 'error')
        checkpointSettled = true
      }
      runtime.titleRequests.delete(controller)
      runtime.streamFlushes.delete(sessionId)
      // 失效自愈的登记只在同一轮的重试间有效：收尾即清，别让下一轮拿旧附件重传（#379）
      recoveringFiles.clear()
      // 本轮无论怎么结束，等待提示都要撤下（含用户停止与各类报错）
      wait.clear(sessionId)
      cancelAnimationFrame(frame)
      messages.applyReply(sessionId, reply)
      set((state) => ({
        streaming: Object.fromEntries(
          Object.entries(state.streaming).filter(([id]) => id !== sessionId)
        ),
      }))
      runtime.persist(sessionId)
    }
  }

  return {
    sendMessage,
    stopReply,
    regenerateReply,
    editMessage,
    continueReply,
    retryUpload,
    decideStreamRetry,
  }
}

export type StreamOrchestrator = ReturnType<typeof createStreamOrchestrator>
