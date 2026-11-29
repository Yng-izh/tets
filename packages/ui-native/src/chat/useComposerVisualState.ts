/**
 * 输入区（`ChatComposer`）的**纯视觉**局部状态。
 *
 * 架构规则（`tests/unit/w11-06`「渲染层没有自己的状态」）：`apps/mobile/src/presentation/chat/ChatComposer.tsx`
 * 只许渲染，不许自己 `useState`。这两个值不是消息状态机的一部分，也不该进 `WorkbenchView`，
 * 所以放进 ui-native 的小 hook（同 `useChatPreferences` 的做法），组件只调用它：
 *   · `focused`     —— 输入框是否聚焦（旧版 `.wrapper:focus-within` 底色过渡，`ChatInput.module.css:20-22`）；
 *   · `labelHidden` —— 两颗胶囊溢出时是否只留图标（旧版 `.collapsedToggles`，`ChatInput.module.css:299-301`）。
 */
import { useCallback, useState } from 'react'

export interface ComposerVisualState {
  readonly focused: boolean
  readonly setFocused: (focused: boolean) => void
  readonly labelHidden: boolean
  readonly setLabelHidden: (hidden: boolean) => void
}

export const useComposerVisualState = (): ComposerVisualState => {
  const [focused, setFocusedState] = useState(false)
  const [labelHidden, setLabelHiddenState] = useState(false)
  const setFocused = useCallback((next: boolean) => {
    setFocusedState(next)
  }, [])
  const setLabelHidden = useCallback((next: boolean) => {
    setLabelHiddenState(next)
  }, [])
  return { focused, setFocused, labelHidden, setLabelHidden }
}
