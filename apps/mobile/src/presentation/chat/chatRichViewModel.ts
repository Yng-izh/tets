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
