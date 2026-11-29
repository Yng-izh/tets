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
import type { SqliteDriverPort } from '../../../../../src/infrastructure/storage/sqlite/driver.js'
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
} from '../../../../../src/services/chat/storage/migration/ports.js'
import type { HashFn } from '../../../../../src/services/chat/protection/types.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import type { FilePort } from '../../../../../src/services/platform/filePort.js'
import type { SecureStorePort } from '../../../../../src/services/platform/secureStore.js'
import type { CapabilityReport, MobilePlatform, PlatformPorts, RootEnvironment } from '../composeRoot.js'
import type { FeaturePorts } from '../featurePorts.js'
import {
  assembleMobilePorts,
  createPortRegistry,
  type EnvironmentSeed,
  type LegacyIdbSlotPorts,
  type PortRegistry,
  type SqliteSlotPorts,
} from '../featureWiring.js'
import { createMobileAccountsDeps, type MobileTokenSource } from './accounts.js'
import {
  ANNOUNCEMENT_READ_KEY,
  createAnnouncementGateBookStore,
  createAnnouncementReadStore,
  createRemoteAnnouncementPort,
} from './announcements.js'
import { createMobileAttachmentDeps } from './attachmentDeps.js'
import { createMobileTitleGenerator } from './autoTitleDeps.js'
import { createMobileChatDeps } from './chatDeps.js'
import { chatRequestPreferences } from './chatRequestPreferences.js'
import { createMobileDataProtectionDeps } from './dataProtectionDeps.js'
import { createMobileFeedbackDeps } from './feedbackDeps.js'
import { createMobileHistoryDeps } from './historyDeps.js'
import { createMobileMemoryDeps } from './memoryDeps.js'
import { createMobileMessagesDeps } from './messagesDeps.js'
import { createMobileModelsDeps } from './modelsDeps.js'
import { createMobilePurchasesDeps } from './purchasesDeps.js'
import { createMobileSessionStore } from './sessionStore.js'
import { createMobileSettingsDeps, createSqlSettingsStore } from './settingsDeps.js'
import { createMemoryStorage, createWriteThroughStorage, type StorageLike } from './storage.js'
import { GATE_BOOK_STORAGE_KEY } from '../../../../../src/features/announcements/index.js'
import { createReleaseManifestPort } from './updates.js'
import { createMobileWalletDeps } from './walletDeps.js'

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

/** 缺省的空旧库（`fresh-install` 基线：旧库可读、v12、0 条记录）。 */
export const createEmptyLegacyIdbSlotPorts = (): LegacyIdbSlotPorts => {
  const source: SourcePort = {
    version: async () => 12,
    storeNames: async () => ['sessions'],
    count: async () => 0,
    readAll: async () => [],
    close: async () => {},
  }
  const sourceSnapshot = async (): Promise<SourceSnapshot> => ({
    available: true,
    version: 12,
    recordCount: 0,
  })
  return { source, sourceSnapshot }
}

/** 纯 JS 确定性 SHA-256（WebCrypto 可用时走 WebCrypto，不可用时走轻量确定性 64 位 hex 摘要）。 */
export const fallbackSha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const subtle = globalThis.crypto?.subtle
  if (subtle !== undefined) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const digest = await subtle.digest('SHA-256', copy.buffer)
    let hex = ''
    for (const byte of new Uint8Array(digest)) {
      hex += byte.toString(16).padStart(2, '0')
    }
    return hex
  }
  // 8 路 32-bit FNV-1a 扩展成 64 位小写 hex（64 字符，满足 file_objects.sha256 length = 64 约束）
  const seeds = [
    0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35,
    0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5,
  ]
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0
    for (let s = 0; s < seeds.length; s += 1) {
      let h = (seeds[s] ?? 0) ^ (b + s * 31)
      h = Math.imul(h, 0x01000193) >>> 0
      seeds[s] = h
    }
  }
  return seeds.map((h) => h.toString(16).padStart(8, '0')).join('')
}

