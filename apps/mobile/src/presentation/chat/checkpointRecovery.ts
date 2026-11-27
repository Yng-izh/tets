/**
 * 「上次的回复有没有落盘」在界面上的唯一表达（W11-06）。
 *
 * 背景（09 §5.4 / A19）：流式回复在落盘前会写一条**检查点**。进程被杀之后，正文只存在于检查点里，
 * 下次启动由 `recoverInterruptedCheckpoints()` 把它恢复成 `stopped`（中断态），字数**只认盘上那条**。
 *
 * 为什么这一层必须是独立模块，而不是页面里 `await` 一下就算：
 *   1. **不许假称已保存**（WP-BRIEF 第 4 条失败关闭）。端口没接、端口抛错、读到的不是数组 ——
 *      三种情况都必须落成各自可判别的状态，**没有一种可以退化成「已保存」**；
 *   2. 界面文案由这里生成（presentation 拥有文案），用例直接断言「装配未完成时出现的是那句话，
 *      而不是『已保存』」—— 文案若散在页面里，这条断言就只能靠拼接字符串来猜。
 *
 * 端口形状刻意做成**结构类型**（不 import `src/services/chat/store.ts`）：
 * 那个文件 import 了 zustand 与 `chat/db.ts`（idb），presentation 一旦 import 它，
 * 「逻辑层可在 node 里跑」这件事立刻不成立。真实实现由装配层注入（见 chatScreenWiring.ts）。
 */

/** 一条「上次没提交完」的回复。字段名与 `store.ts` 的 `RecoveredCheckpoint` 逐字一致（结构类型可直接注入）。 */
export type InterruptedCheckpointView = {
  readonly messageId: string
  readonly sessionId: string
  /** 恒为 `stopped`：恢复出来的正文没有终态（A19 的违约形态就是把它写成 done） */
  readonly replyStatus: string
  /** 盘上那条检查点的字数：不补估、不按内存算 */
  readonly savedChars: number
  readonly savedAt: number
}

/** 检查点恢复端口。缺省（未注入）= 本机装配未完成，界面必须如实说明。 */
export type CheckpointRecoveryPort = {
  recoverInterruptedCheckpoints(): Promise<readonly InterruptedCheckpointView[]>
}

export type RecoveryState =
  /** 还没查（首帧） */
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  /** 端口没接：不知道有没有未提交的回复 —— 因此什么都不能声称 */
  | { readonly kind: 'unwired'; readonly reason: string }
  /** 查过、盘上没有未提交的检查点 */
  | { readonly kind: 'clear'; readonly checkedAtMs: number }
  /** 查到了：这些回复已按中断态恢复，`unsavedChars` 是磁盘上确有的字数合计 */
  | {
      readonly kind: 'interrupted'
      readonly checkedAtMs: number
      readonly unsavedChars: number
      readonly items: readonly InterruptedCheckpointView[]
    }
  /** 读不出来（端口抛错 / 返回形状不对）：同样不许当成「没有未保存内容」 */
  | { readonly kind: 'failed'; readonly detail: string }

export const IDLE_RECOVERY: RecoveryState = Object.freeze({ kind: 'idle' })

/** 未保存字数合计：只加正数（负数字段属损坏数据，不计入，也不当成 0 字「已保存」）。 */
export const unsavedCharsOf = (items: readonly InterruptedCheckpointView[]): number =>
  items.reduce((sum, item) => sum + (Number.isFinite(item.savedChars) && item.savedChars > 0 ? item.savedChars : 0), 0)

const isCheckpointList = (value: unknown): value is readonly InterruptedCheckpointView[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      typeof (item as { messageId?: unknown }).messageId === 'string' &&
      typeof (item as { savedChars?: unknown }).savedChars === 'number'
  )

/**
 * 读一次中断态。**永不抛**：页面在首帧就要能显示结论，而「端口炸了」本身也是一条结论。
 *
 * 三档失败关闭：
 *   · `port === undefined` → `unwired`（装配未完成）；
 *   · 抛错 → `failed`（带原因）；
 *   · 返回形状不对 → `failed`（不把垃圾当空数组：空数组的语义是「确实没有」）。
 */
export const readInterruptedCheckpoints = async (
  port: CheckpointRecoveryPort | undefined,
  nowMs: number
): Promise<RecoveryState> => {
  if (port === undefined) {
    return {
      kind: 'unwired',
      reason: '中断检查点端口（recoverInterruptedCheckpoints）没有注入：无法确认上次流式中断的正文是否落盘',
    }
  }
  let read: unknown
  try {
    read = await port.recoverInterruptedCheckpoints()
  } catch (error) {
    return { kind: 'failed', detail: error instanceof Error ? error.message : String(error) }
  }
  if (!isCheckpointList(read)) {
    return { kind: 'failed', detail: 'recoverInterruptedCheckpoints 返回的不是检查点数组（端口违约，不当成没有未保存内容）' }
  }
  if (read.length === 0) {
    return { kind: 'clear', checkedAtMs: nowMs }
  }
  return { kind: 'interrupted', checkedAtMs: nowMs, unsavedChars: unsavedCharsOf(read), items: read }
}

/** 某条消息在检查点里保存了多少字（不是它的消息正文长度）；没查到返回 null。 */
export const interruptedCharsOf = (state: RecoveryState, messageId: string): number | null => {
  if (state.kind !== 'interrupted') {
    return null
  }
  const found = state.items.find((item) => item.messageId === messageId)
  return found === undefined ? null : found.savedChars
}

export type RecoveryTone = 'danger' | 'warning' | 'info' | 'success'

export type RecoveryBanner = {
  readonly tone: RecoveryTone
  readonly title: string
  readonly detail: string
  /** 屏幕上是否出现了「已保存」这类断言（只可能是 false；用例断言它，防止有人改文案把假话加回来） */
  readonly claimsSaved: boolean
}

/**
 * 界面文案的唯一来源。用例逐条断言：
 *   · `unwired` → 标题必须是「本机装配未完成」，且全句不含「已保存」；
 *   · `interrupted` → 必须出现未保存字数；
 *   · `failed` → 必须说明读不出来，不许说「没有未保存内容」。
 */
export const recoveryBanner = (state: RecoveryState): RecoveryBanner => {
  switch (state.kind) {
    case 'interrupted':
      return {
        tone: 'warning',
        title: `上次流式中断：未保存 ${state.unsavedChars} 字只存在于检查点`,
        detail: `${state.items.length} 条回复已按中断态（stopped）恢复；字数只认盘上那条检查点，不补估、不当成完整回答。`,
        claimsSaved: false,
      }
    case 'clear':
      return {
        tone: 'info',
        title: '没有未提交的中断检查点',
        detail: '上次退出时没有正在落盘的回复；这只说明「没有残留」，不构成对历史内容的校验。',
        claimsSaved: false,
      }
    case 'unwired':
      return {
        tone: 'danger',
        title: '本机装配未完成',
        detail: `${state.reason}。因此本次会话不显示任何保存结论。`,
        claimsSaved: false,
      }
    case 'failed':
      return {
        tone: 'danger',
        title: '读不出中断检查点',
        detail: `原因：${state.detail}。读不出来 ≠ 没有未提交内容，因此本次会话不显示任何保存结论。`,
        claimsSaved: false,
      }
    case 'loading':
      return { tone: 'info', title: '正在检查上次中断的回复…', detail: '读取检查点，不改动任何数据。', claimsSaved: false }
    case 'idle':
    default:
      return { tone: 'info', title: '尚未检查中断检查点', detail: '启动检查还没跑，这条不是「没有未保存内容」的结论。', claimsSaved: false }
  }
}
