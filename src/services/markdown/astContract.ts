/**
 * 纯 Markdown AST 渲染契约（03 §2.1 / 04 §3 / 11 §7.2）。
 *
 * 要解决的事：聊天正文的渲染现在和 Web DOM 绑在一起 —— `src/services/markdown/parse.ts`
 * 直接产出 mdast，渲染层再按 mdast 的节点形状写 JSX。等 RN 原生 `Text` 要复用同一套
 * 解析结果时，RN 侧会被迫依赖 mdast 的包形状（连 `position`、`data.hName` 这些纯 DOM
 * 概念一起搬过去），公式 / 表格的降级口径也会各写一份。
 *
 * 这里的做法：把「解析」和「渲染」之间钉死一份**窄契约** —— 自带节点类型、
 * 只保留渲染真正需要的字段，`parseMarkdown(text) -> MdNode[]`。
 * 两个渲染器（Web DOM renderer、未来 RN 原生 Text）都只消费它，谁也不再看 mdast。
 *
 * 三条硬约束（都有对应门禁，见 tests/unit/w8-15-design-tokens-ast.test.mjs）：
 *   1. 本文件 **不 import 任何 DOM / React**：只 import `mdast` 的类型与四个纯解析库。
 *      RN 侧 import 它不会带上 `document` 依赖，也不需要 jsdom。
 *   2. **流式降级不抛错**：模型输出到一半（围栏没闭合、`$$` 没闭合）必须产出带
 *      `partial` 标记的节点 + `degradations` 说明，让渲染器知道「这段还在流」。
 *   3. 解析结果**稳定**：同一段文本两次解析出来的结构、键路径完全一致（键路径由位置派生，
 *      不含时间 / 随机 / 自增全局计数），这样可以拿它做快照断言，也可以做增量 diff。
 */

import type { Node as MdAstNode, Nodes, Parent, Root } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'

/** 源码区间（字符偏移）。流式渲染用它做「光标钉在末尾」与增量更新。 */
export interface MdSpan {
  readonly start: number
  readonly end: number
}

/** 表格列对齐。`null` = 没写对齐标记（渲染器自己决定，别默认左对齐当成事实）。 */
export type MdTableAlign = 'left' | 'right' | 'center' | null

/** 所有节点的共同字段。`key` 是**位置派生的稳定路径**（`0.2.1`），不是随机 id。 */
interface MdNodeBase {
  readonly key: string
  readonly span: MdSpan | null
}

/* ── 行内节点 ───────────────────────────────────────────────────────────── */

export interface MdText extends MdNodeBase {
  readonly type: 'text'
  readonly value: string
}

export interface MdEmphasis extends MdNodeBase {
  readonly type: 'emphasis'
  readonly children: readonly MdInline[]
}

export interface MdStrong extends MdNodeBase {
  readonly type: 'strong'
  readonly children: readonly MdInline[]
}

export interface MdDelete extends MdNodeBase {
  readonly type: 'delete'
  readonly children: readonly MdInline[]
}

export interface MdInlineCode extends MdNodeBase {
  readonly type: 'inlineCode'
  readonly value: string
}

/** 行内公式。`partial` = 定界符还没闭合（流式未完），渲染器应当先按纯文本显示。 */
export interface MdInlineMath extends MdNodeBase {
  readonly type: 'inlineMath'
  readonly value: string
  readonly partial: boolean
}

export interface MdLink extends MdNodeBase {
  readonly type: 'link'
  readonly href: string
  readonly title: string | null
  readonly children: readonly MdInline[]
}

export interface MdImage extends MdNodeBase {
  readonly type: 'image'
  readonly src: string
  readonly alt: string
  readonly title: string | null
}

/** 软/硬换行。渲染器自己决定 `<br>` 还是空格，契约不替它选。 */
export interface MdBreak extends MdNodeBase {
  readonly type: 'break'
}

export interface MdFootnoteRef extends MdNodeBase {
  readonly type: 'footnoteRef'
  readonly label: string
}

/** 未识别行内节点的原样文本兜底（例如 linkReference 的定义缺失）：宁可显示原文，也不吞内容。 */
export interface MdRawText extends MdNodeBase {
  readonly type: 'rawText'
  readonly value: string
}

export type MdInline =
  | MdText
  | MdEmphasis
  | MdStrong
  | MdDelete
  | MdInlineCode
  | MdInlineMath
  | MdLink
  | MdImage
  | MdBreak
  | MdFootnoteRef
  | MdRawText

