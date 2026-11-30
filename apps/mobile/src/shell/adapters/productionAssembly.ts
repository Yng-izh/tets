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
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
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
import type { DurableFilePort, FilePort } from '@jingluo/contracts/files'
import type { SecureStorePort } from '@jingluo/contracts/security'
import type { CapabilityReport, MobilePlatform, PlatformPorts, RootEnvironment } from '../composeRoot.js'
import type { FeaturePorts } from '../featurePorts.js'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { createBackupCrypto } from '@jingluo/infrastructure/backup/crypto'
import { createContentAddressedStore } from '@jingluo/infrastructure/filesystem/content-store'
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
import { createMobileAttachmentDeps, type MobileAttachmentDepsInput } from './attachmentDeps.js'
import { createMobileTitleGenerator } from './autoTitleDeps.js'
import { createMobileChatDeps } from './chatDeps.js'
import { chatRequestPreferences } from './chatRequestPreferences.js'
import {
  createMobileDataProtectionDeps,
  type BackupKeyRef,
  type MobileSnapshotSources,
  type SnapshotRevisionPort,
} from './dataProtectionDeps.js'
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
import type { LegacyIdbProbePort } from './legacyIdbProbe.js'
import { legacySnapshotFromProbe } from '../composeRoot.js'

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
 * 为什么可能返回 `undefined`：仓的 `putObject` 要求 `DurableFilePort`（`writeAtomic` / `stat`），
 * 而装配入参只有 `FilePort`。拿非原子端口硬凑一个仓，等于「假装落盘」—— 所以没注入
 * `durableFiles` 时**两个仓储一起走兼容窗口内的老路径**（原件仍进 `file_objects.bytes`），
 * 宁可两边都不绑，也不做「一边仓、一边列」的半迁移。
 */
type MobileObjectBinding = NonNullable<NonNullable<MobileAttachmentDepsInput['options']>['objects']>

const createMobileObjectBinding = (
  input: Pick<FullMobileHostInput, 'durableFiles'>,
  deps: { readonly hash: HashFn; readonly now: () => number; readonly scopeId: string },
): MobileObjectBinding | undefined => {
  const files = input.durableFiles
  if (files === undefined) {
    return undefined
  }
  return {
    store: createContentAddressedStore({ files, now: deps.now, hash: deps.hash }),
    scopeId: deps.scopeId,
  }
}

/** 墓碑的一条记录（只取本层要用的两列；形状与 `deletionContract.DeletionTombstone` 对齐）。 */
export type TombstoneRecord = {
  readonly kind: string
  readonly objectId: string | null
}

/** 备份加密密钥引用在 SecureStore 里的键名（只存「口令 + 盐 + 版本号」，不存派生后的 KEK）。 */
export const BACKUP_KEY_REF_STORE_KEY = 'jingluo.backup.keyRef.v1'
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

/** CSPRNG 随机字节（十六进制）。拿不到宿主随机源就**抛**：不许用固定值/时间戳凑一把钥匙（P0-04）。 */
const randomHex = (byteLength: number, purpose: string): string => {
  const host = (globalThis as { crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array } }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    throw new Error(
      `备份加密密钥生成失败（${purpose}）：宿主没有 crypto.getRandomValues，` +
        '拒绝用非随机值凑密钥，也拒绝降级为明文备份（P0-04）',
    )
  }
  const bytes = new Uint8Array(byteLength)
  host.getRandomValues(bytes)
  return toHex(bytes)
}

/**
 * 备份加密的密钥来源：**SecureStore**（本仓现有的密钥管理介质）。
 *
 * 三条口径：
 *   · **只存引用**：口令与盐以引用形式落 SecureStore，派生出来的 KEK 不落盘、不进日志；
 *   · **读不到就建、建不成就不装配**：首次运行生成一把（口令 32B + 盐 16B，均来自宿主 CSPRNG）
 *     并写回，之后每次只读；SecureStore 读写任何一步失败都原样上抛 —— 装配失败关闭，
 *     **绝不退回明文**；
 *   · **读到损坏不重建**：JSON 坏 / 字段不合法一律抛。重建会让已经写出去的备份永久打不开，
 *     那比「这次备份失败」严重得多。
 *
 * 已知边界（写在代码里，不只写在报告里）：这把密钥是本机生成的；SecureStore 被清掉
 * （换机 / 重装 / 用户清数据）之后**旧备份无法在本机解开**，跨设备恢复需要用户口令（UI 尚未接入）。
 */
