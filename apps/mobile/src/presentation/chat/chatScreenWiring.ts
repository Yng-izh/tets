/**
 * 把**装配好的容器**接成聊天工作台的端口（W11-06 / W15-04）。
 *
 * 这是本 WP 唯一碰容器的文件，也是唯一 import `src/shell/composeRoot.js` 的地方 ——
 * 而且只用 `import type`（编译后不留运行时依赖），presentation 的其余部分对容器一无所知。
 *
 * 为什么折算放在这里而不是 core 里：
 *   · 用例的返回形状（`ChatResult<RoundOutcome>` / `SessionResult` / `MessageResult`）属于**领域契约**，
 *     界面只该看见「成功/失败 + 正文 + 新会话」。把三层 `.ok/.value/.error` 的翻译压在这一层，
 *     core 与测试就能用一句 `{ ok: true, session, text }` 驱动，不必伪造领域对象；
 *   · 「重新生成」「切版本」都要拿当前会话当入参，会话引用只有装配层持有（界面不缓存领域对象）。
 *
 * W15-04 新增富内容接线（`createRichChatHandlers` / `createChatScreenPorts` 的 `rich` 字段）：
 *   · **剪贴板复制**：代码块源码 / 公式原始 TeX / 表格 GFM → `container.ports.adapters.clipboardAudio.writeText(text)`；
 *   · **代码片段下载**：按语言用 `guessExtensionByLanguage` 定扩展名（缺省用 `fileName`），编码为 UTF-8 字节后写进
 *     `container.ports.files.writeBytes(path, bytes)`（落盘到沙箱逻辑目录如 `downloads/<code>.<ext>`）；
 *   · **会话分支**：对接 `container.features.sessions.fork({ sessionId, atMessageId })`，父会话不变、返回新会话 ID，
 *     并触发 `onBranchCreated(newSessionId)`；
 *   · **带附件发送**：用 `buildAttachmentContext`（封装 `buildContextPlan` + `renderContextText`）按预算拼装已解析文档附件，
 *     在官方渠道下经 `gateAttachmentSend` 拦截并支持 `removeBlockedAndSend`（移除文档附件后成功发出正文）。
 *
 * 类型全部**从容器的返回类型推**（`Awaited<ReturnType<…>>`），不 import `src/services/contracts/*`：
 * D01 要求跨模块只走公开 API，推导出来的就是公开 API 的类型本身。
 */
import type { RootContainer } from '../../shell/composeRoot.js'
import { chatStreamBus } from '../../shell/adapters/chatStreamBus.js'
import {
  DEFAULT_ATTACHMENT_TOKEN_BUDGET,
  persistAttachmentTexts,
} from '../../shell/adapters/chatAttachmentContext.js'
import {
  buildContextPlan,
  gateAttachmentSend,
  removeBlockedAttachments,
  renderContextText,
  type ContextAttachment,
  type ContextBudget,
  type ContextInjectionPlan,
  type DraftAttachment,
  type GateResult,
} from '../../../../../src/features/attachments/index.js'
import { getReplyText, settleReply } from '../../../../../src/services/chat/pure/reply.js'
import { guessExtensionByLanguage } from '../../../../../src/services/markdown/codeLines.js'
import type { BranchCreationResult } from './BranchFromHereDialog.js'
import type { RichCopyPayload } from './RichMessageBody.js'
import { normalizeProviderKind } from './chatRichViewModel.js'
import type {
  ChatScreenPorts,
  EditResultView,
  RoundResultView,
  SessionLoadResultView,
  VersionSwitchResultView,
} from './chatScreenCore.js'
import type { CheckpointRecoveryPort, InterruptedCheckpointView } from './checkpointRecovery.js'
import { toMessageFiles } from './chatScreenModel.js'

/** 会话类型：直接取「打开会话」成功时的值类型（= 公开契约里的 Session） */
type OpenOutcome = Awaited<ReturnType<RootContainer['features']['sessions']['open']>>
type Session = Extract<OpenOutcome, { ok: true }>['value']
/** 一轮的结果与它里面的回复（正文取 `getReplyText(reply)`，与气泡同一口径） */
type SendOutcome = Awaited<ReturnType<RootContainer['features']['chat']['send']>>
type Round = Extract<SendOutcome, { ok: true }>['value']
type Reply = Round['reply']
type SendInput = Parameters<RootContainer['features']['chat']['send']>[0]
export type SendFileInput = SendInput['files'][number]

