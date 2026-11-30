/**
 * 数据保护页的**保护状态卡**（子项 B1）：加密是否开启 / 上次备份 / 快照代数 / 剩余可用空间。
 *
 * 为什么这四个字段要分成四行而不是一句「状态正常」：它们回答的是四个不同的问题，而且
 * 其中任何一个拿不到证据时都必须是 `unknown`，不是 `no`（也是 `getProtectionStatus` 的口径）：
 *   · 加密开没开 → 决定「导出包被别人拿到能不能读」；
 *   · 上次备份 → 决定「现在丢了能退回多久以前」；
 *   · 快照代数 → 决定「退回点还有几代、是不是刚生成的那一代」；
 *   · 剩余空间 → 决定「下一次备份/导入会不会写一半失败」。
 *
 * 本文件纯函数：时间与字节数都由调用方给，不读 Date、不读 navigator.storage。
 */
import { formatBytes } from '../../../../../src/features/data-protection/writeSpaceJudge.js'
import type { UserMessage } from './userMessages.js'
import { COPY, formatFriendlyTime, joinUserMessage, toUserMessage } from './userMessages.js'

/**
 * 加密开关的四态：
 *   · `on`      密钥槽里有合法记录；
 *   · `absent`  密钥槽**真的是空的**（尚未建立）—— 明确状态，不是「未知」；
 *   · `off`     确认没有加密；
 *   · `unknown` 只留给「真的读失败」（读不到密钥槽状态时不许写成「未开启」）。
 */
export type EncryptionState = 'on' | 'off' | 'absent' | 'unknown'

export interface ProtectionCardFacts {
  readonly encryption: EncryptionState
  /**
   * 加密这一行的**具体原因**（已建立/未建立/读失败分别是什么，含端口与错误）。
   *
   * 为什么必须有它：`unknown` 只说明「没读到」，用户与排查者都需要知道**卡在哪一步**
   * ——「未知（读不到密钥槽状态）」这句笼统的话曾原样出现在设备上，等于把问题丢给用户。
   * 有内容就渲染成该行的弱化小字；null 表示调用方没有补充说明（不编）。
   */
  readonly encryptionDetail?: string | null
  /** 最近一次**校验通过**的备份时刻；没有备份过为 null */
  readonly lastBackupAtMs: number | null
  /** 最新一代的代数；没有恢复点为 null */
  readonly generation: number | null
  /** 目录里恢复点总数（含 staging / 校验未过） */
  readonly points: number
  /** 原生剩余空间；未知为 null */
  readonly freeBytes: number | null
  /** 立即备份预计要写的字节数（用于把「剩余空间」翻译成「够不够」）；未知为 null */
  readonly payloadBytes?: number | null
  readonly headroomRatio?: number | null
}

export type ProtectionCardRowId = 'encryption' | 'lastBackup' | 'generation' | 'freeSpace'
export type ProtectionCardTone = 'ok' | 'warning' | 'danger'

export interface ProtectionCardRow {
  readonly id: ProtectionCardRowId
  readonly labelKey: string
  /**
   * 值的 i18n key；`null` = 这一行的值不是文案（例如格式化后的时间），只能由 `valueText` / `valueMs` 给出。
   *
   * 「上次备份」行早先把这里也写成 `protection.card.lastBackup`（文案就是「上次备份」），
   * 于是界面上是「上次备份 / 上次备份」—— 标签自己回答自己，时间完全不见了。
   */
  readonly valueKey: string | null
  /**
   * `valueKey` / `detailKey` 文案里要填的占位符（同一份参数两处通用）。
   *
   * 为什么占位符要在屏幕侧手填：`t()` 的签名是 `(key: string) => string`，不接参数。
   * 不填的后果不是「少一句话」，而是值列里原样印着 `第 {generation} 代（共 {points} 个恢复点）`。
   */
  readonly params?: Readonly<Record<string, string>> | null
  /** 需要直接渲染的数字/串；null 时按 `valueMs` → `valueKey` 的顺序决定 */
  readonly valueText: string | null
  /**
   * 毫秒时间戳。本文件是纯函数、不读 Date（见文件头），所以格式化放在屏幕侧：
   * `ProtectionScreen.formatTimestamp` 按**设备时区**转成 `YYYY-MM-DD HH:mm`。
   */
  readonly valueMs?: number | null
  /** 已格式化好的附带说明（弱化小字）；没有就 null */
  readonly detailText: string | null
  /** 需要 i18n + 占位符的附带说明（仅在 `detailText` 为 null 时使用） */
  readonly detailKey?: string | null
  readonly tone: ProtectionCardTone
}

