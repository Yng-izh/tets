import { composeWaitNotice, waitDeadlines, type WaitHint, type WaitStage } from './waitStage.js'

/**
 * 首字等待提示控制器（P2-7b）：时间、定时器、发布都经注入的 ports，不直接碰 Date / setTimeout / store。
 * 状态按会话各存一份：`startedAt`（点发送那一刻，跨阶段与重试都不归零）、当前阶段、重试信息、没到点的定时器。
 */
export type WaitHintPorts<Handle> = {
  now: () => number
  setTimer: (fn: () => void, ms: number) => Handle
  clearTimer: (handle: Handle) => void
  /** 写入/撤下某个会话的提示；hint 为 undefined 表示撤下（调用方负责去重与删键） */
  publish: (sessionId: string, hint: WaitHint | undefined) => void
}

type WaitState = {
  startedAt: number
  stage: WaitStage | null
  retry?: { attempt: number; limit: number }
}

export const createWaitHintController = <Handle>(ports: WaitHintPorts<Handle>) => {
  const states = new Map<string, WaitState>()
  const timers = new Map<string, Handle[]>()

  /** 按当前阶段与已等待时长重算提示；不足 5s（且不在重试）时什么都不显示 */
  const sync = (sessionId: string) => {
    const current = states.get(sessionId)
    if (!current) {
      return
    }
    const hint = composeWaitNotice({
      stage: current.stage,
      startedAt: current.startedAt,
      now: ports.now(),
      retry: current.retry,
    })
    ports.publish(sessionId, hint ?? undefined)
  }

  /** 收到首字或本轮结束：撤下提示并停掉没到点的定时器 */
  const clear = (sessionId: string) => {
    for (const timer of timers.get(sessionId) ?? []) {
      ports.clearTimer(timer)
    }
    timers.delete(sessionId)
    states.delete(sessionId)
    ports.publish(sessionId, undefined)
  }

  /**
   * 从点发送那一刻开始等待：三档定时器按「离 startedAt 还剩多久」挂，
   * 所以阶段切换（含附件补齐耗时）不会把 5s/30s/60s 重新计一遍（#328 G1/G6）。
   */
  const arm = (sessionId: string, startedAt: number) => {
    clear(sessionId)
    states.set(sessionId, { startedAt, stage: null })
    timers.set(
      sessionId,
      waitDeadlines(startedAt).map((deadline) =>
        ports.setTimer(() => sync(sessionId), Math.max(0, deadline - ports.now()))
      )
    )
  }

  /** 切换阶段（不重置 startedAt）；未 armed 时是 no-op，不会凭空造出提示 */
  const setStage = (
    sessionId: string,
    stage: WaitStage | null,
    retry?: { attempt: number; limit: number }
  ) => {
    const current = states.get(sessionId)
    if (!current) {
      return
    }
    current.stage = stage
    current.retry = retry
    sync(sessionId)
  }

  return { arm, setStage, clear }
}
