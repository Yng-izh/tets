/**
 * F01–F15 的**接线状态表**（W14-01）。
 *
 * 为什么需要一张表而不是「装配时逐项 try」：`featurePorts.ts` 的形状是从各模块公开入口
 * 推出来的，能编译过只说明「形状对得上」，不说明「背后有实现」。这张表回答的是更朴素的问题：
 * **这 15 个用例组，今天到底有几个能真接上、剩下的还缺什么。**
 *
 * 三种状态，语义不重叠：
 *   · `wired`        —— 本包提供了真实适配（`apps/mobile/src/shell/adapters/*`），能落真存储/真网络；
 *   · `needs-adapter` —— 领域用例已交付（W13），但缺一份适配（多半要宿主能力或另一个模块的投影），
 *                        `needs` 写清缺什么、该谁补；
 *   · `out-of-scope` —— 本包不接（属别的阶段），同样写清原因，避免「没写 = 忘了」。
 *
 * **这张表不参与运行时判定**：装配仍然以 `featurePorts.assertFeaturePorts` 为准（fail-closed）。
 * 表只用于诊断页、报告与单测（「能力六项/feature 十五项的可用性必须与装配结果一致」）。
 */
import type { MobileFeatureKey } from '../featurePorts.js'

export type FeatureWiringState = 'wired' | 'needs-adapter' | 'out-of-scope'

export type FeatureWiringEntry = {
  readonly state: FeatureWiringState
  /** 已接时的提供者（文件 + 导出名）；未接为 null。 */
  readonly provider: string | null
  /** 还缺什么（`wired` 时写「无」，其余写具体前置）。 */
  readonly needs: string
}

const WIRED = (provider: string): FeatureWiringEntry => ({ state: 'wired', provider, needs: '无' })
const NEEDS = (needs: string): FeatureWiringEntry => ({ state: 'needs-adapter', provider: null, needs })

export const FEATURE_WIRING: Readonly<Record<MobileFeatureKey, FeatureWiringEntry>> = {
  accounts: NEEDS(
    '网关已接（adapters/accounts.ts:createMobileAccountGateway）；仍缺 SessionStorePort / AccountCachePort 的落地' +
      '（token 与模型 Key 槽需安全存储 + 切号清缓存），缺了就不许当成「账号能用」',
  ),
  announcements: WIRED('adapters/announcements.ts:createRemoteAnnouncementPort + createAnnouncementReadStore'),
  attachments: WIRED('adapters/attachmentDeps.ts:createMobileAttachmentDeps（attachmentRepository + message_attachments）'),
  chat: NEEDS('缺 ChatPorts 的传输/轮次注册表接线：SSE 客户端在 src/services/api，尚未有移动端适配；chat 域用例已就绪'),
  dataProtection: NEEDS(
    '缺恢复点目录（RecoveryPointCatalog）：生产实现是 services/chat/backup.ts 的 openRestoreRuntime（依赖 IDB/还原运行时），' +
      '本包无对应适配；catalog 拿不到就不许报「有备份」',
  ),
  feedback: NEEDS('缺预览/提交端口的实现（脱敏 + 诊断采集 + 运输），W13 未交付对应 infrastructure'),
  history: NEEDS('缺导出读口与导入事务的存储适配（依赖会话仓储的整库读与导入任务表），尚未接线'),
  memory: NEEDS(
    '派生存储已接（adapters/memoryDeps.ts），但原文只读端口 TranscriptPort 需要一个「会话消息 → 原文轮次」的投影，' +
      '尚未实现（原文归会话存储）',
  ),
  messages: NEEDS('缺 SessionExistencePort / MessageIdPort 的实现：需要基于会话仓储的存在性查询与 id 源'),
  models: NEEDS('缺渠道目录 / 凭证 / 探活传输的适配（探活走 NetworkPort，目录与当前选择存储未接）'),
  purchases: NEEDS('缺订单网关与台账的适配（消费网关商业端点尚无移动端接线）'),
  sessions: WIRED('adapters/sessionStore.ts:createMobileSessionStore（infrastructure/storage/sqlite 仓储收窄）'),
  settings: NEEDS('缺键值存储端口（SettingsStorePort 的 read/write/erase）适配：需要一个跨会话的键值介质'),
  updates: WIRED('adapters/updates.ts:createReleaseManifestPort（services/updateManifest.fetchManifest）'),
  wallet: NEEDS('缺余额网关与投影存储的适配（服务端投影 + wallet_cache 表），尚未接线'),
}

