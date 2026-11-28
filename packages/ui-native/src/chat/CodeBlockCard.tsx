/**
 * 代码块卡片 + 工具条（W14-04 子项 A）。
 *
 * 工具条四件：语言标签、**行号开关（默认关）**、**换行开关（默认开）**、复制、下载。
 *
 * 三条渲染口径（每条都有对应的纯层断言，见 `apps/mobile/.../chatRichViewModel.ts` 与
 * `tests/unit/w14-04-chat-vm.test.mjs`）：
 *   1. **续行不编号**：`lines[i].no === null` 表示这一行是软换行的续行 —— 渲染时
 *      行号列留空（`codeGutterId` 那个格子空着）而**不是**跳过，「空着」才能让代码列对齐；
 *   2. **复制给源码原文**：本组件不拼行号，`onCopy` 由调用方按 ViewModel 的 `copyText` 触发；
 *   3. **换行关掉时单行省略**：`numberOfLines={1}`，行号列仍然在，行长由容器裁掉。
 *
 * 本组件不持有开关状态（受控）：状态在 ViewModel，组件只画 —— 否则「界面上是开、实际按关渲染」
 * 这类错位只能靠肉眼发现。
 */
import { memo, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { AppText } from '../components/Text.js'
import { useTokens } from '../theme/useTokens.js'
import { CHAT_TOOL_IDS, codeGutterId, codeLineId } from './chatToolIds.js'
import { CopyChip } from './CopyChip.js'

/** 一行待渲染的代码；`no === null` = 软换行的续行（不显示数字，占住行号列）。 */
export interface CodeBlockLine {
  readonly no: number | null
  readonly text: string
}

export interface CodeBlockLabels {
  readonly lineNumbers: string
  readonly wrap: string
  readonly copy: string
  readonly download: string
}

export interface CodeBlockCardProps {
  /** 语言标签，例如 `ts` / `纯文本`（来自 ViewModel，组件不做语言归一） */
  readonly languageLabel: string
  readonly lines: readonly CodeBlockLine[]
  /** 行号列宽度（字符数）；`0` = 不开行号，不渲染行号列 */
  readonly gutterWidth: number
  readonly showLineNumbers: boolean
  readonly wrap: boolean
  readonly labels: CodeBlockLabels
  readonly onToggleLineNumbers: () => void
  readonly onToggleWrap: () => void
  readonly onCopy: () => void
  readonly onDownload: () => void
  readonly testID?: string
}

/**
 * 等宽字体的近似字符宽：RN 拿不到字体的实际度量（要等布局回调，逐行算会掉帧），
 * 用字号的一个比例估。偏大只是多留一点空隙，偏小会让三位数行号挤到代码上 —— 所以取 0.65 而不是 0.5。
 */
const MONO_CHAR_RATIO = 0.65

export const CodeBlockCard = memo(function CodeBlockCard(props: CodeBlockCardProps): ReactNode {
  const tokens = useTokens()
  const gutterWidth =
    props.gutterWidth > 0 ? Math.ceil(props.gutterWidth * tokens.type.mono.fontSize * MONO_CHAR_RATIO) : 0
  return (
    <View
      testID={props.testID ?? CHAT_TOOL_IDS.codeToolbar}
      style={[
        styles.card,
        {
          backgroundColor: tokens.color.bgElevated,
          borderColor: tokens.color.border,
          borderRadius: tokens.radius.md,
        },
      ]}
    >
      <View style={[styles.header, { paddingHorizontal: tokens.space.sm, gap: tokens.space.sm }]}>
        <AppText variant="caption" tone="muted">
          {props.languageLabel}
        </AppText>
        <View style={[styles.tools, { gap: tokens.space.sm }]}>
          <CopyChip
            testID={CHAT_TOOL_IDS.codeLineNumbers}
            label={props.labels.lineNumbers}
            selected={props.showLineNumbers}
            onPress={props.onToggleLineNumbers}
          />
          <CopyChip
            testID={CHAT_TOOL_IDS.codeWrap}
            label={props.labels.wrap}
            selected={props.wrap}
            onPress={props.onToggleWrap}
          />
          <CopyChip testID={CHAT_TOOL_IDS.codeCopy} label={props.labels.copy} onPress={props.onCopy} />
          <CopyChip testID={CHAT_TOOL_IDS.codeDownload} label={props.labels.download} onPress={props.onDownload} />
        </View>
      </View>
      <View style={[styles.body, { paddingHorizontal: tokens.space.sm, paddingBottom: tokens.space.sm }]}>
        {props.lines.map((line, index) => (
          <View
            // 行没有稳定 id（同一份代码重排后行序会变），用下标是这里唯一正确的 key
            key={index}
            style={[styles.line, { gap: tokens.space.sm }]}
          >
            {gutterWidth > 0 ? (
              <View testID={codeGutterId(index)} style={[styles.gutter, { width: gutterWidth }]}>
                <AppText variant="mono" tone="muted">
                  {/* 续行（`no === null`）留空 —— 不重复上一行的号，也不另起一号 */}
                  {line.no === null ? '' : String(line.no)}
                </AppText>
              </View>
            ) : null}
            <View style={styles.code}>
              <AppText
                testID={codeLineId(index)}
                variant="mono"
                selectable
                numberOfLines={props.wrap ? undefined : 1}
              >
                {line.text === '' ? ' ' : line.text}
              </AppText>
            </View>
          </View>
        ))}
      </View>
    </View>
  )
})

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', marginVertical: 6 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 4 },
  tools: { flexDirection: 'row', alignItems: 'center' },
  body: { flexDirection: 'column' },
  line: { flexDirection: 'row', alignItems: 'flex-start' },
  gutter: { alignItems: 'flex-end' },
  code: { flex: 1 },
})
