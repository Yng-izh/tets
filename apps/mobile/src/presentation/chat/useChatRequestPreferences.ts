/**
 * 把「请求参数持有者」（`chatRequestPreferences`）接成 `ChatWorkbench` 要的 `ChatPreferences`。
 *
 * 为什么：ui-native 的 `useChatPreferences()` 是纯 `useState`，开关点了只改胶囊高亮，
 * 请求体读不到。这里改成订阅外部持有者（`useSyncExternalStore`）：界面和请求装配读的是**同一份**。
 * 一行轻提示（notice）只是界面状态，留在本 hook 的 `useState` 里（本文件不是 ChatWorkbench）。
 */
import type { ChatMode, ChatPreferences } from '@jingluo/ui-native'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'

import {
  chatRequestPreferences,
  type ChatRequestPreferences,
} from '../../shell/adapters/chatRequestPreferences.js'

export const useChatRequestPreferences = (
  holder: ChatRequestPreferences = chatRequestPreferences
): ChatPreferences => {
  const state = useSyncExternalStore(holder.subscribe, holder.get, holder.get)
  const [notice, setNotice] = useState<string | null>(null)
  const setMode = useCallback((mode: ChatMode) => holder.set({ mode }), [holder])
  const setSearchOn = useCallback((search: boolean) => holder.set({ search }), [holder])
  const setThinkingOn = useCallback((thinking: boolean) => holder.set({ thinking }), [holder])
  const showNotice = useCallback((text: string | null) => setNotice(text), [])
  return useMemo(
    () => ({
      mode: state.mode,
      setMode,
      searchOn: state.search,
      setSearchOn,
      thinkingOn: state.thinking,
      setThinkingOn,
      notice,
      showNotice,
    }),
    [state.mode, state.search, state.thinking, notice, setMode, setSearchOn, setThinkingOn, showNotice]
  )
}
