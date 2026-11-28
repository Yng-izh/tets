/**
 * 富内容正文渲染（W14-04 子项 A / B / C 的**接线层**）。
 *
 * 这一层的存在理由是「解析 → 渲染」之间需要一次翻译：`toMdAst`（W13-08 已交付，本文件只调用）
 * 产出 mdast，而工具条需要的数据（行号、续行标记、下载扩展名、GFM 源码、公式原始 TeX）
 * 全部在 `chatRichViewModel.ts` 里算好了。本文件**只做映射**，不再做任何口径判断 ——
 * 一旦在这里出现「顺手算一下行数」，Web 与 RN 就又有两份行号口径了。
 *
 * 三处刻意的取舍：
 *   1. 代码块的开关状态是**本组件内的 UI 状态**（按块路径作 key），因为它是「这个人这一次
 *      要不要看行号」的临时选择，不该进会话存储；默认值仍来自 ViewModel 的
 *      `DEFAULT_CODE_TOOLBAR_STATE`（行号关、换行开）；
 *   2. 行内公式用 `InlineMathText`（长按 / 轻点复制）夹在正文流里，**不打断行高**；
 *   3. 未闭合的 `$$` 由 ViewModel 判成「普通文本」，本组件只负责不崩、不显示复制入口。
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import {
  AppText,
  CHAT_TOOL_IDS,
  CodeBlockCard,
  CopyChip,
  InlineMathText,
  useTokens,
} from '@jingluo/ui-native'

import { toMdAst } from '../../../../../src/services/markdown/parse.js'
import {
  DEFAULT_CODE_TOOLBAR_STATE,
  chatRichText,
  codeBlockView,
  inlineMathCopyText,
  mathPresentationOf,
  tableCopyPlan,
  toggleCodeToolbar,
  type CodeToolbarKey,
  type CodeToolbarState,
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

export function RichMessageBody(props: RichMessageBodyProps): ReactNode {
  const tokens = useTokens()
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

  const renderInline = (nodes: readonly RichNode[]): ReactNode[] =>
    nodes.map((node, index) => {
      const key = `i${index}`
      const children = childrenOf(node)
      switch (node.type) {
        case 'text':
          return node.value ?? ''
        case 'strong':
          return (
            <AppText key={key} variant="bodyStrong" tone="primary">
              {renderInline(children)}
            </AppText>
          )
        case 'emphasis':
          return (
            <AppText key={key} variant="body" tone="secondary">
              {renderInline(children)}
            </AppText>
          )
        case 'inlineCode':
          return (
            <AppText key={key} variant="mono" tone="secondary">
              {node.value ?? ''}
            </AppText>
          )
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
          // 链接只渲染文字：聊天正文里跳外链要走 shell 的 openExternal（不在本包 scope）。
          return (
            <AppText key={key} variant="body" tone="primary">
              {renderInline(children)}
            </AppText>
          )
        default:
          return children.length > 0 ? renderInline(children) : (node.value ?? '')
      }
    })

  const renderBlock = (node: RichNode, index: number): ReactNode => {
    const key = `b${index}`
    const children = childrenOf(node)
    switch (node.type) {
      case 'code': {
        const source = node.value ?? ''
        const state = toolbars[key] ?? DEFAULT_CODE_TOOLBAR_STATE
        const view = codeBlockView({ source, language: node.lang ?? null, toolbar: state })
        return (
          <CodeBlockCard
            key={key}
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
        )
      }
      case 'table': {
        const plan = tableCopyPlan(node)
        return (
          <View
            key={key}
            style={[
              styles.tableCard,
              { borderColor: tokens.color.border, borderRadius: tokens.radius.md, padding: tokens.space.sm },
            ]}
          >
            <View style={styles.tableHeader}>
              <CopyChip
                testID={CHAT_TOOL_IDS.tableCopyGfm}
                label={chatRichText('chat.table.copyGfm')}
                disabled={!plan.copyable}
                onPress={() => props.onCopy({ kind: 'table', text: plan.gfm })}
              />
            </View>
            {plan.preview.map((cells, rowIndex) => (
              <View key={`r${rowIndex}`} style={[styles.tableRow, { gap: tokens.space.sm }]}>
                {cells.map((cell, cellIndex) => (
                  <View key={`c${cellIndex}`} style={styles.tableCell}>
                    <AppText variant={rowIndex === 0 ? 'bodyStrong' : 'body'} tone="primary">
                      {cell === '' ? ' ' : cell}
                    </AppText>
                  </View>
                ))}
              </View>
            ))}
            {plan.emptyNotice === null ? null : (
              <AppText variant="caption" tone="muted">
                {plan.emptyNotice}
              </AppText>
            )}
          </View>
        )
      }
      case 'math':
      case 'mathBlock': {
        const presentation = mathPresentationOf({ node, source: props.text, raw: rawOf(node, props.text) })
        if (presentation.mode === 'plain-text') {
          // 未闭合的 `$$`：按原文当普通文本渲染，不崩、不给复制入口
          return (
            <View key={key} style={{ gap: tokens.space.xs }}>
              <AppText variant="mono" tone="primary" selectable>
                {presentation.text}
              </AppText>
              {presentation.notice === null ? null : (
                <AppText variant="caption" tone="warning">
                  {presentation.notice}
                </AppText>
              )}
            </View>
          )
        }
        return (
          <View key={key} style={[styles.mathBlock, { gap: tokens.space.xs }]}>
            <AppText variant="mono" tone="primary" selectable>
              {`$$${presentation.copyText}$$`}
            </AppText>
            <View style={styles.mathFooter}>
              <CopyChip
                testID={CHAT_TOOL_IDS.mathCopy}
                label={chatRichText('chat.math.copyBlock')}
                onPress={() => props.onCopy({ kind: 'math-block', text: presentation.copyText })}
              />
            </View>
          </View>
        )
      }
      case 'paragraph':
        return (
          <AppText key={key} variant="body" tone="primary">
            {renderInline(children)}
          </AppText>
        )
      case 'heading':
        return (
          <AppText key={key} variant="bodyStrong" tone="primary">
            {renderInline(children)}
          </AppText>
        )
      case 'list':
        return (
          <View key={key} style={{ gap: tokens.space.xxs }}>
            {children.map((item, itemIndex) => (
              <View key={`l${itemIndex}`} style={[styles.listItem, { gap: tokens.space.xs }]}>
                <AppText variant="body" tone="muted">
                  {'•'}
                </AppText>
                <View style={styles.listBody}>
                  <AppText variant="body" tone="primary">
                    {renderInline(childrenOf(item))}
                  </AppText>
                </View>
              </View>
            ))}
          </View>
        )
      case 'blockquote':
        return (
          <View
            key={key}
            style={[styles.quote, { borderLeftColor: tokens.color.border, paddingLeft: tokens.space.sm }]}
          >
            <AppText variant="body" tone="secondary">
              {renderInline(children)}
            </AppText>
          </View>
        )
      case 'thematicBreak':
        return <View key={key} style={[styles.rule, { backgroundColor: tokens.color.border }]} />
      default:
        return children.length > 0 ? (
          <AppText key={key} variant="body" tone="primary">
            {renderInline(children)}
          </AppText>
        ) : (
          <AppText key={key} variant="body" tone="primary" selectable>
            {node.value ?? ''}
          </AppText>
        )
    }
  }

  return <View style={{ gap: tokens.space.sm }}>{blocks.map(renderBlock)}</View>
}

const styles = StyleSheet.create({
  tableCard: { borderWidth: StyleSheet.hairlineWidth, flexDirection: 'column' },
  tableHeader: { flexDirection: 'row', justifyContent: 'flex-end' },
  tableRow: { flexDirection: 'row', alignItems: 'flex-start' },
  tableCell: { flex: 1 },
  mathBlock: { flexDirection: 'column', paddingVertical: 2 },
  mathFooter: { flexDirection: 'row', justifyContent: 'flex-end' },
  listItem: { flexDirection: 'row', alignItems: 'flex-start' },
  listBody: { flex: 1 },
  quote: { borderLeftWidth: 2, flexDirection: 'column' },
  rule: { height: StyleSheet.hairlineWidth },
})
