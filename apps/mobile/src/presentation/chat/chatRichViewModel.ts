/**
 * W14-04 聊天富内容的 ViewModel —— **纯函数，无 React / 无 RN / 无剪贴板 / 无 IO**。
 *
 * 六个子项的「可测部分」全部落在这里，RN 组件只做排版：
 *
 *   A. 代码块工具条：行号开关状态、续行不编号的渲染数据（`no: null`）、下载扩展名、复制取源码原文
 *   B. 公式复制：行内 / 行间都取原始 TeX（`extractMathSource` / `collectMathBlocks`），
 *      未闭合 `$$` 降级成普通文本而不是崩
 *   C. 表格复制为 GFM：`tableToGfm` 的产物 + 展示用预览网格
 *   D. 文档附件：三态、五类失败文案、官方渠道「按钮结构上不出现」、残留附件「移除并发送」、
 *      附件读不出来时正文照常显示
 *   E. 会话分支入口：确认弹层文案含 `branchPointOf().dropped` 的数字
 *
 * 为什么把「文案 + 数据」一起放在纯层：文案里的数字（M 条不带入、已解析 N 字、上限 X MB）
 * 都是**从数据算出来的**。放进组件就变成「组件自己算一遍、弹层另算一遍」，
 * 迟早出现「弹层说 3 条、实际带过去 2 条」。这里只算一次，组件只显示。
 *
 * W13-08 / W13-04 / W13-05 的纯模块**只调用不重写**：行数口径在 `codeLines.ts`，
 * 公式取源在 `mathSource.ts`，GFM 在 `toGfm.ts`，渠道闸门在 `providerCapabilityGate.ts`，
 * 分叉点在 `fork.ts`。本文件是**装配与展示口径**，不是第二份实现。
 */
import {
  channelKindOf,
  degradeUnavailable,
  gateAttachmentSend,
  isAttachmentParseError,
  removeBlockedAttachments,
  supportsDocumentAttachments,
  type ChannelKind,
  type DegradedAttachmentItem,
  type DraftAttachment,
  type GateResult,
  type ParserErrorCode,
} from '../../../../../src/features/attachments/index.js'
import { branchPointOf } from '../../../../../src/features/sessions/index.js'
import { formatW14_04, w14_04Zh, type W14_04Key } from '../../../../../src/i18n/fragments/w14-04.js'
import type { Session } from '../../../../../src/services/contracts/chat.js'
import {
  computeCodeLines,
  guessExtensionByLanguage,
  numberVisualLines,
  type VisualLine,
} from '../../../../../src/services/markdown/codeLines.js'
import { collectMathBlocks, extractMathSource } from '../../../../../src/services/markdown/mathSource.js'
import { tableToGfm } from '../../../../../src/services/markdown/toGfm.js'

const zh = (key: W14_04Key, params?: Readonly<Record<string, string | number>>): string =>
  formatW14_04(w14_04Zh[key], params)

/**
 * 片段文案的**唯一取值入口**（组件侧用）。
 *
 * 暴露出去的用意：组件不该自己拼中文，也不该 `w14_04Zh[key]` 直接下标（那样 `{dropped}`
 * 这类占位符就会原样出现在界面上）。key 由 `W14_04Key` 钉死，拼错一个字母就是编译错误。
 */
export const chatRichText = (
  key: W14_04Key,
  params?: Readonly<Record<string, string | number>>
): string => zh(key, params)

/* ══════════════════════════════════════════════════════════════════════════
 * 子项 A：代码块工具条
 * ══════════════════════════════════════════════════════════════════════════ */

/** 工具条的两个开关。**行号默认关、换行默认开**（上游口径，写成常量免得各处各写一遍）。 */
export interface CodeToolbarState {
  readonly showLineNumbers: boolean
  readonly wrap: boolean
}

export const DEFAULT_CODE_TOOLBAR_STATE: CodeToolbarState = Object.freeze({
  showLineNumbers: false,
  wrap: true,
})

/** 开关的机器名（组件按它分派，不用魔法字符串）。 */
export type CodeToolbarKey = 'lineNumbers' | 'wrap'

/** 点一下开关：返回**新对象**（渲染层用引用比较决定要不要重排代码块）。 */
export const toggleCodeToolbar = (state: CodeToolbarState, key: CodeToolbarKey): CodeToolbarState =>
  key === 'lineNumbers'
    ? { showLineNumbers: !state.showLineNumbers, wrap: state.wrap }
    : { showLineNumbers: state.showLineNumbers, wrap: !state.wrap }

/** 一行待渲染的代码。`no: null` = 软换行的续行：不显示数字，但要占住行号列的宽度。 */
export interface CodeBlockRenderLine {
  readonly no: number | null
  readonly text: string
}

