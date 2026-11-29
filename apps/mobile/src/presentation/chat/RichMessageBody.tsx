/**
 * 富内容正文渲染（W14-04 子项 A / B / C 的**接线层** + `markdown.css` 版式复刻）。
 *
 * 这一层的存在理由是「解析 → 渲染」之间需要一次翻译：`toMdAst`（W13-08 已交付，本文件只调用）
 * 产出 mdast，而工具条需要的数据（行号、续行标记、下载扩展名、GFM 源码、公式原始 TeX）
 * 全部在 `chatRichViewModel.ts` 里算好了。本文件**只做映射**，不再做任何口径判断 ——
 * 一旦在这里出现「顺手算一下行数」，Web 与 RN 就又有两份行号口径了。
 *
 * 版式一律对表旧版 `src/components/markdown/markdown.css`（644 行）逐属性抄：
 * 标题 32/16、段落 16/16、列表缩进 18 + marker 间距 6、引用 2px 左边线 + padding-left 14、
 * 表格 th/td 10px 16px 只留下边框、行内代码 #ebeef2 + 圆角 6 + padding 0 5、链接 brandText + 下划线、
 * 分隔线 1px/32、公式块 padding 4。**间距数字全部来自纯层**（`chatRichViewModel.ts` 子项 F），
 * 组件只负责把结果铺进 style。
 *
 * 三处刻意的取舍：
 *   1. 代码块的开关状态是**本组件内的 UI 状态**（按块路径作 key），因为它是「这个人这一次
 *      要不要看行号」的临时选择，不该进会话存储；默认值仍来自 ViewModel 的
 *      `DEFAULT_CODE_TOOLBAR_STATE`（行号关、换行开）；
 *   2. 行内公式用 `InlineMathText`（长按 / 轻点复制）夹在正文流里，**不打断行高**；
 *   3. 未闭合的 `$$` 由 ViewModel 判成「普通文本」，本组件只负责不崩、不显示复制入口。
 *
 * 为什么这里出现原生 `<Text>`（而不是全用 `AppText`）：`AppText` 的 `TextVariant` 只有
 * caption/body/bodyStrong/title/mono 五档，没有 h1-h4 与 13px/20px 这两档。公开 API 不许改名、
 * `tokens.ts` 也不许动，所以标题走 `tokens.type.h1..h4`、小字走 `tokens.type.chip` 直接铺样式 ——
 * 字号行高仍然只有一个真源（tokens），只是绕开了那一层枚举。
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text as RNText,
  View,
  useWindowDimensions,
  type TextStyle,
} from 'react-native'

import { CHAT_TOOL_IDS, CodeBlockCard, IconCopyOutline16, InlineMathText, useTokens } from '@jingluo/ui-native'

import { toMdAst } from '../../../../../src/services/markdown/parse.js'
import {
  DEFAULT_CODE_TOOLBAR_STATE,
  MARKDOWN_FLOAT_COPY_ICON_PX,
  MARKDOWN_FLOAT_COPY_PADDING_PX,
  MARKDOWN_FLOAT_COPY_SIZE_PX,
  MARKDOWN_HR_HEIGHT_PX,
  MARKDOWN_INLINE_CODE_PADDING_PX,
  MARKDOWN_LIST_INDENT_PX,
  MARKDOWN_LIST_ITEM_SPACING_PX,
  MARKDOWN_LIST_MARKER_GAP_PX,
  MARKDOWN_MATH_BLOCK_PADDING_PX,
  MARKDOWN_QUOTE_BORDER_PX,
  MARKDOWN_QUOTE_PADDING_LEFT_PX,
  MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX,
  MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX,
  MARKDOWN_TABLE_CODE_FONT_PX,
  MARKDOWN_TASK_CHECKBOX_PX,
  MARKDOWN_TASK_CHECKBOX_RADIUS_PX,
  chatRichText,
  codeBlockView,
  inlineMathCopyText,
  markdownBlockKindOf,
  markdownBlockMargins,
  markdownHeadingTypeName,
  markdownListMarkerOf,
  markdownListStart,
  markdownTableCellWidth,
  mathPresentationOf,
  tableCopyPlan,
  toggleCodeToolbar,
  type CodeToolbarKey,
  type CodeToolbarState,
  type MarkdownBlockSpacing,
} from './chatRichViewModel.js'

/** 复制内容的类别（调用方据此记日志 / 决定剪贴板是文本还是代码）。 */
export type RichCopyKind = 'code' | 'math-inline' | 'math-block' | 'table'

