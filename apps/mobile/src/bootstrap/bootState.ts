/**
 * 启动结果的四态（W14-01 子项 C）—— **给界面读的唯一一份启动事实**。
 *
 * 为什么不是「把 bootstrap 的六态透传出去」：`bootstrap.ts` 的六个 phase 是**迁移流程**的
 * 语言（fresh-install / legacy-data-found / migrating / migration-failed / read-only-safe-mode /
 * checking），界面真正要决策的只有一件事：**能不能进主界面**。把六个 phase 直接摊给界面，
 * 每个界面都要自己再判一次「哪些能进、哪些不能」，迟早会出现某一条漏判 ——
 * 于是有了这个四态投影，判定只写一次：
 *
 *   ready            —— 装配成功 + 迁移稳态/首次安装。**唯一**允许进主界面的状态；
 *   blocked          —— 装配失败（缺端口 / 平台不认识 / 工厂抛错）。界面必须显示「为什么」，
 *                       不许静默进空界面（那会让用户以为数据丢了）；
 *   version-too-new  —— 持久化里的 schema 版本比本 App 认识的更新（装了旧版本、或回滚过）。
 *                       这**不是**「数据坏了」，但也绝不能进主界面（旧代码会按旧结构写坏新数据）；
 *   recovering       —— 迁移失败 / 状态读不懂 / 只读安全模式。给恢复入口（重试 / 导出 / 只读）。
 *
 * 四态**互斥**：`BootState` 是判别联合，`kind` 之外的字段各自只属于一种状态；
 * 想「既是 blocked 又是 ready」在类型上就写不出来。
 *
 * 本文件不 import react / react-native / expo，也不 import 宿主 —— 纯数据 + 投影函数。
 */
import type { AssemblyGap } from '../shell/featureWiring.js'
import type { BootstrapOutcome, BootPhase } from '../shell/bootstrap.js'

export const BOOT_STATE_KINDS = ['ready', 'blocked', 'version-too-new', 'recovering'] as const
export type BootStateKind = (typeof BOOT_STATE_KINDS)[number]

/** 装配失败的投影：带逐条缺口，「缺什么、等谁」原样给界面。 */
export type BlockedBootState = {
  readonly kind: 'blocked'
  /** 机器可读原因码（`missing-port` / `assembly-contract` / 端口工厂的 code …） */
  readonly code: string
  /** 给人看的一句话（原样展示，不许改写「加载失败，请重试」）。 */
  readonly reason: string
  /** 缺的槽位 / seed 项（逐条）；非装配类失败（如未知平台）为空数组。 */
  readonly gaps: readonly AssemblyGap[]
}

export type ReadyBootState = {
  readonly kind: 'ready'
  readonly reason: string
  /** 本次启动的迁移结论（阶段 / 判定 / 恢复路径）。界面不需要再判一次。 */
  readonly boot: BootstrapOutcome
}

export type VersionTooNewBootState = {
  readonly kind: 'version-too-new'
  readonly reason: string
  /** 存储里读到的 schema 版本（读不出来为 null —— 不猜）。 */
  readonly foundVersion: number | null
  /** 本 App 支持的最高 schema 版本。 */
  readonly supportedVersion: number
}

export type RecoveringBootState = {
  readonly kind: 'recovering'
  readonly reason: string
  /** 迁移流程走到哪一步（`migration-failed` / `read-only-safe-mode` …）。 */
  readonly phase: BootPhase
  /** 恢复入口可用路径（来自判定，不在这里新增）。 */
  readonly recoveryOptions: readonly string[]
  /** 迁移失败的原因（只有 migration-failed 有）。 */
  readonly failure: { readonly code: string; readonly message: string } | null
}

export type BootState = ReadyBootState | BlockedBootState | VersionTooNewBootState | RecoveringBootState

/**
 * 能不能进主界面。**只有 `ready` 可以** —— 这条判定的唯一实现，别处不许再写一遍。
 * 写成类型守卫，于是 `if (!mayRenderMainUi(state)) return` 之后 TS 自动收窄到 `ReadyBootState`。
 */
export const mayRenderMainUi = (state: BootState): state is ReadyBootState => state.kind === 'ready'

/** 诊断 / 报告用的一句话摘要（不含用户内容）。 */
export type BootStateSummary = {
  readonly kind: BootStateKind
  /** 给用户看的标题（不是「加载失败」这种既不真也没用的话）。 */
  readonly title: string
  readonly detail: string
  /** 界面要不要显示恢复入口。 */
  readonly showsRecovery: boolean
}

export const describeBootState = (state: BootState): BootStateSummary => {
  switch (state.kind) {
    case 'ready':
      return { kind: 'ready', title: '已就绪', detail: state.reason, showsRecovery: false }
    case 'blocked':
      return { kind: 'blocked', title: '本机装配失败', detail: state.reason, showsRecovery: false }
    case 'version-too-new':
      return { kind: 'version-too-new', title: '数据版本比本应用新', detail: state.reason, showsRecovery: true }
    case 'recovering':
      return { kind: 'recovering', title: '进入恢复模式', detail: state.reason, showsRecovery: true }
  }
}

/** 迁移流程的终态 → 四态里「非要进恢复入口」的那一格（`normal` 之外一律不走主界面）。 */
export const recoveringFromBoot = (boot: BootstrapOutcome): RecoveringBootState => ({
  kind: 'recovering',
  reason:
    boot.phase === 'migration-failed'
      ? '上次迁移未完成或失败；数据保持原样，请从恢复入口重试或导出'
      : `启动落在 ${boot.phase}：状态不可信或需要人工处理，先给恢复入口，不进应用`,
  phase: boot.phase,
  recoveryOptions: boot.recoveryOptions,
  failure: boot.failure ?? null,
})

/**
 * `bootstrap` 结论 → 四态。**唯一的映射点**：
 * `phase === 'normal'` 才 ready，其余（含 migration-failed / read-only-safe-mode）都 recovering。
 * `blocked` / `version-too-new` 不在这里产生 —— 它们发生在装配与持久化读取两步（早于迁移），
 * 由启动序列（`startupSequence.ts`）给出。
 */
export const readyOrRecovering = (boot: BootstrapOutcome): BootState =>
  boot.phase === 'normal'
    ? { kind: 'ready', reason: '装配完成、持久化已读、迁移稳态，进入主界面', boot }
    : recoveringFromBoot(boot)