/* ── 块节点 ─────────────────────────────────────────────────────────────── */

export interface MdParagraph extends MdNodeBase {
  readonly type: 'paragraph'
  readonly children: readonly MdInline[]
}

export interface MdHeading extends MdNodeBase {
  readonly type: 'heading'
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6
  readonly children: readonly MdInline[]
}

/**
 * 代码块。`partial` = 围栏没闭合（流式未完）。
 *
 * 为什么要这个标记：未闭合时浏览器会把后面整段都当代码（用户看起来像「界面卡住」），
 * 渲染器需要据此关掉「复制」按钮、保留末尾光标、不要给代码块加底衬阴影。
 */
export interface MdCodeBlock extends MdNodeBase {
  readonly type: 'codeBlock'
  readonly lang: string | null
  readonly value: string
  readonly partial: boolean
}

/** 块级公式（`$$…$$`）。`partial` = 第二个 `$$` 还没出现。 */
export interface MdMathBlock extends MdNodeBase {
  readonly type: 'mathBlock'
  readonly value: string
  readonly partial: boolean
}

export interface MdQuote extends MdNodeBase {
  readonly type: 'quote'
  readonly children: readonly MdBlock[]
}

export interface MdListItem extends MdNodeBase {
  readonly type: 'listItem'
  /** 任务列表：`true` / `false`；不是任务项时 `null`（不能拿 false 表示「没勾选」）。 */
  readonly checked: boolean | null
  readonly children: readonly MdBlock[]
}

export interface MdList extends MdNodeBase {
  readonly type: 'list'
  readonly ordered: boolean
  /** 有序列表起始序号；无序列表为 `null` */
  readonly start: number | null
  /** 紧凑列表（项之间没有空行）：渲染器据此省掉段间距 */
  readonly tight: boolean
  readonly items: readonly MdListItem[]
}

export interface MdTableCell extends MdNodeBase {
  readonly type: 'tableCell'
  readonly children: readonly MdInline[]
}

export interface MdTableRow extends MdNodeBase {
  readonly type: 'tableRow'
  readonly cells: readonly MdTableCell[]
}

export interface MdTable extends MdNodeBase {
  readonly type: 'table'
  readonly align: readonly MdTableAlign[]
  /** 表头行；只有分隔行没有内容时也可能为空 */
  readonly head: MdTableRow | null
  readonly rows: readonly MdTableRow[]
}

export interface MdThematicBreak extends MdNodeBase {
  readonly type: 'thematicBreak'
}

/** 内联 HTML（原文）。渲染器决定放行还是转义 —— 契约只负责搬过去。 */
export interface MdHtml extends MdNodeBase {
  readonly type: 'html'
  readonly value: string
}

/** 未识别块节点的原样文本兜底（例如脚注定义、引用式链接定义）。 */
export interface MdRawBlock extends MdNodeBase {
  readonly type: 'rawBlock'
  readonly value: string
}

export type MdBlock =
  | MdParagraph
  | MdHeading
  | MdCodeBlock
  | MdMathBlock
  | MdQuote
  | MdList
  | MdTable
  | MdThematicBreak
  | MdHtml
  | MdRawBlock

/** 契约里唯一的块类型别名：`parseMarkdown` 的返回值。 */
export type MdNode = MdBlock

/* ── 流式降级 ───────────────────────────────────────────────────────────── */

export type MdDegradationKind = 'codeFence' | 'blockMath' | 'inlineMath'

/**
 * 一条流式降级说明。
 *
 * `nodeKey` 指向被标记的节点；为 `null` 表示「词法上确实未闭合，但解析器还没吐出对应节点」
 * （例如输入刚好停在开围栏那一行的末尾）—— 渲染器据此只需把光标留在这里，不必找节点。
 */
export interface MdDegradation {
  readonly kind: MdDegradationKind
  readonly nodeKey: string | null
  readonly reason: string
}

export interface MdDocument {
  readonly nodes: readonly MdBlock[]
  readonly degradations: readonly MdDegradation[]
}

/* ── 词法扫描：只为流式标记服务，不参与解析结果 ─────────────────────────── */

