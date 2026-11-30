/**
 * W15-02 子项 C：移动端一键生产级装配器（`assembleFullMobileEnvironment`）。
 *
 * 把 4 个 `PORT_SLOTS`（`sqlite`、`legacy-idb`、`host-ports`、`native-adapters`）
 * 与全部 15 个 `FeaturePorts`（F01–F15）一次性组装成完整的 `RootEnvironment`，
 * 可直接传给 `composeRoot(env)` 或作为 `runStartupSequence({ load })` 的加载器。
 *
 * 边界纪律：
 *   · 零静态宿主依赖（不 import `expo-*` / `react-native`）；
 *   · 所有宿主端口（`driver`、`network`、`secureStore`、`files`、`adapters`、`baseUrl`）
 *     一律由参数注入，因此裸 Node 单测用 `createMemorySqliteDriver()` + 内存端口即可 100% 跑通。
 */
import type { UpdateInstallerPort } from '../../../../../src/features/updates/index.js'
import {
  createRevisionStore,
  type RevisionStore,
  type SqliteDriverPort,
} from '@jingluo/infrastructure/storage/sqlite'
import type { SourceSnapshot } from '../../../../../src/services/chat/storage/migration/launch.js'
import type {
  Checksum,
  Clock,
  IdSource,
  SnapshotPort,
  SourcePort,
  StorageWitness,
  TargetPort,
  TextStore,
} from '@jingluo/contracts/migration'
import type { HashFn } from '../../../../../src/services/chat/protection/types.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import type { ContentAddressedStorePort, DurableFilePort, FilePort } from '@jingluo/contracts/files'
import type { SecureStorePort } from '@jingluo/contracts/security'
import type { CapabilityReport, MobilePlatform, PlatformPorts, RootEnvironment } from '../composeRoot.js'
import type { FeaturePorts } from '../featurePorts.js'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import {
  DEFAULT_BACKUP_KDF_VERSION,
  createBackupCrypto,
  refreshBackupCryptoCapability,
  type BackupCryptoCapability,
} from '@jingluo/infrastructure/backup/crypto'
import {
  BACKUP_KEY_RECORD_SCHEMA,
  createBackupKeyStore,
  keyRefOfRecord,
  stringifyBackupKeyRecord,
} from '@jingluo/infrastructure/backup/key-store'
import {
  BACKUP_KEY_STORE_KEY,
  BACKUP_KEY_STORE_KEY_V1,
  createMigratingSecureStoreKeyPorts,
  type NativeAesGcmHost,
} from '@jingluo/infrastructure/crypto/native'
import { createContentAddressedStore } from '@jingluo/infrastructure/filesystem/content-store'
import { DEFAULT_BACKUP_DIR } from '@jingluo/infrastructure/backup/private-dir'
import {
  assembleMobilePorts,
  createPortRegistry,
  type EnvironmentSeed,
  type LegacyIdbSlotPorts,
  type PortRegistry,
  type PortSlot,
  type SqliteSlotPorts,
} from '../featureWiring.js'
import { createAccountScopeHandles, createScopedSessionStore, requireAccountScopeStorage } from '../accountScopeGuard.js'
import { createSqliteScopeOwnership } from '@jingluo/infrastructure/storage/tombstone'
import { createMobileAccountsDeps, type MobileTokenSource } from './accounts.js'
import {
  createMobileTombstoneStore,
  createScopedTombstoneReadPort,
  type TombstoneReadPort,
} from '../deletionTombstoneWiring.js'
import {
  ANNOUNCEMENT_READ_KEY,
  createAnnouncementGateBookStore,
  createAnnouncementReadStore,
  createRemoteAnnouncementPort,
} from './announcements.js'
import { createMobileAttachmentDeps, type MobileAttachmentDepsInput } from './attachmentDeps.js'
import { createMobileTitleGenerator } from './autoTitleDeps.js'
import { createMobileChatDeps } from './chatDeps.js'
import { chatRequestPreferences } from './chatRequestPreferences.js'
import {
  DEFAULT_RESTORE_STAGING_DIR,
  SNAPSHOT_DRAFTS_DOC,
  SNAPSHOT_MEMORIES_DOC,
  SNAPSHOT_META_DOC,
  SNAPSHOT_SETTINGS_DOC,
  createMobileBackupCrypto,
  createMobileDataProtectionDeps,
  scopeKeyOf,
  type BackupKeyRef,
  type MobileBackupCrypto,
  type MobileSnapshotSources,
  type SnapshotRevisionPort,
} from './dataProtectionDeps.js'
import { createMobileFeedbackDeps } from './feedbackDeps.js'
import {
  createMobileHistoryDeps,
  settlePendingImport as settlePendingImportAtBoot,
  type ImportSettlement,
} from './historyDeps.js'
import { createMobileMemoryDeps } from './memoryDeps.js'
import { createMobileMessagesDeps } from './messagesDeps.js'
import { createMobileModelsDeps } from './modelsDeps.js'
import { createMobilePurchasesDeps } from './purchasesDeps.js'
import { createMobileSessionStore } from './sessionStore.js'
import { createMobileSettingsDeps, createSqlSettingsStore } from './settingsDeps.js'
import { createMobileStorageSummaryDeps } from './storageSummaryDeps.js'
import type { ExportCacheIo } from '../../presentation/data-protection/exportCacheSweep.js'
import type { StorageSummaryPort } from '../../presentation/data-protection/storageSummaryPort.js'
import { createMemoryStorage, createWriteThroughStorage, type StorageLike } from './storage.js'
import { GATE_BOOK_STORAGE_KEY } from '../../../../../src/features/announcements/index.js'
import { createReleaseManifestPort } from './updates.js'
import { createMobileWalletDeps } from './walletDeps.js'
import type { LegacyIdbProbePort } from './legacyIdbProbe.js'
import { legacySnapshotFromProbe } from '../composeRoot.js'
import {
  createBackupScheduler,
  decideManifestCommitState,
  type BackupRunnerPort,
  type BackupSchedulerPort,
  type PersistedSchedulerState,
  type ScheduledBackupPoint,
  type SchedulerLifecyclePort,
  type SchedulerTimerPort,
} from '@jingluo/core/data-protection'
import {
  createOperationLog,
  type OperationLog,
  type OperationLogStore,
} from '@jingluo/infrastructure/storage/outbox/operationLogJournal'
import {
  createBackupSchedulerExecutor,
  type BackupIdentityFacts,
  type BackupSchedulerExecutor,
} from '@jingluo/infrastructure/storage/outbox/backupSchedulerExecutor'
import {
  runFileObjectsMigration,
  type FileObjectsMigrationRun,
  type MigrationProtectionPort,
} from '@jingluo/infrastructure/storage/sqlite/migrateFileObjects'
import type {
  BackupManifest,
  BackupSetInput,
  PrivateDirBackupAdapter,
} from '@jingluo/infrastructure/backup/private-dir'

const MIGRATION_TEXT_KEY_PREFIX = 'jingluo.migration.text:'
const MIGRATION_WITNESS_KEY = 'jingluo.migration.witness.v1'

/** 基于 `settings` 表的键值 `TextStore`（用于迁移 journal 与状态文件）。 */
export const createSqlTextStore = (
  driver: SqliteDriverPort,
  namespace: string,
  now: () => number = Date.now,
): TextStore => {
  const settingsStore = createSqlSettingsStore(driver, now)
  const keyOf = (key: string): string => `${MIGRATION_TEXT_KEY_PREFIX}${namespace}:${key}`
  return {
    read: async (key: string): Promise<string | undefined> => {
      const value = await settingsStore.read(keyOf(key))
      return value === null ? undefined : value
    },
    write: async (key: string, text: string): Promise<void> => {
      await settingsStore.write(keyOf(key), text)
    },
  }
}

/** 基于 ` driver` 与 `settings` 表的默认 `SqliteSlotPorts`（含 staging 存储与第二见证人）。 */
export const createDefaultSqliteSlotPorts = (
  driver: SqliteDriverPort,
  now: () => number = Date.now,
): SqliteSlotPorts => {
  const settingsStore = createSqlSettingsStore(driver, now)
  const stagedBuckets = new Map<string, Map<string, Record<string, unknown>>>()

  const readWitness = async (): Promise<StorageWitness> => {
    const raw = await settingsStore.read(MIGRATION_WITNESS_KEY)
    if (raw === null || raw.trim() === '') {
      return { committedAt: '', hasData: false }
    }
    try {
      const parsed = JSON.parse(raw) as StorageWitness
      return {
        committedAt: typeof parsed.committedAt === 'string' ? parsed.committedAt : '',
        hasData: parsed.hasData === true,
        ...(typeof parsed.migratedFrom === 'string' ? { migratedFrom: parsed.migratedFrom } : {}),
      }
    } catch {
      return { committedAt: '', hasData: false }
    }
  }

  const target: TargetPort = {
    ensureStore: async (name) => {
      if (!stagedBuckets.has(name)) {
        stagedBuckets.set(name, new Map())
      }
    },
    writeAll: async (name, rows) => {
      const bucket = stagedBuckets.get(name) ?? new Map<string, Record<string, unknown>>()
      for (const row of rows) {
        const id = String(row.id ?? row.key ?? '')
        bucket.set(id, row)
      }
      stagedBuckets.set(name, bucket)
    },
    count: async (name) => stagedBuckets.get(name)?.size ?? 0,
    readIds: async (name) => [...(stagedBuckets.get(name)?.keys() ?? [])],
    witness: () => readWitness(),
    markCommitted: async (input) => {
      await settingsStore.write(
        MIGRATION_WITNESS_KEY,
        JSON.stringify({
          committedAt: String(input.at),
          migratedFrom: String(input.fromVersion),
          hasData: true,
        }),
      )
    },
    close: async () => {
      await driver.close()
    },
  }

  return {
    target,
    witness: readWitness,
    journalStore: createSqlTextStore(driver, 'journal', now),
    stateStore: createSqlTextStore(driver, 'state', now),
  }
}

/**
 * 旧库探测的三态（P0-06）：**只有 `absent` 允许走「建空库」这条路**。
 *
 * 旧实现在「没注入真实旧库端口」时返回 `{ available: true, version: 12, recordCount: 0 }`
 * —— 这是**编造的事实**：把「没人告诉我」说成了「确认没有旧数据」。而
 * `app/_layout.tsx` 当时确实没注入真实端口，于是老用户升到这一版会被判成 `fresh-install`，
 * F15 的初始化路径把空库建起来，旧 IDB 里的会话/消息就此被当成「本来就没有」。
 * 这不是「少迁一次」，是**静默覆盖用户历史**，而且事后无法从新库里看出少过什么。
 *
 * 三态必须区别对待，且**无法确认时失败关闭**：
 *   · `absent`  —— 探测成功且确实为空（有 `available: true` 的真快照）→ 允许初始化空库；
 *   · `present` —— 探测到旧库（任何版本、任何记录数）→ 必须迁移，不许建空库；
 *   · `unknown` —— **无法确认**（没人探测 / 探测抛错 / 宿主不支持）→ 禁止建空库，
 *                  进入安全模式，并把真实原因原样上报（`reason`，同时写进快照的
 *                  `unavailableReason`），不许压成一句「启动失败」。
 *
 * 失败关闭的落点不是「调用方记得别建库」：`SourceSnapshot.available = false` 会让
 * `classifyLaunch` 在**第 4 步**就 refuse（`legacy-store-unreadable`，
 * `mayInitializeEmptyDatabase = false`），boot 状态机因此根本没有「初始化空库」这条边。
 *
 * 口径：宁可让用户看到一句「需要重新验证历史数据」，也不能把老库当空库覆盖。
 */
export type LegacyProbeState =
  | { readonly kind: 'absent'; readonly version: number; readonly recordCount: number }
  | { readonly kind: 'present'; readonly version: number; readonly recordCount: number }
  | { readonly kind: 'unknown'; readonly reason: string }

/** 未知态的原因码：不是「这一次读失败」，而是「这台机器上没人去读过」。 */
export const LEGACY_PROBE_UNPROBED_REASON = 'legacy-store-unprobed'

/** 未验证的快照原因码（`available: true` 但没有探测结论时用）。 */
export const LEGACY_PROBE_UNKNOWN_REASON = 'legacy-store-probe-unknown'

/**
 * 未知态下去读旧库：**必须炸**，绝不返回「空库」的假事实。
 *
 * 为什么 throw 而不是 `return []`：`readAll() → []` 等于告诉迁移器「旧库是空的，迁完收工」，
 * 而 `count() → 0` 会把 `recordCount` 喂成 0 —— 那正是这次要修的那个 bug 的另一种写法。
 * 端口层面拒绝服务，比在调用方逐处记得「先判断未知态」可靠。
 */
export class LegacyProbeUnavailableError extends Error {
  readonly method: string

  constructor(method: string) {
    super(`旧库状态未知（未注入只读探测口）：禁止调用 source.${method}() —— 未探测 ≠ 旧库为空`)
    this.name = 'LegacyProbeUnavailableError'
    this.method = method
  }
}

/**
 * 带三态探测口的旧库端口：在 `LegacyIdbSlotPorts` 之上多加一个 `probe()`。
 *
 * 为什么另开一个字段而不是改 `LegacyIdbSlotPorts` 的形状：那份端口合同在
 * `featureWiring.ts`（别的切片在改）。这里是**结构性扩展**，装配层仍然把它当
 * `LegacyIdbSlotPorts` 用；没实现 `probe()` 的旧端口由 `probeLegacySlot()` 用
 * `sourceSnapshot()` 翻成三态，读不了就是 `unknown`，绝不默认成 `absent`。
 */
export type LegacyIdbSlotPortsWithProbe = LegacyIdbSlotPorts & {
  readonly probe: () => Promise<LegacyProbeState>
}

const unknownLegacySource = (): SourcePort => {
  const refuse = (method: string) => async (): Promise<never> => {
    throw new LegacyProbeUnavailableError(method)
  }
  return {
    version: refuse('version'),
    storeNames: refuse('storeNames'),
    count: refuse('count'),
    readAll: refuse('readAll'),
    // close 不读任何事实，未知态下也允许（装配/释放路径不该因为「没探测」而漏关句柄）。
    close: async () => {},
  }
}

/**
 * 未注入真实旧库端口时的**未知态**占位（P0-06）。
 *
 * 三件事一件都不做：不谎报 `available`、不谎报 `version: 12`、不谎报「0 条记录」。
 * `sourceSnapshot()` 如实回 `available: false` + `legacy-store-unprobed`，于是
 * F15 判定 refuse + 安全模式，用户看到的是「历史数据需要重新验证」，而不是一个
 * 被当成新装的空库。
 *
 * `recordCount` 在 `SourceSnapshot` 合同里是必填 number，这里给 0 只是**形状占位**：
 * `classifyLaunch` 在 `available === false` 的第 4 步就 return，永远读不到它
 * （见 `packages/infrastructure/src/migration/boot/launch.ts`）。别把这里的 0 当成事实。
 */
export const createEmptyLegacyIdbSlotPorts = (): LegacyIdbSlotPortsWithProbe => {
  const source = unknownLegacySource()
  const probe = async (): Promise<LegacyProbeState> => ({
    kind: 'unknown',
    reason: LEGACY_PROBE_UNPROBED_REASON,
  })
  const sourceSnapshot = async (): Promise<SourceSnapshot> => ({
    available: false,
    recordCount: 0,
    unavailableReason: LEGACY_PROBE_UNPROBED_REASON,
    // 探测结论与 fix-D 的六态词汇（`LEGACY_PROBE_STATUSES`）同一套：`not-probed` 是「说不清」，
    // 只能流向 `unknown` 拒启动；能支撑 `confirmed-fresh` 的只有 `not-found`。两处都写明，
    // 是因为 `available` 与 `probe` 各自都能独立拦住「建空库」（launch.ts 的第 4、5 条）。
    probe: 'not-probed',
  })
  return { source, sourceSnapshot, probe }
}

