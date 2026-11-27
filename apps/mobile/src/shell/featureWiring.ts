/**
 * W11-08：**装配契约** —— 四个端口槽位「谁提供什么」，以及零实现的注册点。
 *
 * 为什么需要这一层（而不是直接在 `_layout.tsx` 里 new 一排端口）：
 *   W11-01..04 分别在产出 expo-sqlite 驱动、WebView IDB 提取器、原生网络/密钥/文件端口、
 *   四个原生模块适配器。它们与本包**并行开发、互不可见**。如果没有一份「插上就用」的契约，
 *   合并那天才会发现「他给的 `open()` 返回的东西和 composeRoot 要的不是一个形状」。
 *   所以这里先把 **槽位（slot）→ 交付物 → 成员名 → 填进 MobilePorts 的哪个字段** 写死，
 *   再把「填进来」收敛成唯一一个注册函数。W11-01..04 合入后只需在装配入口调
 *   {@link registerPortSlot}，`composeRoot` 一个字都不用改。
 *
 * 三条不可退让的口径：
 *   1. **本文件没有任何实现**：注册表初始为空，`createMobileEnvironmentLoader()` 在空表上
 *      **抛错**（`PortAssemblyError`），并逐一点名缺哪个槽位、该槽位等谁的哪个交付物。
 *      绝不返回「一份看起来能跑的默认端口」—— 那是公约第 4 条禁止的伪成功。
 *   2. **缺一个就整体失败**：不装配「一半能用」的容器。`composeRoot` 也会拦，但那时错误信息
 *      已经变成「缺某个 undefined 成员」；在这里拦，报出来的是「W11-01 的 sqlite 槽位没到」。
 *   3. **成员名用运行时逐个 typeof/存在性检查**：合同加一个方法，槽位的 `members` 清单跟着改，
 *      装配时自动跟着查（不需要在别处再抄一份清单）。
 *
 * 本文件不 import react / react-native / expo / 任何宿主模块，只有 type-only 引用 ——
 * 于是它能在 Node 单测里被完整驱动（tests/unit/w11-08-mobile-f15-boot.test.mjs）。
 */
import type { ShellEnvironmentLoader } from './bootController.js'
import type { CapabilityReport, MobilePlatform, MobilePorts, PlatformPorts, RootEnvironment } from './composeRoot.js'
import type { FeaturePorts } from './featurePorts.js'
import type { SourceSnapshot } from '../../../../src/services/chat/storage/migration/launch.js'
import type {
  Checksum,
  Clock,
  IdSource,
  SnapshotPort,
  SourcePort,
  StorageWitness,
  TargetPort,
  TextStore,
} from '../../../../src/services/chat/storage/migration/ports.js'
import type { IdbConsistencyRead } from '../../../../src/services/chat/protection/restoreSafeMode.js'
import type { SnapshotInfo } from '../../../../src/services/chat/protection/restoreTypes.js'
import type { NetworkPort } from '../../../../src/services/net/port.js'
import type { FilePort } from '../../../../src/services/platform/filePort.js'
import type { SecureStorePort } from '../../../../src/services/platform/secureStore.js'

// ───────────────────────────────────────────── 槽位定义

/** 四个槽位。顺序 = 启动时的使用顺序：主库 → 旧数据 → 基础设施 → 平台适配器。 */
export const PORT_SLOTS = ['sqlite', 'legacy-idb', 'host-ports', 'native-adapters'] as const
export type PortSlot = (typeof PORT_SLOTS)[number]

/**
 * W11-01（expo-sqlite 驱动）要交的东西：迁移目标库 + 第二见证人 + 迁移 journal / 状态文件。
 *
 * 为什么 journal 与 state 也归它：它们和 target 在同一个数据库里（写进去要么都在、要么都不在），
 * 分成两个槽位就会出现「target 是新的、state 还是旧的」这种半截装配。
 */
export type SqliteSlotPorts = {
  readonly target: TargetPort
  readonly witness: () => Promise<StorageWitness>
  readonly journalStore: TextStore
  readonly stateStore: TextStore
}

/**
 * W11-02（WebView IDB 提取器）要交的东西：旧数据**只读**源 + 旧库概况。
 * 两者都不得带 clear/delete 方法（端口层面就不给破坏性能力，见 composeRoot 的注释）。
 */
export type LegacyIdbSlotPorts = {
  readonly source: SourcePort
  readonly sourceSnapshot: () => Promise<SourceSnapshot>
}