/** 代码块渲染数据（工具条 + 逐行内容 + 下载名 + 复制原文）。 */
export interface CodeBlockView {
  /** 语言标签（围栏后没写语言时是「纯文本」） */
  readonly languageLabel: string
  /** 归一后的语言（`null` = 没写） */
  readonly language: string | null
  readonly toolbar: CodeToolbarState
  readonly lines: readonly CodeBlockRenderLine[]
  /** 源码行数（= 行号列的最大值；软换行不增加它） */
  readonly lineCount: number
  /** 复制给剪贴板的内容：**源码原文**，永远不带行号、不带语言标签 */
  readonly copyText: string
  /** 下载用的文件名（扩展名来自 `guessExtensionByLanguage`） */
  readonly downloadFileName: string
  /** 行号列宽度（字符数）；0 表示不渲染行号列 */
  readonly gutterWidth: number
}

export interface CodeBlockViewInput {
  readonly source: string
  readonly language?: string | null
  /** 缺省 = `DEFAULT_CODE_TOOLBAR_STATE`（行号关、换行开） */
  readonly toolbar?: CodeToolbarState
  /**
   * 软换行之后的视觉行（渲染层按实际宽度切好再传进来）。
   * 不传就只有源码行；传了且 `toolbar.wrap === false` 时**忽略**
   * —— 关掉换行却按视觉行渲染，等于开关没生效。
   */
  readonly visualLines?: readonly VisualLine[]
}