/**
 * 只有**确认本机没有旧库**时才用这个（例如 Web 端全新安装、或探测口明确回了空库）。
 *
 * 它与 {@link createEmptyLegacyIdbSlotPorts} 的区别就是整个 P0-06：那个是「不知道」，
 * 这个是「知道，而且确实是空的」。调用方必须自己拿到证据才配用这一个 —— 名字里写
 * `Absent` 就是为了让「随手用它让启动跑起来」在 code review 里一眼看见。
 */
export const createAbsentLegacyIdbSlotPorts = (
  version: number,
  storeNames: readonly string[] = ['sessions'],
): LegacyIdbSlotPortsWithProbe => {
  const source: SourcePort = {
    version: async () => version,
    storeNames: async () => storeNames,
    count: async () => 0,
    readAll: async () => [],
    close: async () => {},
  }
  const probe = async (): Promise<LegacyProbeState> => ({ kind: 'absent', version, recordCount: 0 })
  const sourceSnapshot = async (): Promise<SourceSnapshot> => ({
    available: true,
    version,
    recordCount: 0,
    // `not-found` 是**正面结论**（探测真的跑完、清单里确实没有这个库），也是唯一能支撑
    // `confirmed-fresh` 的取值。这里敢写它，前提是调用方自己拿到了证据。
    probe: 'not-found',
  })
  return { source, sourceSnapshot, probe }
}

/**
 * 把真实探测口包成旧库端口（P0-06）：**探测结论是唯一事实来源**。
 *
 * `sourceSnapshot()` 走 `legacySnapshotFromProbe()`（`composeRoot` 的唯一翻译点），
 * 于是判定看到的是 `probe: 'ok' / 'not-found' / 'capability-blocked' …`，而不是一句「有/没有」：
 *   · `ok`（哪怕 0 条）→ `available: true` + `probe: 'ok'` ⇒ `legacy-readable`，**必须迁移**；
 *   · `not-found` → `available: true` + `probe: 'not-found'` ⇒ 唯一能支撑 `confirmed-fresh` 的取值；
 *   · 其余（探测失败 / 没通道 / 读不懂）→ `available: false` + 真实原因 ⇒ 拒绝建空库。
 *
 * `source` 仍然是「未知态拒绝读取」：探测口不读行，真正的只读源必须由 `legacySource` 给。
 */
const legacySlotFromProbe = (probe: LegacyIdbProbePort): LegacyIdbSlotPortsWithProbe => {
  const probeState = async (): Promise<LegacyProbeState> => {
    const result = await probe.probe()
    const snapshot = legacySnapshotFromProbe(result)
    if (snapshot.available === true) {
      // 探到了（含空旧库）：只有 `not-found` 算「确认没有」，其余一律「有，必须迁」。
      const version = snapshot.version ?? 0
      return snapshot.probe === 'not-found'
        ? { kind: 'absent', version, recordCount: 0 }
        : { kind: 'present', version, recordCount: snapshot.recordCount }
    }
    return { kind: 'unknown', reason: snapshot.unavailableReason ?? result.status }
  }
  return {
    source: unknownLegacySource(),
    sourceSnapshot: async () => legacySnapshotFromProbe(await probe.probe()),
    probe: probeState,
  }
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/**
 * 把任意旧库端口翻成三态（P0-06 的唯一入口）。
 *
 * 顺序即优先级，任何一步拿不到事实都算 `unknown`，**绝不默认成 `absent`**：
 *   1. 端口自己有 `probe()` → 直接用它的结论（真实现应当给这个，别让装配层猜）；
 *   2. 否则读 `sourceSnapshot()`：`available: false` / 抛错 → `unknown`（附真实原因）；
 *      `available: true` 且 `recordCount > 0` → `present`；`available: true` 且 0 条 → `absent`。
 */
export const probeLegacySlot = async (slot: LegacyIdbSlotPorts): Promise<LegacyProbeState> => {
  const withProbe = slot as Partial<LegacyIdbSlotPortsWithProbe>
  if (typeof withProbe.probe === 'function') {
    try {
      return await withProbe.probe()
    } catch (error) {
      return { kind: 'unknown', reason: reasonOf(error) }
    }
  }
  let snapshot: SourceSnapshot
  try {
    snapshot = await slot.sourceSnapshot()
  } catch (error) {
    return { kind: 'unknown', reason: reasonOf(error) }
  }
  if (snapshot.available !== true) {
    return { kind: 'unknown', reason: snapshot.unavailableReason ?? LEGACY_PROBE_UNKNOWN_REASON }
  }
  const version = snapshot.version ?? 0
  return snapshot.recordCount > 0
    ? { kind: 'present', version, recordCount: snapshot.recordCount }
    : { kind: 'absent', version, recordCount: 0 }
}

/** 三态 → 装配动作。`allow-initialize` 只属于 `absent`，这是 P0-06 的全部要点。 */
export type LegacyProbeAction = 'allow-initialize' | 'require-migration' | 'enter-safe-mode'

export const legacyProbeAction = (state: LegacyProbeState): LegacyProbeAction => {
  if (state.kind === 'absent') {
    return 'allow-initialize'
  }
  return state.kind === 'present' ? 'require-migration' : 'enter-safe-mode'
}

/** 上报用的原因：只有未知态有（`absent` / `present` 都是确认过的事实，没有「读不了」可言）。 */
export const legacyProbeReason = (state: LegacyProbeState): string | null =>
  state.kind === 'unknown' ? state.reason : null

/**
 * 二进制摘要：**标准 SHA-256**（FIPS 180-4）。
 *
 * 为什么不能「长度够就算」：这个摘要被当成用户数据的身份用 —— 迁移对账拿它逐条判断
 * 「源库这条到底迁过去了没有」，备份完整性拿它判断「这个包能不能恢复」，附件去重拿它当
 * 内容寻址主键（`file_objects.sha256`）。算法不等价的后果不是「精度差一点」，而是
 * 对账把没迁的判成迁了、坏包判成好包、两份不同文件被当成同一份（碰撞即数据错乱），
 * 而且全都在用户看不见的地方发生。所以这里只允许两种实现：平台 WebCrypto 的 SHA-256，
 * 或者 `@jingluo/infrastructure/crypto/sha256` 的同一算法纯 TS 实现。**没有任何
 * 「哈希风格」的降级分支** —— 之前那个八路 FNV-1a 分支已经整段删除，别再请回来。
 *
 * 签名保持异步（现有调用方 `HashFn` / `Checksum` / `chatAttachmentParser` 都按 Promise 用），
 * 纯 TS 分支是同步算完直接返回。
 */
export const fallbackSha256Hex = async (bytes: Uint8Array): Promise<string> => {
  // 先拷一份：`subtle.digest` 只吃 `BufferSource`，而调用方给的可能是共享缓冲上的视图；
  // 拷一份也顺手保证「算摘要」不会看见调用方后续的就地改写。
  const own = new Uint8Array(bytes.byteLength)
  own.set(bytes)
  const subtle = globalThis.crypto?.subtle
  if (subtle !== undefined) {
    try {
      const digest = await subtle.digest('SHA-256', own)
      let hex = ''
      for (const byte of new Uint8Array(digest)) {
        hex += byte.toString(16).padStart(2, '0')
      }
      return hex
    } catch {
      // 某些宿主上 `subtle` 存在但 reject（非安全上下文 / 权限受限）。这时候换的是**实现**，
      // 不是算法：下面这份纯 TS 算出来的值必须与上面逐字相等。
    }
  }
  return sha256Hex(own)
}

const utf8ToBytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/**
 * 内容寻址原件仓的绑定（P0-02）。**会话仓储与附件仓储共用这一份** `{ store, scopeId }`。
 *
 * 为什么必须是同一个对象：`file_objects` 行里记的是「仓内路径 + 作用域摘要」。两个入口各自绑一次，
 * 同一个附件就会被写进两个作用域，读回时找不到（修复前那个 `NO-FALLBACK` 报错就是这条）。
 *
 * 为什么 `scopeId` 是**取值器**而不是字符串（P0-06 串味）：装配发生在 boot，那时活动 scope 必然
 * 还是游客；把 `accounts.readAccountId()` 在装配时求值成字符串，等于把「游客作用域」**冻结**进
 * 两个仓储 —— 用户登录 / 切号之后，内容寻址仓仍按旧的 `scopeHash` 分树，于是同一个附件在不同
 * 账号下会命中同一份对象（跨账号去重命中）。所以这里存的是读取函数，`scopeId` 用 getter
 * **每次取用时现读**：仓的 `putObject` / `getObjectBytes` / `verifyObject` 都是在调用时读
 * `binding.scopeId`，因此两侧拿到的永远是「这一刻的活动 scope」，且是同一个来源
 * （同一个 `accounts.readAccountId()`），不会再出现一侧新建仓、一侧旧 scope 的半迁移。
 *
 * 为什么可能返回 `undefined`：仓的 `putObject` 要求 `DurableFilePort`（`writeAtomic` / `stat`），
 * 而装配入参只有 `FilePort`。拿非原子端口硬凑一个仓，等于「假装落盘」—— 所以没注入
 * `durableFiles` 时**两个仓储一起走兼容窗口内的老路径**（原件仍进 `file_objects.bytes`），
 * 宁可两边都不绑，也不做「一边仓、一边列」的半迁移。
 */
type MobileObjectBinding = NonNullable<NonNullable<MobileAttachmentDepsInput['options']>['objects']>

export const createMobileObjectBinding = (
  input: Pick<FullMobileHostInput, 'durableFiles'>,
  deps: { readonly hash: HashFn; readonly now: () => number; readonly readScopeId: () => string },
): MobileObjectBinding | undefined => {
  const files = input.durableFiles
  if (files === undefined) {
    return undefined
  }
  return {
    store: createContentAddressedStore({ files, now: deps.now, hash: deps.hash }),
    // 刻意用 getter：值在**每次取用**时求值（不是装配时求值），见上面的注释。
    get scopeId(): string {
      return deps.readScopeId()
    },
  }
}

/** 墓碑的一条记录（只取本层要用的两列；形状与 `deletionContract.DeletionTombstone` 对齐）。 */
export type TombstoneRecord = {
  readonly kind: string
  readonly objectId: string | null
}

/**
 * 旧墓碑后端（Web IDB `chat-demo-deletion@v1`）在迁移登记里的稳定标识：
 * 同一个后端必须给同一个 id，否则每次启动都会被当成「没迁过的源」重跑一遍。
 */
export const LEGACY_TOMBSTONE_SOURCE_ID = 'idb:chat-demo-deletion@v1'

/**
 * 备份加密密钥引用在 SecureStore 里的**上一代**键名（只存「口令 + 盐 + 版本号」，不存派生后的 KEK）。
 *
 * S02-3 起**当前代**是 `@jingluo/infrastructure/crypto/native` 的 {@link BACKUP_KEY_STORE_KEY}（v2）。
 * v1 这个名字保留下来有两个用处，都不是「还能写」：
 *   · 装配层做 v1 → v2 迁移时要指名源键；
 *   · 既有用例按 v1 键观测「旧记录**没有被改坏、也没有被删**」。
 * 直接换键不迁移 = 老用户的密钥读不到 = 旧备份永久打不开，所以迁移（复制 + 回读校验 + v1 保留）
 * 是必须的，见 `createMigratingSecureStoreKeyPorts`。
 */
export const BACKUP_KEY_REF_STORE_KEY = BACKUP_KEY_STORE_KEY_V1
/** 首次生成时写入的密钥版本号（轮换 = 换版本号；旧备份按头里记的版本仍可解）。 */
export const BACKUP_KEY_REF_VERSION = 1
const BACKUP_KEY_PASSPHRASE_BYTES = 32
const BACKUP_KEY_SALT_BYTES = 16

const toHex = (bytes: Uint8Array): string => {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

const HEX_PAIR = /^[0-9a-f]{2}$/

/** 十六进制 → 字节；长度为奇数或含非十六进制字符时返回 `null`（不猜、不截断）。 */
const fromHex = (hex: string): Uint8Array | null => {
  if (hex.length === 0 || hex.length % 2 !== 0) {
    return null
  }
  const out = new Uint8Array(hex.length / 2)
  for (let index = 0; index < out.length; index += 1) {
    const pair = hex.slice(index * 2, index * 2 + 2)
    if (!HEX_PAIR.test(pair)) {
      return null
    }
    out[index] = Number.parseInt(pair, 16)
  }
  return out
}

/** 宿主 `crypto.getRandomValues`（缺省随机源；WebCrypto / Web 宿主就是它）。 */
const hostRandomBytes = (byteLength: number): Uint8Array => {
  const host = (globalThis as { crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array } }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    throw new Error('宿主没有 crypto.getRandomValues')
  }
  const bytes = new Uint8Array(byteLength)
  host.getRandomValues(bytes)
  return bytes
}

/**
 * CSPRNG 随机字节（十六进制）。拿不到随机源就**抛**：不许用固定值/时间戳凑一把钥匙（P0-04）。
 *
 * 随机源**由调用方给**（`randomSource`），生产注入的是**本次选中的加密引擎**的 `randomBytes`
 * （原生 `react-native-quick-crypto` / 已自检过的 WebCrypto）。为什么不能只认宿主
 * `globalThis.crypto`：Hermes 上没有这个全局对象，于是「引擎自检通过、密钥却造不出来」——
 * 真机现场（2026-11-30，emulator-5570 / API 30，release 包）表现为
 * `备份加密密钥生成失败（口令）：宿主没有 crypto.getRandomValues` ⇒ 装配失败关闭 ⇒
 * 首启选择之后仍停在救生页。引擎的 CSPRNG 已经在能力自检里验过（两次取样必须不同），
 * 用它生成口令/盐与用它生成 nonce 是同一份可信随机源。
 */
const randomHex = (
  byteLength: number,
  purpose: string,
  randomSource: (length: number) => Uint8Array = hostRandomBytes,
): string => {
  let bytes: Uint8Array
  try {
    bytes = randomSource(byteLength)
  } catch (error) {
    throw new Error(
      `备份加密密钥生成失败（${purpose}）：拿不到 CSPRNG 随机源（${reasonOf(error)}），` +
        '拒绝用非随机值凑密钥，也拒绝降级为明文备份（P0-04）',
    )
  }
  if (bytes.length !== byteLength) {
    throw new Error(
      `备份加密密钥生成失败（${purpose}）：随机源返回 ${bytes.length} 字节（期望 ${byteLength}），` +
        '拒绝截断或补齐（P0-04）',
    )
  }
  return toHex(bytes)
}

/**
 * 备份加密的**密钥来源 + 启动自检**（P0-04）。
 *
 * 三条口径：
 *   · **只存引用**：口令与盐以引用形式落 SecureStore（`jingluo.backup.keyRef.v1`），派生出来的
 *     KEK 不落盘、不进日志；
 *   · **密钥经 `createBackupKeyStore` 读**（`packages/infrastructure/src/backup/key-store.ts`）：
 *     记录带三个版本轴（记录格式 / 密钥轮换 / KDF 参数）。读坏、版本不认识、读不出来 —— 一律
 *     **失败关闭并给真实原因**，绝不「读不到就重建一把」（重建会让已经写出去的备份永久打不开）；
 *   · **能力先自检**（{@link refreshBackupCryptoCapability}）：启动时重探一次宿主是否真能做
 *     PBKDF2 + AES-256-GCM（是跑一遍往返 + 篡改必须被拒，不是 typeof 检查）。不可用 ⇒
 *     装配失败关闭，**绝不降级为明文备份**。
 *
 * 兼容：旧版本写的是**无版本头**的 `{ keyVersion, passphrase, saltHex }`。那不是「损坏」，而是上一代
 * 格式 —— 它的口令与盐都还能用，所以按**同一份材料**补上版本字段后回写（KEK 不变，已经写出去的
 * 备份照样能打开）。只有「材料本身不合法 / 带 schema 却读不出 / JSON 都解不开」才失败关闭。
 *
 * 已知边界（写在代码里，不只写在报告里）：这把密钥是本机生成的；SecureStore 被清掉
 * （换机 / 重装 / 用户清数据）之后**旧备份无法在本机解开**，跨设备恢复需要用户口令（UI 尚未接入）。
 */
export type BackupKeyResolveDeps = {
  readonly secureStore: SecureStorePort
  /** 时钟（首次生成 / 迁移时写 `createdAt`）。缺省 `Date.now`。 */
  readonly now?: () => number
  /**
   * 已解析好的密钥引用（调用方注入）：**仍然要过能力闸门**，只是不读 SecureStore。
   * 给「特殊装机 / 用例显式给密钥」留口，避免出现「绕开闸门」的第二条装配路。
   */
  readonly injected?: BackupKeyRef
  /**
   * CSPRNG 随机源（首次生成口令 / 盐时用）。生产装配注入**本次选中的加密引擎**的`randomBytes`
   * （原生 quick-crypto / 已自检的 WebCrypto）：Hermes 没有 `globalThis.crypto`，
   * 只认宿主 `getRandomValues` 会让「引擎可用、密钥却造不出来」把启动卡在救生页。
   * 缺省 = 宿主 `crypto.getRandomValues`（与引入本字段之前逐字相同的 WebCrypto 行为）。
   */
  readonly randomBytes?: (length: number) => Uint8Array
}

/**
 * 密钥记录存储键的迁移版端口（S02-3）：**读 v2、缺失回退 v1、写 v2**，并额外提供幂等的 `migrate()`。
 *
 * 校验器复用**读侧同一套口径**（`createBackupKeyStore(...).load()`）：只有读得出来的记录才允许
 * 被复制到 v2。读不出来的记录复制过去，等于把「旧记录坏了」洗成「已经迁好了」——
 * 那会把一次可诊断的损坏变成一次静默的损失。
 */
const backupKeyPortsOf = (deps: BackupKeyResolveDeps, now: () => number) =>
  createMigratingSecureStoreKeyPorts({
    store: {
      getItemAsync: (name) => deps.secureStore.get(name),
      setItemAsync: (name, value) => deps.secureStore.set(name, value),
      deleteItemAsync: (name) => deps.secureStore.remove(name),
    },
    now,
    validate: async (record) => {
      const probe = createBackupKeyStore({
        read: async () => record,
        write: async () => {
          throw new Error('密钥记录校验只读：校验路径不许写任何键')
        },
        now,
      })
      const loaded = await probe.load()
      return loaded.ok
        ? { ok: true, detail: '' }
        : { ok: false, detail: `${loaded.issue.code}: ${loaded.issue.detail}` }
    },
  })

const readOrProvisionBackupKeyRef = async (deps: BackupKeyResolveDeps): Promise<BackupKeyRef> => {
  const now = deps.now ?? Date.now
  /**
   * ① 上一代（**无版本头**）记录：原地补头字段。它历史上就写在 v1 键上，所以这一步仍在 v1 上做
   * （换键是第 ② 步的事）—— 口令与盐一个字节都不动，派生出同一把 KEK，旧备份照旧打得开。
   * 记录缺失 / 已是带 schema 的新格式 / 材料不合法时，本函数不写任何东西（返回 `null`）。
   */
  const legacyUpgraded = await migrateLegacyBackupKeyRecord(deps)
  // ② v1 → v2：复制 + 回读校验 + v1 保留（幂等；失败不阻塞下面的读取，读口会回退 v1）。
  const keyPorts = backupKeyPortsOf(deps, now)
  const migration = await keyPorts.migrate()
  if (migration.status === 'source-invalid' || migration.status === 'failed') {
    console.warn(`[boot] 备份密钥键迁移未完成（${migration.status}）：${migration.detail}`)
  }
  // ③ 之后一律按 v2 读（v2 缺失时端口内部回退 v1：旧记录仍然可用）。
  const keyStore = createBackupKeyStore(keyPorts)
  const stored = await keyStore.load()
  if (stored.ok) {
    // 记录合法 ⇒ 按它自己的 `keyVersion` / `kdfVersion` 取引用（不按当前代码的默认值猜）。
    return keyRefOfRecord(stored.record)
  }
  if (stored.issue.code === 'missing') {
    // 只有「存储真的为空」才允许首次生成（`provisionFirstRun` 语义：这不是 ensure）。
    const randomSource = deps.randomBytes
    const passphrase = randomHex(BACKUP_KEY_PASSPHRASE_BYTES, '口令', randomSource ?? hostRandomBytes)
    const saltHex = randomHex(BACKUP_KEY_SALT_BYTES, '盐', randomSource ?? hostRandomBytes)
    const salt = fromHex(saltHex)
    if (salt === null) {
      throw new Error('备份密钥盐编码失败（内部错误）：拒绝带着坏盐继续装配')
    }
    const provisioned = await keyStore.provisionFirstRun({
      passphrase,
      salt,
      keyVersion: BACKUP_KEY_REF_VERSION,
      kdfVersion: DEFAULT_BACKUP_KDF_VERSION,
    })
    if (!provisioned.ok) {
      throw new Error(
        `备份密钥首次生成失败（${provisioned.issue.code}）：${provisioned.issue.detail} —— ${provisioned.issue.remedy}`,
      )
    }
    return keyRefOfRecord(provisioned.record)
  }
  if (legacyUpgraded !== null) {
    // 旧格式升级成功但随后按 v2 / v1 都读不出来（SecureStore 写入即可见性异常）：用刚升级出来的
    // 那份引用继续，别让一次升级把用户挡在启动门外（它本来就指向旧记录里的同一份材料）。
    return legacyUpgraded
  }
  throw new Error(
    `备份密钥不可用（${stored.issue.code}）：${stored.issue.detail} —— ${stored.issue.remedy}`,
  )
}

/**
 * 上一代（无版本头）密钥记录的迁移：**只补版本字段，不换口令、不换盐**。
 *
 * 所以它既不是重建也不是轮换 —— 同一份材料派生同一个 KEK，已经写出去的备份照样能打开。
 * 材料不合法就返回 `null`（交给调用方失败关闭），绝不「顺手生成一把新的」。
 * 写出去之前过一遍 `stringifyBackupKeyRecord`：读取侧与写入侧用同一套校验，坏记录不许落地。
 */
const migrateLegacyBackupKeyRecord = async (deps: BackupKeyResolveDeps): Promise<BackupKeyRef | null> => {
  const raw = await deps.secureStore.get(BACKUP_KEY_REF_STORE_KEY)
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // JSON 都解不开 ≠ 旧格式：交给调用方失败关闭。
    return null
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null
  }
  const legacy = parsed as { schema?: unknown; keyVersion?: unknown; passphrase?: unknown; saltHex?: unknown }
  if (legacy.schema !== undefined) {
    // 带 schema 说明是新格式（只是读不出来）：不是旧格式，不许迁。
    return null
  }
  const salt = typeof legacy.saltHex === 'string' ? fromHex(legacy.saltHex) : null
  if (
    typeof legacy.keyVersion !== 'number' ||
    !Number.isSafeInteger(legacy.keyVersion) ||
    legacy.keyVersion < 0 ||
    typeof legacy.passphrase !== 'string' ||
    legacy.passphrase === '' ||
    salt === null ||
    salt.length < 8
  ) {
    return null
  }
  /**
   * 写回的是**带版本头的 v1 记录**：这条无版本头记录本来就只描述一代密钥，本次迁移只补
   * `schema` / `version` / `kdfVersion` / `createdAt` 四个头字段，口令与盐一个字节都不动
   * （换口令或换盐 ⇒ 已经写出去的备份永久打不开）。
   *
   * 为什么**不**顺手升级成 v2（`keys[]` + `activeKeyVersion`）：v2 是「按代登记 + 轮换」的
   * 形状，写它要求 `keys` 齐全（缺了 `stringifyBackupKeyRecord` 直接拒写）。把一条刚学会读的
   * 旧记录悄悄改形，既没有新代可登记，也让「迁移 = 只补头字段」这条承诺失真 —— 那一刀属于
   * 密钥轮换切片，不属于这里。v1 仍是登记在册的可读版本（`BACKUP_KEY_RECORD_VERSIONS`）。
   */
  // 仍写回 v1 键：本函数只负责「补头字段」，键名升级由紧随其后的 v1 → v2 迁移统一处理
  // （两步分开做，就不会出现「改形 + 换键」同时发生、失败时说不清哪一步坏了的局面）。
  const record = {
    schema: BACKUP_KEY_RECORD_SCHEMA,
    version: 1,
    keyVersion: legacy.keyVersion,
    kdfVersion: DEFAULT_BACKUP_KDF_VERSION,
    passphrase: legacy.passphrase,
    saltHex: toHex(salt),
    createdAt: (deps.now ?? Date.now)(),
  }
  const serialized = stringifyBackupKeyRecord(record)
  await deps.secureStore.set(BACKUP_KEY_REF_STORE_KEY, serialized)
  return keyRefOfRecord(record)
}

