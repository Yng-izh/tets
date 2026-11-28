/**
 * `apps/mobile/src/bootstrap/` 的公开入口（W14-01 子项 C）。
 *
 * 四块，职责不重叠：
 *   · `bootState`      —— 启动四态（ready / blocked / version-too-new / recovering）+ 「能不能进主界面」；
 *   · `startupSequence` —— 顺序本身（装配 → 读持久化 → 迁移 → 进界面）与四态的产出时机；
 *   · `capabilities`   —— 六个原生能力按**实际装配结果**复算（没接上就是 unavailable）；
 *   · `updateGate`     —— W13-06 启动闸门 / 只读模式在启动路径上的接入点（不做 UI）。
 *
 * 边界：本目录不 import react / react-native / expo，也不 import 宿主；判定全部复用上游
 * （`shell/bootstrap.ts`、`features/updates/startupGate.ts`），本目录只做「顺序 + 投影」。
 */
export type {
  BlockedBootState,
  BootState,
  BootStateKind,
  BootStateSummary,
  ReadyBootState,
  RecoveringBootState,
  VersionTooNewBootState,
} from './bootState.js'
export { BOOT_STATE_KINDS, describeBootState, mayRenderMainUi, readyOrRecovering, recoveringFromBoot } from './bootState.js'

export type {
  CapabilityAssessment,
  CapabilityRow,
  CapabilitySource,
  CapabilityTable,
  DeriveCapabilitiesInput,
} from './capabilities.js'
export {
  CAPABILITY_SOURCES,
  deriveCapabilityTable,
  describeCapabilities,
  toCapabilityReport,
} from './capabilities.js'

export type { PersistenceRead, StartupSequenceDeps, StartupSequenceResult, StartupStep } from './startupSequence.js'
export { runStartupSequence, STARTUP_STEPS } from './startupSequence.js'

export type { StartupUpdateGateState } from './updateGate.js'
export { deriveStartupUpdateGate } from './updateGate.js'
