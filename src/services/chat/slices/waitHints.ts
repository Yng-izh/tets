/**
 * 首字等待提示的装配（W8-05）。
 *
 * 为什么单独一份：等待提示只有两个读写口——「本轮开始时挂表 / 切阶段 / 收尾撤表」（编排器调用）
 * 和「按阶段算出的提示写进 state.waitHints」（store 状态）。时间与定时器的注入点只有这一个，
 * 5s/30s/60s 分档规则在 `pure/streamNotice.ts`，挂表与清表在 `waitHintController.ts`。
 * 拆出来后 `store.ts` 只保留装配（端口对象），编排器只按阶段名调用，谁都不再关心分档细节。
 */
import { applyWaitHint } from '../pure/hintSignature.js'
import { createWaitHintController } from '../waitHintController.js'
import type { WaitStage } from '../waitStage.js'
import type { RoundRequest, StoreSet } from './types.js'

/** 重试提示需要的进度（第几次 / 上限几次），与拆前一致 */
export type WaitRetry = { attempt: number; limit: number }

export const createWaitHints = (set: StoreSet) => {
  /**
   * 换掉/清掉某个会话的等待提示：同签名不换引用、清掉时不留空壳（规则见 pure/hintSignature）。
   * 这是等待提示控制器的 publish 端口。
   */
  const setWaitHint = (sessionId: string, hint?: Parameters<typeof applyWaitHint>[2]) => {
    set((state) => {
      const waitHints = applyWaitHint(state.waitHints, sessionId, hint)
      return waitHints === state.waitHints ? {} : { waitHints }
    })
  }

  /**
   * 本轮的等待阶段（按会话）由控制器持有：`startedAt` 只存一份，
   * 附件补齐 → 建连 → 等首字 → 思考，阶段变了只重算提示，**累计秒数不归零**（重试也不归零）。
   * 时间与定时器经端口注入；`Date.now` / `setTimeout` 必须调用时才取，假时钟才生效。
   */
  const controller = createWaitHintController<ReturnType<typeof setTimeout>>({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle),
    publish: setWaitHint,
  })

  return {
    /** 从点发送那一刻开始等待（三档定时器按「离 startedAt 还剩多久」挂，见控制器） */
    armWaitHints: (sessionId: string, startedAt: number) => {
      controller.arm(sessionId, startedAt)
    },
    /** 切换阶段（不重置 startedAt）；未 armed 时是 no-op，不会凭空造出提示 */
    setWaitStage: (sessionId: string, stage: WaitStage | null, retry?: WaitRetry) => {
      controller.setStage(sessionId, stage, retry)
    },
    /** 收到首字或本轮结束：撤下提示并停掉没到点的定时器 */
    clearWaitHints: (sessionId: string) => {
      controller.clear(sessionId)
    },
  }
}

/**
 * 本轮真正会做附件补齐的文件：只有本条提问的附件（#379 起历史附件不再重传），
 * 其中还有没上到服务端的要单独显示「正在上传附件」阶段。
 */
export const roundFiles = (request: RoundRequest) => request.question.files