/**
 * 启动闸门：**先重探加密能力，再读密钥**。任一不成立就抛 —— 装配失败关闭并带真实原因
 * （调用方因此拒绝进入正常模式，而不是带着「看起来能备份」的假象跑起来）。
 *
 * `probe` 只为用例留出口（真机 / 生产一律缺省 = 真实自检）。
 */
export const resolveBackupKeyRefAtBoot = async (
  deps: BackupKeyResolveDeps & { readonly probe?: () => Promise<BackupCryptoCapability> },
): Promise<BackupKeyRef> => {
  const capability = await (deps.probe ?? (() => refreshBackupCryptoCapability()))()
  if (!capability.available) {
    throw new Error(
      `备份加密能力自检未通过（${capability.reason ?? 'unknown'}）：${capability.detail ?? '宿主没有给出原因'}。` +
        '装配失败关闭 —— 这台机器上「加密」这件事本身不可信，拒绝装配（绝不写明文备份，P0-04）',
    )
  }
  if (deps.injected !== undefined) {
    return deps.injected
  }
  return readOrProvisionBackupKeyRef(deps)
}

/**
 * @deprecated 旧入口：只读/建密钥、**不做能力探测**。生产装配统一走
 * {@link resolveBackupKeyRefAtBoot}，否则会留下「能力不可用但装配照过」的洞。
 */
export const loadOrCreateBackupKeyRef = (secureStore: SecureStorePort): Promise<BackupKeyRef> =>
  readOrProvisionBackupKeyRef({ secureStore })

/**
 * 备份目录的 **scope 分区**（P0-06 串味 / P0-04 备份归属）。
 *
 * 修的是什么：备份根目录原来是**一份平铺目录**，`catalog.list()` 把目录里所有清单都列出来 ——
 * A 账号的恢复点 id 会出现在 B 账号的列表里，`<dir>` 下的文件也没有任何归属信息。
 *
 * 现在的规矩（两条都要，缺一不可）：
 *   · **新写入一律落 `<dir>/<scopeKey>/`**：写路径永远按「这一刻的活动 scope」分区，
 *     切号之后新备份立刻落到新分区（`scopeKey` 由 `scopeKeyOf` 净化 + 短哈希，不会撞目录）；
 *   · **读取先查新路径，找不到再回落旧的平铺路径**：升级前写下的备份必须继续可读 ——
 *     「找不到就报错」等于让既有用户的恢复点凭空消失，比不分区的老毛病更严重。
 *     回落是否发生，由 {@link createScopedRecoveryCatalog} 在目录结果上标 `legacy: true`。
 *
 * 为什么包一层 `FilePort` 而不是改适配器：适配器的 `dir` 是构造时定的字符串，而 scope 是
 * **调用时**才确定的；包一层「按当前 scope 映射路径」的视图，既不用改 `packages/**`，
 * 也不会出现「装配时把游客 scope 冻结进目录名」这种和内容寻址仓同源的缺陷。
 */
export type ScopedBackupFiles = {
  /** 交给备份适配器的文件视图：读/写/存在/删除/列举都按当前 scope 分区。 */
  readonly files: FilePort
  /** 旧的平铺备份根（= 适配器的 `dir`）。 */
  readonly legacyDir: string
  /** 某个 scope 的分区目录（`<dir>/<scopeKey>`）。 */
  readonly scopedDirOf: (scopeId: string) => string
  /** 当前活动 scope 的分区目录。 */
  readonly currentScopedDir: () => string
}

export const createScopedBackupFiles = (deps: {
  readonly files: FilePort
  /** 备份根目录，缺省 {@link DEFAULT_BACKUP_DIR}（与适配器缺省一致）。 */
  readonly dir?: string
  readonly readScopeId: () => string
}): ScopedBackupFiles => {
  const legacyDir = deps.dir ?? DEFAULT_BACKUP_DIR
  const prefix = `${legacyDir}/`
  const scopedDirOf = (scopeId: string): string => `${legacyDir}/${scopeKeyOf(scopeId)}`
  const currentScopedDir = (): string => scopedDirOf(deps.readScopeId())
  /** 备份根下面的相对部分；不在备份根下面（暂存区 / journal / 原件仓）一律返回 `null` 原样透传。 */
  const insideBackupDir = (path: string): string | null =>
    path.startsWith(prefix) ? path.slice(prefix.length) : null
  const scopedPathOf = (rest: string): string => `${currentScopedDir()}/${rest}`

  const files: FilePort = {
    async readBytes(path) {
      const rest = insideBackupDir(path)
      if (rest === null) {
        return deps.files.readBytes(path)
      }
      const scoped = scopedPathOf(rest)
      if (await deps.files.exists(scoped)) {
        return deps.files.readBytes(scoped)
      }
      // 回落旧的平铺路径（升级前写下的备份）。找不到就按原路径抛 not_found，不吞、不编。
      return deps.files.readBytes(path)
    },
    async writeBytes(path, bytes) {
      const rest = insideBackupDir(path)
      // 写路径**只**写新分区：回头再写旧平铺目录就等于这份隔离没做。
      await deps.files.writeBytes(rest === null ? path : scopedPathOf(rest), bytes)
    },
    async exists(path) {
      const rest = insideBackupDir(path)
      if (rest === null) {
        return deps.files.exists(path)
      }
      return (await deps.files.exists(scopedPathOf(rest))) || deps.files.exists(path)
    },
    async remove(path) {
      const rest = insideBackupDir(path)
      if (rest === null) {
        await deps.files.remove(path)
        return
      }
      await deps.files.remove(scopedPathOf(rest))
      // 旧平铺的那份也删：调用方说的是「删这份备份」，与它当年写在哪无关。
      if (await deps.files.exists(path)) {
        await deps.files.remove(path)
      }
    },
    async list(pathPrefix = '') {
      const listed = await deps.files.list(pathPrefix)
      const currentKey = scopeKeyOf(deps.readScopeId())
      const out = new Set<string>()
      for (const path of listed) {
        const rest = insideBackupDir(path)
        if (rest === null) {
          out.add(path)
          continue
        }
        const slash = rest.indexOf('/')
        if (slash === -1) {
          // 备份根下面的平铺文件 = 旧布局写下的那一代：照样列出来（兼容），由目录层标 legacy。
          out.add(path)
          continue
        }
        const head = rest.slice(0, slash)
        if (head !== currentKey) {
          // 别的 scope 的分区：**绝不**列给当前账号（这一条就是「A 的恢复点 id 列给 B」的修复）。
          continue
        }
        // 映射回逻辑扁平路径：适配器只认 `<root>/<name>`，不认多出来的一层 scope 目录。
        out.add(`${legacyDir}/${rest.slice(slash + 1)}`)
      }
      return [...out].sort()
    },
  }
  return { files, legacyDir, scopedDirOf, currentScopedDir }
}

/** 恢复点目录端口（`FeaturePorts['dataProtection']['catalog']`）。 */
type RecoveryCatalog = FeaturePorts['dataProtection']['catalog']
type RecoveryCatalogRow = Awaited<ReturnType<RecoveryCatalog['list']>>[number]