/** 这些失败重试没有意义（并发被占 / 用户取消 / 空文本）：界面不该给「重试」按钮。 */
const NON_RETRYABLE: readonly string[] = [
  'chat-session-busy',
  'chat-busy',
  'chat-cancelled',
  'chat-empty-text',
  'official-no-document-attachment',
  'unknown-channel-no-document-attachment',
]

/** 默认附件 token 预算（未显式传入时使用，足够容纳常规单篇文档，同时受限于上下文上限）。 */
export { DEFAULT_ATTACHMENT_TOKEN_BUDGET }

/** 默认下载逻辑目录（符合 `FilePort` 相对逻辑路径规范：无前导 `/`、无 `..`）。 */
export const DEFAULT_DOWNLOAD_DIR = 'downloads'

/** 回复上的错误字段在不同契约里是字符串或 `{code,message}`：两种都读得出来，读不出来给 null（不编）。 */
const errorTextOf = (error: Reply['error']): string | null => {
  const value: unknown = error
  if (typeof value === 'string') {
    return value
  }
  if (value !== null && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message
  }
  return null
}

/**
 * 把用户提问与已解析的文档附件按预算拼装成最终发送文本 + 注入计划。
 *
 * 为什么单独抽出 `buildAttachmentContext`：
 *   1. `contextBuilder.ts` 提供 `buildContextPlan` 与 `renderContextText` 两个原子纯函数；
 *   2. 发送接线层需要一步完成「算计划 → 渲染附件块 → 与用户正文拼接」，同时把 `plan`（含 `truncated`、
 *      `omittedChars`、`dropped`、`notices`）原样返回给调用方以便测试与 UI 核对。
 */
export interface BuildAttachmentContextInput {
  readonly text: string
  readonly attachments: readonly ContextAttachment[]
  readonly budget?: ContextBudget
}

export interface BuildAttachmentContextOutput {
  /** 拼装后的完整发送文本（若有注入的附件块则前置，与用户提问用空行分隔） */
  readonly composedText: string
  /** 仅附件部分的渲染结果（无注入附件时为空串） */
  readonly contextText: string
  /** `buildContextPlan` 的完整计划（含 `truncated`、`injected`、`dropped`、`notices`） */
  readonly plan: ContextInjectionPlan
}

export const buildAttachmentContext = (input: BuildAttachmentContextInput): BuildAttachmentContextOutput => {
  const budget: ContextBudget = input.budget ?? { availableTokens: DEFAULT_ATTACHMENT_TOKEN_BUDGET }
  const plan = buildContextPlan({
    attachments: input.attachments,
    budget,
  })
  const contextText = renderContextText(plan)
  const composedText =
    contextText === ''
      ? input.text
      : input.text.trim() === ''
        ? contextText
        : `${contextText}\n\n${input.text}`
  return { composedText, contextText, plan }
}

const hasControlOrPathSeparator = (ch: string): boolean => {
  const code = ch.charCodeAt(0)
  return ch === '\\' || ch === '/' || ch === ':' || code <= 0x1f || code === 0x7f
}

/** 清理文件名里的非法路径字符，保证落入 `FilePort` 时是合法的单段文件名。 */
const sanitizeFileSegment = (name: string): string => {
  let out = ''
  let lastUnderscore = false
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i] ?? ''
    if (hasControlOrPathSeparator(ch)) {
      if (!lastUnderscore) {
        out += '_'
        lastUnderscore = true
      }
    } else {
      out += ch
      lastUnderscore = false
    }
  }
  const cleaned = out.trim()
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'code-snippet' : cleaned
}

/**
 * 决定代码下载的最终文件名与逻辑路径：
 *   · 若显式给了 `language`，优先确保文件名以 `guessExtensionByLanguage(language)` 结尾；
 *   · 若只给了 `fileName`（例如 `RichMessageBody` 传来的 `view.downloadFileName` 已带扩展名），直接沿用；
 *   · 既没扩展名也没语言时，由 `guessExtensionByLanguage(null)` 兜底为 `.txt`。
 */