/**
 * 围栏扫描：判断文末是否还留着一层没闭合的 ``` / ~~~ 围栏。
 *
 * 为什么不用 mdast 的结果反推：mdast 对「没闭合的围栏」和「正常闭合的围栏」给出的是
 * 同一种 `code` 节点（它按 CommonMark 把未闭合围栏一直吃到文末），形状上分不出来。
 * 想标记流式状态只能自己看一眼原文。
 *
 * 简化口径（够用且可测）：开围栏行 = 0~3 空格 + 3 个以上同字符标记；闭围栏必须同字符、
 * 长度不短于开围栏、且标记后没有其它内容。代码块内的 ``` 不参与判定（因为在围栏里）。
 */
const scanFence = (source: string): { readonly open: boolean; readonly lastMarkerAt: number | null } => {
  let open: { readonly marker: string; readonly length: number } | null = null
  let lastMarkerAt: number | null = null
  let offset = 0
  for (const line of source.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (match !== null) {
      const run = match[1]
      const rest = match[2]
      if (open === null) {
        // 反引号开围栏的 info string 里不能再出现反引号（CommonMark 规则），否则不是围栏
        if (!(run[0] === '`' && rest.includes('`'))) {
          open = { marker: run[0], length: run.length }
          lastMarkerAt = offset + match.index
        }
      } else if (run[0] === open.marker && run.length >= open.length && rest.trim() === '') {
        open = null
        lastMarkerAt = offset + match.index
      }
    }
    offset += line.length + 1
  }
  return { open: open !== null, lastMarkerAt }
}

/** 公式定界符的扫描结果。`last*At` 是最后一个定界符的绝对字符偏移，用来判断「哪个节点才是没闭合的那个」。 */
interface MathScan {
  readonly blockOpen: boolean
  readonly inlineOpen: boolean
  readonly lastBlockAt: number | null
  readonly lastInlineAt: number | null
}

/**
 * 公式定界符扫描：`$$`（块）与 `$`（行内）各数一遍，奇数视为未闭合。
 *
 * 为什么用「奇偶」而不是配对：流式场景下我们要的只是「还有一个没关上」这个二值判断，
 * 精确配对是解析器的活。函数里先剔掉围栏块内容与行内代码，避免把代码里的 `$` 当公式
 * （`echo $HOME` 这种在聊天里很常见）。
 */
const scanMathDelimiters = (source: string): MathScan => {
  let single = 0
  let double = 0
  let lastInlineAt: number | null = null
  let lastBlockAt: number | null = null
  let fence: { readonly marker: string; readonly length: number } | null = null
  let offset = 0
  for (const line of source.split('\n')) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence !== null) {
      const closes =
        fenceMatch !== null &&
        fenceMatch[1][0] === fence.marker &&
        fenceMatch[1].length >= fence.length &&
        fenceMatch[2].trim() === ''
      if (closes) {
        fence = null
      }
      offset += line.length + 1
      continue
    }
    if (fenceMatch !== null && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
      fence = { marker: fenceMatch[1][0], length: fenceMatch[1].length }
      offset += line.length + 1
      continue
    }
    // 行内代码里的 $ 不是公式
    const withoutCode = line.replace(/`[^`]*`/g, '')
    const runs = withoutCode.matchAll(/(?<!\\)(\$+)/g)
    for (const run of runs) {
      const at = offset + (run.index ?? 0)
      if (run[1].length === 1) {
        single += 1
        lastInlineAt = at
      } else if (run[1].length === 2) {
        double += 1
        lastBlockAt = at
      }
    }
    offset += line.length + 1
  }
  return {
    blockOpen: double % 2 === 1,
    inlineOpen: single % 2 === 1,
    lastBlockAt,
    lastInlineAt,
  }
}

/* ── mdast → 契约节点 ───────────────────────────────────────────────────── */

/** 构建期的可变引用：只用来在树建完之后回填 `partial`（树对外是 readonly，内部一次性构造）。 */
interface PartialRef {
  partial: boolean
  readonly key: string
  /** 节点在原文里的区间：判断「未闭合定界符是否落在这个节点内」用 */
  readonly span: MdSpan | null
}

interface BuildState {
  readonly source: string
  readonly codeBlocks: PartialRef[]
  readonly mathBlocks: PartialRef[]
  readonly inlineMaths: PartialRef[]
  readonly degradations: MdDegradation[]
}

const spanOf = (node: MdAstNode): MdSpan | null => {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  return typeof start === 'number' && typeof end === 'number' ? { start, end } : null
}

const childrenOf = (node: Nodes): Nodes[] => {
  if (!('children' in node)) {
    return []
  }
  const parent = node as Parent
  return parent.children as Nodes[]
}

const rawOf = (state: BuildState, span: MdSpan | null): string =>
  span === null ? '' : state.source.slice(span.start, span.end)

/**
 * 键路径拼接：根层是 `0`、`1`，深层是 `父.序号`。
 *
 * 为什么不直接 `\`${parentKey}.${index}\``：根层会得到 `.0` 这种前缀带点的键，
 * 快照断言里全是噪声。单独一个函数把「根层特例」收在一处，别在每个递归点各写一遍。
 */