/** 围栏语言归一：只取第一个词、小写；空串表示没写。 */
const normalizeLanguage = (language: string | null | undefined): string | null => {
  const first = (language ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  return first === '' ? null : first
}

/**
 * 代码块 → 渲染数据。
 *
 * 行号口径（**不在本层重算行数**，全部交给 `codeLines.ts`）：
 *   · 关行号：每行 `no: null`（渲染时不画数字，但代码仍然逐行排版）；
 *   · 开行号 + 有视觉行：用 `numberVisualLines` —— 软换行的续行 `no: null`，
 *     **不新增编号**，行号列因此天然对齐；
 *   · 开行号 + 无视觉行：用 `computeCodeLines` 的源码行号（1 起，末尾换行不多一行）。
 */
export const codeBlockView = (input: CodeBlockViewInput): CodeBlockView => {
  const toolbar = input.toolbar ?? DEFAULT_CODE_TOOLBAR_STATE
  const language = normalizeLanguage(input.language)
  const { lines: sourceLines, lineCount } = computeCodeLines(input.source)
  const visuals = toolbar.wrap ? input.visualLines : undefined

  let lines: readonly CodeBlockRenderLine[]
  if (!toolbar.showLineNumbers) {
    const texts = visuals === undefined ? sourceLines.map((line) => line.text) : visuals.map((visual) => visual.text)
    lines = texts.map((text) => ({ no: null, text }))
  } else if (visuals !== undefined && visuals.length > 0) {
    lines = numberVisualLines(visuals).map((line) => ({ no: line.no, text: line.text }))
  } else {
    lines = sourceLines.map((line) => ({ no: line.no, text: line.text }))
  }

  return {
    languageLabel: language === null ? zh('chat.code.toolbar.plainText') : language,
    language,
    toolbar,
    lines,
    lineCount,
    // 复制给的是源码原文 —— 带行号的渲染文本粘到编辑器里无法编译，那是最烦人的一种「复制」
    copyText: input.source,
    downloadFileName: `${zh('chat.code.toolbar.downloadName')}${guessExtensionByLanguage(language)}`,
    gutterWidth: toolbar.showLineNumbers ? String(lineCount).length : 0,
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 子项 B：公式复制
 * ══════════════════════════════════════════════════════════════════════════ */

/** 一条可复制的公式。`copyable` = 定界符已闭合（否则复制出去是半截 TeX）。 */
export interface MathCopyTarget {
  readonly index: number
  readonly kind: 'inline' | 'block'
  readonly copyText: string
  readonly closed: boolean
  readonly copyable: boolean
}

/**
 * 收集一段 AST 里全部公式的复制目标（行内 + 行间走同一个函数，口径只有一份）。
 *
 * `closed` 只有把原文一起传进来才判得出来（mdast 对未闭合的 `$$` 与已闭合的给同一种节点）。
 */
export const mathCopyTargets = (ast: unknown, source?: string): readonly MathCopyTarget[] =>
  collectMathBlocks(ast, source).map((item) => ({
    index: item.index,
    kind: item.kind,
    copyText: item.source,
    closed: item.closed,
    copyable: item.closed,
  }))

/** 行内公式的复制内容（不是公式 → `null`，渲染层据此决定要不要挂长按）。 */
export const inlineMathCopyText = (node: unknown): string | null => extractMathSource(node)

/** 单个公式节点的展示口径。 */
export type MathPresentation =
  | {
      readonly mode: 'math'
      readonly kind: 'inline' | 'block'
      /** 原始 TeX 逐字 */
      readonly copyText: string
    }
  | {
      readonly mode: 'plain-text'
      /** 按普通文本渲染的内容 */
      readonly text: string
      readonly reason: 'unclosed' | 'not-math'
      /** 降级说明（`not-math` 时为 null：那本来就不是公式，不需要解释） */
      readonly notice: string | null
    }

export interface MathPresentationInput {
  readonly node: unknown
  /** 原文（给了才能判 `closed`） */
  readonly source?: string
  /** 原文里这段节点的原始切片（给了就用它做降级文本，**逐字**） */
  readonly raw?: string
}

/**
 * 公式节点 → 「当公式渲染」还是「当普通文本渲染」。
 *
 * 未闭合的 `$$`（流式输出到一半）**不崩也不复制半截**：整段按原文当普通文本渲染，
 * 并给一句说明。这是渲染层唯一需要的两种模式，不再让每个调用方各写一遍判断。
 */
export const mathPresentationOf = (input: MathPresentationInput): MathPresentation => {
  const [item] = collectMathBlocks(input.node, input.source)
  if (item === undefined) {
    return { mode: 'plain-text', text: input.raw ?? '', reason: 'not-math', notice: null }
  }
  if (item.closed) {
    return { mode: 'math', kind: item.kind, copyText: item.source }
  }
  const delimited = item.kind === 'block' ? `$$${item.source}$$` : `$${item.source}$`
  return {
    mode: 'plain-text',
    text: input.raw ?? delimited,
    reason: 'unclosed',
    notice: zh('chat.math.unclosed'),
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 子项 C：表格复制为 GFM
 * ══════════════════════════════════════════════════════════════════════════ */

/** 表格渲染 / 复制的完整数据。 */
export interface TableCopyPlan {
  /** 可直接粘回 Markdown 的 GFM 源码（`''` = 这张表没有任何列） */
  readonly gfm: string
  readonly copyable: boolean
  /** 展示用预览网格（纯文本单元格，行 × 列，已按最宽行补齐） */
  readonly preview: readonly (readonly string[])[]
  readonly rows: number
  readonly columns: number
  readonly emptyNotice: string | null
}

type UnknownRecord = Readonly<Record<string, unknown>>

const asRecord = (value: unknown): UnknownRecord | null =>
  typeof value === 'object' && value !== null ? (value as UnknownRecord) : null

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

/** 行内节点的纯文本（展示用；公式还原成 `$…$`，代码段取原文）。 */
const inlineTextOf = (node: unknown): string => {
  const record = asRecord(node)
  if (record === null) {
    return typeof node === 'string' ? node : ''
  }
  const value = typeof record.value === 'string' ? record.value : ''
  switch (record.type) {
    case 'inlineMath':
      return `$${value}$`
    case 'math':
    case 'mathBlock':
      return `$$${value}$$`
    case 'break':
      return '\n'
    default:
      break
  }
  const children = asArray(record.children)
  return children.length > 0 ? children.map(inlineTextOf).join('') : value
}

/** 表格的行（mdast 用 `children`，窄契约用 `head` + `rows`）。 */
const tableRows = (record: UnknownRecord): readonly unknown[] => {
  const children = asArray(record.children)
  if (children.length > 0) {
    return children
  }
  const head = record.head === null || record.head === undefined ? [] : [record.head]
  return [...head, ...asArray(record.rows)]
}

/** 行的单元格（mdast 用 `children`，窄契约用 `cells`）。 */
const rowCells = (row: unknown): readonly unknown[] => {
  const record = asRecord(row)
  if (record === null) {
    return []
  }
  const children = asArray(record.children)
  return children.length > 0 ? children : asArray(record.cells)
}

export const tableCopyPlan = (node: unknown): TableCopyPlan => {
  const gfm = tableToGfm(node)
  const record = asRecord(node)
  const rows = record === null ? [] : tableRows(record).map(rowCells)
  const columns = Math.max(0, ...rows.map((cells) => cells.length))
  const preview = rows.map((cells) =>
    Array.from({ length: columns }, (_, index) => inlineTextOf(cells[index]))
  )
  return {
    gfm,
    copyable: gfm !== '',
    preview,
    rows: rows.length,
    columns,
    emptyNotice: gfm === '' ? zh('chat.table.empty') : null,
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 子项 D：文档附件
 * ══════════════════════════════════════════════════════════════════════════ */

/** 附件解析的三态。 */
export type AttachmentPhase = 'parsing' | 'parsed' | 'failed'

/** 失败分类 = 解析器端口那五档（**不折叠**，UI 按它出不同文案）。 */
export type AttachmentFailureCategory = ParserErrorCode

const ATTACHMENT_ERROR_KEYS: Readonly<Record<AttachmentFailureCategory, W14_04Key>> = {
  encrypted: 'chat.attachment.error.encrypted',
  corrupt: 'chat.attachment.error.corrupt',
  unsupported: 'chat.attachment.error.unsupported',
  'too-large': 'chat.attachment.error.tooLarge',
  'no-capability': 'chat.attachment.error.noCapability',
}

export interface AttachmentFailure {
  readonly category: AttachmentFailureCategory
  readonly messageKey: W14_04Key
  readonly message: string
}

/** 超限文案里的上限（字节 → `12MB`）。拿不到字节数时给一句「上限值未知」而不是空串。 */
const limitLabelOf = (detail: Readonly<Record<string, string | number>> | undefined): string => {
  const maxBytes = detail?.maxBytes
  if (typeof maxBytes === 'number' && maxBytes > 0) {
    const mb = maxBytes / (1024 * 1024)
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)}MB`
  }
  const maxChars = detail?.maxChars
  if (typeof maxChars === 'number' && maxChars > 0) {
    return `${maxChars} 字符`
  }
  return '上限值未知'
}

/**
 * 抛出的错误 → 五类失败之一；**不是**解析器错误时返回 `null`。
 *
 * 为什么返回 `null` 而不是把未知错误塞进某一类：塞进 `corrupt` 会让用户去「重新导出」一个
 * 根本没坏的文件；塞进 `unsupported` 会让他白转一次格式。未知错误在展示层有独立文案
 * （`chat.attachment.error.unreadable`），它明确说「可重试」，也明确不是文件的问题。
 */
export const attachmentFailureOf = (error: unknown): AttachmentFailure | null => {
  if (!isAttachmentParseError(error)) {
    return null
  }
  const category = error.code
  const messageKey = ATTACHMENT_ERROR_KEYS[category]
  const params =
    category === 'too-large' ? { limit: limitLabelOf(error.detail) } : undefined
  return { category, messageKey, message: zh(messageKey, params) }
}

/** 附件在输入区的展示数据。 */
export interface AttachmentView {
  readonly name: string
  readonly phase: AttachmentPhase
  /** 直接可显示的文案（永不为空，也永不是笼统的「解析失败」） */
  readonly label: string
  readonly tone: 'muted' | 'ok' | 'danger'
  readonly category: AttachmentFailureCategory | null
  readonly messageKey: W14_04Key
}

export interface AttachmentViewInput {
  readonly name: string
  readonly phase: AttachmentPhase
  /** `phase === 'parsed'` 时展示的字符数（缺省 0 → 文案仍是完整句子） */
  readonly chars?: number
  /** `phase === 'failed'` 时抛出来的那个错误 */
  readonly error?: unknown
}

export const attachmentView = (input: AttachmentViewInput): AttachmentView => {
  if (input.phase === 'parsing') {
    return {
      name: input.name,
      phase: 'parsing',
      label: zh('chat.attachment.parsing'),
      tone: 'muted',
      category: null,
      messageKey: 'chat.attachment.parsing',
    }
  }
  if (input.phase === 'parsed') {
    return {
      name: input.name,
      phase: 'parsed',
      label: zh('chat.attachment.parsed', { chars: input.chars ?? 0 }),
      tone: 'ok',
      category: null,
      messageKey: 'chat.attachment.parsed',
    }
  }
  const failure = attachmentFailureOf(input.error)
  if (failure === null) {
    return {
      name: input.name,
      phase: 'failed',
      label: zh('chat.attachment.error.unreadable'),
      tone: 'danger',
      category: null,
      messageKey: 'chat.attachment.error.unreadable',
    }
  }
  return {
    name: input.name,
    phase: 'failed',
    label: failure.message,
    tone: 'danger',
    category: failure.category,
    messageKey: failure.messageKey,
  }
}

/** 输入区附件区的展示数据。 */
export interface ComposerAttachmentView {
  readonly channel: ChannelKind
  /**
   * 附件按钮**是否存在于结构里**。
   * 官方 / 未知渠道为 `false` —— 不是「灰掉」，而是根本不渲染（#813 / #978 要求
   * 「结构上不出现」：灰掉的按钮仍然暗示「有这条路」，用户会一直点它）。
   */
  readonly showAttachButton: boolean
  readonly sendBlocked: boolean
  readonly blockedCode: string | null
  readonly blockedMessage: string | null
  /** 拦住发送时**必须**给出出路（闸门保证 `blocked` 非空 ⇒ 有 removableIds） */
  readonly showRemoveAndSend: boolean
  readonly removeAndSendLabel: string
  readonly removableIds: readonly string[]
  /** 仅降级、不拦截的附件 id（#955） */
  readonly degradedIds: readonly string[]
  /** 闸门原始结果（「移除并发送」要用它算剩余草稿） */
  readonly gate: GateResult
}

export interface ComposerAttachmentInput {
  readonly providerKind: string
  readonly drafts: readonly DraftAttachment[]
}

/**
 * 渠道标识归一（presentation 层兼容模型的 `SourceRowId`）：
 *   · `'deepseek-official'` → `'official'`（`sourceAccordion.ts` / 任务描述中的官方渠道名）
 *   · `'thirdparty'` → `'third-party'`（`sourceAccordion.ts` 中的第三方渠道名）
 *   · `'builtin'` → `'internal'`（`sourceAccordion.ts` 中的内置渠道名）
 *   · 其余原样交给 `providerCapabilityGate` 的 `channelKindOf` / `gateAttachmentSend`。
 */
export const normalizeProviderKind = (providerKind: string): string => {
  switch (providerKind.trim().toLowerCase()) {
    case 'deepseek-official':
      return 'official'
    case 'thirdparty':
      return 'third-party'
    case 'builtin':
      return 'internal'
    default:
      return providerKind
  }
}

export const composerAttachmentView = (input: ComposerAttachmentInput): ComposerAttachmentView => {
  const normalizedKind = normalizeProviderKind(input.providerKind)
  const gate = gateAttachmentSend({ providerKind: normalizedKind, drafts: input.drafts })
  const channel = channelKindOf(normalizedKind)
  const first = gate.blocked[0]
  const blockedMessage =
    first === undefined
      ? null
      : first.code === 'official-no-document-attachment'
        ? zh('chat.attachment.blocked.official')
        : zh('chat.attachment.blocked.unknown')
  return {
    channel,
    showAttachButton: supportsDocumentAttachments(channel),
    sendBlocked: !gate.allowed,
    blockedCode: first?.code ?? null,
    blockedMessage,
    showRemoveAndSend: gate.recovery === 'remove' && gate.removableIds.length > 0,
    removeAndSendLabel: zh('chat.attachment.removeAndSend'),
    removableIds: gate.removableIds,
    degradedIds: gate.degraded.flatMap((reason) => [...reason.attachmentIds]),
    gate,
  }
}

/** 「移除并发送」按下之后**剩下**的草稿（动作本身来自闸门模块，这里只是接线）。 */
export const removeAndSendDrafts = (
  drafts: readonly DraftAttachment[],
  view: ComposerAttachmentView
): readonly DraftAttachment[] => removeBlockedAttachments(drafts, view.gate)

/** 历史消息里附件不可用时的降级视图（正文原样保留）。 */
export interface MessageAttachmentView {
  readonly text: string
  readonly attachments: readonly DegradedAttachmentItem[]
  readonly unavailableIds: readonly string[]
  readonly degraded: boolean
  /** 提示条文案（`degraded === false` 时为 null，不渲染空提示条） */
  readonly notice: string | null
}

export interface MessageAttachmentInput {
  readonly text?: string
  readonly attachments: readonly {
    readonly attachmentId: string
    readonly name: string
    readonly readable?: boolean
  }[]
  /** 调用方知道的「原件还在 / 解析成功」的附件 id */
  readonly availableIds: readonly string[]
}

/**
 * 消息上的附件降级视图。
 *
 * 关键不变量（#955）：**附件坏掉永远不影响正文**。`text` 逐字返回，附件只影响它自己那一行。
 */
export const messageAttachmentView = (input: MessageAttachmentInput): MessageAttachmentView => {
  const view = degradeUnavailable({
    attachments: input.attachments,
    availableIds: input.availableIds,
    text: input.text,
  })
  return {
    text: view.text,
    attachments: view.attachments,
    unavailableIds: view.unavailableIds,
    degraded: view.degraded,
    notice: view.degraded ? zh('chat.attachment.degradedNotice', { count: view.unavailableIds.length }) : null,
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 子项 E：会话分支入口
 * ══════════════════════════════════════════════════════════════════════════ */

/** 「从这里分支」的确认弹层数据。 */
export interface BranchConfirmView {
  /** 锚点是否在可见路径上（`false` → 只有说明，没有确认按钮） */
  readonly found: boolean
  readonly kept: number
  readonly dropped: number
  readonly total: number
  readonly actionLabel: string
  readonly title: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  /** 「之后的 M 条不会带入」（M 为 0 时改说「全部带入」） */
  readonly droppedMessage: string
  readonly keptMessage: string
  /** 弹层主文案：`found === false` 时是解释；否则是 kept + dropped 两句 */
  readonly message: string
  readonly confirmable: boolean
}

/**
 * 分支确认弹层：数字**只从** `branchPointOf` 来，不在这里数第二遍。
 *
 * 锚点不在可见路径上（正在看的是另一条兄弟分支时可能发生）→ `found: false`，
 * 弹层只解释、不给确认按钮；不降级成「末条」——那会分叉出用户没选过的历史。
 */
export const branchConfirmView = (source: Session, atMessageId?: string): BranchConfirmView => {
  const point = branchPointOf(source, atMessageId)
  const actionLabel = zh('chat.branch.fromHere')
  const title = zh('chat.branch.title')
  const confirmLabel = zh('chat.branch.confirm')
  const cancelLabel = zh('chat.branch.cancel')
  if (!point.found) {
    return {
      found: false,
      kept: 0,
      dropped: 0,
      total: point.total,
      actionLabel,
      title,
      confirmLabel,
      cancelLabel,
      droppedMessage: zh('chat.branch.noneDropped'),
      keptMessage: zh('chat.branch.kept', { kept: 0 }),
      message: zh('chat.branch.notFound'),
      confirmable: false,
    }
  }
  const keptMessage = zh('chat.branch.kept', { kept: point.kept })
  const droppedMessage =
    point.dropped === 0
      ? zh('chat.branch.noneDropped')
      : zh('chat.branch.dropped', { dropped: point.dropped })
  return {
    found: true,
    kept: point.kept,
    dropped: point.dropped,
    total: point.total,
    actionLabel,
    title,
    confirmLabel,
    cancelLabel,
    droppedMessage,
    keptMessage,
    message: `${keptMessage}；${droppedMessage}`,
    confirmable: true,
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 子项 F：Markdown 版式口径（逐条对表 `src/components/markdown/markdown.css`）
 *
 * 为什么这些数字放纯层而不是写进 JSX：它们是旧版 CSS 的**字面属性值**（32px / 16px / 18px …），
 * 一旦散进 style 对象，「标题 32/16、段落 16/16」这种口径就会在十几处各写一遍。
 * 放这里还能单测，并且把「相邻 margin 折叠」这件 RN 不做、CSS 一定会做的事收成一处换算。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 块级节点的版式类别（markdown.css 的间距规则按选择器组给，先归一成类别再取间距） */
export type MarkdownBlockKind =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'paragraph'
  | 'list'
  | 'blockquote'
  | 'code'
  | 'table'
  | 'math'
  | 'hr'
  | 'other'

/** 一个块级节点的上下外边距（px，取自 markdown.css）。 */
export interface MarkdownBlockSpacing {
  readonly marginTop: number
  readonly marginBottom: number
}

/**
 * mdast 节点 → 版式类别。
 *
 * 归一的意义：旧版把间距写成选择器组（`h1,h2,h3` 一组 / `h4,h5,h6,.ds-markdown-paragraph` 一组），
 * 组件里按 mdast 类型到处 `if` 的话，下次旧版改一组规则要同时改五处。
 */
export const markdownBlockKindOf = (node: unknown): MarkdownBlockKind => {
  const record = asRecord(node)
  if (record === null) {
    return 'other'
  }
  switch (record.type) {
    case 'heading': {
      const depth = typeof record.depth === 'number' ? record.depth : 1
      const clamped = Math.min(6, Math.max(1, Math.trunc(depth)))
      return `h${clamped}` as MarkdownBlockKind
    }
    case 'paragraph':
      return 'paragraph'
    case 'list':
      return 'list'
    case 'blockquote':
      return 'blockquote'
    case 'code':
      return 'code'
    case 'table':
      return 'table'
    case 'math':
    case 'mathBlock':
      return 'math'
    case 'thematicBreak':
      return 'hr'
    default:
      return 'other'
  }
}

/** 标题档位 → `tokens.type` 键名（`theme.css:236-247`：h1-h4 各有令牌，h5/h6 走 base-strong） */
export type MarkdownHeadingTypeName = 'h1' | 'h2' | 'h3' | 'h4' | 'bodyStrong'

export const markdownHeadingTypeName = (depth: number): MarkdownHeadingTypeName => {
  switch (depth) {
    case 1:
      return 'h1'
    case 2:
      return 'h2'
    case 3:
      return 'h3'
    case 4:
      return 'h4'
    default:
      // `markdown.css:27-30` h5/h6 是 `font: var(--dsw-font-markdown-base-strong)`
      return 'bodyStrong'
  }
}

/** 无序列表的 marker 字符（旧版是浏览器默认圆点，`li::marker` 只改行高与颜色） */
export const MARKDOWN_BULLET_MARKER = '•'

/** 列表缩进 18（`markdown.css:123-127` `ul, ol { padding-left: 18px }`） */
export const MARKDOWN_LIST_INDENT_PX = 18
/** marker 与正文的间距 6（旧版由浏览器 `::marker` 默认间距给，RN 必须显式写） */
export const MARKDOWN_LIST_MARKER_GAP_PX = 6
/** 列表项之间 6（`markdown.css:128-130` `li:not(:first-child) { margin-top: 6px }`） */
export const MARKDOWN_LIST_ITEM_SPACING_PX = 6
/** 列表项里的段落 8（`markdown.css:263-265` `li > .ds-markdown-paragraph { margin: 8px 0 }`） */
export const MARKDOWN_LIST_ITEM_PARAGRAPH_PX = 8
/** 列表项里的嵌套列表上间距 4（`markdown.css:118-121` `li > ul, li > ol { margin-top: 4px }`） */
export const MARKDOWN_NESTED_LIST_TOP_PX = 4
/** 任务列表的复选框 14×14（`markdown.css:136-141`：`list-style: none` + `margin-left: -18px`） */
export const MARKDOWN_TASK_CHECKBOX_PX = 14
export const MARKDOWN_TASK_CHECKBOX_RADIUS_PX = 3

/** 行内代码左内边距 5（`markdown.css:211-221` `padding: 0 5px`） */
export const MARKDOWN_INLINE_CODE_PADDING_PX = 5
/** 表格里的行内代码字号 13（`markdown.css:236-240` `table code { font-size: 13px }`） */
export const MARKDOWN_TABLE_CODE_FONT_PX = 13

/** 表格单元格内边距（`markdown.css:177-197` th / td 都是 `padding: 10px 16px`） */
export const MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX = 10
export const MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX = 16
/** 单元格宽度上下限（`markdown.css:183-185` / `:194-196`：`min-width: 100px` + `max-width: min(30vw, 320px)`） */
export const MARKDOWN_TABLE_CELL_MIN_WIDTH_PX = 100
export const MARKDOWN_TABLE_CELL_MAX_WIDTH_PX = 320
export const MARKDOWN_TABLE_CELL_MAX_WIDTH_RATIO = 0.3

/** 引用块左边线 2 + 左内边距 14（`markdown.css:166-170` blockquote） */
export const MARKDOWN_QUOTE_BORDER_PX = 2
export const MARKDOWN_QUOTE_PADDING_LEFT_PX = 14

/** 分隔线高度 1、上下 32（`markdown.css:158-164` hr） */
export const MARKDOWN_HR_HEIGHT_PX = 1
export const MARKDOWN_HR_MARGIN_PX = 32

/** 浮起复制钮 24×24、左右内边距 4、图标 14（`markdown.css:408-432` `.md-float-copy`） */
export const MARKDOWN_FLOAT_COPY_SIZE_PX = 24
export const MARKDOWN_FLOAT_COPY_PADDING_PX = 4
export const MARKDOWN_FLOAT_COPY_ICON_PX = 14

/** 行间公式块的内边距 4（`markdown.css:242-249` `.ds-markdown-math.katex-display { padding: 4px }`） */
export const MARKDOWN_MATH_BLOCK_PADDING_PX = 4

/**
 * 块级间距表（逐条对表 markdown.css）。
 *
 * 出处逐条标在选择器上，改任何一个数字都能回到旧版那一行。
 */
const BLOCK_SPACING: Readonly<Record<MarkdownBlockKind, MarkdownBlockSpacing>> = Object.freeze({
  // `markdown.css:42-48` `h1, h2, h3 { margin: 32px 0 16px 0 }`
  h1: Object.freeze({ marginTop: 32, marginBottom: 16 }),
  h2: Object.freeze({ marginTop: 32, marginBottom: 16 }),
  h3: Object.freeze({ marginTop: 32, marginBottom: 16 }),
  // `markdown.css:49-56` `h4, h5, h6, .ds-markdown-paragraph { margin: 16px 0 }`
  h4: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  h5: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  h6: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  paragraph: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  // `markdown.css:123-127` `ul, ol { margin: 16px 0 }`
  list: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  // `markdown.css:166-170` `blockquote { margin: 16px 0 0 }` —— 只有上间距
  blockquote: Object.freeze({ marginTop: 16, marginBottom: 0 }),
  // `markdown.css:328-330` `.ds-markdown .md-code-block { margin: 16px 0 }`
  code: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  // `markdown.css:251-253` `.ds-markdown > * .ds-markdown-math { margin: 16px 0 }`
  math: Object.freeze({ marginTop: 16, marginBottom: 16 }),
  // 表格在旧版没有 margin（`markdown.css:172-176` 只给 border-collapse / width）
  table: Object.freeze({ marginTop: 0, marginBottom: 0 }),
  // `markdown.css:158-164` `hr { margin: 32px 0 }`
  hr: Object.freeze({ marginTop: MARKDOWN_HR_MARGIN_PX, marginBottom: MARKDOWN_HR_MARGIN_PX }),
  other: Object.freeze({ marginTop: 0, marginBottom: 0 }),
})

const isSmallHeading = (kind: MarkdownBlockKind | null): boolean =>
  kind === 'h4' || kind === 'h5' || kind === 'h6'

/** 一个块级节点在上下文里的上下间距（不做 margin 折叠，折叠在 `markdownBlockMargins` 里做一次）。 */
export interface MarkdownBlockSpacingOptions {
  readonly isFirst?: boolean
  readonly isLast?: boolean
  readonly prevKind?: MarkdownBlockKind | null
  readonly nextKind?: MarkdownBlockKind | null
  /** 在列表项里（`li > *`）：段落 8、嵌套列表上间距 4 */
  readonly inListItem?: boolean
  /** 嵌套列表（`li > ul/ol`）：上间距 4 */
  readonly isNestedList?: boolean
}

export const markdownBlockSpacing = (
  kind: MarkdownBlockKind,
  options: MarkdownBlockSpacingOptions = {}
): MarkdownBlockSpacing => {
  const base = BLOCK_SPACING[kind]
  let marginTop = base.marginTop
  let marginBottom = base.marginBottom

  if (options.inListItem === true && kind === 'paragraph') {
    // `markdown.css:263-265` li > .ds-markdown-paragraph { margin: 8px 0 }
    marginTop = MARKDOWN_LIST_ITEM_PARAGRAPH_PX
    marginBottom = MARKDOWN_LIST_ITEM_PARAGRAPH_PX
  }
  if (options.isNestedList === true) {
    // `markdown.css:118-121` li > ul / li > ol { margin-top: 4px }：只压下上间距，下间距仍是 16
    marginTop = MARKDOWN_NESTED_LIST_TOP_PX
  }
  if (isSmallHeading(kind) && options.nextKind === 'list') {
    // `markdown.css:58-81` h4-h6 紧跟列表：标题下间距 8、列表上间距 8（补状态类的那半边）
    marginBottom = 8
  }
  if (kind === 'list' && isSmallHeading(options.prevKind ?? null)) {
    marginTop = 8
  }
  if (kind === 'code' && options.isLast !== true) {
    // `markdown.css:343-345` `.md-code-block:not(:last-child) { margin-bottom: 11px }`
    marginBottom = 11
  }
  if (options.isFirst === true) {
    // `markdown.css:283-285` `> *:first-child { margin-top: 0 !important }`；
    // 列表项里同口径（`markdown.css:267-269` `li > *:first-child`）
    marginTop = 0
  }
  if (options.isLast === true) {
    // `markdown.css:287-289` `> *:last-child { margin-bottom: 0 !important }`。
    // 唯一例外：`markdown.css:271-273` `li > *:last-child:not(.md-code-block)` ——
    // 列表项里以代码块收尾时，代码块的下间距保留。
    const keepsBottom = options.inListItem === true && kind === 'code'
    if (!keepsBottom) {
      marginBottom = 0
    }
  }
  return Object.freeze({ marginTop, marginBottom })
}

/**
 * 一串块级节点 → 逐块「只有上边距」的间距（等价于 CSS 的相邻 margin 折叠）。
 *
 * 为什么必须换算：CSS 里相邻两个块的上下 margin 会折叠成较大者（段落 16 + 列表 16 → 16），
 * RN 不折叠（→ 32）。旧版整篇正文的纵向节奏都建立在这条规则上，不折叠就等于全篇行距翻倍。
 * 换算口径：第 i 块的上边距 = max(前一块的下边距, 本块的上边距)，下边距只留给最后一块。
 */
export const markdownBlockMargins = (
  kinds: readonly MarkdownBlockKind[],
  options: { readonly inListItem?: boolean } = {}
): readonly MarkdownBlockSpacing[] => {
  const spacings = kinds.map((kind, index) =>
    markdownBlockSpacing(kind, {
      isFirst: index === 0,
      isLast: index === kinds.length - 1,
      prevKind: index === 0 ? null : kinds[index - 1],
      nextKind: index === kinds.length - 1 ? null : kinds[index + 1],
      inListItem: options.inListItem === true,
      // `markdown.css:118-121` `li > ul, li > ol { margin-top: 4px }`：列表项里的列表就是嵌套列表
      isNestedList: options.inListItem === true && kind === 'list',
    })
  )
  const lastIndex = spacings.length - 1
  return spacings.map((spacing, index) => {
    // 折叠后的下边距只剩「最后一块」那一个（其余都并进下一块的上边距里了）
    const marginBottom = index === lastIndex ? spacing.marginBottom : 0
    if (index === 0) {
      return Object.freeze({ marginTop: spacing.marginTop, marginBottom })
    }
    const previous = spacings[index - 1]
    return Object.freeze({
      marginTop: Math.max(previous.marginBottom, spacing.marginTop),
      marginBottom,
    })
  })
}

/**
 * 列表项标记：无序是圆点，有序是 `1.` `2.` …（`markdown.css:131-134` 只改 `::marker` 的行高与颜色，
 * 编号本身由浏览器按 `start` / `value` 生成 —— RN 没有 `::marker`，只能自己拼）。
 */
export const markdownListMarkerOf = (input: {
  readonly ordered: boolean
  readonly start: number
  readonly index: number
}): string => {
  if (!input.ordered) {
    return MARKDOWN_BULLET_MARKER
  }
  const start = Number.isFinite(input.start) ? Math.trunc(input.start) : 1
  return `${start + input.index}.`
}

/** 有序列表的起始序号（mdast `start` 为空时按 GFM 规则从 1 起） */
export const markdownListStart = (node: unknown): number => {
  const record = asRecord(node)
  const start = record?.start
  return typeof start === 'number' && Number.isFinite(start) ? Math.trunc(start) : 1
}

/** 表格单元格宽度（`markdown.css:183-185`：`min-width: 100px` / `max-width: min(30vw, 320px)`） */
export const markdownTableCellWidth = (
  viewportWidth: number
): { readonly minWidth: number; readonly maxWidth: number } => {
  const ratioLimit = Number.isFinite(viewportWidth)
    ? viewportWidth * MARKDOWN_TABLE_CELL_MAX_WIDTH_RATIO
    : MARKDOWN_TABLE_CELL_MAX_WIDTH_PX
  return Object.freeze({
    minWidth: MARKDOWN_TABLE_CELL_MIN_WIDTH_PX,
    maxWidth: Math.min(ratioLimit, MARKDOWN_TABLE_CELL_MAX_WIDTH_PX),
  })
}