export const resolveCodeDownloadPath = (input: {
  readonly fileName?: string
  readonly language?: string | null
  readonly downloadDir?: string
}): { readonly fileName: string; readonly path: string } => {
  const dir = (input.downloadDir ?? DEFAULT_DOWNLOAD_DIR).replace(/^\/+|\/+$/g, '')
  const ext = guessExtensionByLanguage(input.language ?? null)
  const rawName = input.fileName !== undefined && input.fileName.trim() !== '' ? sanitizeFileSegment(input.fileName) : ''

  let fileName: string
  if (rawName === '') {
    fileName = `code-snippet${ext}`
  } else if (input.language !== undefined) {
    // 显式指定了 language 时，保证后缀由 guessExtensionByLanguage(language) 决定
    const dotIndex = rawName.lastIndexOf('.')
    const stem = dotIndex > 0 ? rawName.slice(0, dotIndex) : rawName
    fileName = `${stem}${ext}`
  } else if (rawName.includes('.')) {
    fileName = rawName
  } else {
    fileName = `${rawName}${ext}`
  }

  const path = dir === '' ? fileName : `${dir}/${fileName}`
  return { fileName, path }
}

/** 工作台里一条待发送的附件（兼具渠道闸门的 `DraftAttachment` 与上下文拼装的 `ContextAttachment` 信息）。 */
export interface RichAttachmentItem {
  readonly attachmentId: string
  readonly name: string
  /** 默认为 `'document'` */
  readonly kind?: DraftAttachment['kind']
  readonly status?: ContextAttachment['status']
  readonly text?: string
  readonly sha256?: string
  readonly alreadyInjected?: boolean
  readonly readable?: boolean
  /** 若该附件需要作为底层 `SendFile` 一并传给 `chat.send`，可附带此元数据 */
  readonly file?: SendFileInput
}

export interface RichChatHandlersOptions {
  /** 初始或当前会话 ID（分支缺省源会话） */
  readonly sessionId?: string | null
  /** 当前渠道标识（如 `'deepseek'` / `'official'` / `'anthropic'` / `'third-party'`）；支持函数动态读取 */
  readonly providerKind?: string | (() => string)
  /** 附件注入的默认 token 预算 */
  readonly attachmentBudget?: ContextBudget
  /** 代码片段下载的目标逻辑目录（默认 `'downloads'`） */
  readonly downloadDir?: string
  /** 会话分支创建成功后的路由跳转回调 */
  readonly onBranchCreated?: (newSessionId: string) => void
  /** 初始附件列表 */
  readonly initialAttachments?: readonly RichAttachmentItem[]
}

export interface CodeDownloadInput {
  readonly text: string
  readonly fileName?: string
  readonly language?: string | null
}

export interface CodeDownloadResult {
  readonly ok: boolean
  readonly path: string
  readonly fileName: string
  readonly byteLength: number
  readonly error?: string
}

export interface ForkFromMessageInput {
  readonly sessionId?: string
  readonly sourceSessionId?: string
  readonly atMessageId?: string
  readonly pivotMessageId?: string
}

export interface RichChatHandlers {
  /** 复制文本（代码块源码 / 公式原始 TeX / 表格 GFM）到平台剪贴板端口 */
  copyText(payload: RichCopyPayload | string): Promise<void>
  /** 下载代码片段到平台文件端口（后缀由 `guessExtensionByLanguage` 决定） */
  downloadCode(input: CodeDownloadInput): Promise<CodeDownloadResult>
  /** 从指定消息处创建分支会话，成功后触发 `onBranchCreated(newSessionId)` */
  forkFromHere(input: ForkFromMessageInput): Promise<BranchCreationResult>
  /** 读取当前挂在输入区的附件列表 */
  getAttachments(): readonly RichAttachmentItem[]
  /** 更新当前挂在输入区的附件列表 */
  setAttachments(next: readonly RichAttachmentItem[]): void
  /** 读取当前渠道标识 */
  getProviderKind(): string
  /** 切换当前渠道标识 */
  setProviderKind(providerKind: string): void
  /** 检查当前附件在当前渠道下的闸门结果 */
  checkAttachmentGate(overrideDrafts?: readonly DraftAttachment[]): GateResult
  /**
   * 带附件发送：
   *   1. 先过 `gateAttachmentSend` 检查渠道能力（官方渠道带文档附件会拦截并返回 `official-no-document-attachment`）；
   *   2. 通过后用 `buildAttachmentContext` 按预算拼装已解析文档正文，调用 `container.features.chat.send`。
   */
  sendWithAttachments(input: {
    readonly text: string
    readonly session?: Session | null
    readonly attachments?: readonly RichAttachmentItem[]
    readonly budget?: ContextBudget
    readonly providerKind?: string
  }): Promise<RoundResultView & { readonly plan?: ContextInjectionPlan; readonly gate?: GateResult }>
  /**
   * 官方渠道拦截时的「移除并发送」：
   *   清除被拦截的文档附件后，用剩余附件与原正文发送。
   */
  removeBlockedAndSend(input: {
    readonly text: string
    readonly session?: Session | null
    readonly budget?: ContextBudget
  }): Promise<RoundResultView & { readonly plan?: ContextInjectionPlan; readonly remainingAttachments: readonly RichAttachmentItem[] }>
}

