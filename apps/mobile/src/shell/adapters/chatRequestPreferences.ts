/**
 * 聊天「请求参数」的运行期持有者（深度思考 / 智能搜索 / 快速·专家 / 本会话自定义提示词）。
 *
 * 为什么需要它：这四个开关以前只活在 ui-native `useChatPreferences` 的 `useState` 里，
 * 点了只改胶囊的高亮，**从不进入请求体**（`createReply` 读的是 `plan.settings.read()`，
 * 装配层给的是写死的 `{thinking:false, search:false}`）。这里提供一份**同步可读**的持有者：
 *   · 界面（`app/index.tsx`）经 `useChatRequestPreferences` 订阅并写入；
 *   · 装配层（`productionAssembly` → `createMobileChatDeps`）在每一轮构造请求时同步读它。
 *
 * 只放内存：开关本来就是「本次进程里的偏好」（旧版 `chatMode` 落 localStorage，这里按任务约束
 * 不新增 localStorage）。自定义提示词是唯一落盘的一项，走 settings 特性自己的存储（见
 * `sessionPromptSpec`），持有者里只是当前会话那一份的内存副本。
 *
 * 默认值与旧版基准一致：深度思考开、智能搜索开、快速模式。
 */
import { jsonCodec, type SettingSpec } from '../../../../../src/features/settings/index.js'

export type ChatRequestMode = 'fast' | 'expert'

export type ChatRequestPreferencesState = {
  readonly mode: ChatRequestMode
  readonly thinking: boolean
  readonly search: boolean
  /** 当前会话的自定义提示词（已 trim；空串 = 没有） */
  readonly customPrompt: string
  /** 模型选择里的模型名（`models.selection`）；null = 还没读到 / 没选，用默认模型 */
  readonly model: string | null
}

export type ChatRequestPreferences = {
  get(): ChatRequestPreferencesState
  set(patch: Partial<ChatRequestPreferencesState>): void
  subscribe(listener: () => void): () => void
}

export const DEFAULT_CHAT_REQUEST_PREFERENCES: ChatRequestPreferencesState = Object.freeze({
  mode: 'fast',
  thinking: true,
  search: true,
  customPrompt: '',
  model: null,
})

export const createChatRequestPreferences = (
  initial: ChatRequestPreferencesState = DEFAULT_CHAT_REQUEST_PREFERENCES
): ChatRequestPreferences => {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set(patch) {
      const next = { ...state, ...patch }
      const changed = (Object.keys(next) as (keyof ChatRequestPreferencesState)[]).some(
        (key) => next[key] !== state[key]
      )
      if (!changed) {
        return
      }
      state = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** 全应用唯一一份（只有一个聊天工作台）；测试可以用 `createChatRequestPreferences()` 自建。 */
export const chatRequestPreferences: ChatRequestPreferences = createChatRequestPreferences()

/**
 * 「是否思考」的单一判定：旧版 `settings.thinking` 恒等于 `chatMode === 'expert'`
 * （`src/services/settings.ts:55`）；新界面的深度思考胶囊有独立状态，所以取并集：
 * 胶囊开着，或者选了专家模式，都算开思考。
 */
export const effectiveThinking = (state: ChatRequestPreferencesState): boolean =>
  state.thinking || state.mode === 'expert'

/** 自定义提示词的最大长度（码点），照旧版 `promptLimit.ts` 的 1000 字。 */
export const SESSION_PROMPT_MAX_CHARS = 1000

/**
 * 「仅对当前聊天生效」的提示词：每个会话一把键，值是 JSON 字符串。
 * 走 `features.settings`（SQLite `settings` 表），不碰 localStorage，也不改 `Session` 契约。
 */
export const sessionPromptSpec = (sessionId: string): SettingSpec<string> => ({
  key: `chat.sessionPrompt.${sessionId}`,
  defaultValue: '',
  codec: jsonCodec<string>(),
  owner: 'settings',
})
