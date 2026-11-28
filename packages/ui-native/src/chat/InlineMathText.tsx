/**
 * 行内公式（W14-04 子项 B 的第 2 条：**不打断行高**，用长按 / 轻点唤出复制）。
 *
 * 为什么不是「小按钮」：行内公式夹在正文中间，插一个按钮会把那一行撑高、把句子切断。
 * 正确做法是把公式本身做成可长按的**行内文本**：
 *   · 外层用 RN 的 `<Text>`（无样式，只负责把子节点保持在同一条行内流里）；
 *   · 内层用 `AppText`（字号 / 行高 / 色调全来自 token，不在这里写裸样式）；
 *   · `onLongPress` 与 `onPress` 都绑到「复制原始 TeX」——轻点误触的代价很小（只是复制），
 *     而要求用户精确长按才是真正的门槛。
 *
 * 复制的内容是**原始 TeX**（`$…$` 里那一段），不是渲染后的字符：渲染结果里已经没有 `\frac`，
 * 反推不回去。
 */
import type { ReactNode } from 'react'
import { Text as RNText } from 'react-native'

import { AppText } from '../components/Text.js'
import { CHAT_TOOL_IDS } from './chatToolIds.js'

export interface InlineMathTextProps {
  /** 原始 TeX（逐字，不含定界符） */
  readonly tex: string
  /** 点击 / 长按 → 复制 */
  readonly onCopy: () => void
  readonly accessibilityLabel?: string | null
  readonly testID?: string
}

export function InlineMathText(props: InlineMathTextProps): ReactNode {
  return (
    <RNText
      testID={props.testID ?? CHAT_TOOL_IDS.mathInline}
      onPress={props.onCopy}
      onLongPress={props.onCopy}
      suppressHighlighting
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.tex}
    >
      <AppText variant="mono" tone="secondary">
        {`$${props.tex}$`}
      </AppText>
    </RNText>
  )
}
