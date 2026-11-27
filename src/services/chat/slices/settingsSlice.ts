/**
 * 设置/协议域切片（W8-05）：把「当前设置、当前模型、当前协议能力」的读取收敛到一处。
 *
 * 为什么需要单独一片：拆分前这些读取散在 `streamReply`、`sendMessage`、`scheduleAutoTitle`
 * 各处（`useSettings.getState()` 出现多次、`getCurrentSpec()` / `requestGates()` 各有若干），
 * 请求编排器因此顺带依赖了设置 store 与协议表。收敛到这里之后，编排器只问
 * 「本轮开关是什么 / 这个协议要不要本地补标题 / 要不要发 latest_reminder」，
 * 读的时机仍与原实现一致：计划函数与请求组装各自在**需要的那一刻**才读
 * （改变读取顺序会改变假时钟与设置替身下的行为）。
 */
import { createId } from '../../../utils/id.js'
import { getCurrentSpec, getModel } from '../../api/apiConfig.js'
import { requestGates } from '../../api/providers.js'
import { createLatestReminder } from '../latestReminder.js'
import type { ContinuePorts, PlanPorts } from '../pure/chatPlans.js'
import { canContinueReply } from '../reply.js'
import { useSettings } from '../../settings.js'

/** 用例计划函数的注入口：时间、id、设置、默认模型都在 plan 内需要时才读 */
const planPorts: PlanPorts = {
  clock: { now: () => Date.now() },
  ids: { next: () => createId() },
  settings: { read: () => useSettings.getState() },
  model: { current: () => getModel() },
}

export const settingsSlice = {
  planPorts,

  /** 续写端口：在计划端口之外多一个「这条回复还能不能继续」的判定 */
  continuePorts: { ...planPorts, canContinue: canContinueReply } as ContinuePorts,

  /** 当前设置整体（发送日志里的模式、latestReminder 的生成都要用） */
  read: () => useSettings.getState(),

  /** 当前默认模型（回复快照与请求体都用它） */
  model: () => getModel(),

  /** 当前协议规格与字段门禁：`caps` 决定开不开思考，`gates` 决定字段发不发 */
  spec: () => getCurrentSpec(),

  /** 本轮是否由本地生成会话标题（DeepSeek 官方模式由服务端在 message_delta 里给 title） */
  usesLocalTitle: () => requestGates(getCurrentSpec()).title,

  /** 协议是否支持 latest_reminder（不支持就不拼进系统提示） */
  supportsLatestReminder: () => requestGates(getCurrentSpec()).latest_reminder,

  /** 本轮注入的「最新提醒」文本；续写时由调用方改用原回答快照里的那份 */
  latestReminder: () => createLatestReminder(useSettings.getState()),
}

export type SettingsSlice = typeof settingsSlice