export interface RichCopyPayload {
  readonly kind: RichCopyKind
  readonly text: string
}

export interface RichMessageBodyProps {
  /** 消息正文（Markdown 原文） */
  readonly text: string
  /**
   * 复制回调。**传进来的 text 已经是该复制的内容**：代码是源码原文、公式是原始 TeX、
   * 表格是 GFM 源码 —— 组件不在这里拼定界符或行号。
   */
  readonly onCopy: (payload: RichCopyPayload) => void
  readonly onDownloadCode: (payload: { readonly fileName: string; readonly text: string }) => void
}

/** 结构化的 mdast 节点（本文件只读这几个字段，不引入 mdast 的类型面）。 */
interface RichNode {
  readonly type: string
  readonly value?: string
  readonly lang?: string | null
  readonly depth?: number
  readonly ordered?: boolean
  readonly start?: number | null
  readonly checked?: boolean | null
  readonly url?: string
  readonly alt?: string | null
  readonly children?: readonly RichNode[]
  readonly position?: {
    readonly start?: { readonly offset?: number }
    readonly end?: { readonly offset?: number }
  }
}

const childrenOf = (node: RichNode): readonly RichNode[] => node.children ?? []

/** 节点在原文里的切片（公式未闭合时用它做「按原文显示」）。 */
const rawOf = (node: RichNode, source: string): string | undefined => {
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (typeof start !== 'number' || typeof end !== 'number' || end < start) {
    return undefined
  }
  return source.slice(start, end)
}

/**
 * 等宽字体族。`AppText` 现有口径就是取 `tokens.type.fontFamily.mono.android` 这一项
 * （见 `packages/ui-native/src/components/Text.tsx`），这里跟着走，避免出现第二个平台判断。
 */
/** 字重：与 `tokens.type` / `tokens.reading.weights` 的取值域一致（'400' | '500' | '600' | '700'） */
type MarkdownFontWeight = '400' | '500' | '600' | '700'

/**
 * 行内节点的继承样式。
 *
 * 旧版 `strong` / `em` / `code` / `a` 都是**继承**所在块的字体（`markdown.css:33-40` 的
 * `h1 strong { font-weight: inherit }`、`:222-234` 的 `h1 code { font: inherit }`），
 * RN 没有继承，只能把这个上下文显式传下去。
 */
interface InlineScope {
  readonly fontSize: number
  readonly lineHeight: number
  readonly fontWeight: MarkdownFontWeight
  /** 语境：行内代码在正文 / 标题 / 表格三处的字号不同 */
  readonly context: 'body' | 'heading' | 'table'
}

/**
 * 24×24 的浮起复制钮（旧版 `.md-float-copy`，`markdown.css:408-432`）。
 *
 * 旧版是 `opacity: 0` + `:hover` / `:focus-within` 才显形；RN 没有常驻 hover，
 * 所以改成常显（24 高、圆角 8、banner 底、图标 14）——尺寸与配色逐属性照抄。
 */
function FloatCopyButton(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      hitSlop={tokens.control.hitSlop}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      style={({ pressed }) => [
        styles.floatCopy,
        {
          // 对应旧版 markdown.css:414-419 `.md-float-copy`（height/min-width 24、padding 0 4px、
          // border-radius 8、background: banner、color: label-secondary）
          height: MARKDOWN_FLOAT_COPY_SIZE_PX,
          minWidth: MARKDOWN_FLOAT_COPY_SIZE_PX,
          paddingHorizontal: MARKDOWN_FLOAT_COPY_PADDING_PX,
          borderRadius: tokens.radius.item,
          backgroundColor: tokens.color.markdownCodeBlockBanner,
          opacity: pressed ? 0.6 : 1,
        },
      ]}
    >
      <IconCopyOutline16 size={MARKDOWN_FLOAT_COPY_ICON_PX} color={tokens.color.textSecondary} />
    </Pressable>
  )
}