/** W11-03（原生网络 / 密钥 / 文件）要交的三份基础设施端口。 */
export type HostPortsSlotPorts = {
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly files: FilePort
}

/** W11-04（四个原生模块适配器）要交的平台端口组（合同方法由 composeRoot 的 assertAdapters 再查一遍）。 */
export type NativeAdaptersSlotPorts = {
  readonly adapters: PlatformPorts
}

/** 槽位 → 端口形状。新增槽位要同时改 `PORT_SLOTS` 与 `SLOT_CONTRACTS`（两处不一致会立刻编译红）。 */
export type SlotPorts = {
  readonly sqlite: SqliteSlotPorts
  readonly 'legacy-idb': LegacyIdbSlotPorts
  readonly 'host-ports': HostPortsSlotPorts
  readonly 'native-adapters': NativeAdaptersSlotPorts
}

/** 一个槽位的契约条目：谁提供、交付物在哪、必须有哪些成员、填进 MobilePorts 的哪些字段。 */
export type SlotContract = {
  readonly slot: PortSlot
  /** 负责人（工作包编号 + 一句话）。 */
  readonly owner: string
  /** 期望的交付物（**合入前请以该工作包自己的 REPORT 为准**；本字段是契约名，不是既成路径）。 */
  readonly deliverable: string
  /** 必须有、且不能是 undefined/null 的成员名（对象型端口只要存在；函数型在 composeRoot 里再查可调用）。 */
  readonly members: readonly string[]
  /** 填进 `MobilePorts` 的哪些字段（报告与诊断按这份对齐）。 */
  readonly provides: readonly string[]
}

/**
 * 四个槽位的**唯一**契约表。这张表就是「谁提供什么」的答案，报告与错误信息都从这里取，
 * 不在这里另起一份文字说明（两份迟早漂移）。
 */
export const SLOT_CONTRACTS: Readonly<Record<PortSlot, SlotContract>> = {
  sqlite: {
    slot: 'sqlite',
    owner: 'W11-01（expo-sqlite 驱动）',
    deliverable: 'apps/mobile/src/platform/sqlite/（W11-01 交付：openSqliteTarget / witness / journal·state TextStore）',
    members: ['target', 'witness', 'journalStore', 'stateStore'],
    provides: ['target', 'witness', 'journalStore', 'stateStore'],
  },
  'legacy-idb': {
    slot: 'legacy-idb',
    owner: 'W11-02（WebView IDB 提取器）',
    deliverable: 'apps/mobile/src/platform/legacy-idb/（W11-02 交付：只读 source + sourceSnapshot）',
    members: ['source', 'sourceSnapshot'],
    provides: ['source', 'sourceSnapshot'],
  },
  'host-ports': {
    slot: 'host-ports',
    owner: 'W11-03（原生网络 / 密钥 / 文件端口）',
    deliverable: 'apps/mobile/src/platform/host/（W11-03 交付：network / secureStore / files）',
    members: ['network', 'secureStore', 'files'],
    provides: ['network', 'secureStore', 'files'],
  },
  'native-adapters': {
    slot: 'native-adapters',
    owner: 'W11-04（四个原生模块适配器）',
    deliverable: 'apps/mobile/src/platform/adapters/（W11-04 交付：lifecycle / clipboardAudio / checkout / deviceIdentity / appUpdate）',
    members: ['adapters'],
    provides: ['adapters'],
  },
}

// ───────────────────────────────────────────── 注册点（零实现）

type SlotFactory<S extends PortSlot> = () => SlotPorts[S] | Promise<SlotPorts[S]>
type AnySlotFactory = () => unknown

/**
 * 进程级注册表。**初始为空**，本文件从不往里塞实现 —— W11-01..04 合入后在装配入口调
 * {@link registerPortSlot} 即可。「今天就能测」靠的是测试自己注册 fake 槽位。
 */
const slotFactories = new Map<PortSlot, AnySlotFactory>()

/** 注册一个槽位的工厂（工厂可以 async：开库 / 读权限都在里面做，装配层不等就绪就不叫装配成功）。 */
export const registerPortSlot = <S extends PortSlot>(slot: S, factory: SlotFactory<S>): void => {
  if (!PORT_SLOTS.includes(slot)) {
    throw new TypeError(`registerPortSlot：未知槽位 ${String(slot)}（允许：${PORT_SLOTS.join(' / ')}）`)
  }
  if (typeof factory !== 'function') {
    throw new TypeError(`registerPortSlot：${slot} 的工厂必须是函数（既可以是同步函数，也可以返回 Promise）`)
  }
  slotFactories.set(slot, factory as AnySlotFactory)
}

