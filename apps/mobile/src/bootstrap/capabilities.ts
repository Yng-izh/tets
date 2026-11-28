/**
 * 六个原生能力的状态**复算**（W14-01 子项 C 第 4 条）。
 *
 * 为什么不能沿用 `composeRoot` 的静态基线：那份基线回答的是「这个**平台**理论上支持什么」
 * （iOS/Android 六个能力都 available，Web 降级）。而界面要知道的是更近的一件事：
 * **这次启动里，这个能力真的接上了吗。** 一个槽位没注册、一个端口工厂没跑起来，
 * 静态基线照样会说 available —— 用户点下去才发现不对劲，那是最坏的一种「假可用」。
 *
 * 于是这里的口径是「按实际装配结果复算」：
 *   1. 能力背后的**槽位没注册** ⇒ `unavailable`，原因写明「等谁的什么」；
 *   2. 槽位在、且能读到端口自报的能力（`capability()`）⇒ **照端口的自报值**翻译
 *      （`available` / `degraded` / `blocked→unavailable`），不替端口美化；
 *   3. 槽位在但该平台介质与目标基线不同（Web）⇒ `degraded`，并说清差在哪。
 *
 * 三条都只往下走，不往上抬：**永远不会**因为「槽位在」就把 `blocked` 说成 available。
 */
import type {
  CapabilityReport,
  CapabilityStatus,
  MobileCapability,
  MobilePlatform,
} from '../shell/composeRoot.js'
import type { PlatformCapabilityReport } from '../shell/composeRoot.js'
import type { PortRegistry, PortSlot } from '../shell/featureWiring.js'
import type { CapabilityStatus as PortCapabilityStatus } from '../../../../src/infrastructure/platform/index.js'
import { describeAssembly } from '../shell/featureWiring.js'

/** 能力 ← 哪个槽位的哪个成员（或哪个平台适配器自报的能力）。 */
export type CapabilitySource = {
  readonly slot: PortSlot
  /** 槽位里必须存在的成员名（`null` = 整个槽位到位就算）。 */
  readonly member: string | null
  /** 若该能力由平台适配器自报，写它的键名（用来读 `capability()` 的 status）。 */
  readonly adapter: 'clipboardAudio' | 'appUpdate' | null
  /** 一句话用途（报告与诊断页用）。 */
  readonly purpose: string
}

export const CAPABILITY_SOURCES: Readonly<Record<MobileCapability, CapabilitySource>> = {
  'sqlite-main-store': {
    slot: 'sqlite',
    member: 'target',
    adapter: null,
    purpose: '主库：会话 / 消息 / 附件的真实落盘（迁移目标库 + 第二见证人）',
  },
  'secure-credentials': {
    slot: 'host-ports',
    member: 'secureStore',
    adapter: null,
    purpose: '凭据安全存储：登录 token 与模型 Key（Keystore / Keychain）',
  },
  'files-and-originals': {
    slot: 'host-ports',
    member: 'files',
    adapter: null,
    purpose: '原件文件：附件字节的读写与删除',
  },
  'archive-share': {
    slot: 'native-adapters',
    member: 'adapters',
    adapter: null,
    purpose: '归档导出与系统分享入口（平台适配器组）',
  },
  speech: {
    slot: 'native-adapters',
    member: 'adapters',
    adapter: 'clipboardAudio',
    purpose: '语音朗读 / 音频播放（剪贴板音频端口自报能力）',
  },
  'in-app-update': {
    slot: 'native-adapters',
    member: 'adapters',
    adapter: 'appUpdate',
    purpose: '应用内更新：下载 → 验签 → 交系统安装器（仅签名 Android 包）',
  },
}

export type CapabilityAssessment = {
  readonly status: CapabilityStatus
  /** 给人看的一句话（界面直接展示；不给「未知错误」这种废话）。 */
  readonly reason: string
}

export type CapabilityTable = Readonly<Record<MobileCapability, CapabilityAssessment>>

export type DeriveCapabilitiesInput = {
  readonly platform: MobilePlatform
  readonly registry: PortRegistry
  /**
   * 装配成功后各平台端口自报的能力（`composeRoot` 的 `adapterCapabilities`）。
   * 拿不到就**不猜**：`speech` / `in-app-update` 会因为「读不到自报」而保持槽位级判定。
   */
  readonly adapterCapabilities?: PlatformCapabilityReport
}