export interface ProtectionCardView {
  readonly rows: readonly ProtectionCardRow[]
  /** 加密是否确认开启（只有 'on' 才是 true：unknown 不算开） */
  readonly encryptionOn: boolean
  /** i18n key：加密行的一句话 */
  readonly encryptionKey: string
  /** 上次备份的相对/绝对描述 key（never / value） */
  readonly lastBackupKey: string
  /** 快照代数是否可用 */
  readonly hasGeneration: boolean
  readonly freeSpaceKey: string
  /** 空间未知时屏幕**不得**显示「空间不足」——这条由 freeSpaceKey 机械保证 */
  readonly freeSpaceUnknown: boolean
}

const HEADROOM_DEFAULT_RATIO = 0.15

const clampRatio = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : HEADROOM_DEFAULT_RATIO

export const buildProtectionStatusCard = (facts: ProtectionCardFacts): ProtectionCardView => {
  const encryptionKey =
    facts.encryption === 'on'
      ? 'protection.card.encryption.on'
      : facts.encryption === 'off'
        ? 'protection.card.encryption.off'
        : facts.encryption === 'absent'
          ? 'protection.card.encryption.absent'
          : 'protection.card.encryption.unknown'

  const hasGeneration = typeof facts.generation === 'number' && Number.isFinite(facts.generation)
  const freeKnown = typeof facts.freeBytes === 'number' && Number.isFinite(facts.freeBytes) && facts.freeBytes >= 0
  const payloadKnown = typeof facts.payloadBytes === 'number' && Number.isFinite(facts.payloadBytes) && facts.payloadBytes >= 0
  const headroomBytes =
    freeKnown && payloadKnown ? Math.ceil((facts.payloadBytes as number) * clampRatio(facts.headroomRatio)) : null

  const rows: readonly ProtectionCardRow[] = [
    {
      id: 'encryption',
      labelKey: 'protection.card.encryption',
      valueKey: encryptionKey,
      valueText: null,
      // 具体原因（哪个端口/哪一步/什么错误）就写在这一行下面：只给一句「未知」等于没回答。
      detailText: facts.encryptionDetail ?? null,
      tone:
        facts.encryption === 'on'
          ? 'ok'
          : facts.encryption === 'off' || facts.encryption === 'absent'
            ? 'warning'
            : 'danger',
    },
    {
      // 「上次备份」的值必须是**时间**：值列只给时间戳（屏幕侧按设备时区格式化），
      // 没备份过才退回到 `protection.card.lastBackup.never`（「还没有备份过」）。
      // 早先这一行 valueKey 也指向 `protection.card.lastBackup`，界面上就是「上次备份 / 上次备份」；
      // 而时间被塞进没人渲染的 detailText（还是 13 位毫秒数），等于时间信息全丢。
      id: 'lastBackup',
      labelKey: 'protection.card.lastBackup',
      valueKey: facts.lastBackupAtMs === null ? 'protection.card.lastBackup.never' : null,
      valueMs: facts.lastBackupAtMs,
      valueText: null,
      detailText: null,
      tone: facts.lastBackupAtMs === null ? 'danger' : 'ok',
    },
    {
      // 有恢复点：照 `protection.card.generation.value`（「第 {generation} 代（共 {points} 个恢复点）」）填；
      // 没有恢复点：值列只给 `—`，**不许**把整句空态文案（「还没有恢复点（点「立即备份」生成第一份）」）
      // 塞进值列 —— 那是一句话，挤在值列里会把标签压成竖排。
      id: 'generation',
      labelKey: 'protection.card.generation',
      valueKey: hasGeneration ? 'protection.card.generation.value' : null,
      params: hasGeneration
        ? { generation: String(facts.generation as number), points: String(facts.points) }
        : null,
      valueText: hasGeneration ? null : '—',
      detailText: null,
      tone: hasGeneration ? 'ok' : 'warning',
    },
    {
      // 值列只放字节数（短），余量说明放到 detailKey 那一行弱化小字。
      // 早先 headroom 只被格式化进 detailText，而屏幕从不渲染 detailText ——
      // 「其中这么多要留作余量」这句补充说明永远看不到，用户只看到「可用 12 GB」。
      id: 'freeSpace',
      labelKey: 'protection.card.freeSpace',
      valueKey: freeKnown ? null : 'protection.card.freeSpace.unknown',
      valueText: freeKnown ? formatBytes(facts.freeBytes as number) : null,
      detailKey: freeKnown ? 'protection.card.freeSpace.value' : null,
      params: freeKnown
        ? {
            free: formatBytes(facts.freeBytes as number),
            headroom: headroomBytes === null ? '—' : formatBytes(headroomBytes),
          }
        : null,
      detailText: null,
      tone: freeKnown ? 'ok' : 'warning',
    },
  ]

  return {
    rows,
    encryptionOn: facts.encryption === 'on',
    encryptionKey,
    lastBackupKey: facts.lastBackupAtMs === null ? 'protection.card.lastBackup.never' : 'protection.card.lastBackup',
    hasGeneration,
    freeSpaceKey: freeKnown ? 'protection.card.freeSpace.value' : 'protection.card.freeSpace.unknown',
    freeSpaceUnknown: !freeKnown,
  }
}