/** 注销一个槽位（切换实现 / 单测清理用）。 */
export const unregisterPortSlot = (slot: PortSlot): void => {
  slotFactories.delete(slot)
}

/** 清空注册表。仅供测试与「回到未装配态」，生产路径不该调它。 */
export const clearPortSlots = (): void => {
  slotFactories.clear()
}

/** 当前已注册的槽位（顺序照 `PORT_SLOTS`）。 */
export const registeredSlots = (): readonly PortSlot[] => PORT_SLOTS.filter((slot) => slotFactories.has(slot))

/** 装配诊断：每个槽位「谁提供 / 交付物 / 到没到」。界面与报告都按这份说人话。 */
export type SlotReport = SlotContract & { readonly state: 'registered' | 'missing' }

export const describePortSlots = (): readonly SlotReport[] =>
  PORT_SLOTS.map((slot) => ({
    ...SLOT_CONTRACTS[slot],
    state: slotFactories.has(slot) ? 'registered' : 'missing',
  }))

// ───────────────────────────────────────────── 装配失败的原因（逐项点名）

export type AssemblyGapKind = 'port-slot' | 'seed'

export type AssemblyGap = {
  readonly kind: AssemblyGapKind
  /** 槽位名，或 seed 的字段名（`features` / `snapshot` / `clock` …）。 */
  readonly name: string
  /** 一句话说明「等谁的什么」，界面上要原样显示。 */
  readonly detail: string
}

/**
 * 装配契约被撕开时抛的错误。带 `code: 'missing-ports'` 与逐条 `gaps`，
 * 让启动控制器把「缺哪个槽位、等谁」原样带到界面上（而不是「加载失败，请重试」）。
 */
export class PortAssemblyError extends Error {
  readonly code: string = 'missing-ports'
  readonly gaps: readonly AssemblyGap[]

  constructor(gaps: readonly AssemblyGap[]) {
    super(
      `装配契约未满足：${gaps.map((gap) => `${gap.name}（${gap.detail}）`).join('；')}`,
    )
    this.name = 'PortAssemblyError'
    this.gaps = gaps
  }
}

// ───────────────────────────────────────────── 装配入口

/**
 * 槽位之外的必填输入。这些**不属于** W11-01..04 的四类端口，而是用例层与壳自己要给的：
 *   · `features`  —— F01–F15 的十五组端口（见 featurePorts.ts），页面层装配后注入；
 *   · `snapshot`  —— 操作前快照（保护子系统，DP-2）；
 *   · `clock` / `ids` / `checksum` —— 业务侧零 Date / 零 Math.random 的注入点。
 * 缺任何一项同样**抛错**：宁可显示「本机装配失败」，也不要让后面的用例在运行时才炸。
 */
export type EnvironmentSeed = {
  readonly platform: MobilePlatform
  readonly features: FeaturePorts
  readonly snapshot: SnapshotPort
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  /** 恢复入口的可选证据（缺省 = 恢复页只显示判定给出的路径）。 */
  readonly verifiedSnapshots?: () => Promise<readonly string[]>
  readonly listSnapshots?: () => Promise<readonly SnapshotInfo[]>
  readonly idbConsistency?: () => Promise<IdbConsistencyRead>
  readonly capabilities?: Partial<CapabilityReport>
}

const SEED_REQUIREMENTS: readonly (readonly [keyof EnvironmentSeed, string])[] = [
  ['features', 'F01–F15 端口分组（featurePorts.ts，由用例层装配后注入）'],
  ['snapshot', '操作前快照端口（DP-2 的 capture→对账→commit）'],
  ['clock', '时钟端口（业务侧不读 Date）'],
  ['ids', 'id 端口（业务侧不读随机源）'],
  ['checksum', '校验和端口（快照 / 迁移对账都用它）'],
]

const isMissing = (value: unknown): boolean => value === undefined || value === null

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 造一个 `ShellEnvironmentLoader`（给 `startShell` 用）。
 *
 * 口径：
 *   · 注册表里缺任一槽位 / seed 缺任一必填项 ⇒ **抛 `PortAssemblyError`**，逐条点名；
 *   · 槽位工厂抛错 ⇒ 同样抛（开库失败不是「没有数据」，不许降级成空端口）；
 *   · 槽位返回的对象缺成员 ⇒ 抛，并列出缺的成员名（合同加方法时这里自动跟着红）。
 *
 * `seed = null` 表示「连用例层的端口都还没有」—— 这就是当前的移动端现场（P4 之前）。
 */
