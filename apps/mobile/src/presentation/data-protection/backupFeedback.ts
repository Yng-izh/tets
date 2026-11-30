/**
 * 「立即备份」的**可见结论**：点一次，无论成功、被拒绝还是抛异常，都返回一条能直接显示的人话。
 *
 * 为什么单独一个纯函数：真机现场（emulator-5570 / API 30 / release）点「立即备份」两次**完全没有反应**
 * —— 界面不变、日志一个字都没有。所以这里把「决定怎么回答用户」从组件里拿出来：
 *   · 每一步都 `warn(...)`（release 包的 ReactNativeJS 日志里 grep 得到，**原始原因只在这里与诊断区**）；
 *   · 每个失败分支都过 `toUserMessage`（规格 §3），`text` 里**没有**错误码、端口名、字节数明细；
 *   · 原始原因放进 `raw`，只给「技术与诊断信息」折叠区用；
 *   · 本函数**永不抛、永不返回空串**。
 *
 * 拦截口径与空间预算的 `allow:false + blockedBy` 完全一致：空间不足（`insufficient`）与
 * 无法确认（`unknown`）**不合并成一句**；密钥槽读不出来 / 尚未建立 ⇒ 拒绝备份，**绝不**降级为明文备份。
 */
import type { BackupSpaceView } from './backupSpace.js'
import { isOperationSpaceView } from './backupSpace.js'
import type { BackupNowRuntimeInput, BackupNowRuntimeResult } from './protectionRuntime.js'
import type { UserMessage } from './userMessages.js'
import { COPY, joinUserMessage, rawReasonOf, toUserMessage } from './userMessages.js'

/** 密钥槽读数的最小形状（`BackupKeySlotReading` 结构兼容；本文件不 import 装配层，保持纯函数可分测）。 */
export type BackupKeySlotLike = {
  readonly state: 'established' | 'absent' | 'unreadable'
  readonly detail: string
  readonly keyVersion: number | null
}

export type BackupFeedbackCode =
  | 'done'
  | 'key-slot-absent'
  | 'key-slot-unreadable'
  | 'read-only'
  | 'space-blocked'
  | 'unwired'
  | 'tombstone-unreadable'
  | 'encryption-unavailable'
  | 'backup-failed'
  | 'threw'

export type BackupFeedback = {
  readonly ok: boolean
  /** 直接显示给用户的整句话（保证非空、不含技术词）。 */
  readonly text: string
  /** 稳定的结论码（日志与测试用，不显示）。 */
  readonly code: BackupFeedbackCode
  /** 原始原因（只进诊断折叠区与 console；成功时为 null）。 */
  readonly raw: string | null
  /** 成功时的完成时刻（毫秒），页面用它立刻刷新「上次备份」；失败为 null。 */
  readonly doneAtMs: number | null
}

export type RunBackupWithFeedbackInput = {
  readonly runtime: BackupNowRuntimeInput
  /** 页面当前的空间预算视图：拦截原因直接取自它的 `blockedBy`。 */
  readonly space: BackupSpaceView
  /** 读一次密钥槽（只读、不抛）。 */
  readonly probeKeySlot: () => Promise<BackupKeySlotLike>
  /** 真实的 `executeBackupNow`（测试里换替身以逐个触发失败分支）。 */
  readonly execute: (input: BackupNowRuntimeInput) => Promise<BackupNowRuntimeResult>
  readonly now: () => number
  readonly warn?: (message: string) => void
}

const DETAIL_LIMIT = 200

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= DETAIL_LIMIT ? flat : `${flat.slice(0, DETAIL_LIMIT)}…`
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const TOMBSTONE_PATTERN = /墓碑|tombstone/i
const ENCRYPTION_PATTERN = /加密|密钥|encrypt|crypto|passphrase|keyRef/i

/** 空间拦截 → `toUserMessage` 的输入（只带「还差多少」，不带原始明细）。 */
export const spaceInputOf = (space: BackupSpaceView) => {
  if (isOperationSpaceView(space)) {
    if (space.blockedBy === 'insufficient') {
      return {
        blockedBy: 'insufficient' as const,
        shortfallBytes: space.deltaBytes === null ? null : Math.abs(space.deltaBytes),
      }
    }
    if (space.blockedBy === 'unknown') {
      return { blockedBy: 'unknown' as const }
    }
  }
  // 旧口径（只有 tier）：insufficient 就是不足，其余一律「无法确认」
  return space.tier === 'insufficient' ? { blockedBy: 'insufficient' as const } : { blockedBy: 'unknown' as const }
}