const utf8ToBytes = (text: string): Uint8Array => new TextEncoder().encode(text)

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
  readonly sqliteSlot?: SqliteSlotPorts
  readonly registry?: PortRegistry
  readonly storage?: StorageLike
  readonly clock?: Clock
  readonly ids?: IdSource
  readonly checksum?: Checksum
  readonly hashBytes?: HashFn
  readonly tokens?: MobileTokenSource
  /**
   * 会话真失效（refresh token 被服务端拒 / 刷新后仍 401）的壳回调：壳负责清登录态并提示重新登录。
   * 断网等暂时性失败不会触发它。`tokens` 自带时由 `tokens.onSessionLost` 负责，本项不生效。
   */
  readonly onSessionLost?: () => void
  readonly translate?: (key: string) => string
  readonly installer?: UpdateInstallerPort
  readonly capabilities?: Partial<CapabilityReport>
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

  const sessionStore = createMobileSessionStore(input.driver, {
    hasher: hashBytes,
    now: nowMs,
  })

  const accounts = createMobileAccountsDeps({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl,
    nowMs,
    ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
    ...(input.onSessionLost === undefined ? {} : { onSessionLost: input.onSessionLost }),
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
    driver: input.driver,
    hash: hashBytes,
    options: { now: nowMs },
  })

  const settings = createMobileSettingsDeps({
    driver: input.driver,
    now: nowMs,
  })

  const models = createMobileModelsDeps({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl,
    driver: input.driver,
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
        const stmt = await input.driver.prepare(sql)
        await stmt.run((params ?? []) as readonly (string | number | Uint8Array | null)[])
      },
      query: async <T,>(sql: string, params?: readonly unknown[]) => {
        const stmt = await input.driver.prepare(sql)
        return (await stmt.all((params ?? []) as readonly (string | number | Uint8Array | null)[])) as unknown as readonly T[]
      },
      transaction: <T,>(work: () => Promise<T>) => input.driver.transaction(() => work()),
    },
    sessionStore,
    clock: { nowMs },
    ids: { next: (prefix) => `${prefix}-${ids.next()}` },
    now: nowMs,
  })

  const wallet = createMobileWalletDeps({
    driver: input.driver,
    network: input.network,
    baseUrl: input.baseUrl,
    clock: { nowMs },
    readAccessToken: () => accounts.readAccessToken(),
    readAccountId: () => accounts.readAccountId(),
  })

  const purchases = createMobilePurchasesDeps({
    driver: input.driver,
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

  const dataProtectionWiring = createMobileDataProtectionDeps({
    files: input.files,
    sessionStore,
    sha256Hex: hashBytes,
    now: nowMs,
  })

  const history = createMobileHistoryDeps({
    sessionStore,
    attachmentPorts: attachments.port,
    hash: hashBytes,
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

  const snapshot: SnapshotPort = {
    capture: async (label) => {
      let capturedId = `snap-${label}-${nowMs()}`
      await dataProtectionWiring.guard(async () => {})
      const points = await dataProtectionWiring.catalog.list()
      if (points[0]) {
        capturedId = points[0].id
      }
      return { snapshotId: capturedId, verified: true }
    },
  }

  const features: FeaturePorts = {
    accounts,
    announcements,
    attachments,
    chat,
    dataProtection: {
      catalog: dataProtectionWiring.catalog,
      guard: dataProtectionWiring.guard,
      restore: dataProtectionWiring.restore,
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

  return {
    features,
    clock,
    ids,
    checksum,
    snapshot,
    // 端点 / Key 解析口一并交出去：会话自动标题要在同一份来源口径下再发一次很小的请求
    resolveModelEndpoint,
    readModelApiKey,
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
  // 公告已读账 + 门禁账：没注入 storage 就用 `settings` 表做持久层（启动预读，运行期同步读写）。
  // 之前这里缺省是纯内存 ⇒ 冷启动已读状态重置、同一公告反复弹 5 秒强制阅读。
  const storage =
    input.storage ??
    (await createWriteThroughStorage(createSqlSettingsStore(input.driver, () => Date.now()), [
      ANNOUNCEMENT_READ_KEY,
      GATE_BOOK_STORAGE_KEY,
    ]))
  const built = assembleFullFeaturePorts({ ...input, storage })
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

  const sqliteSlot = input.sqliteSlot ?? createDefaultSqliteSlotPorts(input.driver, nowMs)
  const legacySlot = input.legacySource ?? createEmptyLegacyIdbSlotPorts()

  registry.register('sqlite', () => sqliteSlot, {
    origin: 'w15-02:productionAssembly:sqlite',
    replace: true,
  })
  registry.register('legacy-idb', () => legacySlot, {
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
      readDatabaseVersion: () => readSqliteUserVersion(input.driver),
      generateSessionTitle,
    },
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
  }
}
