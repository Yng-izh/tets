/**
 * 「发送验证码」倒计时状态机（W14-02 子项 A2）。
 *
 * 后端对发码限流 **5 次 / 分钟**，所以本地按 60 秒倒计时拦一次：这不是为了省服务端资源，
 * 而是为了让用户在本地就被拦住一次，而不是发到第 6 次才收到 429、然后在「验证码错误」和
 * 「操作太频繁」之间反复猜。
 *
 * 为什么是纯函数 + 由事件携带 `nowMs`：倒计时是**界面里最容易偷偷读时钟**的地方。
 * 只要这里不出现 `Date` / `setTimeout`，测试就能用普通对象把「第 59 秒 → 第 60 秒 → 到 0 启用」
 * 逐帧断言，不需要 fake 定时器，也不会在 CI 里因为真实时间抖动而假红。
 * 真实每秒一次的重绘由屏幕层的 `setInterval` 驱动（见 `RegisterScreen.tsx`），
 * 它只负责 `tick(nowMs)`，不参与任何判断。
 */

/** 与后端 5/min 对齐：本地倒计时取 60 秒 */
export const VERIFY_CODE_COOLDOWN_MS = 60_000
export const VERIFY_CODE_COOLDOWN_SECONDS = VERIFY_CODE_COOLDOWN_MS / 1000

export interface CooldownState {
  /** 本次倒计时起点（毫秒）；`null` = 还没发过码，可以立即发 */
  readonly startedAtMs: number | null
  /** 当前时刻（由事件带进来，本模块从不自己读时钟） */
  readonly nowMs: number
}

export const idleCooldown = (nowMs: number): CooldownState => ({ startedAtMs: null, nowMs })

/** 剩余秒数：向上取整，且夹到 [0, 60]。0 表示「可以再发」 */
export const cooldownRemainingSeconds = (state: CooldownState): number => {
  if (state.startedAtMs === null) {
    return 0
  }
  const remainingMs = state.startedAtMs + VERIFY_CODE_COOLDOWN_MS - state.nowMs
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return 0
  }
  return Math.min(VERIFY_CODE_COOLDOWN_SECONDS, Math.ceil(remainingMs / 1000))
}

/** 倒计时是否还在走（等价于「发送按钮此刻必须禁用」） */
export const isCooldownActive = (state: CooldownState): boolean => cooldownRemainingSeconds(state) > 0

/** 发码请求**成功**之后才起跳（失败不起跳：服务端限流已经拦住了，本地再锁 60 秒只会更难受） */
export const startCooldown = (nowMs: number): CooldownState => ({ startedAtMs: nowMs, nowMs })

/** 时间推进（屏幕层的每秒 tick） */
export const tickCooldown = (state: CooldownState, nowMs: number): CooldownState => ({ ...state, nowMs })

/** 发码后的可点击文案键：倒计时中给「N 秒后可重发」，否则给「发送验证码」 */
export const sendCodeLabelKey = (state: CooldownState): string =>
  isCooldownActive(state) ? 'auth.register.resendIn' : 'auth.register.sendCode'