const childKey = (parentKey: string, index: number): string =>
  parentKey === '' ? `${index}` : `${parentKey}.${index}`

const inlineNodes = (state: BuildState, nodes: readonly Nodes[], parentKey: string): MdInline[] =>
  nodes.flatMap((child, index) => inlineNode(state, child, childKey(parentKey, index)))

/**
 * 行内节点映射。
 *
 * 返回数组而不是单节点：未识别节点可能展开成多个（目前是「原文一段」），
 * 用数组可以让所有分支形状一致，省掉调用方的特判。
 */
const inlineNode = (state: BuildState, node: Nodes, key: string): MdInline[] => {
  const span = spanOf(node)
  switch (node.type) {
    case 'text':
      return [{ type: 'text', key, span, value: node.value }]
    case 'emphasis':
      return [{ type: 'emphasis', key, span, children: inlineNodes(state, childrenOf(node), key) }]
    case 'strong':
      return [{ type: 'strong', key, span, children: inlineNodes(state, childrenOf(node), key) }]
    case 'delete':
      return [{ type: 'delete', key, span, children: inlineNodes(state, childrenOf(node), key) }]
    case 'inlineCode':
      return [{ type: 'inlineCode', key, span, value: node.value }]
    case 'inlineMath': {
      const created: MdInlineMath = { type: 'inlineMath', key, span, value: node.value, partial: false }
      state.inlineMaths.push(created)
      return [created]
    }
    case 'link':
      return [
        {
          type: 'link',
          key,
          span,
          href: node.url,
          title: node.title ?? null,
          children: inlineNodes(state, childrenOf(node), key),
        },
      ]
    case 'image':
      return [{ type: 'image', key, span, src: node.url, alt: node.alt ?? '', title: node.title ?? null }]
    case 'break':
      return [{ type: 'break', key, span }]
    case 'footnoteReference':
      return [{ type: 'footnoteRef', key, span, label: node.label ?? node.identifier }]
    default:
      return [{ type: 'rawText', key, span, value: rawOf(state, span) }]
  }
}

const listItemNode = (state: BuildState, node: Nodes, key: string): MdListItem => {
  const span = spanOf(node)
  const checked = node.type === 'listItem' ? (node.checked ?? null) : null
  return {
    type: 'listItem',
    key,
    span,
    checked,
    children: blockNodes(state, childrenOf(node), key),
  }
}

const tableCellNode = (state: BuildState, node: Nodes, key: string): MdTableCell => ({
  type: 'tableCell',
  key,
  span: spanOf(node),
  children: inlineNodes(state, childrenOf(node), key),
})

const tableRowNode = (state: BuildState, node: Nodes, key: string): MdTableRow => ({
  type: 'tableRow',
  key,
  span: spanOf(node),
  cells: childrenOf(node).map((cell, index) => tableCellNode(state, cell, childKey(key, index))),
})

const toAlign = (align: string | null | undefined): MdTableAlign => {
  if (align === 'left' || align === 'right' || align === 'center') {
    return align
  }
  return null
}

const blockNodes = (state: BuildState, nodes: readonly Nodes[], parentKey: string): MdBlock[] =>
  nodes.flatMap((child, index) => blockNode(state, child, childKey(parentKey, index)))