/**
 * 平台端口的能力状态（available / degraded / **blocked**）→ 壳的能力状态
 * （available / degraded / **unavailable**）。两个词表不同不是笔误：端口说「被阻断」（它抛
 * CapabilityError），壳说「本机没有这项能力」。只做这一档映射，不替端口美化。
 */
const blockedToUnavailable = (status: PortCapabilityStatus): CapabilityStatus =>
  status === 'blocked' ? 'unavailable' : status

/** 从平台适配器自报能力里读一格（`clipboardAudio` 是两路能力：朗读取 `audio` 那一面）。 */
const adapterStatus = (
  report: PlatformCapabilityReport,
  key: 'clipboardAudio' | 'appUpdate'
): CapabilityAssessment | null => {
  if (key === 'appUpdate') {
    const capability = report.appUpdate
    return { status: blockedToUnavailable(capability.status), reason: capability.detail || capability.status }
  }
  // 剪贴板音频端口有两个能力面（clipboard / audio）；「朗读」属 audio 那一面。
  const capability = report.clipboardAudio.audio
  return { status: blockedToUnavailable(capability.status), reason: capability.detail || capability.status }
}

/**
 * 按实际装配结果复算六项能力。
 *
 * 判定顺序（顺序本身是语义，别挪）：槽位缺席 → 端口自报 → 平台基线。
 */
export const deriveCapabilityTable = (input: DeriveCapabilitiesInput): CapabilityTable => {
  const rows = describeAssembly(input.registry)
  const bySlot = new Map<PortSlot, (typeof rows)[number]>()
  for (const row of rows) {
    bySlot.set(row.slot, row)
  }

  const table = {} as Record<MobileCapability, CapabilityAssessment>
  for (const capability of Object.keys(CAPABILITY_SOURCES) as MobileCapability[]) {
    const source = CAPABILITY_SOURCES[capability]
    const row = bySlot.get(source.slot)
    if (row === undefined || !row.wired) {
      table[capability] = {
        status: 'unavailable',
        reason: `${source.purpose}：${row?.waitingFor ?? `槽位 ${source.slot} 未注册`}`,
      }
      continue
    }
    if (source.adapter !== null && input.adapterCapabilities !== undefined) {
      const reported = adapterStatus(input.adapterCapabilities, source.adapter)
      if (reported !== null) {
        table[capability] = {
          status: reported.status === 'available' && input.platform === 'web' ? 'degraded' : reported.status,
          reason:
            reported.status === 'available' && input.platform === 'web'
              ? `${source.purpose}：Web 介质与目标基线不同`
              : `${source.purpose}：${reported.reason}`,
        }
        continue
      }
    }
    table[capability] =
      input.platform === 'web'
        ? { status: 'degraded', reason: `${source.purpose}：Web 介质与目标基线不同（非原生 Keystore / 文件系统）` }
        : { status: 'available', reason: `${source.purpose}：槽位 ${source.slot} 已装配` }
  }
  return table
}

/** 复算结果 → `composeRoot` 认的那份 `CapabilityReport`（六个键一个不少）。 */
export const toCapabilityReport = (table: CapabilityTable): CapabilityReport => ({
  'sqlite-main-store': table['sqlite-main-store'].status,
  'secure-credentials': table['secure-credentials'].status,
  'files-and-originals': table['files-and-originals'].status,
  'archive-share': table['archive-share'].status,
  speech: table.speech.status,
  'in-app-update': table['in-app-update'].status,
})

/** 给界面 / 报告的一行一条：「哪项 / 什么状态 / 为什么」。 */
export type CapabilityRow = CapabilityAssessment & {
  readonly capability: MobileCapability
  readonly slot: PortSlot
}

export const describeCapabilities = (input: DeriveCapabilitiesInput): readonly CapabilityRow[] => {
  const table = deriveCapabilityTable(input)
  return (Object.keys(CAPABILITY_SOURCES) as MobileCapability[]).map((capability) => ({
    capability,
    slot: CAPABILITY_SOURCES[capability].slot,
    ...table[capability],
  }))
}
