/**
 * `apps/mobile/src/shell/adapters/` —— 移动端壳的**真实适配层**（W14-01 子项 B）。
 *
 * 这一层的职责只有一个：把 W13 已交付的领域实现 / 基础设施实现，接成
 * `featurePorts.ts` 与 `composeRoot.ts` 要的形状。三条边界：
 *   1. **不改上游**：`src/**` 一行都不动（写集纪律），形状对不上就在这里翻译；
 *   2. **不兜底**：缺前置就抛 / 就不接（例如 `TranscriptPort` 未实现时不塞空实现，
 *      而是在 `wiringStatus.ts` 里明说「memory 仍缺原文投影」）；
 *   3. **不碰宿主**：本目录不 import expo / react-native / DOM；驱动、网络端口、文件端口
 *      一律由调用方注入（真机在 `app/` 层注入，CI 注入 `memoryDriver` / 脚本回放）。
 *
 * 用法（真机上）：
 *   const driver = await openExpoSqliteDriver()       // 宿主侧
 *   const sessions = createMobileSessionStore(driver)
 *   const attachments = createMobileAttachmentDeps({ driver, hash })
 *   const memory = createMobileMemoryDeps({ executor: createSqlExecutor(driver), transcript, clock, ids })
 */
export type { StorageLike } from './storage.js'
export { createMemoryStorage } from './storage.js'

export { createSqlExecutor } from './sql.js'

export { createMobileSessionStore } from './sessionStore.js'

export type { MobileMemoryDepsInput } from './memoryDeps.js'
export {
  createMobileMemoryDeps,
  createSessionTranscriptPort,
  createSqlDerivedMemoryStore,
  DERIVED_MEMORY_KEY,
} from './memoryDeps.js'

export type { MobileAttachmentDepsInput, MobileAttachmentWiring } from './attachmentDeps.js'
export { createMessageAttachmentRefPort, createMobileAttachmentDeps } from './attachmentDeps.js'

export type { RemoteAnnouncementWiring } from './announcements.js'
export { ANNOUNCEMENT_READ_KEY, createAnnouncementReadStore, createRemoteAnnouncementPort } from './announcements.js'

export { createReleaseManifestPort } from './updates.js'

export type {
  MobileAccountGatewayWiring,
  MobileAccountsDepsInput,
  MobileTokenSource,
} from './accounts.js'
export {
  ACCOUNT_SECURE_PREFIX,
  createMobileAccountGateway,
  createMobileAccountsDeps,
  createMobileAccountSessionStore,
} from './accounts.js'

export type { MobileMessagesDepsInput } from './messagesDeps.js'
export { createMobileMessagesDeps, createSessionExistencePort } from './messagesDeps.js'

export type { MobileSettingsDepsInput } from './settingsDeps.js'
export {
  createMobileSettingsDeps,
  createSqlSettingsStore,
  createStorageSettingsStore,
} from './settingsDeps.js'

export type { MobileModelsDepsInput } from './modelsDeps.js'
export {
  buildDefaultModelSources,
  createMobileCredentialsPort,
  createMobileModelsDeps,
  createMobileProbeTransport,
  createMobileProviderCatalog,
  createMobileSelectionStore,
  MODEL_CREDENTIAL_KEY_PREFIX,
  MODEL_SELECTION_SETTING_KEY,
} from './modelsDeps.js'

export type { MobileWalletDepsInput, MobileWalletGatewayInput } from './walletDeps.js'
export {
  createMobileWalletDeps,
  createMobileWalletGateway,
  createSqlBalanceProjectionStore,
  DEFAULT_WALLET_ACCOUNT_ID,
} from './walletDeps.js'

export type { MobileOrderGatewayInput, MobilePurchasesDepsInput } from './purchasesDeps.js'
export { createMobileOrderGateway, createMobilePurchasesDeps } from './purchasesDeps.js'

export type {
  MobileChatDepsInput,
  MobileChatTransportInput,
  MutableCancellation,
} from './chatDeps.js'
export {
  createChatCancellation,
  createChatRoundRegistry,
  createMobileChatDeps,
  createMobileChatTransport,
} from './chatDeps.js'

export type { MobileHistoryDepsInput } from './historyDeps.js'
export {
  archiveSessionToSession,
  createMobileHistoryDeps,
  sessionToArchiveSession,
} from './historyDeps.js'

export type {
  MobileFeedbackDepsInput,
  MobileFeedbackSubmitPortInput,
} from './feedbackDeps.js'
export {
  createMobileFeedbackDeps,
  createMobileFeedbackDiagnosticsPort,
  createMobileFeedbackRedactor,
  createMobileFeedbackSubmitPort,
  FEEDBACK_SUBMIT_PATH,
} from './feedbackDeps.js'

export type {
  MobileDataProtectionDepsInput,
  MobileDataProtectionWiring,
} from './dataProtectionDeps.js'
export { createMobileDataProtectionDeps } from './dataProtectionDeps.js'

export type { FullMobileHostInput } from './productionAssembly.js'
export {
  assembleFullFeaturePorts,
  assembleFullMobileEnvironment,
  createAbsentLegacyIdbSlotPorts,
  createDefaultSqliteSlotPorts,
  createEmptyLegacyIdbSlotPorts,
  createSqlTextStore,
} from './productionAssembly.js'

export type { FeatureWiringEntry, FeatureWiringRow, FeatureWiringState } from './wiringStatus.js'
export {
  describeFeatureWiring,
  describeFullFeatureWiring,
  FEATURE_WIRING,
  FULL_FEATURE_WIRING,
  fullWiredFeatureCount,
  wiredFeatureCount,
} from './wiringStatus.js'