const blockNode = (state: BuildState, node: Nodes, key: string): MdBlock[] => {
  const span = spanOf(node)
  switch (node.type) {
    case 'paragraph':
      return [{ type: 'paragraph', key, span, children: inlineNodes(state, childrenOf(node), key) }]
    case 'heading':
      return [{ type: 'heading', key, span, depth: node.depth, children: inlineNodes(state, childrenOf(node), key) }]
    case 'code': {
      const created: MdCodeBlock = { type: 'codeBlock', key, span, lang: node.lang ?? null, value: node.value, partial: false }
      state.codeBlocks.push(created)
      return [created]
    }
    case 'math': {
      const created: MdMathBlock = { type: 'mathBlock', key, span, value: node.value, partial: false }
      state.mathBlocks.push(created)
      return [created]
    }
    case 'blockquote':
      return [{ type: 'quote', key, span, children: blockNodes(state, childrenOf(node), key) }]
    case 'list':
      return [
        {
          type: 'list',
          key,
          span,
          ordered: node.ordered === true,
          start: node.start ?? null,
          tight: node.spread !== true,
          items: childrenOf(node).map((item, index) => listItemNode(state, item, childKey(key, index))),
        },
      ]
    case 'table': {
      const rows = childrenOf(node).map((row, index) => tableRowNode(state, row, childKey(key, index)))
      return [
        {
          type: 'table',
          key,
          span,
          align: (node.align ?? []).map(toAlign),
          head: rows.length > 0 ? rows[0] : null,
          rows: rows.slice(1),
        },
      ]
    }
    case 'thematicBreak':
      return [{ type: 'thematicBreak', key, span }]
    case 'html':
      return [{ type: 'html', key, span, value: node.value }]
    default:
      return [{ type: 'rawBlock', key, span, value: rawOf(state, span) }]
  }
}

const lastPartialRef = (refs: readonly PartialRef[]): PartialRef | null =>
  refs.length === 0 ? null : refs[refs.length - 1]

/**
 * 解析 Markdown 为渲染器无关的 AST，附带流式降级信息。
 *
 * 不 catch 解析异常：mdast 对任意输入都按 CommonMark/GFM 给出结果（未闭合围栏就是「吃到文末」），
 * 它真的抛错只能是本文件用错了 API —— 那种情况应当炸在测试里，而不是被 catch 成「渲染成纯文本」
 * 让线上悄悄退化。
 */
export const parseMarkdownDocument = (text: string): MdDocument => {
  const root: Root = fromMarkdown(text, {
    extensions: [
      // 与 src/services/markdown/parse.ts 同一口径：缩进式代码块会让「前面有空格的列表」错位
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })

  const state: BuildState = {
    source: text,
    codeBlocks: [],
    mathBlocks: [],
    inlineMaths: [],
    degradations: [],
  }
  const nodes = blockNodes(state, root.children as Nodes[], '')

  const fence = scanFence(text)
  const mathScan = scanMathDelimiters(text)

  const record = (
    kind: MdDegradationKind,
    ref: PartialRef | null,
    open: boolean,
    lastDelimiterAt: number | null,
    reason: string
  ): void => {
    if (!open) {
      return
    }
    // 只有「区间吃到文末、把未闭合定界符包在里面」的那个节点才是没闭合的那个。
    // 反例：`$$\nx\n$$` 之后又冒出一个孤立 `$$` 时，最后一个 math 节点是**已闭合**的，
    // 真正的未闭合定界符解析器还没吐出节点 —— 这时不能把已闭合的节点标成 partial。
    if (ref === null || lastDelimiterAt === null || ref.span === null || ref.span.end <= lastDelimiterAt) {
      state.degradations.push({ kind, nodeKey: null, reason })
      return
    }
    ref.partial = true
    state.degradations.push({ kind, nodeKey: ref.key, reason })
  }

  record(
    'codeFence',
    lastPartialRef(state.codeBlocks),
    fence.open,
    fence.lastMarkerAt,
    '代码围栏未闭合：内容还在流，先按未完成代码块渲染（不加复制按钮、保留末尾光标）'
  )
  record(
    'blockMath',
    lastPartialRef(state.mathBlocks),
    mathScan.blockOpen,
    mathScan.lastBlockAt,
    '块级公式 $$ 未闭合：先按原文显示，闭合后再交给公式渲染器'
  )
  record(
    'inlineMath',
    lastPartialRef(state.inlineMaths),
    mathScan.inlineOpen,
    mathScan.lastInlineAt,
    '行内公式 $ 未闭合：先按原文显示，闭合后再交给公式渲染器'
  )

  return { nodes, degradations: state.degradations }
}

/**
 * 契约主入口：`parseMarkdown(text) -> MdNode[]`。
 *
 * 需要降级说明时用 `parseMarkdownDocument`（同一个实现，这里只是丢掉那一半）。
 */
export const parseMarkdown = (text: string): MdNode[] => [...parseMarkdownDocument(text).nodes]