export function RichMessageBody(props: RichMessageBodyProps): ReactNode {
  const tokens = useTokens()
  const { width: viewportWidth } = useWindowDimensions()
  const [toolbars, setToolbars] = useState<Readonly<Record<string, CodeToolbarState>>>({})

  const blocks = useMemo(() => {
    const ast = toMdAst(props.text, { sources: undefined, disableLink: false })
    return childrenOf(ast as unknown as RichNode)
  }, [props.text])

  const setToolbar = useCallback((key: string, toggle: CodeToolbarKey) => {
    setToolbars((current) => ({
      ...current,
      [key]: toggleCodeToolbar(current[key] ?? DEFAULT_CODE_TOOLBAR_STATE, toggle),
    }))
  }, [])

  // 等宽族口径与 AppText 的 mono 档一致（见文件头说明）
  const mono = tokens.type.fontFamily.mono.android

  /** 正文语境（`markdown.css:1-4` `.ds-markdown { font: var(--dsw-font-markdown-base) }`） */
  const bodyScope: InlineScope = {
    fontSize: tokens.type.body.fontSize,
    lineHeight: tokens.type.body.lineHeight,
    fontWeight: tokens.type.body.fontWeight,
    context: 'body',
  }

  const renderInline = (nodes: readonly RichNode[], scope: InlineScope): ReactNode[] =>
    nodes.map((node, index) => {
      const key = `i${index}`
      const children = childrenOf(node)
      switch (node.type) {
        case 'text':
          return node.value ?? ''
        case 'strong':
          // 对应旧版 markdown.css:6-8 `strong { font-weight: 600 }`；
          // 标题内对应 `:33-40` `h1 strong ... { font-weight: inherit }`
          return (
            <RNText
              key={key}
              style={{
                fontWeight: scope.context === 'heading' ? scope.fontWeight : tokens.reading.weights.regular.strong,
              }}
            >
              {renderInline(children, scope)}
            </RNText>
          )
        case 'emphasis':
          // 旧版对 `em` 没有规则 → 浏览器默认斜体
          return (
            <RNText key={key} style={styles.italic}>
              {renderInline(children, scope)}
            </RNText>
          )
        case 'inlineCode': {
          // 对应旧版 markdown.css:211-221 `.ds-markdown code`：
          // display:inline-flex / align-items:center / font: markdown-code / font-size: .875em /
          // background: markdown-inline-code（#ebeef2）/ border-radius: 6px / padding: 0 5px
          const size =
            scope.context === 'table'
              ? // markdown.css:236-240 `table code { font-size: 13px }`
                { fontSize: MARKDOWN_TABLE_CODE_FONT_PX, lineHeight: tokens.type.table.lineHeight }
              : scope.context === 'heading'
                ? // markdown.css:222-234 标题内 `code { font: inherit }`（跟标题字号走）
                  { fontSize: scope.fontSize, lineHeight: scope.lineHeight }
                : // markdown.css:217 `font-size: .875em`：正文 16 × .875 = 14
                  { fontSize: tokens.type.monoInline.fontSize, lineHeight: tokens.type.monoInline.lineHeight }
          return (
            <RNText
              key={key}
              style={[
                styles.inlineCode,
                size,
                {
                  fontFamily: mono,
                  backgroundColor: tokens.color.markdownInlineCode,
                  borderRadius: tokens.radius.sm,
                  paddingHorizontal: MARKDOWN_INLINE_CODE_PADDING_PX,
                },
              ]}
            >
              {node.value ?? ''}
            </RNText>
          )
        }
        case 'inlineMath': {
          const tex = inlineMathCopyText(node)
          if (tex === null) {
            return node.value ?? ''
          }
          return (
            <InlineMathText
              key={key}
              tex={tex}
              accessibilityLabel={chatRichText('chat.math.copyInline')}
              onCopy={() => props.onCopy({ kind: 'math-inline', text: tex })}
            />
          )
        }
        case 'break':
          return '\n'
        case 'link':
          // 对应旧版 markdown.css:83-99 `a:not(.ds-a)`：color: brand-text + 悬停下划线。
          // RN 没有 hover，下划线常驻（触屏上「能点」必须看得出来）。
          return (
            <RNText
              key={key}
              style={{ color: tokens.color.brandText, textDecorationLine: 'underline' }}
            >
              {renderInline(children, scope)}
            </RNText>
          )
        case 'image':
          // 旧版 `markdown.css:10-12` 只有 `img { max-width: 100% }`；RN 的 Image 必须给宽高，
          // mdast 里没有尺寸 → 这里退化成 alt 文字（详见 gaps）
          return node.alt ?? ''
        default:
          return children.length > 0 ? renderInline(children, scope) : (node.value ?? '')
      }
    })

  const renderListItem = (
    item: RichNode,
    itemIndex: number,
    list: { readonly ordered: boolean; readonly start: number }
  ): ReactNode => {
    const itemChildren = childrenOf(item)
    const margins = markdownBlockMargins(
      itemChildren.map(markdownBlockKindOf),
      { inListItem: true }
    )
    const isTask = typeof item.checked === 'boolean'
    return (
      <View key={`li${itemIndex}`} style={styles.listRow}>
        {isTask ? (
          // 对应旧版 markdown.css:136-141：任务项 `list-style: none` + 复选框 `margin-left: -18px`
          <View
            style={[
              styles.taskCheckbox,
              {
                width: MARKDOWN_TASK_CHECKBOX_PX,
                height: MARKDOWN_TASK_CHECKBOX_PX,
                borderRadius: MARKDOWN_TASK_CHECKBOX_RADIUS_PX,
                borderColor: tokens.color.border,
                backgroundColor: item.checked === true ? tokens.color.accent : 'transparent',
              },
            ]}
          />
        ) : (
          // 对应旧版 markdown.css:131-134 `li::marker { line-height: 28px; color: label-secondary }`
          <RNText
            style={[
              styles.listMarker,
              {
                fontSize: tokens.type.body.fontSize,
                lineHeight: tokens.type.body.lineHeight,
                color: tokens.color.textSecondary,
                marginRight: MARKDOWN_LIST_MARKER_GAP_PX,
              },
            ]}
          >
            {markdownListMarkerOf({ ordered: list.ordered, start: list.start, index: itemIndex })}
          </RNText>
        )}
        <View style={styles.listBody}>
          {itemChildren.map((child, childIndex) =>
            renderBlock(child, childIndex, margins[childIndex] ?? EMPTY_SPACING, { inListItem: true })
          )}
        </View>
      </View>
    )
  }

  const renderTable = (node: RichNode, spacing: TextStyle): ReactNode => {
    const plan = tableCopyPlan(node)
    const rows = childrenOf(node).map((row) => childrenOf(row))
    const cell = markdownTableCellWidth(viewportWidth)
    const columns = Math.max(0, ...rows.map((cells) => cells.length))
    return (
      <View style={[spacing, styles.tableBlock]}>
        {plan.copyable ? (
          // 旧版是 `.md-table-block:hover > .md-float-copy`（绝对定位、悬停显形，markdown.css:596-603）；
          // 触屏没有悬停，改成表格上方右对齐常显，避免遮住表头文字。
          <View style={styles.floatRow}>
            <FloatCopyButton
              testID={CHAT_TOOL_IDS.tableCopyGfm}
              label={chatRichText('chat.table.copyGfm')}
              onPress={() => props.onCopy({ kind: 'table', text: plan.gfm })}
            />
          </View>
        ) : null}
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {/* 对应旧版 markdown.css:364-366 `.markdown-table-wrapper { overflow-x: auto }` */}
          {rows.map((cells, rowIndex) => (
            <View key={`r${rowIndex}`} style={styles.tableRow}>
              {cells.map((cellNode, cellIndex) => {
                const isHead = rowIndex === 0
                // `markdown.css:177-197`：th 用 table-head 字（15/25/500）、td 用 table 字（15/25/400）
                const type = isHead ? tokens.type.tableHead : tokens.type.table
                return (
                  <View
                    key={`c${cellIndex}`}
                    style={[
                      styles.tableCell,
                      {
                        minWidth: cell.minWidth,
                        maxWidth: cell.maxWidth,
                        paddingTop: MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX,
                        paddingBottom: MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX,
                        // `markdown.css:187-189` / `:198-203`：首列 padding-left 0、末列 padding-right 0
                        paddingLeft: cellIndex === 0 ? 0 : MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX,
                        paddingRight:
                          cellIndex === columns - 1 ? 0 : MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX,
                        // 只留下边框：th 是 border-l3、td 是 border-l2（`markdown.css:180` / `:192`）
                        borderBottomWidth: 1,
                        borderBottomColor: isHead ? tokens.color.borderStrong : tokens.color.border,
                      },
                    ]}
                  >
                    <RNText
                      style={{
                        fontSize: type.fontSize,
                        lineHeight: type.lineHeight,
                        fontWeight: type.fontWeight,
                        color: tokens.color.text,
                      }}
                    >
                      {childrenOf(cellNode).length === 0
                        ? ' '
                        : renderInline(childrenOf(cellNode), {
                            fontSize: type.fontSize,
                            lineHeight: type.lineHeight,
                            fontWeight: type.fontWeight,
                            context: 'table',
                          })}
                    </RNText>
                  </View>
                )
              })}
            </View>
          ))}
        </ScrollView>
        {plan.emptyNotice === null ? null : (
          <RNText style={[styles.mutedNote, { color: tokens.color.textMuted }]}>{plan.emptyNotice}</RNText>
        )}
      </View>
    )
  }

  function renderBlock(
    node: RichNode,
    index: number,
    spacing: MarkdownBlockSpacing,
    options: { readonly inListItem?: boolean }
  ): ReactNode {
    const key = `b${index}`
    const children = childrenOf(node)
    const spacingStyle: TextStyle = {
      marginTop: spacing.marginTop,
      marginBottom: spacing.marginBottom,
    }
    switch (node.type) {
      case 'code': {
        const source = node.value ?? ''
        const state = toolbars[key] ?? DEFAULT_CODE_TOOLBAR_STATE
        const view = codeBlockView({ source, language: node.lang ?? null, toolbar: state })
        return (
          // 代码块自带 16/11 的上下间距（`markdown.css:328-330` / `:343-345`），外层只包一个 View
          <View key={key} style={spacingStyle}>
            <CodeBlockCard
              languageLabel={view.languageLabel}
              lines={view.lines}
              gutterWidth={view.gutterWidth}
              showLineNumbers={view.toolbar.showLineNumbers}
              wrap={view.toolbar.wrap}
              labels={{
                lineNumbers: chatRichText('chat.code.toolbar.lineNumbers'),
                wrap: chatRichText('chat.code.toolbar.wrap'),
                copy: chatRichText('chat.code.toolbar.copy'),
                download: chatRichText('chat.code.toolbar.download'),
              }}
              onToggleLineNumbers={() => setToolbar(key, 'lineNumbers')}
              onToggleWrap={() => setToolbar(key, 'wrap')}
              onCopy={() => props.onCopy({ kind: 'code', text: view.copyText })}
              onDownload={() => props.onDownloadCode({ fileName: view.downloadFileName, text: view.copyText })}
            />
          </View>
        )
      }
      case 'table':
        return <View key={key}>{renderTable(node, spacingStyle)}</View>
      case 'math':
      case 'mathBlock': {
        const presentation = mathPresentationOf({ node, source: props.text, raw: rawOf(node, props.text) })
        if (presentation.mode === 'plain-text') {
          // 未闭合的 `$$`：按原文当普通文本渲染，不崩、不给复制入口
          return (
            <View key={key} style={spacingStyle}>
              <RNText style={[styles.mathSource, { fontFamily: mono, color: tokens.color.text }]}>
                {presentation.text}
              </RNText>
              {presentation.notice === null ? null : (
                <RNText style={[styles.mutedNote, { color: tokens.color.warning }]}>{presentation.notice}</RNText>
              )}
            </View>
          )
        }
        return (
          <View
            key={key}
            style={[
              spacingStyle,
              styles.mathBlock,
              // 对应旧版 markdown.css:242-249 `.ds-markdown-math.katex-display`：
              // display:block / text-align:center / max-width:100% / padding:4px
              { padding: MARKDOWN_MATH_BLOCK_PADDING_PX },
            ]}
          >
            {/* 对应旧版 `.md-math-copy { top: 0; right: 0 }`（markdown.css:586-589） */}
            <View style={styles.mathCopy}>
              <FloatCopyButton
                testID={CHAT_TOOL_IDS.mathCopy}
                label={chatRichText('chat.math.copyBlock')}
                onPress={() => props.onCopy({ kind: 'math-block', text: presentation.copyText })}
              />
            </View>
            <RNText
              selectable
              style={[
                styles.mathSource,
                styles.center,
                {
                  fontFamily: mono,
                  color: tokens.color.text,
                  fontSize: tokens.type.mono.fontSize,
                  lineHeight: tokens.type.mono.lineHeight,
                },
              ]}
            >
              {`$$${presentation.copyText}$$`}
            </RNText>
          </View>
        )
      }
      case 'paragraph':
        return (
          <RNText
            key={key}
            style={[
              spacingStyle,
              {
                fontSize: tokens.type.body.fontSize,
                lineHeight: tokens.type.body.lineHeight,
                fontWeight: tokens.type.body.fontWeight,
                color: tokens.color.text,
              },
            ]}
          >
            {renderInline(children, bodyScope)}
          </RNText>
        )
      case 'heading': {
        const depth = typeof node.depth === 'number' ? node.depth : 1
        const type = tokens.type[markdownHeadingTypeName(depth)]
        return (
          <RNText
            key={key}
            accessibilityRole="header"
            style={[
              spacingStyle,
              {
                fontSize: type.fontSize,
                lineHeight: type.lineHeight,
                fontWeight: type.fontWeight,
                color: tokens.color.text,
              },
            ]}
          >
            {renderInline(children, {
              fontSize: type.fontSize,
              lineHeight: type.lineHeight,
              fontWeight: type.fontWeight,
              context: 'heading',
            })}
          </RNText>
        )
      }
      case 'list': {
        const ordered = node.ordered === true
        const start = markdownListStart(node)
        // `markdown.css:149-156` `ul ol, ol ol { list-style-position: inside; padding-left: 0 }`
        const listPadding = options.inListItem === true && ordered ? 0 : MARKDOWN_LIST_INDENT_PX
        return (
          <View
            key={key}
            style={[spacingStyle, { paddingLeft: listPadding, gap: MARKDOWN_LIST_ITEM_SPACING_PX }]}
          >
            {children.map((item, itemIndex) => renderListItem(item, itemIndex, { ordered, start }))}
          </View>
        )
      }
      case 'blockquote':
        return (
          <View
            key={key}
            style={[
              spacingStyle,
              styles.quote,
              {
                // 对应旧版 markdown.css:166-170 blockquote：
                // border-left: 2px solid var(--dsw-alias-label-caption) / padding-left: 14px
                borderLeftWidth: MARKDOWN_QUOTE_BORDER_PX,
                borderLeftColor: tokens.color.labelCaption,
                paddingLeft: MARKDOWN_QUOTE_PADDING_LEFT_PX,
              },
            ]}
          >
            {renderBlocks(children, {})}
          </View>
        )
      case 'thematicBreak':
        return (
          <View
            key={key}
            style={[
              spacingStyle,
              // 对应旧版 markdown.css:158-164 hr：height 1px / background: border-l2
              { height: MARKDOWN_HR_HEIGHT_PX, backgroundColor: tokens.color.border },
            ]}
          />
        )
      case 'html':
        // 旧版 `markdown.css:291-293` `.ds-markdown-html { font-family: code }`；RN 不执行 HTML，
        // 按等宽原文显示（不假装渲染）
        return (
          <RNText
            key={key}
            selectable
            style={[
              spacingStyle,
              {
                fontFamily: mono,
                fontSize: tokens.type.body.fontSize,
                lineHeight: tokens.type.body.lineHeight,
                color: tokens.color.text,
              },
            ]}
          >
            {node.value ?? ''}
          </RNText>
        )
      default:
        return children.length > 0 ? (
          <RNText
            key={key}
            style={[
              spacingStyle,
              {
                fontSize: tokens.type.body.fontSize,
                lineHeight: tokens.type.body.lineHeight,
                color: tokens.color.text,
              },
            ]}
          >
            {renderInline(children, bodyScope)}
          </RNText>
        ) : (
          <RNText key={key} selectable style={[spacingStyle, { color: tokens.color.text }]}>
            {node.value ?? ''}
          </RNText>
        )
    }
  }

  const renderBlocks = (
    nodes: readonly RichNode[],
    options: { readonly inListItem?: boolean }
  ): ReactNode[] => {
    const margins = markdownBlockMargins(
      nodes.map(markdownBlockKindOf),
      { inListItem: options.inListItem === true }
    )
    return nodes.map((node, index) => renderBlock(node, index, margins[index] ?? EMPTY_SPACING, options))
  }

  // 根容器**不带 gap**：纵向节奏全部来自各块的 margin（旧版的间距本来就是 margin，
  // RN 侧再由 `markdownBlockMargins` 做完 collapse，见 chatRichViewModel.ts 子项 F）
  return <View style={styles.root}>{renderBlocks(blocks, {})}</View>
}