// ───────────────────────────────────────────────────────── 面向普通用户的「本机自动保护」卡（规格 §2 卡片一）

export type UserCardState = 'ok' | 'none' | 'busy' | 'error'

export interface UserProtectionCard {
  readonly state: UserCardState
  readonly title: string
  readonly subtitle: string
  readonly tone: ProtectionCardTone | 'secondary'
}

export interface UserProtectionCardInput {
  /** 正在备份（点「立即备份」到落定之间） */
  readonly busy: boolean
  /** 最近一次校验通过的备份时刻；没有为 null */
  readonly lastBackupAtMs: number | null
  readonly nowMs: number
  /** 最近一次备份失败的人话结论（成功后调用方清为 null）；有值 = 异常态 */
  readonly failure: UserMessage | null
  /** 密钥槽读不出来（备份会被拒绝，不降级明文）：也算异常态 */
  readonly encryptionUnreadable: boolean
}

/** 四态：备份中 > 异常 > 正常 > 未备份。副标题的时间一律是人话（今天 14:30 / 昨天 09:12 / 12月3日）。 */
export const buildUserProtectionCard = (input: UserProtectionCardInput): UserProtectionCard => {
  if (input.busy) {
    return { state: 'busy', title: COPY.backingUpTitle, subtitle: COPY.backingUpSubtitle, tone: 'secondary' }
  }
  const failure =
    input.failure ?? (input.encryptionUnreadable ? toUserMessage({ code: 'crypto-unavailable' }, 'backup') : null)
  if (failure !== null) {
    return { state: 'error', title: COPY.errorTitle, subtitle: joinUserMessage(failure), tone: 'danger' }
  }
  const when = formatFriendlyTime(input.lastBackupAtMs, input.nowMs)
  if (input.lastBackupAtMs !== null && when !== '') {
    return { state: 'ok', title: COPY.protectedTitle, subtitle: COPY.protectedSubtitle(when), tone: 'ok' }
  }
  return { state: 'none', title: COPY.noBackupTitle, subtitle: COPY.noBackupSubtitle, tone: 'warning' }
}