export type FeatureWiringRow = FeatureWiringEntry & { readonly feature: MobileFeatureKey; readonly wired: boolean }

/** W15-02：补齐剩余 11 个适配器后的全量 15/15 接线表。 */
export const FULL_FEATURE_WIRING: Readonly<Record<MobileFeatureKey, FeatureWiringEntry>> = {
  accounts: WIRED('adapters/accounts.ts:createMobileAccountsDeps（createMobileAccountGateway + createMobileAccountSessionStore + createAccountCache）'),
  announcements: WIRED('adapters/announcements.ts:createRemoteAnnouncementPort + createAnnouncementReadStore'),
  attachments: WIRED('adapters/attachmentDeps.ts:createMobileAttachmentDeps（attachmentRepository + message_attachments）'),
  chat: WIRED('adapters/chatDeps.ts:createMobileChatDeps（createChatRoundRegistry + createMobileChatTransport + canContinueReply）'),
  dataProtection: WIRED('adapters/dataProtectionDeps.ts:createMobileDataProtectionDeps（createPrivateDirBackupAdapter + RecoveryPointCatalog）'),
  feedback: WIRED('adapters/feedbackDeps.ts:createMobileFeedbackDeps（createMobileFeedbackRedactor + createMobileFeedbackSubmitPort）'),
  history: WIRED('adapters/historyDeps.ts:createMobileHistoryDeps（sessionToArchiveSession + ImportTransaction + ProtectionPort）'),
  memory: WIRED('adapters/memoryDeps.ts:createMobileMemoryDeps（createSessionTranscriptPort + createSqlDerivedMemoryStore）'),
  messages: WIRED('adapters/messagesDeps.ts:createMobileMessagesDeps（createSessionExistencePort）'),
  models: WIRED('adapters/modelsDeps.ts:createMobileModelsDeps（createMobileProviderCatalog + createMobileCredentialsPort + createMobileProbeTransport）'),
  purchases: WIRED('adapters/purchasesDeps.ts:createMobilePurchasesDeps（createMobileOrderGateway + createLedger）'),
  sessions: WIRED('adapters/sessionStore.ts:createMobileSessionStore（infrastructure/storage/sqlite 仓储收窄）'),
  settings: WIRED('adapters/settingsDeps.ts:createMobileSettingsDeps（createSqlSettingsStore / createStorageSettingsStore）'),
  updates: WIRED('adapters/updates.ts:createReleaseManifestPort（services/updateManifest.fetchManifest）'),
  wallet: WIRED('adapters/walletDeps.ts:createMobileWalletDeps（createMobileWalletGateway + createSqlBalanceProjectionStore）'),
}

/** 被接上的 feature 数量（诊断页一句「15 个里有几个真接上了」）。 */
export const describeFeatureWiring = (): readonly FeatureWiringRow[] =>
  (Object.keys(FEATURE_WIRING) as MobileFeatureKey[]).map((feature) => ({
    feature,
    ...FEATURE_WIRING[feature],
    wired: FEATURE_WIRING[feature].state === 'wired',
  }))

export const wiredFeatureCount = (): number => describeFeatureWiring().filter((row) => row.wired).length

/** W15-02 全量装配的 15/15 接线状态清单。 */
export const describeFullFeatureWiring = (): readonly FeatureWiringRow[] =>
  (Object.keys(FULL_FEATURE_WIRING) as MobileFeatureKey[]).map((feature) => ({
    feature,
    ...FULL_FEATURE_WIRING[feature],
    wired: FULL_FEATURE_WIRING[feature].state === 'wired',
  }))

export const fullWiredFeatureCount = (): number => describeFullFeatureWiring().filter((row) => row.wired).length