/** 兜底：拿不到 margins 时用零间距，不崩 */
const EMPTY_SPACING: MarkdownBlockSpacing = Object.freeze({ marginTop: 0, marginBottom: 0 })

const styles = StyleSheet.create({
  root: { flexDirection: 'column' },
  italic: { fontStyle: 'italic' },
  center: { textAlign: 'center' },
  // markdown.css:211-221 `.ds-markdown code`：`display: inline-flex; align-items: center`
  inlineCode: { overflow: 'hidden' },
  // markdown.css:128-130 li:not(:first-child) 的间距由外层 `gap` 给；这里是行内对齐
  listRow: { flexDirection: 'row', alignItems: 'flex-start' },
  // marker 不参与压缩：多行正文折行时圆点 / 编号仍占住原位
  listMarker: { flexShrink: 0 },
  listBody: { flex: 1 },
  // markdown.css:139-141 `> .ds-markdown-task-checkbox { margin-left: -18px }`
  taskCheckbox: {
    marginLeft: -MARKDOWN_LIST_INDENT_PX,
    marginRight: MARKDOWN_LIST_MARKER_GAP_PX,
    marginTop: 7, // (正文行高 28 − 复选框 14) / 2，让方框居中在首行
    borderWidth: 1,
  },
  quote: { flexDirection: 'column' },
  tableBlock: { flexDirection: 'column' },
  tableRow: { flexDirection: 'row', alignItems: 'flex-start' },
  // markdown.css:172-176 `table { border-collapse: collapse; width: max-content }`：
  // RN 里「按内容宽 + 横向滚动」由 ScrollView 承担
  tableCell: { flexDirection: 'column' },
  floatRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  floatCopy: { alignItems: 'center', justifyContent: 'center' },
  mathBlock: { flexDirection: 'column', alignItems: 'center' },
  // markdown.css:586-589 `.md-math-copy { top: 0; right: 0 }`
  mathCopy: { position: 'absolute', top: 0, right: 0, zIndex: 1 },
  mathSource: { fontSize: 13, lineHeight: 22 },
  mutedNote: { fontSize: 12, lineHeight: 18 },
})
