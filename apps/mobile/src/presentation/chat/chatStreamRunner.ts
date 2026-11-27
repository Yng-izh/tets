/**
 * 把「每 STREAM_FLUSH_MIN_MS 一次 tick」这件事做成**可注入**的 runner。
 *
 * 为什么不在 ViewModel 里 setTimeout：纯函数一旦持有定时器就不可测、不可重入，页面切走忘清理
 * 就是后台一直 setState（Web 旧实现里这正是"切会话后还在刷"的一类来源）。
 * 于是分工是：
 *   · ViewModel 决定"现在能不能提交"（shouldFlushStream，纯函数）；
 *   · 本 runner 只负责按节奏发 tick 事件，并且能一句话停掉（返回 cancel）。
 * 定时器通过 `scheduler` 端口注入 —— 生产用 RN 的 setInterval，测试用假时钟，
 * 所以"节奏是否落在 30–60ms"这件事是被真断言过的，不是注释里的承诺。
 */
import { STREAM_FLUSH_MAX_MS, STREAM_FLUSH_MIN_MS, type ChatEvent } from './chatViewModel.js'

/** tick 间隔取合并窗口下界：首次提交最早 30ms 后到，最晚不超过 MAX（见下界/上界断言） */
export const STREAM_TICK_INTERVAL_MS = STREAM_FLUSH_MIN_MS

if (STREAM_TICK_INTERVAL_MS < STREAM_FLUSH_MIN_MS || STREAM_TICK_INTERVAL_MS > STREAM_FLUSH_MAX_MS) {
  // 模块级失败关闭：常量被人改错时立刻炸，而不是"跑起来后 UI 卡顿"这种只能靠眼睛发现的问题
  throw new Error(
    `流式 tick 间隔 ${STREAM_TICK_INTERVAL_MS}ms 必须落在 [${STREAM_FLUSH_MIN_MS}, ${STREAM_FLUSH_MAX_MS}]`,
  )
}

/** 注入的定时端口（生产：RN setInterval；测试：假时钟） */
export interface StreamScheduler {
  /** 返回取消函数；必须保证取消后不再回调 */
  every(intervalMs: number, tick: () => void): () => void
  now(): number
}

export interface StreamRunner {
  /** 开始发 tick（幂等：重复 start 不会叠加定时器） */
  start(): void
  /** 停止并发一次收尾 tick（让残留增量立刻提交，避免"停了但少最后一段"） */
  stop(): void
  readonly running: boolean
}

export interface StreamRunnerOptions {
  readonly scheduler: StreamScheduler
  readonly dispatch: (event: ChatEvent) => void
}

export const createStreamRunner = (options: StreamRunnerOptions): StreamRunner => {
  let cancel: (() => void) | null = null
  const fire = (): void => {
    options.dispatch({ type: 'tick', nowMs: options.scheduler.now() })
  }
  return {
    get running(): boolean {
      return cancel !== null
    },
    start(): void {
      if (cancel !== null) {
        return
      }
      cancel = options.scheduler.every(STREAM_TICK_INTERVAL_MS, fire)
    },
    stop(): void {
      if (cancel === null) {
        return
      }
      const dispose = cancel
      cancel = null
      dispose()
      // 收尾：终态事件通常也会提交，这里是兜底（例如用户切页时只有 stop）
      fire()
    },
  }
}