export type ChatScreenWiringOptions = {
  /** null = 全新对话（盘上还没有会话）；不是失败，也不是「读不到」 */
  readonly sessionId: string | null
  readonly insets?: { readonly top: number; readonly bottom: number }
  /** W15-04：可选的富内容与附件/分支配置 */
  readonly providerKind?: string | (() => string)
  readonly attachmentBudget?: ContextBudget
  readonly downloadDir?: string
  readonly onBranchCreated?: (newSessionId: string) => void
  readonly initialAttachments?: readonly RichAttachmentItem[]
}

const toDraftAttachment = (item: RichAttachmentItem): DraftAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  kind: item.kind ?? 'document',
  ...(item.readable === undefined ? {} : { readable: item.readable }),
})

const toContextAttachment = (item: RichAttachmentItem): ContextAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  status: item.status ?? 'parsed',
  ...(item.text === undefined ? {} : { text: item.text }),
  ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
  ...(item.alreadyInjected === undefined ? {} : { alreadyInjected: item.alreadyInjected }),
})

/**
 * W15-04：由容器造一份富内容处理器（剪贴板复制、代码下载、会话分支、带附件发送）。
 */
export const createRichChatHandlers = (
  container: RootContainer,
  options: RichChatHandlersOptions = {},
  sessionAccess?: {
    readonly getCurrent: () => Session | null
    readonly setCurrent: (session: Session) => void
  }
): RichChatHandlers => {
  let attachments: readonly RichAttachmentItem[] = options.initialAttachments ?? []
  let dynamicProviderKind: string | null = null

  const readProviderKind = (): string => {
    if (dynamicProviderKind !== null) {
      return normalizeProviderKind(dynamicProviderKind)
    }
    if (typeof options.providerKind === 'function') {
      return normalizeProviderKind(options.providerKind())
    }
    return normalizeProviderKind(options.providerKind ?? 'third-party')
  }

  const toRoundView = (round: Round): RoundResultView => {
    sessionAccess?.setCurrent(round.session)
    return {
      ok: true,
      session: round.session,
      replyId: round.reply.id,
      text: getReplyText(round.reply),
      status: round.status,
      errorMessage: errorTextOf(round.reply.error),
    }
  }

  const failure = (code: string, message: string): RoundResultView => ({
    ok: false,
    code,
    message,
    retryable: !NON_RETRYABLE.includes(code),
  })

  return {
    async copyText(payload: RichCopyPayload | string): Promise<void> {
      const text = typeof payload === 'string' ? payload : payload.text
      await container.ports.adapters.clipboardAudio.writeText(text)
    },

    async downloadCode(input: CodeDownloadInput): Promise<CodeDownloadResult> {
      const { fileName, path } = resolveCodeDownloadPath({
        fileName: input.fileName,
        language: input.language,
        downloadDir: options.downloadDir,
      })
      const bytes = new TextEncoder().encode(input.text)
      try {
        await container.ports.files.writeBytes(path, bytes)
        return { ok: true, path, fileName, byteLength: bytes.byteLength }
      } catch (error) {
        return {
          ok: false,
          path,
          fileName,
          byteLength: bytes.byteLength,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async forkFromHere(input: ForkFromMessageInput): Promise<BranchCreationResult> {
      const sourceId =
        input.sourceSessionId ??
        input.sessionId ??
        sessionAccess?.getCurrent()?.id ??
        options.sessionId ??
        null
      if (sourceId === null || sourceId === '') {
        return { ok: false, reason: '当前还没有已落盘的会话，无法从这里分支' }
      }
      const pivotId = input.pivotMessageId ?? input.atMessageId
      try {
        const result = await container.features.sessions.fork({
          sessionId: sourceId,
          ...(pivotId === undefined ? {} : { atMessageId: pivotId }),
        })
        if (!result.ok) {
          return { ok: false, reason: result.error.message }
        }
        const newSessionId = result.value.id
        options.onBranchCreated?.(newSessionId)
        return { ok: true, sessionId: newSessionId }
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },

    getAttachments(): readonly RichAttachmentItem[] {
      return attachments
    },

    setAttachments(next: readonly RichAttachmentItem[]): void {
      attachments = [...next]
    },

    getProviderKind(): string {
      return readProviderKind()
    },

    setProviderKind(providerKind: string): void {
      dynamicProviderKind = providerKind
    },

    checkAttachmentGate(overrideDrafts?: readonly DraftAttachment[]): GateResult {
      const drafts = overrideDrafts ?? attachments.map(toDraftAttachment)
      return gateAttachmentSend({ providerKind: readProviderKind(), drafts })
    },

    async sendWithAttachments(input): Promise<
      RoundResultView & { readonly plan?: ContextInjectionPlan; readonly gate?: GateResult }
    > {
      const activeAttachments = input.attachments ?? attachments
      const providerKind =
        input.providerKind === undefined ? readProviderKind() : normalizeProviderKind(input.providerKind)
      const drafts = activeAttachments.map(toDraftAttachment)
      const gate = gateAttachmentSend({ providerKind, drafts })
      if (!gate.allowed) {
        const first = gate.blocked[0]
        return {
          ...failure(
            first?.code ?? 'official-no-document-attachment',
            first?.label ?? '当前渠道不支持所选文档附件，请先移除再发送'
          ),
          gate,
        }
      }

      const documentAttachments = activeAttachments
        .filter((item) => (item.kind ?? 'document') === 'document')
        .map(toContextAttachment)
      const built = buildAttachmentContext({
        text: input.text,
        attachments: documentAttachments,
        budget: input.budget ?? options.attachmentBudget,
      })
      const files: readonly SendFileInput[] = activeAttachments
        .map((item) => item.file)
        .filter((file): file is SendFileInput => file !== undefined)

      const targetSession = input.session !== undefined ? input.session : (sessionAccess?.getCurrent() ?? null)
      try {
        // 提问落盘只存用户文字，附件正文存进附件库、发请求时按 files[].id 取回再注入
        //（`chatDeps` 的请求组装）。正文存不下就不发：发出去模型也看不到文件，用户却以为发了。
        try {
          const persistable = activeAttachments.flatMap((item) =>
            item.file === undefined || item.text === undefined || (item.kind ?? 'document') !== 'document'
              ? []
              : [
                  {
                    id: item.file.id,
                    name: item.file.name,
                    mimeType: item.file.mimeType,
                    size: item.file.size,
                    sha256: item.sha256 ?? '',
                    text: item.text,
                  },
                ]
          )
          if (persistable.length > 0) {
            await persistAttachmentTexts(container.ports.features.attachments.port, persistable)
          }
        } catch (error) {
          return {
            ...failure(
              'attachment-text-store-failed',
              `附件正文保存失败：${error instanceof Error ? error.message : String(error)}`
            ),
            plan: built.plan,
            gate,
          }
        }
        const result = await container.features.chat.send({
          session: targetSession,
          text: input.text,
          files,
        })
        if (!result.ok) {
          return { ...failure(result.error.code, result.error.message), plan: built.plan, gate }
        }
        // 发送成功后清空当前草稿附件
        if (input.attachments === undefined) {
          attachments = []
        }
        return { ...toRoundView(result.value), plan: built.plan, gate }
      } catch (error) {
        return {
          ...failure('chat-transport-failed', error instanceof Error ? error.message : String(error)),
          plan: built.plan,
          gate,
        }
      }
    },

    async removeBlockedAndSend(input): Promise<
      RoundResultView & { readonly plan?: ContextInjectionPlan; readonly remainingAttachments: readonly RichAttachmentItem[] }
    > {
      const drafts = attachments.map(toDraftAttachment)
      const gate = gateAttachmentSend({ providerKind: readProviderKind(), drafts })
      const keptDrafts = removeBlockedAttachments(drafts, gate)
      const keptIds = new Set(keptDrafts.map((item) => item.attachmentId))
      const remaining = attachments.filter((item) => keptIds.has(item.attachmentId))
      attachments = remaining

      const sent = await this.sendWithAttachments({
        text: input.text,
        ...(input.session === undefined ? {} : { session: input.session }),
        attachments: remaining,
        ...(input.budget === undefined ? {} : { budget: input.budget }),
      })
      return { ...sent, remainingAttachments: remaining }
    },
  }
}

// ── W11-06 / WP-C：中断检查点的移动端恢复实现 ────────────────────────────────────────
//
// Web 端那条路（`src/services/chat/store.ts` 的 `recoverInterruptedCheckpoints`）读的是
// IndexedDB 里的 outbox 检查点，移动端**没有** outbox 通道（也不许 import idb），所以这里
// 换一条同口径、但不冒充的路：**扫盘上仍是 pending / streaming 的助手消息**，把它们收尾成
// `stopped`（= 中断态）并整会话落盘，字数只数落盘那条正文的文本块。
//
// 三条不许打折的口径（与 `checkpointRecovery.ts` 的注释一致）：
//   1. 只写 `stopped`，绝不写 `done` —— 恢复出来的正文没有终态（A19 的违约形态就是写成 done）；
//   2. `savedChars` 不估：直接数 `getReplyText(...)` 的字符数，不按块数 / 字节 / 时长折算；
//   3. 收尾语义复用 `services/chat/pure/reply` 的 `settleReply`（拒绝回答丢正文、封口未结束的思考块
//      都在里面），不在这里另写一份 —— 两份实现迟早分叉；
//   4. 一条中断消息都没有时返回空数组（界面横幅据此消失），不编一条「已恢复」。

/** 本层对会话仓储的全部要求：能枚举会话、能整体读出、能整体写回（= F01 的 `SessionStorePort`）。 */
type SessionStoreForRecovery = RootContainer['ports']['features']['sessions']['store']

/** 恢复出来的一条。字段是 `startupRecovery.RecoveredCheckpoint` 的结构子集 + 移动端补的发现序号。 */
export type RecoveredReplyRow = {
  readonly messageId: string
  readonly sessionId: string
  /** 恒为 `stopped`：恢复出来的回复没有终态。 */
  readonly replyStatus: 'stopped'
  /** 盘上那条正文的字符数（`getReplyText` 数出来的，不补估）。 */
  readonly savedChars: number
  /** 移动端没有 outbox journal 序号，这里给「本次发现顺序（1 起）」；启动恢复只用前三个字段。 */
  readonly savedSeq: number
  readonly savedAt: number
}

export type RecoverInterruptedRepliesDeps = {
  readonly store: SessionStoreForRecovery
  /** 恢复时刻（毫秒）。必须注入 —— 本文件不直接读 `Date.now`。 */
  readonly now: () => number
}

/**
 * 扫一遍所有会话，把仍处于 `pending` / `streaming` 的助手消息收尾成 `stopped` 并落盘。
 *
 * 失败**不吞**：`loadSessionSummaries` / `loadSession` / `saveSession` 抛错原样往上传，
 * 由调用方决定怎么说（启动恢复会报 `failed`，绝不当成「没有未保存内容」）。
 */
export const recoverInterruptedReplies = async (
  deps: RecoverInterruptedRepliesDeps
): Promise<readonly RecoveredReplyRow[]> => {
  const summaries = await deps.store.loadSessionSummaries()
  const recovered: RecoveredReplyRow[] = []
  for (const summary of summaries) {
    const session = await deps.store.loadSession(summary.id)
    if (session === undefined) {
      // 摘要里有、读不到：不猜它没中断，跳过（上层只看到「没恢复这条」，不会看到「已保存」）
      continue
    }
    const settledAt = deps.now()
    let changed = false
    const messages = session.messages.map((message) => {
      if (message.role !== 'assistant') {
        return message
      }
      if (message.status !== 'streaming' && message.status !== 'pending') {
        return message
      }
      const settled = settleReply(message, 'stopped', settledAt)
      changed = true
      recovered.push({
        messageId: settled.id,
        sessionId: session.id,
        replyStatus: 'stopped',
        savedChars: getReplyText(settled).length,
        savedSeq: recovered.length + 1,
        savedAt: settledAt,
      })
      return settled
    })
    if (changed) {
      // 整会话覆盖写（SQLite 仓储是 INSERT OR REPLACE + 外键级联），写不进去就让调用方看见
      await deps.store.saveSession({ ...session, messages })
    }
  }
  return recovered
}

/**
 * 把上面的实现包成界面要的 `CheckpointRecoveryPort`（`chatScreenCore` 的可选端口）。
 * 缺了这个端口，聊天页就会常驻「本机装配未完成」—— 所以这里是真的接上，而不是占位。
 */
export const createCheckpointRecoveryPort = (deps: RecoverInterruptedRepliesDeps): CheckpointRecoveryPort => ({
  async recoverInterruptedCheckpoints(): Promise<readonly InterruptedCheckpointView[]> {
    const rows = await recoverInterruptedReplies(deps)
    return rows.map((row) => ({
      messageId: row.messageId,
      sessionId: row.sessionId,
      replyStatus: row.replyStatus,
      savedChars: row.savedChars,
      savedAt: row.savedAt,
    }))
  },
})

/**
 * 由容器造一份端口。**每屏实例化一次**，返回值放进 `ChatScreenPortsProvider`
 * （端口对象身份必须稳定：`useChatScreen` 用它决定要不要重建 core）。
 */
/** `createChatScreenPorts` 在 `ChatScreenPorts` 之外多给的几样（界面用结构取，类型里单独列出）。 */
export type ChatScreenPortsExtras = {
  readonly rich: RichChatHandlers
  /** 本轮之后装配层已知的会话 id（新对话发出第一条之后才有）；还没有 = null */
  readonly currentSessionId: () => string | null
  /** 清空装配层持有的当前会话与待发附件（配合「开启新对话」） */
  readonly resetSession: () => void
}

export const createChatScreenPorts = (
  container: RootContainer,
  options: ChatScreenWiringOptions
): ChatScreenPorts & ChatScreenPortsExtras => {
  /** 当前会话（装配层持有；界面不缓存领域对象）。null = 还没聊过 */
  let current: Session | null = null
  /** 已脱离路由里的会话（开新对话 / 删掉了它）：此后这个端口只代表「全新对话」 */
  let detached = false

  const rich = createRichChatHandlers(container, options, {
    getCurrent: () => current,
    setCurrent: (session: Session) => {
      current = session
    },
  })

  const toRoundView = (round: Round): RoundResultView => {
    current = round.session
    return {
      ok: true,
      session: round.session,
      replyId: round.reply.id,
      text: getReplyText(round.reply),
      status: round.status,
      errorMessage: errorTextOf(round.reply.error),
    }
  }

  const failure = (code: string, message: string): RoundResultView => ({
    ok: false,
    code,
    message,
    retryable: !NON_RETRYABLE.includes(code),
  })

  return {
    sessionId: options.sessionId ?? 'new',
    ...(options.insets === undefined ? {} : { insets: options.insets }),
    clock: container.ports.clock,
    ids: container.ports.ids,
    rich,
    // 待发附件 → 提问气泡上的文件卡片（与落盘后会话里的 `files` 同一个 mapper，两处不会长得不一样）
    pendingFiles: () =>
      toMessageFiles(
        rich.getAttachments().flatMap((item) => (item.file === undefined ? [] : [item.file]))
      ),
    currentSessionId: (): string | null => current?.id ?? (detached ? null : (options.sessionId ?? null)),
    resetSession: (): void => {
      // 「开启新对话」发生在「当前已经是新会话」时，路由参数没变、端口不会重建：
      // 这里把装配层持有的会话与待发附件清空，界面再换一个端口身份就是一屏全新对话。
      // 「脱离」标记同样管删除：删掉的正是路由里那条会话时，这个端口此后既不报它的 id、
      // 也不会再去盘上读它（否则任何一次重建 core 都会拿着已删 id 读出 session-not-found）。
      current = null
      detached = true
      rich.setAttachments([])
    },
    // 流式增量：传输层每收到一段正文就广播一次，核心把它合并进「在飞的那条回复」。
    // 取消订阅后不再回调（总线 `subscribe` 的返回值）。
    stream: {
      subscribe: (listener) => chatStreamBus.subscribe((text) => listener({ kind: 'delta', text })),
    },
    // W11-06 / WP-C：中断检查点端口。此前这里漏传，聊天页因此常驻「本机装配未完成」。
    checkpoints: createCheckpointRecoveryPort({
      store: container.ports.features.sessions.store,
      now: () => container.ports.clock.now(),
    }),
    useCases: {
      async load(): Promise<SessionLoadResultView> {
        if (options.sessionId === null || detached) {
          // 全新对话：不编一个空会话（那会让界面以为盘上已经有了），如实返回 null
          return { ok: true, session: null }
        }
        try {
          const opened = await container.features.sessions.open(options.sessionId)
          if (!opened.ok) {
            return { ok: false, code: opened.error.code, message: opened.error.message }
          }
          current = opened.value
          return { ok: true, session: opened.value }
        } catch (error) {
          return {
            ok: false,
            code: 'session-store-failed',
            message: error instanceof Error ? error.message : String(error),
          }
        }
      },

      async send(text: string): Promise<RoundResultView> {
        if (rich.getAttachments().length > 0) {
          return rich.sendWithAttachments({ text, session: current })
        }
        try {
          const result = await container.features.chat.send({ session: current, text, files: [] })
          return result.ok ? toRoundView(result.value) : failure(result.error.code, result.error.message)
        } catch (error) {
          return failure('chat-transport-failed', error instanceof Error ? error.message : String(error))
        }
      },

      async stop(): Promise<{ ok: boolean; message: string | null }> {
        if (current === null) {
          // 新会话的第一轮：界面还不知道会话 id（id 在 `planSend` 里才生成），`current` 要等这一轮返回才有。
          // 停止键不能因此无效：直接让注册表中止「当前在飞的轮」（工作台同一时刻只有一轮）。
          const registry = container.ports.features.chat.registry as {
            abortAll?: () => number
          }
          if (typeof registry.abortAll === 'function' && registry.abortAll() > 0) {
            return { ok: true, message: null }
          }
          return { ok: false, message: '当前没有会话可停止' }
        }
        try {
          const result = await container.features.chat.stop(current.id)
          return result.ok ? { ok: true, message: null } : { ok: false, message: result.error.message }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },

      async regenerate(messageId: string): Promise<RoundResultView> {
        if (current === null) {
          return { ok: false, code: 'chat-no-session', message: '还没有会话，无法重新生成', retryable: false }
        }
        try {
          const result = await container.features.chat.regenerate({ sessionId: current.id, messageId })
          return result.ok ? toRoundView(result.value) : failure(result.error.code, result.error.message)
        } catch (error) {
          return failure('chat-transport-failed', error instanceof Error ? error.message : String(error))
        }
      },

      async switchVersion(messageId: string): Promise<VersionSwitchResultView> {
        if (current === null) {
          return { ok: false, code: 'session-missing', message: '还没有会话可切换版本' }
        }
        const selected = container.features.messages.selectVersion({ session: current, messageId })
        if (!selected.ok) {
          return { ok: false, code: selected.error.code, message: selected.error.message }
        }
        try {
          // 切版本只改「可见路径」，**必须落盘**才算切成功：落盘失败就报错，不改内存里的 current
          // （messages 特性没有 save 用例，落盘只能走会话仓储端口；这是 W11-08 之外的缺口，
          //  已写进报告，不在本 WP 里给 messages 加用例）
          await container.ports.features.sessions.store.saveSession(selected.value)
        } catch (error) {
          return {
            ok: false,
            code: 'session-store-failed',
            message: error instanceof Error ? error.message : String(error),
          }
        }
        current = selected.value
        return { ok: true, session: selected.value }
      },

      /**
       * L4 就地编辑的落库路径（旧版 `editMessage(sessionId, message.id, draft.trim())`，
       * `UserMessage.tsx:139` → store 的 `editMessage`）。
       *
       * 两件事，缺一不可：
       *   1. `messages.edit` 纯用例把「同父新增一个版本」的消息树算出来（不覆盖原消息 ——
       *      旧版语义就是新增版本，用户还能切回原提问）；
       *   2. `store.saveSession` 落盘。**只有落盘成功才算改完**：失败就报错、不改内存里的
       *      `current`（与上面 `switchVersion` 同一纪律）。
       */
      async edit(input: {
        readonly messageId: string
        readonly content: string
      }): Promise<EditResultView> {
        if (current === null) {
          return { ok: false, code: 'session-missing', message: '还没有会话可编辑' }
        }
        const edited = container.features.messages.edit({
          session: current,
          messageId: input.messageId,
          content: input.content,
        })
        if (!edited.ok) {
          return { ok: false, code: edited.error.code, message: edited.error.message }
        }
        try {
          // 落盘失败 = 这次编辑不算数（内存里的 current 不动），界面会收到错误而不是「改好了」
          await container.ports.features.sessions.store.saveSession(edited.value.session)
        } catch (error) {
          return {
            ok: false,
            code: 'session-store-failed',
            message: error instanceof Error ? error.message : String(error),
          }
        }
        current = edited.value.session
        return { ok: true, session: edited.value.session }
      },
    },
  }
}