/** 空间拦截的原始说明（只进诊断区）。 */
export const describeSpaceBlockRaw = (space: BackupSpaceView): string => {
  if (isOperationSpaceView(space)) {
    return `space blockedBy=${String(space.blockedBy)} tier=${space.tier} delta=${String(space.deltaBytes)} unknown=${space.unknownParts.join(',') || '-'}`
  }
  return `space tier=${space.tier}`
}

const failure = (code: BackupFeedbackCode, message: UserMessage, raw: string | null): BackupFeedback => ({
  ok: false,
  code,
  text: joinUserMessage(message),
  raw: raw === null || raw.trim() === '' ? null : clip(raw),
  doneAtMs: null,
})

export const runBackupWithFeedback = async (input: RunBackupWithFeedbackInput): Promise<BackupFeedback> => {
  const warn = input.warn ?? ((message: string) => console.warn(message))

  try {
    // ① 先把「点击这一刻的前置条件」写进日志：出问题时这一行就能定位卡在哪一环。
    warn(
      `[protection] 点击「立即备份」：开始（space.allow=${String(input.space.allow)}` +
        ` / tier=${input.space.tier}` +
        ` / blockedBy=${isOperationSpaceView(input.space) ? String(input.space.blockedBy) : '-'}` +
        ` / freeBytes=${String(input.space.freeBytes)}` +
        ` / readOnly=${String(input.runtime.readOnly === true)}` +
        ` / wired=${String(input.runtime.feature?.backup !== undefined || input.runtime.privateDirAdapter !== undefined)})`,
    )

    // ② 密钥槽：加密备份的前提。读不出来 / 没建立都不写明文，也不在这里重建密钥。
    const slot = await input.probeKeySlot()
    warn(`[protection] 密钥槽：${slot.state}（${clip(slot.detail)}）`)
    if (slot.state === 'unreadable') {
      warn('[protection] 备份拒绝：密钥槽读不出来，不降级为明文')
      return failure('key-slot-unreadable', toUserMessage({ code: 'key-slot-unreadable' }, 'backup'), slot.detail)
    }
    if (slot.state === 'absent') {
      warn('[protection] 备份拒绝：密钥槽尚未建立')
      return failure('key-slot-absent', toUserMessage({ code: 'key-slot-absent' }, 'backup'), slot.detail)
    }

    // ③ 空间预算（与页面上看到的是同一份视图）：不过就**先**拒绝，端口零调用。
    if (!input.space.allow) {
      const raw = describeSpaceBlockRaw(input.space)
      warn(`[protection] 备份拒绝：${raw}`)
      return failure('space-blocked', toUserMessage(spaceInputOf(input.space), 'backup'), raw)
    }

    // ④ 真正备份
    const outcome = await input.execute(input.runtime)
    if (outcome.ok) {
      const at = input.now()
      warn(
        `[protection] 备份成功：第 ${String(outcome.generation)} 代，` +
          `${String(outcome.sessions)} 个会话 / ${String(outcome.files)} 个对象`,
      )
      return { ok: true, code: 'done', text: COPY.backupDone, raw: null, doneAtMs: at }
    }

    const raw = typeof outcome.detailText === 'string' && outcome.detailText !== '' ? outcome.detailText : null
    warn(`[protection] 备份被拒：${outcome.reason}${raw === null ? '' : ` — ${clip(raw)}`}`)
    const rawWithReason = `${outcome.reason}${raw === null ? '' : `: ${raw}`}`

    switch (outcome.reason) {
      case 'read-only':
        return failure('read-only', toUserMessage({ code: 'read-only' }, 'backup'), rawWithReason)
      case 'space-blocked':
        return failure('space-blocked', toUserMessage(spaceInputOf(input.space), 'backup'), rawWithReason)
      case 'unwired':
        return failure('unwired', toUserMessage({ code: 'backup-failed', reason: rawWithReason }, 'backup'), rawWithReason)
      default:
        break
    }

    if (raw !== null && TOMBSTONE_PATTERN.test(raw)) {
      // 整个备份被拒（不是「跳过一条记录」），所以走兜底句，不套「已跳过」。
      return failure('tombstone-unreadable', toUserMessage({ code: 'tombstone-unreadable' }, 'backup'), rawWithReason)
    }
    if (raw !== null && ENCRYPTION_PATTERN.test(raw)) {
      return failure('encryption-unavailable', toUserMessage({ code: 'encryption-unavailable' }, 'backup'), rawWithReason)
    }
    return failure('backup-failed', toUserMessage({ code: 'backup-failed', reason: raw }, 'backup'), rawWithReason)
  } catch (error) {
    const message = reasonOf(error)
    warn(`[protection] 备份抛错：${clip(message)}`)
    return failure('threw', toUserMessage({ code: 'backup-failed' }, 'backup'), rawReasonOf(error))
  }
}