/**
 * 恢复点目录的 scope 视图：**当前 scope 分区里没有、但旧平铺路径里有**的那一代标 `legacy: true`。
 *
 * 为什么要在目录这一层标：`legacy` 是给人和诊断看的（「这一代写在新布局之前」），
 * 但**不影响有效性** —— 它照样可列、可预览、可恢复（恢复入口自己还会按清单里的 `scopeId`
 * 再比对一次归属，跨账号一律拒绝）。
 */
export const createScopedRecoveryCatalog = (deps: {
  readonly catalog: RecoveryCatalog
  readonly files: FilePort
  readonly dir?: string
  readonly readScopeId: () => string
}): RecoveryCatalog => {
  const legacyDir = deps.dir ?? DEFAULT_BACKUP_DIR
  return {
    list: async () => {
      const rows = await deps.catalog.list()
      const key = scopeKeyOf(deps.readScopeId())
      const out: RecoveryCatalogRow[] = []
      for (const row of rows) {
        if (await deps.files.exists(`${legacyDir}/${key}/${row.id}.manifest.json`)) {
          out.push(row)
          continue
        }
        const flat = await deps.files.exists(`${legacyDir}/${row.id}.manifest.json`)
        const marked: RecoveryCatalogRow & { readonly legacy?: boolean } = flat ? { ...row, legacy: true } : row
        out.push(marked)
      }
      return out
    },
    preview: (id: string) => deps.catalog.preview(id),
  }
}

/**
 * 一致性读的 revision（P0-05 复审第 1 条：**判据换掉了**）。
 *
 * 旧实现是 `PRAGMA data_version` + 六张表的 `ORDER BY <ts> DESC LIMIT 1`。它有三处结构性漏判，
 * 详见 `packages/infrastructure/src/storage/revision.ts` 的文件头：
 *   · 同连接内的写入**不改** `data_version`（本机所有写入都走同一个连接）；
 *   · 删掉非最新行 / 原地改非时间戳列**不改**最新时间戳；
 *   · 点位只列了六张表 —— `message_blocks` / `message_attachments` / `attachment_meta` /
 *     `file_objects` / `attachment_texts` 这些附件相关表一条都没在判据里。
 *
 * 现在只用一件事：**所有核心写入共用的单调 revision**。装配层交给各 feature 的驱动是
 * `revision.driver`（包装过的），凡经它下发的 INSERT / UPDATE / DELETE（含事务内）都先在
 * 同一连接 / 同一事务里把 `revision` 表 +1；采集前读一次、采集后读一次，不等就重采，
 * 重采到上限仍不等 ⇒ `stale` 失败关闭（重采与失败关闭的策略由 dataProtectionDeps 负责，
 * 这里只负责把判据换掉）。
 */


export type FullMobileHostInput = {
  readonly platform: MobilePlatform
  readonly driver: SqliteDriverPort
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly files: FilePort
  readonly adapters: PlatformPorts
  readonly baseUrl: string
  readonly announcementBaseUrls?: readonly string[]
  readonly legacySource?: LegacyIdbSlotPorts
  /**
   * 真实旧库探测口（P0-06，`createLegacyIdbProbe(channel)`）。注入 = 探测结论经
   * `legacySnapshotFromProbe()` 翻成 `sourceSnapshot`（`ok` 的空旧库是 `legacy-readable`，
   * 只有 `not-found` 才是「确认全新」）；不注入 = `unknown`（安全模式，绝不假装空库）。
   *
   * 注意：探测口只回答「有没有 / 能不能读」，不读行。真要迁移还要 `legacySource` 给只读源，
   * 两者可以同时给（`legacySource` 优先）。
   */
  readonly legacyProbe?: LegacyIdbProbePort
  /**
   * 原子发布文件端口（`DurableFilePort`）。注入 = 会话与附件两个仓储共用同一份内容寻址仓
   * （原件落 `objects/**`，`file_objects` 只记路径）；不注入 = 两边同为兼容窗口内的老路径。
   */
  readonly durableFiles?: DurableFilePort
  /**
   * 应用缓存目录里导出备份残留的文件口（`ExportCacheIo`）。真实实现由运行时入口（`app/_layout.tsx`）创建后注入，
   * 本文件不 import native（它会被 Node 单测加载）。不注入 = 「存储空间」清理不碰导出残留。
   */
  readonly exportCache?: ExportCacheIo
  readonly sqliteSlot?: SqliteSlotPorts
  /**
   * 原生加密宿主（S02-2）：生产 = `apps/mobile/src/infrastructure/platform/native/quickCryptoNative.ts`
   * 交出来的 `react-native-quick-crypto`（node:crypto 形状 API）。
   *
   * 注入 ⇒ 备份加密走**原生引擎**（Hermes 没有 `crypto.subtle`，WebCrypto 那条路在这台机器上
   * 第一天就走不通）；不注入 ⇒ 走 WebCrypto（Node 单测 / 真有 subtle 的宿主，行为与引入本字段
   * 之前逐字相同）。两条路都**失败关闭**：缺方法 / 自检不过 ⇒ 装配拒绝，绝不降级明文。
   */
  readonly backupCryptoHost?: NativeAesGcmHost | null
  /**
   * 装配层选好的加密端口（`assembleFullMobileEnvironment` 内部注入；直接调
   * `assembleFullFeaturePorts` 时不传 = WebCrypto）。存在是为了让「启动闸门自检的引擎」与
   * 「真正拿去加密的端口」是**同一份实现**，不出现「闸门绿、加密红」。
   */
  readonly backupCrypto?: MobileBackupCrypto
  readonly registry?: PortRegistry
  readonly storage?: StorageLike
  readonly clock?: Clock
  readonly ids?: IdSource
  readonly checksum?: Checksum
  readonly hashBytes?: HashFn
  /**
   * 备份加密密钥引用（P0-04）。生产入口 `assembleFullMobileEnvironment` 会从 SecureStore 读/建；
   * 直接调 `assembleFullFeaturePorts` 必须自己给出，否则装配失败关闭（绝不明文备份）。
   */
  readonly backupKeyRef?: BackupKeyRef
  /**
   * 旧墓碑后端（P0-07 / S06）：生产 = `tombstoneStore.readPersistedTombstones()`（Web 的 IDB 实现）。
   *
   * S06 起它**不再是恢复判定的读口**，只是「旧源」：原生墓碑落在 SQLite
   * （`@jingluo/infrastructure/storage/tombstone`），旧 IDB 记录在这里被一次性迁进去，之后只读新库。
   * 传入的是**原始记录**（`unknown[]`），由 `deletionContract.readTombstone` 重新校验 ——
   * 折成「只取 objectId」的窄形状会让恢复判定丢掉账号归属（谁删的算到谁头上）。
   * 不注入 = 没有旧后端可迁；新库读不出来仍然抛，绝不折成「没删过」。
   */
  readonly readTombstones?: () => Promise<readonly unknown[]>
  readonly tokens?: MobileTokenSource
  /**
   * 会话真失效（refresh token 被服务端拒 / 刷新后仍 401）的壳回调：壳负责清登录态并提示重新登录。
   * 断网等暂时性失败不会触发它。`tokens` 自带时由 `tokens.onSessionLost` 负责，本项不生效。
   */
  readonly onSessionLost?: () => void
  readonly translate?: (key: string) => string
  /**
   * 单调 revision 存储（P0-05 复审）。缺省时本函数自己建一个（`createRevisionStore`）。
   * 装配入口 `assembleFullMobileEnvironment` 会自己先建好再传进来 —— 保证全进程**只有一个**
   * 包装驱动，设置预热 / 会话仓储 / 附件仓储走的是同一个计数器。
   */
  readonly revision?: RevisionStore
  readonly installer?: UpdateInstallerPort
  readonly capabilities?: Partial<CapabilityReport>
  /**
   * 接线期事件出口（S05 / L2 / L3 的观测点）：迁移阶段、保护点、日志落盘、调度 tick、错过窗口都从这里出去。
   * 不注入 = 不记录；**不记录不等于没发生**（这些动作本身照跑）。
   */
  readonly onWireEvent?: WireEventSink
  /** 调度器定时器端口（用例注入假时钟；生产缺省 `setInterval`）。 */
  readonly schedulerTimer?: SchedulerTimerPort
}

