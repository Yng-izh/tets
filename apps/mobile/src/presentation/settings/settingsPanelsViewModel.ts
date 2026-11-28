/**
 * 设置屏的**整屏视图**（13 个区块 + 存储状态 + 只读横幅 + 危险动作弹窗）。
 *
 * 屏幕层（`SettingsScreen.tsx`）只做渲染：它拿到的每个区块都已经是「终态 + 原因 + 可用/不可用」，
 * 没有任何 `if (port === undefined)` 的现场判断 —— 那类判断散进 UI 之后，就没人能回答
 * 「到底哪几块能用」，而上一版的空 ports 正是这么来的。
 *
 * 本文件是纯函数：时间不读、随机不用、端口不调。因此整屏（包括横幅与弹窗）可在 node:test 里断言。
 */
import type { MaskedCredential } from './credentialMask.js'
import { maskCredential } from './credentialMask.js'
import type { DangerDialogView, DangerGateState, DangerousActionId } from './dangerousAction.js'
import { dangerousActionSpec, selectDangerDialog } from './dangerousAction.js'
import type { SettingsBlockId, SettingsBlockView, SettingsCapability, SettingsPorts } from './settingsBlocks.js'
import { hasOnlyFinalStates, resolveSettingsBlocks, summarizeBlocks } from './settingsBlocks.js'
import type { ReadOnlyBanner, ReadOnlyFacts, StorageFacts, StorageStatusView } from './storageMigrationStatus.js'
import { buildStorageStatus } from './storageMigrationStatus.js'

export type ThemePreference = 'system' | 'light' | 'dark'

export interface SettingsPreferenceFacts {
  readonly theme: ThemePreference
  readonly streamFlushMs: number
  /** 上一次被夹取前的原始值（null = 没发生夹取） */
  readonly clampedFrom: number | null
}

export interface SettingsCredentialFacts {
  readonly apiKey?: unknown
  readonly cardNo?: unknown
}

export interface SettingsPanelsInput {
  readonly ports?: SettingsPorts
  readonly preferences: SettingsPreferenceFacts
  readonly storage: StorageFacts
  readonly readOnly: ReadOnlyFacts
  readonly dangerGate: DangerGateState
  readonly credentials?: SettingsCredentialFacts
}

/** 区块上的入口按钮（能真正点下去的只有两种：跳数据保护页 / 跳存储详情页）。 */
export type BlockActionKind = 'openDataProtection' | 'openStorage' | null

export interface SettingsPanelBlock {
  readonly id: SettingsBlockId
  readonly labelKey: string
  readonly status: 'wired' | 'unsupported'
  readonly wired: boolean
  readonly badgeKey: string
  /** 终态原因（`wired` 为 null） */
  readonly reasonKey: string | null
  readonly missingCapabilities: readonly SettingsCapability[]
  readonly missingLabelKey: string | null
  /** 凭据字段：只给尾号（`credentialField` 为 false 时为 null） */
  readonly credential: MaskedCredential | null
  /** 危险动作入口（未装配时 `enabled:false` + `reasonKey`） */
  readonly danger: { readonly id: DangerousActionId; readonly labelKey: string; readonly enabled: boolean; readonly reasonKey: string | null } | null
  readonly actionKind: BlockActionKind
  readonly actionLabelKey: string | null
}

export interface PreferenceRow {
  readonly id: 'theme' | 'streamFlush'
  readonly labelKey: string
  readonly valueKey: string
  /** 需要直接渲染的数字时用它（`streamFlush` 的 ms）；否则 null 走 valueKey */
  readonly valueText: string | null
}

export interface SettingsPanelsView {
  readonly titleKey: string
  readonly readOnlyBanner: ReadOnlyBanner
  readonly blocks: readonly SettingsPanelBlock[]
  readonly summary: { readonly wired: number; readonly unsupported: number }
  readonly placeholdersFree: boolean
  readonly storage: StorageStatusView
  readonly preferenceRows: readonly PreferenceRow[]
  readonly clampNoticeKey: string | null
  readonly credentialNoticeKey: string
  readonly dangerDialog: DangerDialogView
}

const THEME_KEYS: Readonly<Record<ThemePreference, string>> = Object.freeze({
  system: 'settings.preference.theme.system',
  light: 'settings.preference.theme.light',
  dark: 'settings.preference.theme.dark',
})

const ACTION_OF_BLOCK: Readonly<Record<string, BlockActionKind>> = Object.freeze({
  dataProtection: 'openDataProtection',
  storage: 'openStorage',
})

const ACTION_LABEL_OF_BLOCK: Readonly<Record<string, string>> = Object.freeze({
  dataProtection: 'settings.action.openProtection',
  storage: 'settings.action.openStorage',
})

const credentialOf = (
  block: SettingsBlockView,
  credentials: SettingsCredentialFacts | undefined,
): MaskedCredential | null => {
  if (block.credentialField !== true) {
    return null
  }
  // models 区块拿 Key 的尾号，redeem 区块拿卡密尾号：两者都只显示尾号
  const raw = block.id === 'redeem' ? credentials?.cardNo : credentials?.apiKey
  return maskCredential(raw)
}

const dangerOf = (block: SettingsBlockView): SettingsPanelBlock['danger'] => {
  if (block.dangerousAction === null) {
    return null
  }
  const spec = dangerousActionSpec(block.dangerousAction)
  return {
    id: spec.id,
    labelKey: spec.labelKey,
    // 危险动作**永远**需要二次确认，所以这里的 enabled 指的是「本版有真实现」
    enabled: spec.availability === 'wired',
    reasonKey: spec.availability === 'wired' ? null : spec.unavailableReasonKey,
  }
}

export const selectSettingsPanels = (input: SettingsPanelsInput): SettingsPanelsView => {
  const blocks = resolveSettingsBlocks(input.ports ?? {})
  const panels: SettingsPanelBlock[] = blocks.map((block) => {
    const actionKind = ACTION_OF_BLOCK[block.id] ?? null
    return {
      id: block.id,
      labelKey: block.labelKey,
      status: block.status,
      wired: block.wired,
      badgeKey: block.status === 'wired' ? 'settings.badge.wired' : 'settings.badge.unsupported',
      reasonKey: block.reasonKey,
      missingCapabilities: block.missingCapabilities,
      missingLabelKey: block.missingCapabilities.length === 0 ? null : 'settings.reason.missingLabel',
      credential: credentialOf(block, input.credentials),
      danger: dangerOf(block),
      actionKind,
      actionLabelKey: actionKind === null ? null : (ACTION_LABEL_OF_BLOCK[block.id] ?? null),
    }
  })

  const preferences: readonly PreferenceRow[] = [
    {
      id: 'theme',
      labelKey: 'settings.block.appearance.label',
      valueKey: THEME_KEYS[input.preferences.theme],
      valueText: null,
    },
    {
      id: 'streamFlush',
      labelKey: 'settings.block.streamFlush.label',
      valueKey: 'settings.preference.streamFlush',
      valueText: String(input.preferences.streamFlushMs),
    },
  ]

  return {
    titleKey: 'settings.title',
    readOnlyBanner: buildStorageStatus(input.storage, input.readOnly).readOnly,
    blocks: panels,
    summary: summarizeBlocks(blocks),
    placeholdersFree: hasOnlyFinalStates(blocks),
    storage: buildStorageStatus(input.storage, input.readOnly),
    preferenceRows: preferences,
    clampNoticeKey: input.preferences.clampedFrom === null ? null : 'settings.streamFlush.clamped',
    credentialNoticeKey: 'settings.credential.neverShown',
    dangerDialog: selectDangerDialog(input.dangerGate),
  }
}