export const createMobileEnvironmentLoader = (seed: EnvironmentSeed | null = null): ShellEnvironmentLoader => {
  const inputs = seed
  return async (): Promise<RootEnvironment> => {
    const gaps: AssemblyGap[] = []
    for (const slot of PORT_SLOTS) {
      if (!slotFactories.has(slot)) {
        const contract = SLOT_CONTRACTS[slot]
        gaps.push({ kind: 'port-slot', name: slot, detail: `等 ${contract.owner} 的 ${contract.deliverable}` })
      }
    }
    if (inputs === null) {
      for (const [name, detail] of SEED_REQUIREMENTS) {
        gaps.push({ kind: 'seed', name, detail })
      }
    } else {
      const record = inputs as unknown as Record<string, unknown>
      for (const [name, detail] of SEED_REQUIREMENTS) {
        if (isMissing(record[name])) {
          gaps.push({ kind: 'seed', name, detail })
        }
      }
    }
    if (gaps.length > 0) {
      throw new PortAssemblyError(gaps)
    }
    // 上面已经把所有缺失项列完并抛过，走到这里的 `inputs` 一定不是 null。
    const resolved = inputs as EnvironmentSeed

    const built: Partial<SlotPorts> = {}
    for (const slot of PORT_SLOTS) {
      const factory = slotFactories.get(slot)
      if (factory === undefined) {
        // 不可能：缺的槽位在上面就已经抛了。留这条只为「不返回半成品」这条口径在代码上可见。
        throw new PortAssemblyError([{ kind: 'port-slot', name: slot, detail: '槽位在装配过程中消失' }])
      }
      let ports: unknown
      try {
        ports = await factory()
      } catch (error) {
        // 原因码原样带上：开库失败 / 权限被拒 / 句柄占用，用户能做的事完全不同。
        const code = (error as { code?: unknown } | null)?.code
        const codeText = typeof code === 'string' && code.length > 0 ? code : 'unknown'
        throw new PortAssemblyError([
          { kind: 'port-slot', name: slot, detail: `槽位工厂抛错（${codeText}）：${errorMessage(error)}` },
        ])
      }
      const contract = SLOT_CONTRACTS[slot]
      const members = (ports ?? null) as Record<string, unknown> | null
      if (members === null || typeof members !== 'object') {
        throw new PortAssemblyError([
          { kind: 'port-slot', name: slot, detail: `槽位工厂返回的不是对象（${typeof ports}）` },
        ])
      }
      const missingMembers = contract.members.filter((member) => isMissing(members[member]))
      if (missingMembers.length > 0) {
        throw new PortAssemblyError([
          { kind: 'port-slot', name: slot, detail: `缺成员 ${missingMembers.join(', ')}` },
        ])
      }
      ;(built as Record<string, unknown>)[slot] = ports
    }

    // 到这里四个槽位都已通过成员检查（built 的键由 PORT_SLOTS 决定），逐个取回带类型的形状。
    const sqlite = built.sqlite as SqliteSlotPorts
    const legacy = built['legacy-idb'] as LegacyIdbSlotPorts
    const host = built['host-ports'] as HostPortsSlotPorts
    const adapters = built['native-adapters'] as NativeAdaptersSlotPorts

    const ports: MobilePorts = {
      network: host.network,
      secureStore: host.secureStore,
      files: host.files,
      clock: resolved.clock,
      ids: resolved.ids,
      checksum: resolved.checksum,
      journalStore: sqlite.journalStore,
      stateStore: sqlite.stateStore,
      snapshot: resolved.snapshot,
      source: legacy.source,
      target: sqlite.target,
      witness: sqlite.witness,
      sourceSnapshot: legacy.sourceSnapshot,
      ...(resolved.verifiedSnapshots === undefined ? {} : { verifiedSnapshots: resolved.verifiedSnapshots }),
      ...(resolved.listSnapshots === undefined ? {} : { listSnapshots: resolved.listSnapshots }),
      ...(resolved.idbConsistency === undefined ? {} : { idbConsistency: resolved.idbConsistency }),
      adapters: adapters.adapters,
      features: resolved.features,
    }

    return {
      platform: resolved.platform,
      ports,
      ...(resolved.capabilities === undefined ? {} : { capabilities: resolved.capabilities }),
    }
  }
}