export const loadOrCreateBackupKeyRef = async (secureStore: SecureStorePort): Promise<BackupKeyRef> => {
  const stored = await secureStore.get(BACKUP_KEY_REF_STORE_KEY)
  if (typeof stored === 'string' && stored.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(stored)
    } catch (error) {
      throw new Error(
        `备份密钥引用已损坏（SecureStore: ${BACKUP_KEY_REF_STORE_KEY}）：${reasonOf(error)}；` +
          '拒绝重新生成（那会让已有备份永久打不开），也不会退回明文',
      )
    }
    const record = parsed as { keyVersion?: unknown; passphrase?: unknown; saltHex?: unknown }
    const salt = typeof record.saltHex === 'string' ? fromHex(record.saltHex) : null
    const keyVersion = record.keyVersion
    const passphrase = record.passphrase
    if (
      typeof keyVersion !== 'number' ||
      !Number.isSafeInteger(keyVersion) ||
      keyVersion < 0 ||
      typeof passphrase !== 'string' ||
      passphrase === '' ||
      salt === null ||
      salt.length < 8
    ) {
      throw new Error(
        `备份密钥引用字段不合法（SecureStore: ${BACKUP_KEY_REF_STORE_KEY}）：` +
          'keyVersion / passphrase / saltHex 缺一或格式不对，拒绝猜',
      )
    }
    return { keyVersion, passphrase, salt }
  }
  const passphrase = randomHex(BACKUP_KEY_PASSPHRASE_BYTES, '口令')
  const saltHex = randomHex(BACKUP_KEY_SALT_BYTES, '盐')
  await secureStore.set(
    BACKUP_KEY_REF_STORE_KEY,
    JSON.stringify({ keyVersion: BACKUP_KEY_REF_VERSION, passphrase, saltHex }),
  )
  const salt = fromHex(saltHex)
  if (salt === null) {
    throw new Error('备份密钥盐编码失败（内部错误）：拒绝带着坏盐继续装配')
  }
  return { keyVersion: BACKUP_KEY_REF_VERSION, passphrase, salt }
}

/**
 * 一致性读的 revision（P0-03）：两半拼起来。
 *
 *   · `PRAGMA data_version` —— 真 SQLite 上反映**别的连接**的提交（进程外写入）。
 *     内存替身 / 老宿主没有这条 PRAGMA ⇒ 如实记 `no-pragma`，**不编一个数字顶上**；
 *   · 各表的「最新时间戳」—— 补上同一连接内的写入（本机改标题、写草稿都落在这里）。
 *
 * 为什么不用 `MAX()` / `COUNT(*)`：仓内 SQL 引擎（`packages/infrastructure/src/storage/sqlite/sql`）
 * **没有聚合函数**（`COUNT(*)` 连参数都解析不了），`ORDER BY <ts> DESC LIMIT 1` 是等价的写法。
 * 已知边界：采集期间「只删不加」的写入不会改变最新时间戳 ⇒ 这一档靠 `data_version`（真机）覆盖，
 * 替身上测不到。要更强的一致性记号得由底座给端口（见报告）。
 */
const SNAPSHOT_REVISION_POINTS: readonly (readonly [string, string])[] = [
  ['sessions', 'updated_at'],
  ['messages', 'created_at'],
  ['drafts', 'updated_at'],
  ['settings', 'updated_at'],
  ['app_assets', 'updated_at'],
  ['session_memory', 'updated_at'],
]

