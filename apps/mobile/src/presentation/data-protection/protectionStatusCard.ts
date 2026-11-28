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
import { formatBytes } from '../../../../../src/features/data-protection/index.js'

/** 加密开关的三态：`unknown` 是正确答案的一半（读不到密钥槽状态时不许写成「未开启」）。 */
export type EncryptionState = 'on' | 'off' | 'unknown'

export interface ProtectionCardFacts {
  readonly encryption: EncryptionState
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
  readonly valueKey: string
  /** 需要直接渲染的数字/串；null 时屏幕显示 valueKey 的文案 */
  readonly valueText: string | null
  /** 「还剩多少」这类附带说明（已格式化）；没有就 null */
  readonly detailText: string | null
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
      detailText: null,
      tone: facts.encryption === 'on' ? 'ok' : facts.encryption === 'off' ? 'warning' : 'warning',
    },
    {
      id: 'lastBackup',
      labelKey: 'protection.card.lastBackup',
      valueKey: facts.lastBackupAtMs === null ? 'protection.card.lastBackup.never' : 'protection.card.lastBackup',
      valueText: null,
      detailText: facts.lastBackupAtMs === null ? null : String(facts.lastBackupAtMs),
      tone: facts.lastBackupAtMs === null ? 'danger' : 'ok',
    },
    {
      id: 'generation',
      labelKey: 'protection.card.generation',
      valueKey: hasGeneration ? 'protection.card.generation.value' : 'protection.points.empty',
      valueText: hasGeneration ? String(facts.generation) : null,
      detailText: hasGeneration ? String(facts.points) : null,
      tone: hasGeneration ? 'ok' : 'warning',
    },
    {
      id: 'freeSpace',
      labelKey: 'protection.card.freeSpace',
      valueKey: freeKnown ? 'protection.card.freeSpace.value' : 'protection.card.freeSpace.unknown',
      valueText: freeKnown ? formatBytes(facts.freeBytes as number) : null,
      detailText: headroomBytes === null ? null : formatBytes(headroomBytes),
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
