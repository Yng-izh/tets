/**
 * 中文输入法**组合态**的守门器（W11-06）——纯逻辑，零平台依赖。
 *
 * 为什么单独一层，而不是在输入框里写 `if (composing) return`：
 *   · 组合态的信号来自平台（`onCompositionStart/End` 在 RN Web / 桥接层有，原生要靠适配器推断），
 *     而「组合期间回车不属于发送意图」这条**判定**与平台无关 —— 判定必须是可测的纯函数，
 *     否则「半截拼音被发出去」这种 bug 只能靠手动试各种输入法才发现；
 *   · 回车有两条来源（软键盘的回车键 = `onSubmitEditing`、硬键盘 = `onKeyPress` 的 `Enter`），
 *     两条都汇到同一个判定上，才不会出现「外接键盘能绕过守门」。
 *
 * 口径（与 11-platform-chat §6.1 一致）：
 *   · `compositionStart` → 进入组合态；
 *   · 组合态下的回车 **一律不发送**（那是输入法的选词/上屏键），并记一次 `suppressed`；
 *   · `compositionEnd` → 退出组合态；**之后的回车必须发送**（不能为了安全把发送永久关掉，
 *     那会让中文用户在每次上屏后都得点一次按钮，属于把守门做成功能障碍）。
 *
 * 纯性：本文件不 import 任何东西（没有 react / react-native / 时钟 / 定时器），
 * 因此 node:test 可以直接加载并逐条断言（tests/unit/w11-06-mobile-chat-screen.test.mjs）。
 */

export type ImeState = {
  /** true = 拼音/注音还在输入法里，正文尚未上屏 */
  readonly composing: boolean
  /** 被拦下的回车次数：只做诊断，不参与任何判定 */
  readonly suppressed: number
}

export const IDLE_IME: ImeState = Object.freeze({ composing: false, suppressed: 0 })

export type ImeEvent =
  | { readonly type: 'compositionStart' }
  | { readonly type: 'compositionEnd' }
  /** 回车 / 发送键：**意图**，能否发送由组合态决定 */
  | { readonly type: 'enter' }

export type ImeStep = {
  readonly state: ImeState
  /** true = 这次回车构成发送意图；false = 拦下（组合态）或与发送无关的事件 */
  readonly send: boolean
}

export const stepIme = (state: ImeState, event: ImeEvent): ImeStep => {
  switch (event.type) {
    case 'compositionStart':
      return { state: { ...state, composing: true }, send: false }
    case 'compositionEnd':
      return { state: { ...state, composing: false }, send: false }
    case 'enter':
      return state.composing
        ? { state: { ...state, suppressed: state.suppressed + 1 }, send: false }
        : { state, send: true }
    default:
      // 失败关闭：不认识的事件一律不构成发送意图（宁可少发一条，也不发半截拼音）
      return { state, send: false }
  }
}

/**
 * 构成「发送意图」的键。只认回车系：`Enter` 是软/硬键盘的发送键，`NumpadEnter` 是小键盘回车
 * （真机上外接键盘会用到）。其它键（含 Android 某些输入法在组合期上报的 `Unidentified` /
 * `Process`）都不是发送意图 —— 这一点很重要：把未知键当发送键就是「一按空格就发出去」。
 */
export const IME_SUBMIT_KEYS: readonly string[] = Object.freeze(['Enter', 'NumpadEnter'])

export const isSubmitKey = (key: string): boolean => IME_SUBMIT_KEYS.includes(key)