export const assembleFullFeaturePorts = (input: FullMobileHostInput): {
  readonly features: FeaturePorts
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  readonly snapshot: SnapshotPort
  /** 当前生效的模型端点（来源 / 协议 / 鉴权 / Key / 模型名）：聊天与自动标题共用同一份 */
  readonly resolveModelEndpoint: () => Promise<{
    readonly baseUrl: string
    readonly protocol: 'openai' | 'anthropic'
    readonly auth: 'bearer' | 'x-api-key'
    readonly apiKey: string | null
    readonly model?: string
    readonly providerKind?: 'anthropic' | 'deepseek' | 'openai' | 'ours'
  }>
  /** 托管 Key 读口（内置 / 自有来源只认账号的托管 Key） */
  readonly readModelApiKey: () => Promise<string | null>
  /** 「存储空间」卡片数据口（页面取用：`container.ports.storageSummary`）。 */
  readonly storageSummary: StorageSummaryPort
  /**
   * 启动闸门（P0-05 复审第 2 条）：**在开放任何业务写入之前**结清上次停在 `applying` 的导入事务。
   * 结清失败就抛错 —— 调用方必须因此拒绝进入正常模式（不静默继续）。
   */
  readonly settlePendingImport: () => Promise<ImportSettlement>
  /** 单调 revision 存储（装配入口用它替换 `data_version + 时间戳` 那套判据）。 */
  readonly revision: RevisionStore
  /**
   * S05 / L2 / L3 接线件（本文件新增）：装配入口按**固定顺序**真正调用它们 ——
   * ① 迁移（schema 之后、任何 session repository 读路径之前）→ ② 结清导入 → ③ 启动备份调度。
   */
  readonly wire: {
    readonly runFileObjectsMigrationAtBoot: () => Promise<FileObjectsMigrationWiringResult>
    readonly startBackupSchedulerAtBoot: () => Promise<void>
    readonly journalFor: (scopeId: string) => OperationLog
    readonly readDurableWriteSeq: () => Promise<number>
  }
} => {
  const clock: Clock = input.clock ?? { now: () => Date.now() }
  let seq = 0
  const ids: IdSource = input.ids ?? {
    next: () => {
      seq += 1
      return `id-${clock.now()}-${seq}`
    },
  }
  const hashBytes: HashFn = input.hashBytes ?? ((bytes) => fallbackSha256Hex(bytes))
  const checksum: Checksum = input.checksum ?? {
    sha256: (text) => hashBytes(utf8ToBytes(text)),
  }
  const storage = input.storage ?? createMemoryStorage()
  const nowMs = () => clock.now()
  /** 接线期事件出口（缺省不记）。 */
  const onWireEvent: WireEventSink = input.onWireEvent ?? noWireEvent

  /**
   * P0-05 复审第 1 条：单调 revision。`driver` 是**包装后**的驱动 —— 经它下发的每条
   * INSERT / UPDATE / DELETE 都会先在同一连接 / 同一事务里把 `revision` 表 +1。
   *
   * 所以本函数里所有 feature 一律用 `driver`，不得再用原始驱动：
   * 绕过包装器的写入对 revision 是隐形的（等于回到「判据看不见这次写入」的老毛病）。
   */
  const revision = input.revision ?? createRevisionStore({ driver: input.driver })
  const driver = revision.driver

  /**
   * S06：账号 scope 的**句柄端口**（切号第 2 步的关闭/打开 + 第 4 步的校验都跑在它上面）。
   *
   * 三个落点全部按 `scopeKeyOf(scopeId)` 分区，与真正写盘的地方逐一对应：
   *   · 暂存区  `<DEFAULT_RESTORE_STAGING_DIR>/<scopeKey>`（`dataProtectionDeps` 的 journal 根）
   *   · 快照索引 `<backups>.index/<scopeKey>.json`（目录计数的索引文件）
   *   · 原件仓  `objects/<scopeKey>`（内容寻址仓的 scope 根）
   * 只要其中任意两个 scope 派生出同一处，`createAccountScopeHandles` 会在 open 时直接抛
   * （`scope-shared-storage`）—— 隔离没成立就不许切。
   *
   * `requireAccountScopeStorage` 是**失败关闭**的那一道：拿不到句柄端口时装配直接抛，
   * 而不是让账号层退化成「只取消在途 + 清内存」（那等于半切，且从数据上看不出来）。
   */
  const accountScopeHandles = requireAccountScopeStorage(
    createAccountScopeHandles({
      stagingRoot: (scopeId: string): string => `${DEFAULT_RESTORE_STAGING_DIR}/${scopeKeyOf(scopeId)}`,
      snapshotIndexKey: (scopeId: string): string => `${DEFAULT_BACKUP_DIR}.index/${scopeKeyOf(scopeId)}.json`,
      objectsRoot: (scopeId: string): string => `objects/${scopeKeyOf(scopeId)}`,
    }),
    '暂存区/快照索引/原件仓的 scope 根无法派生',
  )

  const accounts = createMobileAccountsDeps({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl,
    nowMs,
    // S06：切号必须真的关/开/校验 scope 句柄（缺了就装配失败关闭，见 requireScopeStorage）。
    scopeStorage: accountScopeHandles,
    requireScopeStorage: true,
    ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
    ...(input.onSessionLost === undefined ? {} : { onSessionLost: input.onSessionLost }),
  })

  /**
   * P0-02：会话仓储与附件仓储**必须绑同一个 `{ store, scopeId }`**（同一份引用，只算一次）。
   * 两侧各自算一次就会出现「同一个附件被写到两个作用域」，读回时找不到 → `NO-FALLBACK`。
   */
  /**
   * 活动 scope 的**唯一来源**（P0-06）：内容寻址仓的绑定、备份目录分区、恢复点目录、保护层
   * 全都走这一个函数，且都是**每次取用时现读** —— 装配发生在 boot（那时必然是游客），
   * 任何在装配时求值成字符串的地方，都会在登录 / 切号后继续用旧 scope（串味）。
   */
  const readScopeId = (): string => accounts.readAccountId()


  /**
   * S06：主库归属登记（单库强制 scope 的判定材料）。
   * 主库（`sessions`…）物理上是同一个库，没有 scope 列；「这条会话属于谁」只能靠这张登记表回答，
   * 没有登记 = 归属未确认 = **不归入当前账号**。
   */
  const scopeOwnership = createSqliteScopeOwnership({ driver })

  const objects = createMobileObjectBinding(input, {
    hash: hashBytes,
    now: nowMs,
    readScopeId,
  })

  /**
   * S06：主库会话仓的 **scope 强制层**。
   *
   * 只给备份目录加 `<scopeKey>` 前缀是不够的 —— 主库里 `loadSessionSummaries()` 仍然会把
   * 所有账号的会话列出来（备份、导入、导出都基于它）。这一层把「归属」接进读写：
   *   · 归属已确认且不是当前 scope ⇒ 读/改名/删除抛 `scope-mismatch`；
   *   · 归属未确认（升级前写下的历史数据）⇒ 只有游客视图可见，登录后的账号**不自动继承**；
   *   · 写之前先核对：已经属于别人的对象不许被当前 scope 覆盖写（改归属比读漏更致命）。
   */
  /**
   * L2 操作日志（S07）：每个 scope 一份，落在**同一个 sqlite 库**（`settings` 表）里 ——
   * 只有同库同连接，「日志与主记录同事务」才成立（跨库做不到「一起回滚」）。
   */
  const operationLogStore: OperationLogStore = createSqlOperationLogStore(driver, nowMs)
  const journals = new Map<string, OperationLog>()
  const journalFor = (scopeId: string): OperationLog => {
    const cached = journals.get(scopeId)
    if (cached !== undefined) {
      return cached
    }
    const created = createOperationLog(scopeId, {
      store: operationLogStore,
      checksum: sha256OfText,
      // 事务 = 同一个驱动上的事务：主记录与日志一起提交、一起回滚。
      transaction: async (run) => await driver.transaction(async () => await run()),
    })
    journals.set(scopeId, created)
    return created
  }
  /** L2 条目里的 `revision`：取单调 revision 的整数值（读不出来 ⇒ 1，journal 要求 >= 1）。 */
  const readRevision = async (): Promise<number> => {
    const value = await revision.read()
    const parsed = Number(value.split('|')[0] ?? '')
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1
  }

  const baseSessionStore = createScopedSessionStore({
    store: createMobileSessionStore(driver, {
      hasher: hashBytes,
      now: nowMs,
      ...(objects === undefined ? {} : { objects }),
    }),
    readScopeId,
    ownership: scopeOwnership,
    now: nowMs,
  })

  /**
   * L2 接线：`saveSession` / `renameSession` / `deleteSession` 一律走
   * `appendWithMainWrite`（主记录与日志同事务）。下游拿到的就是这个包装后的仓储，
   * 所以「生产核心写入不写 L2 日志」不会再从任何一条路径漏过去。
   */
  /** 恢复提交期间把逐条日志挂起（理由见 `JournaledSessionStoreInput.isSuspended`）。 */
  const journalGate = { suspended: false }
  const sessionStore = createJournaledSessionStore({
    store: baseSessionStore,
    journalFor,
    readScopeId,
    readRevision,
    newOpId: () => ids.next(),
    now: nowMs,
    isSuspended: () => journalGate.suspended,
    ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
  })

  const announcements = {
    port: createRemoteAnnouncementPort({
      network: input.network,
      baseUrls: input.announcementBaseUrls ?? [input.baseUrl],
    }),
    store: createAnnouncementReadStore(storage),
    gateBook: createAnnouncementGateBookStore(storage),
  }

  const attachments = createMobileAttachmentDeps({
    driver: driver,
    hash: hashBytes,
    // 与 `createMobileSessionStore` 同一份 `objects`（同一仓 + 同一 scopeId），见上。
    options: { now: nowMs, hasher: hashBytes, ...(objects === undefined ? {} : { objects }) },
  })

  const settings = createMobileSettingsDeps({
    driver: driver,
    now: nowMs,
  })

  const models = createMobileModelsDeps({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl,
    driver: driver,
    now: nowMs,
  })

  const messages = createMobileMessagesDeps({
    sessionStore,
    clock: { now: nowMs },
    ids: { next: () => ids.next() },
  })

  const memory = createMobileMemoryDeps({
    executor: {
      exec: async (sql, params) => {
        const stmt = await driver.prepare(sql)
        await stmt.run((params ?? []) as readonly (string | number | Uint8Array | null)[])
      },
      query: async <T,>(sql: string, params?: readonly unknown[]) => {
        const stmt = await driver.prepare(sql)
        return (await stmt.all((params ?? []) as readonly (string | number | Uint8Array | null)[])) as unknown as readonly T[]
      },
      transaction: <T,>(work: () => Promise<T>) => driver.transaction(() => work()),
    },
    sessionStore,
    clock: { nowMs },
    ids: { next: (prefix) => `${prefix}-${ids.next()}` },
    now: nowMs,
  })

  const wallet = createMobileWalletDeps({
    driver: driver,
    network: input.network,
    baseUrl: input.baseUrl,
    clock: { nowMs },
    readAccessToken: () => accounts.readAccessToken(),
    readAccountId: () => accounts.readAccountId(),
  })

  const purchases = createMobilePurchasesDeps({
    driver: driver,
    network: input.network,
    baseUrl: input.baseUrl,
    clock: { nowMs },
    readAccessToken: () => accounts.readAccessToken(),
    readAccountId: () => accounts.readAccountId(),
  })

  /**
   * 托管 Key 读口：内置 / 自有来源只认账号的托管 Key。
   * 提取成变量是因为聊天 transport 与会话自动标题两条链路要用同一份口径。
   */
  const readModelApiKey = async (): Promise<string | null> => {
    const accountId = accounts.readAccountId()
    const modelKey = await accounts.store.readModelKey(accountId)
    if (typeof modelKey === 'string' && modelKey.trim() !== '') {
      return modelKey.trim()
    }
    // 不回落到登录 JWT：契约（docs/sub2api-client-contract.md）里 JWT 打 /v1/** 得 401 INVALID_API_KEY，
    // 没有托管 Key 就应失败关闭（chatDeps 预检抛 noApiKeyError），别拿 JWT 去撞网关。
    return null
  }

  /** 当前生效的模型端点（来源 / 协议 / 鉴权 / Key / 模型名）：聊天与自动标题共用 */
  const resolveModelEndpoint = async () => {
    const selection = await models.selection.read()
    if (selection !== null) {
      const facts = await models.catalog.get(selection.sourceId)
      const cred = await models.credentials.read(selection.sourceId)
      const accountId = accounts.readAccountId()
      const managedKey = await accounts.store.readModelKey(accountId)
      const protocol: 'anthropic' | 'openai' = facts?.protocol === 'anthropic' ? 'anthropic' : 'openai'
      const auth: 'bearer' | 'x-api-key' = facts?.auth === 'x-api-key' ? 'x-api-key' : 'bearer'
      // 同步缓存给 `plan.model.current()` 用（它是同步端口，读不了异步的 selection）
      chatRequestPreferences.set({ model: selection.model.trim() === '' ? null : selection.model })
      return {
        baseUrl: selection.baseUrl || input.baseUrl,
        protocol,
        auth,
        // 托管来源（目录里 locked：builtin / ours）只认账号的托管 Key，不读凭证槽：
        // 槽里可能残留别的来源写的 Key（串号）；其余来源用自己槽里的 Key。均不回落到登录 JWT。
        apiKey: facts?.locked === true ? managedKey : cred,
        // 请求体里的 model 跟随模型页的选择；空串 = 没选，交给默认
        model: selection.model,
        // 渠道档位决定请求体形状（思考/搜索字段）：官方 DeepSeek 与 deepseek 源走 deepseek 档，
        // 内置与自有后端（builtin / ours）走 ours 档，其余按协议归 anthropic / openai
        providerKind:
          selection.sourceId === 'deepseek-official' || selection.sourceId === 'deepseek'
            ? ('deepseek' as const)
            : selection.sourceId === 'builtin' || selection.sourceId === 'ours'
              ? ('ours' as const)
              : protocol === 'anthropic'
                ? ('anthropic' as const)
                : ('openai' as const),
      }
    }
    chatRequestPreferences.set({ model: null })
    const accountId = accounts.readAccountId()
    const managedKey = await accounts.store.readModelKey(accountId)
    return {
      baseUrl: input.baseUrl,
      protocol: 'openai' as const,
      auth: 'bearer' as const,
      apiKey: managedKey,
    }
  }

  const chat = createMobileChatDeps({
    store: sessionStore,
    network: input.network,
    baseUrl: input.baseUrl,
    clock,
    ids,
    translate: input.translate,
    // 附件正文：提问落盘只存文字，请求组装时按 files[].id 从附件库取回
    attachments: attachments.port,
    readApiKey: readModelApiKey,
    resolveEndpoint: resolveModelEndpoint,
  })

  // 预热「当前选择的模型」同步缓存：第一轮之前 `plan.model.current()` 就能跟随模型页的选择
  void models.selection
    .read()
    .then((selection) => {
      if (selection !== null && selection.model.trim() !== '') {
        chatRequestPreferences.set({ model: selection.model })
      }
    })
    .catch(() => undefined)

  /**
   * 备份加密（P0-04）：密钥引用由装配入口注入（生产 = SecureStore 里那份引用）。
   * 没有它就不装配 —— 这个组件的默认行为**不是**写明文，而是拒绝服务并说明原因。
   */
  const backupKeyRef = input.backupKeyRef
  if (backupKeyRef === undefined) {
    throw new Error(
      '缺少备份加密密钥引用（backupKeyRef）：createMobileDataProtectionDeps 不接受「无密钥」装配。' +
        '生产入口请用 assembleFullMobileEnvironment（它从 SecureStore 读/建密钥）；拒绝静默写明文（P0-04）',
    )
  }

  /** 读真表：空表 ⇒ 空集合（是「读过且没有」），不是「没读过」。 */
  const queryRows = async (sql: string): Promise<readonly Record<string, unknown>[]> => {
    const stmt = await driver.prepare(sql)
    return (await stmt.all([])) as unknown as readonly Record<string, unknown>[]
  }

  /** 写回同一批真表（恢复侧）。 */
  const writeSql = async (
    sql: string,
    params: readonly (string | number | Uint8Array | null)[],
  ): Promise<void> => {
    const stmt = await driver.prepare(sql)
    await stmt.run(params)
  }

  const snapshotSources: MobileSnapshotSources = {
    // 附件原件：走附件仓储同一套端口（内容寻址仓 / 兼容窗口内的老列都由它决定）。
    attachments: {
      readMeta: (attachmentId) => attachments.port.readMeta(attachmentId),
      readOriginal: (attachmentId) => attachments.port.readOriginal(attachmentId),
      writeMeta: (meta) => attachments.port.writeMeta(meta),
      writeOriginal: (attachmentId, bytes) => attachments.port.writeOriginal(attachmentId, bytes),
      // 撤销「本次新增的记录」（P0-05 恢复侧，与导入侧同一闭环）：
      // 恢复失败回滚时要撤掉本次新建的附件元数据 / 原件行 —— 装配层不转发它们，
      // 回滚就必然残留（journal 卡在 applying，如实报「撤不掉」）。
      deleteMeta: (attachmentId) => attachments.port.deleteMeta(attachmentId),
      deleteOriginal: (attachmentId) => attachments.port.deleteOriginal(attachmentId),
    },
    readDrafts: () =>
      queryRows('SELECT draft_key, session_id, text, attachments, updated_at, schema_version FROM drafts'),
    readSettings: async () => ({
      rows: await queryRows('SELECT key, value, is_default, updated_at, schema_version FROM settings'),
    }),
    readAppAssets: async () => {
      const rows = await queryRows('SELECT key, bytes, mime_type, updated_at FROM app_assets')
      return rows.map((row) => ({
        key: String(row.key),
        mime: String(row.mime_type),
        updatedAt: Number(row.updated_at),
        ...(row.bytes instanceof Uint8Array ? { bytes: row.bytes } : {}),
      }))
    },
    readMemories: () =>
      queryRows('SELECT session_id, memory_key, content, derived_summary, updated_at FROM session_memory'),
  }

  /**
   * 恢复侧的写端口（P0-03/P0-05 对称面）：把备份里的草稿 / 设置 / 素材 / 记忆写回**各自的真表**。
   * 没有它们，一份「含设置」的备份恢复时会少数据 —— 装配层缺写口就是失败关闭，不是静默丢。
   * 形状与 {@link snapshotSources} 读出来的逐字段对应（读什么写什么，不做二次解释）。
   */
  const restoreSections = {
    writeDrafts: async (drafts: readonly unknown[]): Promise<void> => {
      for (const raw of drafts) {
        const row = raw as Record<string, unknown>
        const sessionId = row.session_id
        await writeSql(
          'INSERT OR REPLACE INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
          [
            String(row.draft_key),
            sessionId === null || sessionId === undefined ? null : String(sessionId),
            String(row.text ?? ''),
            String(row.attachments ?? '[]'),
            Number(row.updated_at ?? nowMs()),
            Number(row.schema_version ?? 1),
          ],
        )
      }
    },
    writeSettings: async (settings: unknown): Promise<void> => {
      const body = settings as { rows?: unknown } | null
      const rows = Array.isArray(body?.rows) ? (body.rows as readonly unknown[]) : []
      for (const raw of rows) {
        const row = raw as Record<string, unknown>
        await writeSql(
          'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
          [
            String(row.key),
            String(row.value ?? ''),
            Number(row.is_default ?? 0),
            Number(row.updated_at ?? nowMs()),
            Number(row.schema_version ?? 1),
          ],
        )
      }
    },
    writeAppAssets: async (
      assets: readonly { readonly key: string; readonly mime?: string; readonly updatedAt?: number; readonly bytes?: Uint8Array }[],
    ): Promise<void> => {
      for (const asset of assets) {
        await writeSql(
          'INSERT OR REPLACE INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
          [
            asset.key,
            asset.bytes ?? new Uint8Array(0),
            asset.mime ?? 'application/octet-stream',
            asset.updatedAt ?? nowMs(),
            1,
          ],
        )
      }
    },
    writeMemories: async (memories: readonly unknown[]): Promise<void> => {
      for (const raw of memories) {
        const row = raw as Record<string, unknown>
        const summary = row.derived_summary
        await writeSql(
          'INSERT OR REPLACE INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [
            String(row.session_id),
            String(row.memory_key),
            String(row.content ?? ''),
            summary === null || summary === undefined ? null : String(summary),
            null,
            Number(row.updated_at ?? nowMs()),
            Number(row.schema_version ?? 1),
          ],
        )
      }
    },
  }

  /**
   * 一致性读的 revision 端口（P0-05 复审）：采集前记、采集后比，变了就重采，不稳就报 stale。
   * 读的是**单调 revision**（所有核心写入共用的那一个），不是旧的 data_version + 时间戳。
   */
  const revisionPort: SnapshotRevisionPort = {
    // 判据取自 **readConsistent 的读事务**：采集与 revision 同属一代快照，
    // 不再是「事务外读一次 → 采集 → 事务外再读一次」。
    read: async () => (await revision.readConsistent(async (_scope, current) => current)).revision,
  }

  /**
   * 备份目录的 scope 分区视图（P0-06）：适配器只认一个 `dir` 字符串，但这层可以按**调用时**
   * 的活动 scope 把 `<dir>/<name>` 映射成 `<dir>/<scopeKey>/<name>`，读的时候再回落旧的平铺路径。
   * 暂存区 / journal / 原件仓都不在 `<dir>/` 下面，原样透传。
   */
  const backupFiles = createScopedBackupFiles({ files: input.files, readScopeId })

  /**
   * S06：原生墓碑仓。Web 的 IDB 后端只作为**旧源**参与一次迁移（只读、判重、登记与写入同事务）；
   * 恢复判定从此读 SQLite 墓碑表 —— 原生环境没有 IDB，旧读口在真机上第一条语句就炸。
   */
  const tombstoneStore = createMobileTombstoneStore({
    driver,
    now: nowMs,
    // 缺 `readTombstones` **不是**「本机没删过东西」：没有旧源可用时给一个**会抛**的旧源，
    // 让既有迁移失败分支接手 —— 迁移未完成 ⇒ 读取抛 ⇒ 恢复判定失败关闭。
    // 反过来（不传 legacy）只会让 SQLite 墓碑表读成空集，把「读不出来」静默当成「没有删除」。
    ...(input.readTombstones === undefined
      ? {
          legacy: {
            sourceId: LEGACY_TOMBSTONE_SOURCE_ID,
            read: async (): Promise<readonly unknown[]> => {
              throw new Error(
                '旧墓碑读口未注入（readTombstones）：无法判定本机删过什么，拒绝按墓碑判定恢复',
              )
            },
          },
        }
      : { legacy: { sourceId: LEGACY_TOMBSTONE_SOURCE_ID, read: input.readTombstones } }),
  })
  const tombstoneReadPort: TombstoneReadPort = createScopedTombstoneReadPort({
    backend: tombstoneStore,
    readScopeId,
  })

  const dataProtectionWiring = createMobileDataProtectionDeps({
    files: backupFiles.files,
    dir: backupFiles.legacyDir,
    sessionStore,
    sha256Hex: hashBytes,
    // 引擎已由 `assembleFullMobileEnvironment` 选好（原生 / WebCrypto）：这里只取端口，
    // 不再就地 `createBackupCrypto()` —— 那会让闸门自检的引擎与实际加密的引擎各是一份。
    crypto: input.backupCrypto?.crypto ?? createBackupCrypto(),
    keyRef: backupKeyRef,
    /**
     * 墓碑（P0-07 / S06）：SQLite 原生墓碑仓 + **scope 感知**的判定口。
     *
     * 四条失败关闭都在端口实现里（`createScopedTombstoneReadPort`）：scope 判不出来、混入别的
     * 账号的记录、scope 墓碑命中（整账号已擦除）、迁移没完成 —— 一律抛，绝不折成空集。
     * 顺带修掉了旧实现的两个真实缺陷：它读的是 IDB（原生没有），且把 `session:<id>` 原样当成
     * 会话 id 去比（清单里的 doc id 是裸 id ⇒ 墓碑从来没命中过）。
     */
    tombstones: tombstoneReadPort,
    // 账号 scope：游客 → 正式用户由账号层给值；备份与恢复都按它比对归属（每次调用时现读）。
    scopeId: readScopeId,
    revision: revisionPort,
    snapshot: snapshotSources,
    restoreSections,
    now: nowMs,
  })

  const history = createMobileHistoryDeps({
    sessionStore,
    attachmentPorts: attachments.port,
    hash: hashBytes,
    // 暂存区 / journal 的载体与归属：没有 durable 暂存区就没有「断点续作」与「真回滚」。
    files: input.files,
    scopeId: readScopeId,
    snapshotBeforeImport: async () => {
      await dataProtectionWiring.guard(async () => {})
      return { verified: true }
    },
  })

  const feedback = createMobileFeedbackDeps({
    network: input.network,
    baseUrl: input.baseUrl,
    now: nowMs,
    readAccessToken: () => accounts.readAccessToken(),
  })

  const installer: UpdateInstallerPort = input.installer ?? {
    install: async (request) => {
      const outcome = await input.adapters.appUpdate.apply({
        version: request.release.version,
        versionCode: request.release.versionCode,
        channel: request.release.buildType,
        url: request.release.file.startsWith('http')
          ? request.release.file
          : `${input.baseUrl.replace(/\/+$/, '')}/${request.release.file.replace(/^\/+/, '')}`,
        sha256: request.release.sha256,
        size: request.release.size,
      })
      return { status: outcome.installed ? 'installer-opened' : 'cancelled' }
    },
  }

  const updates = {
    manifest: createReleaseManifestPort(),
    installer,
  }

  /**
   * 快照采集（L1 一致性读）：采集整个跑在 `revision.readConsistent` 的**同一个读事务**里，
   * 所以「判据与数据同属一代」是结构保证，不靠采集前后两次事务外比对去猜。
   */
  const snapshot: SnapshotPort = createConsistentSnapshotPort({
    revision,
    guard: async (run) => {
      await dataProtectionWiring.guard(run)
    },
    listPoints: () => dataProtectionWiring.catalog.list(),
    now: nowMs,
    ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
  })

  /** 目录端口：在当前 scope 分区里没有、只在旧平铺路径里的那一代标 `legacy: true`。 */
  const dataProtectionCatalog = createScopedRecoveryCatalog({
    catalog: dataProtectionWiring.catalog,
    files: input.files,
    readScopeId,
  })

  /**
   * L2：**恢复提交**也是核心写入 —— 与日志同事务。
   *
   * 恢复端口用失败结果（`ok: false`）表达「没提交」，那不是一个提交动作：这里抛一个内部标记
   * 让同一个事务把日志一起回滚，再把原始失败结果原样返回（不改变对外语义）。
   */
  const journaledRestore: FeaturePorts['dataProtection']['restore'] = {
    restore: async (id) => {
      const scopeId = readScopeId()
      const log = journalFor(scopeId)
      const last = await log.durableResumePoint()
      let result: Awaited<ReturnType<FeaturePorts['dataProtection']['restore']['restore']>> | undefined
      try {
        const outcome = await log.appendWithMainWrite(
          {
            opId: ids.next(),
            scopeId,
            objectId: `session:restore-commit:${id}`,
            revision: await readRevision(),
            seq: (last === null ? 0 : last.seq) + 1,
            at: nowMs(),
          },
          async () => {
            journalGate.suspended = true
            try {
              const restored = await dataProtectionWiring.restore.restore(id)
              result = restored
              if (restored.ok !== true) {
                throw new RestoreNotCommitted()
              }
            } finally {
              journalGate.suspended = false
            }
          },
        )
        onWireEvent('journal:appended', { objectId: 'restore-commit', seq: outcome.entry.seq })
      } catch (error) {
        if (!(error instanceof RestoreNotCommitted)) {
          throw error
        }
        // 恢复没提交 ⇒ 日志与那一半写入一起回滚（不留「日志说提交了」的假记录）。
      }
      if (result === undefined) {
        throw new WireAssemblyError('assembly-unavailable', '恢复端口没有返回结果：无法判断这次提交成没成')
      }
      return result
    },
  }

  // 「存储空间」卡片：读占用 / 去重节省 / 安全清理临时缓存。缺 driver/store/files 时槽位自己报 capability-blocked。
  const storageSummary = createMobileStorageSummaryDeps({
    driver,
    sessionStore,
    files: input.files,
    ...(input.durableFiles === undefined ? {} : { durableFiles: input.durableFiles }),
    ...(input.exportCache === undefined ? {} : { exportCache: input.exportCache }),
    backup: {
      adapter: dataProtectionWiring.adapter,
      dir: backupFiles.legacyDir,
      scopedDir: backupFiles.currentScopedDir,
    },
    now: nowMs,
  })

  const features: FeaturePorts = {
    accounts,
    announcements,
    attachments,
    chat,
    dataProtection: {
      catalog: dataProtectionCatalog,
      guard: dataProtectionWiring.guard,
      restore: journaledRestore,
      status: dataProtectionWiring.status,
    },
    feedback,
    history,
    memory,
    messages,
    models,
    purchases,
    sessions: {
      store: sessionStore,
      memory: { dropSession: (sessionId: string) => memory.store.drop(sessionId) },
      clock: { now: nowMs },
      ids: { next: () => ids.next() },
      translate: input.translate ?? ((key) => key),
    },
    settings,
    updates,
    wallet,
  }

  /**
   * 启动闸门（P0-05 复审第 2 条）：结清上一个进程停在 `applying` 的导入事务。
   * 依赖与上面 `createMobileHistoryDeps` 完全同一份（同一个暂存区 / 同一个 scope 口径）。
   */
  const settlePendingImportForBoot = (): Promise<ImportSettlement> =>
    settlePendingImportAtBoot({
      sessionStore,
      attachmentPorts: attachments.port,
      files: input.files,
      scopeId: readScopeId,
      now: nowMs,
    })

  // ── S05 / L2 / L3 接线件（真正被装配入口在固定顺序上调用） ──

  /**
   * S05 的操作前保护点：复用备份保护层**已有的 guard**（采集一份快照并逐对象核过才算成功）。
   * 保护点 id 从目录**读回**；读不回来就抛 —— 绝不返回一个编出来的 checkpointId。
   */
  const migrationProtection: MigrationProtectionPort = {
    create: async () => {
      await dataProtectionWiring.guard(async () => undefined)
      const points = await dataProtectionCatalog.list()
      const point = points[0]
      if (point === undefined) {
        throw new WireAssemblyError('assembly-unavailable', '保护点创建后目录里读不到它（不许伪造 checkpointId）')
      }
      onWireEvent('migration:protection', { checkpointId: point.id })
      return { checkpointId: point.id }
    },
    /** 独立校验：读回目录，要求「在、逐对象对账通过（valid）、且是 committed」。 */
    verify: async (checkpointId: string) => {
      const points = await dataProtectionCatalog.list()
      const point = points.find((row) => row.id === checkpointId)
      return point !== undefined && point.valid === true && point.state === 'committed'
    },
  }

  /** ① `applySqliteSchema` 之后、任何 session repository 读路径之前调用它。 */
  const runFileObjectsMigrationAtBoot = async (): Promise<FileObjectsMigrationWiringResult> =>
    await wireBootFileObjectsMigration({
      driver,
      store: objects === undefined ? undefined : objects.store,
      files: input.durableFiles,
      protection: migrationProtection,
      scopeId: readScopeId(),
      now: nowMs,
      ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
    })

  /**
   * L3 的打包口：会话 + 设置 + 草稿 + 记忆 + 素材 + 附件原件。
   * 任何一处读不出来就抛 —— 不让「少一样」的备份悄悄成立（附件是不可重建数据）。
   */
  const buildScheduledBackupInput = async (
    identity: BackupIdentityFacts,
    at: number,
  ): Promise<BackupSetInput> => {
    const documents: { id: string; body: string }[] = []
    const attachments: { id: string; mime: string; bytes: Uint8Array }[] = []
    const seen = new Set<string>()
    const summaries = await sessionStore.loadSessionSummaries()
    let messageCount = 0
    for (const summary of summaries) {
      const session = await sessionStore.loadSession(summary.id)
      if (session === undefined) {
        throw new Error(`会话 ${summary.id} 在清单里、读不出来：拒绝生成少数据的备份`)
      }
      messageCount += (session.messages ?? []).length
      documents.push({ id: session.id, body: JSON.stringify(session) })
      for (const message of session.messages ?? []) {
        if (message.role !== 'user') {
          continue
        }
        for (const file of message.files ?? []) {
          if (seen.has(file.id)) {
            continue
          }
          seen.add(file.id)
          const meta = await snapshotSources.attachments.readMeta(file.id)
          const bytes = await snapshotSources.attachments.readOriginal(file.id)
          if (meta === undefined || !(bytes instanceof Uint8Array)) {
            throw new Error(`附件 ${file.id} 没有原件：附件不可重建，拒绝生成缺原件的备份`)
          }
          if (bytes.length !== meta.size) {
            throw new Error(`附件 ${file.id} 字节数 ${bytes.length} ≠ 元数据 ${meta.size}（原件被截断或元数据过期）`)
          }
          attachments.push({
            id: file.id,
            mime: meta.mimeType === '' ? 'application/octet-stream' : meta.mimeType,
            bytes,
          })
        }
      }
    }
    for (const asset of await snapshotSources.readAppAssets()) {
      const id = `asset:${asset.key}`
      if (seen.has(id)) {
        continue
      }
      seen.add(id)
      if (!(asset.bytes instanceof Uint8Array)) {
        throw new Error(`素材 ${asset.key} 缺少字节：不可重建，拒绝生成缺素材的备份`)
      }
      attachments.push({ id, mime: asset.mime ?? 'application/octet-stream', bytes: asset.bytes })
    }
    const drafts = await snapshotSources.readDrafts()
    const settings = await snapshotSources.readSettings()
    const memories = await snapshotSources.readMemories()
    documents.push({
      id: SNAPSHOT_META_DOC,
      body: JSON.stringify({
        schema: 1,
        scopeId: identity.scopeId,
        capturedAt: at,
        revision: identity.snapshotRevision,
        lastDurableSequence: identity.lastDurableSequence,
        counts: { sessions: summaries.length, messages: messageCount, attachments: attachments.length },
      }),
    })
    documents.push({ id: SNAPSHOT_DRAFTS_DOC, body: JSON.stringify({ drafts }) })
    documents.push({ id: SNAPSHOT_SETTINGS_DOC, body: JSON.stringify({ settings }) })
    documents.push({ id: SNAPSHOT_MEMORIES_DOC, body: JSON.stringify({ memories }) })
    return { documents, ...(attachments.length === 0 ? {} : { attachments }) }
  }

  /** ② 导入结清之后启动（第一 tick 要读「已确认落盘的写入序号」，那正是 L2 日志）。 */
  const startBackupSchedulerAtBoot = async (): Promise<void> => {
    const stateStore = createSqlTextStore(driver, 'backup-scheduler', nowMs)
    const wired = createProductionBackupScheduler({
      adapter: dataProtectionWiring.adapter,
      readScopeId,
      readRevision,
      journalFor,
      buildInput: buildScheduledBackupInput,
      lifecycle: createHostSchedulerLifecycle(input.adapters.lifecycle),
      timer: input.schedulerTimer ?? createHostSchedulerTimer(),
      readState: async (): Promise<PersistedSchedulerState | null> => {
        const raw = await stateStore.read('state')
        if (raw === undefined || raw.trim() === '') {
          return null
        }
        try {
          return JSON.parse(raw) as PersistedSchedulerState
        } catch (error) {
          throw new Error(
            `备份调度状态损坏（不折成「什么都没发生」）：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      },
      writeState: async (state: PersistedSchedulerState) => {
        await stateStore.write('state', JSON.stringify(state))
      },
      now: nowMs,
      ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
    })
    await wired.scheduler.start()
    onWireEvent('scheduler:started', {})
  }

  return {
    features,
    clock,
    ids,
    checksum,
    snapshot,
    settlePendingImport: settlePendingImportForBoot,
    revision,
    wire: {
      runFileObjectsMigrationAtBoot,
      startBackupSchedulerAtBoot,
      journalFor,
      readDurableWriteSeq: async () => {
        const point = await journalFor(readScopeId()).durableResumePoint()
        return point === null ? 0 : point.seq
      },
    },
    // 端点 / Key 解析口一并交出去：会话自动标题要在同一份来源口径下再发一次很小的请求
    resolveModelEndpoint,
    readModelApiKey,
    storageSummary,
  }
}

// ═════════════ S05 / S07-L2 / S07-L3 / L1 的生产接线（这四件以前写了但没人调） ═════════════

/**
 * 接线期「这一环在这台设备上确实不可得」的错误。
 *
 * 为什么单独一个类、还要带机器码：装配失败必须能回答「哪一环缺了什么」，而不是一句
 * 「启动失败」。`reason` 可 grep，`detail` 说人话。
 */
export type WireAssemblyReason = 'schema-not-applied' | 'assembly-unavailable' | 'restore-not-committed'

export class WireAssemblyError extends Error {
  readonly reason: WireAssemblyReason

  constructor(reason: WireAssemblyReason, detail: string) {
    super(`wire-assembly: ${reason}: ${detail}`)
    this.name = 'WireAssemblyError'
    this.reason = reason
  }
}

/** 接线期事件出口（诊断 / 用例的观测点）。不注入 = 不记；**不注入不等于没发生**。 */
export type WireEventSink = (event: string, fields?: Record<string, unknown>) => void

const noWireEvent: WireEventSink = () => undefined

const bytesOfText = (text: string): Uint8Array => new TextEncoder().encode(text)

/** L2 操作日志的摘要口径：正文 UTF-8 的标准 SHA-256（与 outboxJournal 同一口径）。 */
const sha256OfText = async (text: string): Promise<string> => await sha256Hex(bytesOfText(text))

// ───────────────────────────── ① S05：文件对象迁出（BLOB → 内容寻址仓）

/** 一轮启动最多跑几批（每批由 `remaining > 0` 决定要不要下一轮）。 */
export const FILE_OBJECTS_BOOT_MAX_ROUNDS = 8

export type PendingFileObjects = {
  readonly rows: number
  readonly bytes: number
}

/**
 * 只读探测：`file_objects.storage_path IS NULL` 有多少行、多少字节。
 *
 * 「schema 之后」这件事在这里变成**运行期守卫**而不是注释：`storage_path` 列不存在
 * （= 还没跑 `applySqliteSchema`）就抛 {@link WireAssemblyError}('schema-not-applied')，
 * 迁移绝不会在一个还没建好的库上「顺手」跑一遍。
 */
export const detectPendingFileObjects = async (driver: SqliteDriverPort): Promise<PendingFileObjects> => {
  let rows: readonly Record<string, unknown>[]
  try {
    const statement = await driver.prepare('SELECT byte_length FROM file_objects WHERE storage_path IS NULL')
    rows = (await statement.all()) as unknown as readonly Record<string, unknown>[]
  } catch (error) {
    throw new WireAssemblyError(
      'schema-not-applied',
      `读不到 file_objects.storage_path（${error instanceof Error ? error.message : String(error)}）：` +
        '文件对象迁移必须排在 applySqliteSchema(driver) 之后、任何 session repository 读路径之前',
    )
  }
  let bytes = 0
  for (const row of rows) {
    const value = row.byte_length
    if (typeof value === 'number' && Number.isFinite(value)) {
      bytes += value
    }
  }
  return { rows: rows.length, bytes }
}

export type FileObjectsMigrationWiringInput = {
  readonly driver: SqliteDriverPort
  /** 内容寻址仓（生产 = 附件 / 会话仓储同一份 `objects.store`）。缺 = 没注入 `durableFiles`。 */
  readonly store: ContentAddressedStorePort | undefined
  /** 原子文件端口（临时文件 + 分块回读校验那一步用它）。 */
  readonly files: DurableFilePort | undefined
  /** 经校验的操作前保护点端口。**生产必填**（类型上是可选的，只为了让「缺」能如实报出来）。 */
  readonly protection: MigrationProtectionPort | undefined
  readonly scopeId: string
  readonly now?: () => number
  readonly onStage?: (stage: string, detail: { readonly attachmentId: string | null }) => void
  readonly onEvent?: WireEventSink
}

export type FileObjectsMigrationWiringResult = {
  readonly pendingBefore: number
  readonly pendingBytesBefore: number
  readonly migrated: number
  readonly remaining: number
  readonly rounds: number
  /** 恒为 0：同一次启动绝不清 BLOB（清是兼容窗口结束后的独立审批动作）。 */
  readonly legacyBytesCleared: 0
  /** 没跑的原因（缺依赖且确实没有待迁行）；跑了就是 null。**不静默**。 */
  readonly skippedReason: string | null
  readonly runs: readonly FileObjectsMigrationRun[]
}

/**
 * **启动迁移接线**：`applySqliteSchema(driver)` 之后、任何 session repository 读路径之前调用。
 *
 * 三条硬约束落在代码里：
 *   · 保护点先于读 BLOB —— 由 `runFileObjectsMigration` 的阶段顺序保证（本函数不绕过它）；
 *   · `remaining > 0` 才跑下一轮（同一批迁不完就接着跑，最多 {@link FILE_OBJECTS_BOOT_MAX_ROUNDS} 轮）；
 *   · 同一次启动**不清 BLOB** —— 返回值里 `legacyBytesCleared` 恒为 0，且任何一轮声称清过就当场抛。
 *
 * 「缺 store / 缺 files / 缺 protection」不是静默跳过：
 *   · 有 `pending` 行 ⇒ 装配失败关闭（真实原因），绝不带着未迁的老原件继续跑；
 *   · 没有 `pending` 行 ⇒ 把缺什么如实记进 `skippedReason` 并发出事件（这台设备本来就没有可迁的东西）。
 */
export const wireBootFileObjectsMigration = async (
  input: FileObjectsMigrationWiringInput,
): Promise<FileObjectsMigrationWiringResult> => {
  const onEvent = input.onEvent ?? noWireEvent
  if (typeof input.scopeId !== 'string' || input.scopeId.trim() === '') {
    throw new WireAssemblyError('assembly-unavailable', 'scopeId 为空：迁移必须迁进一个确定的作用域，不许编一个出来')
  }
  /** 顺序守卫：这一步必须在 schema 之后。 */
  const pending = await detectPendingFileObjects(input.driver)
  onEvent('migration:pending', { rows: pending.rows, bytes: pending.bytes })
  if (pending.rows === 0) {
    onEvent('migration:noop', { rows: 0 })
    return {
      pendingBefore: 0,
      pendingBytesBefore: 0,
      migrated: 0,
      remaining: 0,
      rounds: 0,
      legacyBytesCleared: 0,
      skippedReason: null,
      runs: [],
    }
  }
  const store = input.store
  const files = input.files
  const protection = input.protection
  const missing: string[] = []
  if (store === undefined) {
    missing.push('内容寻址仓（没注入 durableFiles ⇒ 没有 CAS）')
  }
  if (files === undefined) {
    missing.push('DurableFilePort（临时文件 + 分块回读校验缺它）')
  }
  if (protection === undefined) {
    missing.push('操作前保护点（protection 必填：迁移前必须已有经校验的保护点）')
  }
  if (store === undefined || files === undefined || protection === undefined) {
    throw new WireAssemblyError(
      'assembly-unavailable',
      `文件对象迁移依赖不可得：${missing.join(' / ')}；而主库里还有 ${pending.rows} 行` +
        `（${pending.bytes} 字节）旧 BLOB 待迁 ⇒ 拒绝在没迁的情况下启动（否则老用户原件永远出不了主库）`,
    )
  }
  const runs: FileObjectsMigrationRun[] = []
  let remaining = pending.rows
  let migrated = 0
  let rounds = 0
  while (remaining > 0 && rounds < FILE_OBJECTS_BOOT_MAX_ROUNDS) {
    const run = await runFileObjectsMigration(input.driver, {
      store,
      scopeId: input.scopeId,
      files,
      protection,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.onStage === undefined ? {} : { onStage: input.onStage }),
    })
    if (run.legacyBytesCleared !== 0) {
      throw new WireAssemblyError(
        'assembly-unavailable',
        `迁移声称清了 ${run.legacyBytesCleared} 字节旧 BLOB：同一次启动绝不允许清 BLOB（兼容窗口还没结束）`,
      )
    }
    runs.push(run)
    migrated += run.migrated
    remaining = run.remaining
    rounds += 1
    onEvent('migration:round', { round: rounds, migrated: run.migrated, remaining: run.remaining })
    if (run.migrated === 0) {
      // 这一批一行没动（例如 digestPolicy='halt' 停在冲突行）：不空转，把 remaining 如实带回去。
      break
    }
  }
  onEvent('migration:done', { migrated, remaining, rounds, legacyBytesCleared: 0 })
  return {
    pendingBefore: pending.rows,
    pendingBytesBefore: pending.bytes,
    migrated,
    remaining,
    rounds,
    legacyBytesCleared: 0,
    skippedReason: null,
    runs,
  }
}

// ───────────────────────────── ② S07-L2：操作日志与主记录同事务

/** L2 日志在 `settings` 表里的命名空间（与迁移 journal 分开，互不覆盖）。 */
export const OPERATION_LOG_NAMESPACE = 'oplog'

/**
 * L2 日志的落点：**同一个 sqlite 库**（`settings` 表）。
 *
 * 为什么不在内存 / 不在单独文件：`appendWithMainWrite` 的整个价值就是「日志与主记录同事务」。
 * 只有同库同连接的事务才能让「主记录回滚 ⇒ 日志一起消失」成立（跨库做不到）。
 */
export const createSqlOperationLogStore = (
  driver: SqliteDriverPort,
  now: () => number = Date.now,
): OperationLogStore => {
  const text = createSqlTextStore(driver, OPERATION_LOG_NAMESPACE, now)
  return {
    read: (key: string) => text.read(key),
    write: (key: string, value: string) => text.write(key, value),
  }
}

/** 装配层只依赖 `sessions` 端口这三件事（用 FeaturePorts 里的形状，避免再引一层包外类型）。 */
type JournaledSessionStoreShape = FeaturePorts['sessions']['store']

export type JournaledSessionStoreInput<T extends JournaledSessionStoreShape> = {
  readonly store: T
  readonly journalFor: (scopeId: string) => OperationLog
  readonly readScopeId: () => string
  readonly readRevision: () => Promise<number>
  readonly newOpId: () => string
  readonly now: () => number
  /**
   * 日志挂起（恢复提交期专用）：**恢复本身就是一次提交**，它内部的逐条 saveSession
   * 若各记一条，会把一次事务拆成十几条「已提交写入」（备份的 lastDurableSequence 会虚高）。
   * 挂起期间写主记录、不追加日志；恢复提交那一层负责写唯一的 commit 条目。
   */
  readonly isSuspended?: () => boolean
  readonly onEvent?: WireEventSink
}

/**
 * **L2 接线**：把核心写入（`saveSession` / `renameSession` / `deleteSession`）包进
 * `appendWithMainWrite` 的**同一个事务**里。
 *
 * 顺序照 journal 的硬约束：先主记录、后日志（反过来会在崩溃时留下「日志说提交了、主记录没有」
 * 的假记录 —— 而备份的 `lastDurableSequence` 正是从日志取的）。
 *
 * `seq` 由日志自己的 `durableResumePoint()` 推出「上一条 + 1」，并把整段操作串行化：
 * 同一进程里并发两次写不会抢到同一个 seq（journal 遇到跳号会直接判失败，不是静默重合）。
 */
export const createJournaledSessionStore = <T extends JournaledSessionStoreShape>(
  input: JournaledSessionStoreInput<T>,
): T => {
  let chain: Promise<unknown> = Promise.resolve()
  const serialize = <R,>(run: () => Promise<R>): Promise<R> => {
    const next = chain.then(run, run)
    chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const commit = async (objectId: string, runMainWrite: () => Promise<void>): Promise<void> => {
    if (input.isSuspended?.() === true) {
      // 外层已经在一个「同事务的提交」里（恢复提交）：写主记录，但不再另记一条日志。
      await runMainWrite()
      return
    }
    await serialize(async () => {
      const scopeId = input.readScopeId()
      const log = input.journalFor(scopeId)
      const last = await log.durableResumePoint()
      const outcome = await log.appendWithMainWrite(
        {
          opId: input.newOpId(),
          scopeId,
          objectId,
          revision: await input.readRevision(),
          seq: (last === null ? 0 : last.seq) + 1,
          at: input.now(),
        },
        runMainWrite,
      )
      input.onEvent?.('journal:appended', { objectId, seq: outcome.entry.seq, kind: outcome.kind })
    })
  }

  return {
    ...input.store,
    saveSession: async (session: Parameters<JournaledSessionStoreShape['saveSession']>[0]) =>
      await commit(`session:${session.id}`, async () => {
        await input.store.saveSession(session)
      }),
    renameSession: async (id: string, title: string) =>
      await commit(`session:${id}`, async () => {
        await input.store.renameSession(id, title)
      }),
    deleteSession: async (id: string) =>
      await commit(`session:${id}`, async () => {
        await input.store.deleteSession(id)
      }),
  } as unknown as T
}

// ───────────────────────────── ③ S07-L3：自动备份调度 + 执行器

/** 生命周期里本层只关心一件事：前台 / 后台。结构类型，免得为一行 import 再破一次包边界。 */
export type AppVisibilityPort = {
  subscribe(listener: (snapshot: { readonly visibility: 'foreground' | 'background' }) => void): () => void
}

/** 生产定时器：`setInterval`（Node 下 unref，别把进程吊住；手机上没有 unref 就跳过）。 */
export const createHostSchedulerTimer = (): SchedulerTimerPort => ({
  every: (ms: number, run: () => void) => {
    const handle = setInterval(run, ms)
    ;(handle as unknown as { unref?: () => void }).unref?.()
    return () => clearInterval(handle)
  },
})

/**
 * 生命周期接线：**前台活跃起 tick、后台停**。
 *
 * 「停」不做成 `stop()`（那会把定时器与订阅一起拆掉，回到前台就再也不会跑）：
 * 调度器自己按 `appActive` 判定，后台的 tick 一律不触发。这里只负责把可见性如实翻过去。
 * 只在**可见性真的变了**时回调（端口的 `subscribe` 会立刻回调一次当前快照，那不是一次「切换」）。
 */
export const createHostSchedulerLifecycle = (port: AppVisibilityPort): SchedulerLifecyclePort => {
  const track = (wanted: 'foreground' | 'background', run: () => void): (() => void) => {
    let last: 'foreground' | 'background' | null = null
    return port.subscribe((snapshot) => {
      const changed = snapshot.visibility !== last
      last = snapshot.visibility
      if (changed && snapshot.visibility === wanted) {
        run()
      }
    })
  }
  return {
    onActive: (run: () => void) => track('foreground', run),
    onInactive: (run: () => void) => track('background', run),
  }
}

export type BackupSchedulerWiringInput = {
  readonly adapter: Pick<PrivateDirBackupAdapter, 'createBackupSet' | 'listBackupSets' | 'pruneByRetention'>
  readonly readScopeId: () => string
  readonly readRevision: () => Promise<number>
  /** 每个 scope 一份 L2 日志；`durableWriteSeq` 就取它的 `durableResumePoint().seq`。 */
  readonly journalFor: (scopeId: string) => OperationLog
  readonly buildInput: (identity: BackupIdentityFacts, at: number) => Promise<BackupSetInput>
  readonly lifecycle: SchedulerLifecyclePort
  readonly timer: SchedulerTimerPort
  readonly readState: () => Promise<PersistedSchedulerState | null>
  readonly writeState: (state: PersistedSchedulerState) => Promise<void>
  readonly now: () => number
  readonly intervalMs?: number
  readonly onEvent?: WireEventSink
}

export type BackupSchedulerWiring = {
  readonly scheduler: BackupSchedulerPort
  readonly executor: BackupSchedulerExecutor
  readonly runner: BackupRunnerPort
}

/**
 * **L3 接线**：`createBackupScheduler`（什么时候备份）+ `createBackupSchedulerExecutor`（真去备份）。
 *
 * 三件不可退让的事：
 *   · 触发证据是 L2 日志的 `durableWriteSeq`：「有真实写入且已确认落盘」才备份，不是「到点了就备」；
 *   · 失败**不推进** `coveredWriteSeq`（由 core 的状态机保证，本层不另写一份）；
 *   · 错过窗口 / 备份失败都从 `recordEvent` 上报（同时 console.warn，logcat 可 grep），**不静默**。
 */
export const createProductionBackupScheduler = (input: BackupSchedulerWiringInput): BackupSchedulerWiring => {
  const onEvent = input.onEvent ?? noWireEvent

  const readDurableWriteSeq = async (): Promise<number> => {
    const point = await input.journalFor(input.readScopeId()).durableResumePoint()
    return point === null ? 0 : point.seq
  }

  const listSets = async (verifyBytes: boolean) => {
    const listed = await input.adapter.listBackupSets({ verifyBytes })
    if (!listed.ok) {
      throw new Error(listed.detail === undefined ? '备份列表读不出来' : listed.detail)
    }
    return listed.sets
  }

  const executor = createBackupSchedulerExecutor({
    adapter: input.adapter,
    now: input.now,
    /**
     * 归属身份：**读不出来就抛**（执行器据此失败关闭），不编 generation / parentBackupId。
     */
    readIdentity: async (): Promise<BackupIdentityFacts> => {
      const sets = [...(await listSets(false))].sort((a, b) => b.createdAt - a.createdAt)
      return {
        scopeId: input.readScopeId(),
        generation: sets.length + 1,
        parentBackupId: sets.length === 0 ? null : sets[0].id,
        snapshotRevision: await input.readRevision(),
        lastDurableSequence: await readDurableWriteSeq(),
      }
    },
    buildInput: input.buildInput,
    /**
     * 独立对账（core 的口径）：清单 + 归档字节读回 + 逐对象声明数。
     *
     * 「核过几个对象」的证据来自**两处**：适配器在写清单之前已逐对象过闭包 / 认证 / 读回三道门；
     * 这里再做一次清单级读回（解密 + 重新解析 + 归档字节与摘要对账）。两处都过才算核完，
     * 少一个都不许标 COMMITTED —— 这就是 `checkedObjects = declaredObjects` 的成立条件。
     */
    verifyCommitted: async (manifest: BackupManifest) => {
      const declaredObjects =
        manifest.counts.documents + manifest.counts.attachments
      let summary: { readonly complete: boolean; readonly problems: readonly string[] } | undefined
      let problems: string[] = []
      try {
        const sets = await listSets(true)
        summary = sets.find((set) => set.id === manifest.id)
        if (summary === undefined) {
          problems = ['object-missing: 刚写的这一代不在读回的列表里']
        }
      } catch (error) {
        problems = [`list-unreadable: ${error instanceof Error ? error.message : String(error)}`]
      }
      const verified = summary !== undefined && summary.complete === true && problems.length === 0
      const verification = {
        declaredObjects,
        checkedObjects: verified ? declaredObjects : 0,
        failures: problems,
        authenticationPassed: manifest.encrypted === true && summary !== undefined,
      }
      const decision = decideManifestCommitState({
        manifest,
        verification,
        archivesPresent: summary !== undefined && summary.complete === true,
      })
      return {
        ok: decision.state === 'COMMITTED',
        declaredObjects,
        checkedObjects: verification.checkedObjects,
        failures: decision.state === 'COMMITTED' ? [] : decision.refusals.map((refusal) => `${refusal.code}: ${refusal.detail}`),
        authenticationPassed: verification.authenticationPassed,
      }
    },
  })

  const runner: BackupRunnerPort = {
    runBackup: async (request) => {
      const outcome = await executor.runBackup()
      if (outcome.ok) {
        return {
          ok: true,
          backupId: outcome.backupId,
          verifiedObjects: outcome.verifiedObjects,
          declaredObjects: outcome.declaredObjects,
          detail: `${request.reason}：${outcome.detail}`,
        }
      }
      return {
        ok: false,
        reason: outcome.reason,
        detail: outcome.detail,
        ...(outcome.failures === undefined ? {} : { failures: outcome.failures }),
      }
    },
  }

  const scheduler = createBackupScheduler({
    now: input.now,
    readDurableWriteSeq,
    readState: input.readState,
    writeState: input.writeState,
    runner,
    lifecycle: input.lifecycle,
    timer: input.timer,
    readPoints: async (): Promise<readonly ScheduledBackupPoint[]> => {
      const sets = await listSets(true)
      return sets.map((set): ScheduledBackupPoint => ({
        backupId: set.id,
        createdAt: Number.isFinite(set.createdAt) ? set.createdAt : null,
        tier: 'auto',
        verified: set.complete === true,
        nonEmpty: set.documents + set.attachments > 0,
      }))
    },
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    recordEvent: (event: string, fields: Record<string, unknown>) => {
      onEvent(event, fields)
      // 不静默：错过窗口 / 备份失败都留一条可 grep 的日志。
      console.warn(`[backup-scheduler] ${event}`, fields)
    },
  })

  return { scheduler, executor, runner }
}

// ───────────────────────────── ④ L1：一致性读（readConsistent）

export type ConsistentSnapshotPortInput = {
  readonly revision: RevisionStore
  /** 真去采集一份快照（生产 = `dataProtectionWiring.guard`）。 */
  readonly guard: (run: () => Promise<void>) => Promise<void>
  readonly listPoints: () => Promise<readonly { readonly id: string }[]>
  readonly now: () => number
  readonly onEvent?: WireEventSink
}

/**
 * **快照采集改走一致性读**：采集动作整个跑在 `revision.readConsistent(work)` 的**同一个读事务**里。
 *
 * 与旧做法的差别：旧的是「事务外读 revision → 采集 → 事务外再读 revision → 比一比」，那是两次
 * 独立读事务之间的比对，采集期间跨代的写入只能靠「碰巧让两端不相等」被发现；现在是
 * 「采集与判据同属一代快照」，撕裂在结构上不可能发生。前后比对**保留**为补充信号
 * （`dataProtectionDeps` 里的 revision 端口也改成了取 readConsistent 的 revision），
 * 读事务内它恒相等 —— 那是这条路径已经不再需要重采的证据，不是「比对没做」。
 */
export const createConsistentSnapshotPort = (input: ConsistentSnapshotPortInput): SnapshotPort => ({
  capture: async (label: string) => {
    const consistent = await input.revision.readConsistent(async (_scope, current) => {
      await input.guard(async () => undefined)
      return current
    })
    const points = await input.listPoints()
    const first = points[0]
    input.onEvent?.('snapshot:consistent-read', {
      label,
      revision: consistent.revision,
      dataVersion: consistent.dataVersion,
      points: points.length,
    })
    return { snapshotId: first === undefined ? `snap-${label}-${input.now()}` : first.id, verified: true }
  },
})

/** 恢复端口用失败结果表达「没提交」时，用这个内部标记把日志一起回滚（不改变对外语义）。 */
class RestoreNotCommitted extends Error {
  constructor() {
    super('restore-not-committed')
    this.name = 'RestoreNotCommitted'
  }
}

/**
 * 读库级版本（`PRAGMA user_version`）：第一列就是版本号，读不出来返回 `null`。
 * 不把失败吞成 0 —— 0 是「库存在但没写过版本」，和「读不到」是两回事。
 */
const readSqliteUserVersion = async (driver: SqliteDriverPort): Promise<number | null> => {
  try {
    const stmt = await driver.prepare('PRAGMA user_version')
    const rows = await stmt.all([])
    const first: unknown = rows[0]
    if (typeof first !== 'object' || first === null) {
      return null
    }
    const value = Object.values(first as Record<string, unknown>)[0]
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

/**
 * 一键把宿主底层实例装配成完整的 `RootEnvironment`（W15-02 子项 C）。
 *
 * 内部流程：
 *   1. 在独立的 `PortRegistry`（或传入的 `input.registry`）上注册全部 4 个 `PORT_SLOTS`
 *      （`sqlite`、`legacy-idb`、`host-ports`、`native-adapters`）；
 *   2. 组装全部 15 个 `FeaturePorts`；
 *   3. 构造 `EnvironmentSeed` 并调用 `assembleMobilePorts(registry, seed)` 返回 `RootEnvironment`。
 */
export const assembleFullMobileEnvironment = async (
  input: FullMobileHostInput,
): Promise<RootEnvironment> => {
  const registry = input.registry ?? createPortRegistry()
  /**
   * **先登记、后解析**（顺序是语义，不是风格）：登记只声明「这四个槽位由本函数提供」，
   * 工厂要等到最后的 `assembleMobilePorts(registry, seed)` 才被调用。
   *
   * 为什么提前：诊断页 / 救生页读的必须是**这一份**注册表（装配用的就是它）。以前登记写在
   * 函数末尾，而 `_layout` 的救生页读的是**进程级默认表**（生产从不往里写）——于是`sqlite` /
   * `legacy-idb` / `host-ports` / `native-adapters` 四行永远显示「等 W11-0x 的 apps/mobile/src/platform/*」，
   * 哪怕装配其实已经把真实现接上了；真机上还会把「加密闸门失败」误读成「端口目录缺失」。
   * 提前登记之后：装配在哪一步失败，界面就报那一步的真实原因，端口该显示「已接」就显示已接。
   */
  const pending: { sqlite?: SqliteSlotPorts; legacy?: LegacyIdbSlotPorts } = {}
  const requirePending = <T>(value: T | undefined, slot: PortSlot): T => {
    if (value === undefined) {
      throw new Error(`装配顺序错误：槽位 ${slot} 的工厂在它被赋值之前就被调用了`)
    }
    return value
  }
  registry.register('sqlite', () => requirePending(pending.sqlite, 'sqlite'), {
    origin: 'w15-02:productionAssembly:sqlite',
    replace: true,
  })
  registry.register('legacy-idb', () => requirePending(pending.legacy, 'legacy-idb'), {
    origin: 'w15-02:productionAssembly:legacy-idb',
    replace: true,
  })
  registry.register(
    'host-ports',
    () => ({
      network: input.network,
      secureStore: input.secureStore,
      files: input.files,
    }),
    {
      origin: 'w15-02:productionAssembly:host-ports',
      replace: true,
    },
  )
  registry.register(
    'native-adapters',
    () => ({
      adapters: input.adapters,
    }),
    {
      origin: 'w15-02:productionAssembly:native-adapters',
      replace: true,
    },
  )
  /**
   * P0-05 复审第 1 条：revision 存储必须在**任何读写之前**建好（建表幂等），
   * 并且全进程只有一个包装驱动 —— 下面的设置预热、装配出来的各 feature 都用它。
   */
  const revision = createRevisionStore({ driver: input.driver })
  await revision.ensure()
  const driver = revision.driver
  // 公告已读账 + 门禁账：没注入 storage 就用 `settings` 表做持久层（启动预读，运行期同步读写）。
  // 之前这里缺省是纯内存 ⇒ 冷启动已读状态重置、同一公告反复弹 5 秒强制阅读。
  const storage =
    input.storage ??
    (await createWriteThroughStorage(createSqlSettingsStore(driver, () => Date.now()), [
      ANNOUNCEMENT_READ_KEY,
      GATE_BOOK_STORAGE_KEY,
    ]))
  /**
   * 备份加密闸门（P0-04）：启动时**先重探一次能力**（`refreshBackupCryptoCapability`），
   * 再经 `createBackupKeyStore` 读密钥记录（首次运行才生成一把并写回）。
   * 能力不可用 / 密钥记录损坏 / 读不出来 —— 一律抛 ⇒ 装配失败关闭并带真实原因，
   * 绝不「退化成明文备份」，也不「读坏就重建一把」（重建会让已有备份永久打不开）。
   */
  /**
   * 加密引擎的选择发生在**读密钥之前**：闸门（能力自检）与端口（真加密）必须是同一份实现。
   * 原生宿主缺省 = 没有（Node / 没有原生实现的宿主），此时行为与引入本字段之前逐字相同。
   */
  const backupCrypto =
    input.backupCrypto ??
    createMobileBackupCrypto(input.backupCryptoHost == null ? {} : { nativeHost: input.backupCryptoHost })
  /**
   * 口令 / 盐的随机源 = **本次选中的加密引擎**的 `randomBytes`。
   *
   * 这一条是真机硬阻塞的修复：Hermes 没有 `globalThis.crypto`，以前只认宿主 `getRandomValues`，
   * 于是「引擎自检通过（原生 quick-crypto 可用）、密钥却生成失败」⇒ 首启选择之后仍然装配失败。
   * 引擎的 CSPRNG 已在自检里验过（两次取样必须不同），用它造口令/盐与造 nonce 是同一份随机源；
   * WebCrypto 引擎那条路的 `randomBytes` 同样走宿主 `getRandomValues`，行为逐字不变。
   */
  const cryptoEngine = backupCrypto.engine
  const backupKeyRef = await resolveBackupKeyRefAtBoot({
    secureStore: input.secureStore,
    // 原生引擎自检走引擎本身（Hermes 没有 subtle 也能过）；WebCrypto 路径仍按宿主 subtle 自检。
    probe: backupCrypto.probe,
    ...(cryptoEngine === undefined ? {} : { randomBytes: (length: number) => cryptoEngine.randomBytes(length) }),
    ...(input.backupKeyRef === undefined ? {} : { injected: input.backupKeyRef }),
  })
  const built = assembleFullFeaturePorts({ ...input, storage, backupKeyRef, revision, backupCrypto })
  /**
   * P0-05 复审第 2 条：**在开放任何业务写入之前**结清上次停在 `applying` 的导入事务。
   *
   * 为什么卡在这里：装配函数已经把全部端口造好（会写主库的口都在里面），但它们此刻还没
   * 交给任何人；再晚一步（交给 UI 之后）就退化成复审批评的「先让用户在半截数据上写，再补偿」。
   * 结清失败 ⇒ 这里抛 ⇒ 装配失败 ⇒ 启动流程拒绝进入正常模式（不静默继续）。
   *
   * 边界：这一步之前唯一发生过的写入是 announcement 已读账的预热（`settings` 表），
   * 它不参与导入 journal，也不在导入激活的目标集合里。
   */
  // ── S05：文件对象迁出。位置是硬约束 ——
  //    · `applySqliteSchema` 之后：拿到的驱动必须已经建好表，否则 `detectPendingFileObjects`
  //      会以 `schema-not-applied` 失败关闭；
  //    · 任何 session repository 读路径之前：下面的 `settlePendingImport()` 就是第一处读。
  const migration = await built.wire.runFileObjectsMigrationAtBoot()
  if (migration.remaining > 0) {
    // 迁不完（例如 halt 策略停在冲突行）：如实上报，不假装迁完了；旧 BLOB 一个字节都没清。
    console.warn('[boot] 文件对象迁出未完成', {
      migrated: migration.migrated,
      remaining: migration.remaining,
      rounds: migration.rounds,
    })
  }
  await built.settlePendingImport()
  // ── S07-L3：结清之后启动调度器（第一 tick 要读「已确认落盘的写入序号」；错过窗口在 start 内上报）。
  try {
    await built.wire.startBackupSchedulerAtBoot()
  } catch (error) {
    // 自动备份起不来不该让整个 App 起不来，但**必须**留下可 grep 的真实原因（不静默）。
    console.warn('[boot] 自动备份调度启动失败', {
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  const nowMs = () => built.clock.now()

  /**
   * 会话自动标题：首轮回答结束后由页面触发一次（见 `app/index.tsx`）。
   * 端点与 Key 口径和聊天 transport 完全同一份，避免标题请求打到一个来源、正文打到另一个。
   */
  const generateSessionTitle = createMobileTitleGenerator({
    network: input.network,
    baseUrl: input.baseUrl,
    resolveEndpoint: built.resolveModelEndpoint,
    readApiKey: built.readModelApiKey,
  })

  const sqliteSlot = input.sqliteSlot ?? createDefaultSqliteSlotPorts(driver, nowMs)

  /**
   * P0-06 消费点：旧库端口「是谁给的」决定这一版能不能建空库。
   *
   * 没注入真实只读探测口时**不编造事实** —— 缺省是 `unknown`（`sourceSnapshot()` 报
   * `available: false` + `legacy-store-unprobed`），F15 判定在第 4 步 refuse，
   * `mayInitializeEmptyDatabase = false`，boot 状态机里因此根本没有「初始化空库」这条边。
   * 三态在这里严格分开，**只有 `absent` 允许初始化空库**：
   *   · `absent`  → allow-initialize（调用方必须显式注入 `createAbsentLegacyIdbSlotPorts()`）；
   *   · `present` → require-migration（有旧库就必须迁，不许建空库）；
   *   · `unknown` → enter-safe-mode（禁止建空库 + 上报**真实原因**，不是一句「启动失败」）。
   */
  const legacySlot: LegacyIdbSlotPorts =
    input.legacySource ??
    (input.legacyProbe === undefined
      ? createEmptyLegacyIdbSlotPorts()
      : legacySlotFromProbe(input.legacyProbe))
  const legacyState = await probeLegacySlot(legacySlot)
  if (legacyProbeAction(legacyState) === 'enter-safe-mode') {
    // 上报真实原因（logcat 可 grep `[boot] 旧库`）：诊断看到的是「没探测到旧库状态」，
    // 而不是含糊的「启动失败」。用户可见的提示由 F15 的 refuse 决定，两者在说同一件事。
    console.warn('[boot] 旧库状态无法确认 ⇒ 禁止初始化空库，进入安全模式', {
      reason: legacyProbeReason(legacyState),
    })
  }

  // 槽位工厂在 `assembleMobilePorts()` 里才被调用，这里只把「解析好的实现」放进去。
  pending.sqlite = sqliteSlot
  pending.legacy = legacySlot

  const seed: EnvironmentSeed = {
    platform: input.platform,
    features: built.features,
    snapshot: built.snapshot,
    clock: built.clock,
    ids: built.ids,
    checksum: built.checksum,
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
  }

  const ports = await assembleMobilePorts(registry, seed)
  return {
    platform: input.platform,
    // 「数据库版本」读真值：`PRAGMA user_version` 是库级版本，和 `schema_tables` 的每表版本不是一回事。
    // 读失败返回 null，设置页照旧显示「读不到」—— 不拿目标版本冒充当前版本。
    ports: {
      ...ports,
      readDatabaseVersion: () => readSqliteUserVersion(driver),
      generateSessionTitle,
      storageSummary: built.storageSummary,
    },
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
  }
}