const readSnapshotRevision = async (driver: SqliteDriverPort): Promise<string> => {
  const parts: string[] = []
  let dataVersion = 'no-pragma'
  try {
    const rows = await (await driver.prepare('PRAGMA data_version')).all([])
    const first = Object.values((rows[0] ?? {}) as Record<string, unknown>)[0]
    if (typeof first === 'number' && Number.isFinite(first)) {
      dataVersion = String(first)
    }
  } catch {
    // 宿主 / 内存替身没有这条 PRAGMA：不猜、不编，下面那半仍然有效。
  }
  parts.push(dataVersion)
  for (const [table, column] of SNAPSHOT_REVISION_POINTS) {
    // 不能写别名：仓内解析器只接受裸列名 / `*`（`AS` 会被判成 sql-unsupported），
    // 读回时按列名取值（真 SQLite 与内存替身都是这个形状）。
    const rows = await (
      await driver.prepare(`SELECT ${column} FROM ${table} ORDER BY ${column} DESC LIMIT 1`)
    ).all([])
    const row = rows[0] as Record<string, unknown> | undefined
    const stamp = Number(row?.[column] ?? 0)
    parts.push(`${table}:${Number.isFinite(stamp) ? stamp : 0}`)
  }
  return parts.join('|')
}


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
  readonly sqliteSlot?: SqliteSlotPorts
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
   * 已永久删除的会话墓碑（P0-07）。生产 = `tombstoneStore.readPersistedTombstones` 的映射。
   * **不注入 = 端口拒绝服务**：不知道本机删过什么就不许恢复，绝不折成「没删过」。
   */
  readonly readTombstones?: () => Promise<readonly TombstoneRecord[]>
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

  const accounts = createMobileAccountsDeps({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl,
    nowMs,
    ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
    ...(input.onSessionLost === undefined ? {} : { onSessionLost: input.onSessionLost }),
  })

  /**
   * P0-02：会话仓储与附件仓储**必须绑同一个 `{ store, scopeId }`**（同一份引用，只算一次）。
   * 两侧各自算一次就会出现「同一个附件被写到两个作用域」，读回时找不到 → `NO-FALLBACK`。
   */
  const objects = createMobileObjectBinding(input, {
    hash: hashBytes,
    now: nowMs,
    scopeId: accounts.readAccountId(),
  })

  const sessionStore = createMobileSessionStore(input.driver, {
    hasher: hashBytes,
    now: nowMs,
    ...(objects === undefined ? {} : { objects }),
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
    // 与 `createMobileSessionStore` 同一份 `objects`（同一仓 + 同一 scopeId），见上。
    options: { now: nowMs, hasher: hashBytes, ...(objects === undefined ? {} : { objects }) },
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
    const stmt = await input.driver.prepare(sql)
    return (await stmt.all([])) as unknown as readonly Record<string, unknown>[]
  }

  /** 写回同一批真表（恢复侧）。 */
  const writeSql = async (
    sql: string,
    params: readonly (string | number | Uint8Array | null)[],
  ): Promise<void> => {
    const stmt = await input.driver.prepare(sql)
    await stmt.run(params)
  }

  const snapshotSources: MobileSnapshotSources = {
    // 附件原件：走附件仓储同一套端口（内容寻址仓 / 兼容窗口内的老列都由它决定）。
    attachments: {
      readMeta: (attachmentId) => attachments.port.readMeta(attachmentId),
      readOriginal: (attachmentId) => attachments.port.readOriginal(attachmentId),
      writeMeta: (meta) => attachments.port.writeMeta(meta),
      writeOriginal: (attachmentId, bytes) => attachments.port.writeOriginal(attachmentId, bytes),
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

  /** 一致性读的 revision 端口（P0-03）：采集前记、采集后比，变了就重采，不稳就报 stale。 */
  const revisionPort: SnapshotRevisionPort = { read: () => readSnapshotRevision(input.driver) }

  const dataProtectionWiring = createMobileDataProtectionDeps({
    files: input.files,
    sessionStore,
    sha256Hex: hashBytes,
    crypto: createBackupCrypto(),
    keyRef: backupKeyRef,
    /**
     * 墓碑（P0-07）：接 `tombstoneStore` 的真读取入口。**读不出来就抛** ——
     * 折成空集等于「本机没删过东西」，恢复会把用户删掉的会话装回来。
     */
    tombstones: {
      listDeletedSessionIds: async (): Promise<ReadonlySet<string>> => {
        const read = input.readTombstones
        if (read === undefined) {
          // 失败关闭：没有墓碑读取口就不知道本机删过什么，折成空集 = 恢复会把删除的会话装回来。
          throw new Error(
            '墓碑读取端口未注入（readTombstones）：无法判定本机删过什么，拒绝恢复（P0-07）',
          )
        }
        const ids = new Set<string>()
        for (const row of await read()) {
          if (row.kind === 'object' && row.objectId !== null) {
            ids.add(row.objectId)
          }
        }
        return ids
      },
    },
    // 账号 scope：游客 → 正式用户由账号层给值；备份与恢复都按它比对归属。
    scopeId: () => accounts.readAccountId(),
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
    scopeId: () => accounts.readAccountId(),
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
  // 备份加密密钥（P0-04）：SecureStore 里没有就生成一把并写回；读写任何一步失败都抛（失败关闭）。
  const backupKeyRef = input.backupKeyRef ?? (await loadOrCreateBackupKeyRef(input.secureStore))
  const built = assembleFullFeaturePorts({ ...input, storage, backupKeyRef })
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
