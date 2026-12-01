/**
 * 首次启动闸门（S01-3「迁移完成标记」的姐妹口）—— **什么都不问，直接进聊天页**。
 *
 * ## 为什么不再问用户
 * 旧版 Capacitor 壳的数据在 WebView 的 IndexedDB，新版在应用私有目录 `files/SQLite/`，**目录完全隔离**：
 * 新建一个空 SQLite 库不会读、写、覆盖或删除旧数据。旧库探测桥已整套删除，生产里 `legacyProbe`
 * 恒为 `capability-blocked`（「没有探测能力」，**不是**「探测出了问题」）。所以首启页（「你之前用过旧版本吗」
 * 「确认这台手机上没有旧记录吗」）保护的是一个不存在的风险，却让每个新用户多点 2~5 下。
 * 想带旧记录的人，之后在设置 →「聊天记录与备份」页导入文件即可（导入是合并，不会覆盖现有对话）。
 *
 * ## 顺序（不许颠倒）
 *   1. `preflightLegacyStore()`：**先**问迁移完成标记 —— 命中 ⇒ 直接开库（零探测）；
 *   2. 再问「全新安装」标记（{@link FRESH_INSTALL_MARKER_KEY}）—— 命中 ⇒ 直接开库（零探测）；
 *   3. 都没命中且结论是 `capability-blocked`（或探测真跑完的 `not-found`）⇒ **自动**写「全新安装」标记
 *      （语义：本机首次启动已自动创建空库），**写成功后**才 `openDatabaseAfterLegacyProbe()` 建库，直接 ready。
 *      没有任何界面选择步骤；此后每次冷启动都在第 2 步命中，零探测；
 *   4. 写标记失败 ⇒ **不开库**（`first-run-marker-write-failed`，走救援页的通用文案）；
 *   5. `ok`（真探到旧库）⇒ 开库并交给迁移，不写「全新安装」标记；
 *   6. `unreadable` / `version-unknown` / `probe-failed`（探测跑了但结论不可信，旧数据**可能还在**）
 *      以及 `not-probed` 与任何未登记的结论 ⇒ **拒绝**：不建库、不写标记，进救援页
 *      （见 {@link NEVER_OPEN_STATUSES}、{@link FIRST_RUN_UNSURE_MESSAGE}）。
 *
 * 本文件零平台依赖（标记存储的读写端口由构造参数注入），Node 单测可直接驱动整条闭环。
 */
import { openDatabaseAfterLegacyProbe, preflightLegacyStore } from './adapters/bootPorts.js'
import type {
  BootDatabaseIo,
  BootDatabaseStep,
  FreshInstallMarkerPin,
  LegacyPreflight,
} from './adapters/bootPorts.js'
import type { LegacyMigrationMarkerStore } from './adapters/legacyMigrationBridge.js'
import type { LegacyIdbProbePort } from './adapters/legacyIdbProbe.js'

const reasonOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/**
 * 探测结论不可信而被拒绝时给用户看的话（不含技术字样；仍然不许建库）。
 * 此时数据库没有打开，导入无处可写，所以**不许**再说「先导入旧版备份」：只给兑现得了的下一步。
 */
export const FIRST_RUN_UNSURE_MESSAGE =
  '暂时无法确认这台手机上有没有旧记录，旧数据可能还在，所以没有新建任何空白记录。请完全关闭应用后重新打开再试，并先不要卸载应用。'

/** 「全新安装」标记没写成功：不建库（界面走救援页的通用文案）。 */
export const FIRST_RUN_MARKER_WRITE_FAILED_CODE = 'first-run-marker-write-failed'

// ───────────────────────── 「全新安装」标记（首次启动时自动写） ─────────────────────────

export const FRESH_INSTALL_MARKER_SCHEMA = 'jingluo.first-run.fresh-install' as const
/** 标记格式版本。**只增不改**：字段语义变了就 bump，未登记版本一律不认。 */
export const FRESH_INSTALL_MARKER_VERSION = 1
export const FRESH_INSTALL_MARKER_VERSIONS: readonly number[] = Object.freeze([1])
/** 存储键（SecureStore / 键值存储都按它取）。键名沿用，已写过标记的机器照常命中。 */
export const FRESH_INSTALL_MARKER_KEY = 'jingluo.first-run.fresh-install.v1'

/**
 * 一条「全新安装」标记。语义：**本机首次启动已自动创建空库**。
 *
 * 它**不是**迁移完成标记（那是「我迁过」的证据，字段来自迁移回执）；两者互不冒充。
 * 标记只由 {@link createFreshInstallMarkerStore} 在闸门自动写出；
 * `state: 'confirmed'` + `userConfirmed: true` 沿用旧版字面量（格式 v1 只增不改：
 * 之前由用户点击写下的标记，和现在自动写下的标记，读出来是同一种）。
 */
export type FreshInstallMarker = {
  readonly schema: typeof FRESH_INSTALL_MARKER_SCHEMA
  readonly markerVersion: number
  /** 写标记的时刻（ms since epoch，注入时钟）。 */
  readonly confirmedAt: number
  readonly state: 'confirmed'
  readonly userConfirmed: true
}

const isRecordOf = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSafeCountOf = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** 解析 + 校验一条「全新安装」标记。每一步都拒，**不做字段补齐**。 */
export const parseFreshInstallMarker = (raw: unknown): FreshInstallMarkerPin => {
  if (!isRecordOf(raw)) {
    return { status: 'invalid', detail: '「全新安装」标记不是对象' }
  }
  if (raw['schema'] !== FRESH_INSTALL_MARKER_SCHEMA) {
    return { status: 'invalid', detail: `「全新安装」标记 schema 不是 ${FRESH_INSTALL_MARKER_SCHEMA}` }
  }
  const markerVersion = raw['markerVersion']
  if (!isSafeCountOf(markerVersion) || !FRESH_INSTALL_MARKER_VERSIONS.includes(markerVersion)) {
    return { status: 'invalid', detail: `未登记的「全新安装」标记版本 ${String(markerVersion)}` }
  }
  if (raw['state'] !== 'confirmed') {
    return { status: 'invalid', detail: `「全新安装」标记 state 不是 confirmed：${String(raw['state'])}` }
  }
  if (raw['userConfirmed'] !== true) {
    return { status: 'invalid', detail: '「全新安装」标记字段不完整：不认' }
  }
  const confirmedAt = raw['confirmedAt']
  if (!isSafeCountOf(confirmedAt)) {
    return { status: 'invalid', detail: `「全新安装」标记 confirmedAt 不合法：${String(confirmedAt)}` }
  }
  return {
    status: 'confirmed',
    detail: `本机首次启动已自动创建空库（${new Date(confirmedAt).toISOString()}）`,
  }
}

/** 标记存储端口（生产 = SecureStore 键值口；单测 = 内存）。 */
export type FreshInstallMarkerStorePorts = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  readonly remove?: () => Promise<void>
  readonly now: () => number
}

export type FreshInstallMarkerStore = {
  /** 只读加载。空 ⇒ absent；坏 ⇒ invalid；读不出来 ⇒ read-failed。**绝不写**。 */
  readonly read: () => Promise<FreshInstallMarkerPin>
  /** 记一条「本机首次启动已自动创建空库」。已经有合法标记就直接返回它（幂等）。 */
  readonly commit: (input: { readonly confirmedAt: number }) => Promise<FreshInstallMarkerPin>
  /** 清掉标记（只在破坏性演练 / 重置时用；生产路径不该调它）。 */
  readonly clear: () => Promise<void>
}

export const createFreshInstallMarkerStore = (
  ports: FreshInstallMarkerStorePorts,
): FreshInstallMarkerStore => {
  const read = async (): Promise<FreshInstallMarkerPin> => {
    let raw: string | null
    try {
      raw = await ports.read()
    } catch (error) {
      return {
        status: 'read-failed',
        detail: `读「全新安装」标记失败：${reasonOf(error)}`,
      }
    }
    if (raw === null || raw === undefined || raw.trim() === '') {
      return { status: 'absent', detail: '存储里没有「全新安装」标记（这台机器还没自动创建过空库）' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return { status: 'invalid', detail: '「全新安装」标记的 JSON 解不开（当没有，本次写入会覆盖它）' }
    }
    return parseFreshInstallMarker(parsed)
  }

  const commit = async (input: { readonly confirmedAt: number }): Promise<FreshInstallMarkerPin> => {
    const existing = await read()
    if (existing.status === 'confirmed') {
      return existing
    }
    // 坏标记不构成证据；这一次写下的是更新的、完整的标记，允许覆盖。
    const marker: FreshInstallMarker = {
      schema: FRESH_INSTALL_MARKER_SCHEMA,
      markerVersion: FRESH_INSTALL_MARKER_VERSION,
      confirmedAt: input.confirmedAt,
      state: 'confirmed',
      userConfirmed: true,
    }
    const checked = parseFreshInstallMarker(marker)
    if (checked.status !== 'confirmed') {
      return checked
    }
    try {
      await ports.write(JSON.stringify(marker))
    } catch (error) {
      return { status: 'read-failed', detail: `写「全新安装」标记失败：${reasonOf(error)}` }
    }
    return checked
  }

  const clear = async (): Promise<void> => {
    if (ports.remove === undefined) {
      await ports.write('')
      return
    }
    await ports.remove()
  }

  return { read, commit, clear }
}

// ───────────────────────── 判定：这一次启动该走哪条路 ─────────────────────────

/**
 * 「没有探测能力 / 探测真跑完且没有旧库」—— 这两种**自动**建空库（先写标记）。
 *
 * `capability-blocked` 是已知事实（探测桥已删除），不是运行时故障；旧版数据在 WebView IndexedDB，
 * 与新库的 `files/SQLite/` 目录隔离，建空库不会碰它。
 */
export const AUTO_FRESH_STATUSES: readonly string[] = ['capability-blocked', 'not-found']

/**
 * 「探测跑了，但结论不可信」—— 旧数据**可能还在**，永远拒绝建空库（不写标记）。
 * 这三种落 `refused`（救援页如实报原因）。`not-probed` 与未登记的结论同样拒绝（见 {@link decideFirstRunBoot}）。
 */
export const NEVER_OPEN_STATUSES: readonly string[] = ['unreadable', 'version-unknown', 'probe-failed']

export type FirstRunOpenPath =
  /** 迁移完成标记命中：老用户，零探测直接开库。 */
  | 'already-migrated'
  /** 「全新安装」标记命中：之前已自动创建过空库，零探测直接开库。 */
  | 'fresh-install-confirmed'
  /** 真的探到了旧库：必须先迁移（这一步本身不建空库）。 */
  | 'legacy-data-found'
  /** 本机首次启动：先自动写「全新安装」标记，再开库。 */
  | 'auto-first-launch'

export type FirstRunBootDecision =
  | {
      readonly kind: 'open'
      readonly path: FirstRunOpenPath
      /** 只有 `auto-first-launch` 为 true：**先写标记再开库**。 */
      readonly writeFreshInstallMarker: boolean
      readonly reason: string
    }
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string }

/**
 * 纯判定：预检结论 ⇒ 这一次启动做什么。**不做任何 IO**（所以能逐条钉住）。
 * 没有「还没选」这一态：要么开库，要么拒绝。
 */
export const decideFirstRunBoot = (input: { readonly preflight: LegacyPreflight }): FirstRunBootDecision => {
  const { preflight } = input
  if (preflight.status === 'already-migrated') {
    return {
      kind: 'open',
      path: 'already-migrated',
      writeFreshInstallMarker: false,
      reason: '迁移完成标记命中：这台机器已经迁到当前结构 ⇒ 跳过旧库探测，直接打开新库',
    }
  }
  if (preflight.status === 'fresh-install-confirmed') {
    return {
      kind: 'open',
      path: 'fresh-install-confirmed',
      writeFreshInstallMarker: false,
      reason: '「全新安装」标记命中：本机此前已自动创建过空库 ⇒ 跳过旧库探测，直接打开新库',
    }
  }
  if (preflight.status === 'ok') {
    return {
      kind: 'open',
      path: 'legacy-data-found',
      writeFreshInstallMarker: false,
      reason: '旧库存在且可读：先迁移旧数据，绝不是「全新安装」',
    }
  }
  if (AUTO_FRESH_STATUSES.includes(preflight.status)) {
    return {
      kind: 'open',
      path: 'auto-first-launch',
      writeFreshInstallMarker: true,
      reason:
        `没有任何标记，且旧库探测结论为 ${preflight.status}：本机首次启动 ⇒ 先自动写「全新安装」标记，` +
        '再打开新库（此后每次启动零探测直达 ready；旧版数据在另一个目录，空库不会碰它）',
    }
  }
  // NEVER_OPEN_STATUSES、`not-probed` 以及任何未登记的结论：一律拒绝（失败关闭）。
  return {
    kind: 'refused',
    code: `legacy-store-${preflight.status}`,
    reason: FIRST_RUN_UNSURE_MESSAGE,
  }
}

// ───────────────────────── 闭环：预检 → （自动）写标记 → 开库 ─────────────────────────

/**
 * 这一次启动实际走过的步骤（顺序即事实）。**就是** `BOOT_DATABASE_STEPS` ——
 * 首启闭环不自己造一套词汇，否则「trace 里为什么少了这一步」又要重新对表。
 */
export type FirstRunBootTraceStep = BootDatabaseStep

export type FirstRunBootOutcome<Driver> =
  | {
      readonly kind: 'opened'
      readonly driver: Driver
      readonly preflight: LegacyPreflight
      readonly path: FirstRunOpenPath
      readonly trace: readonly FirstRunBootTraceStep[]
    }
  | {
      readonly kind: 'refused'
      readonly code: string
      readonly reason: string
      readonly preflight: LegacyPreflight
      readonly trace: readonly FirstRunBootTraceStep[]
    }

export type FirstRunBootInput<Driver> = {
  /** 旧库探测口（生产恒 `capability-blocked`：桥已删除，这是**已知事实**）。 */
  readonly probe: LegacyIdbProbePort
  /** 迁移完成标记（S01-3）。接了才可能「零探测直达 ready」。 */
  readonly marker?: LegacyMigrationMarkerStore
  /** 「全新安装」标记（首次启动时自动写）。 */
  readonly freshInstall: FreshInstallMarkerStore
  /** 打开 / 初始化数据库的两个动作（**只有结论允许时才被调用**）。 */
  readonly io: BootDatabaseIo<Driver>
  readonly now?: () => number
}

/**
 * 跑一遍首启闭环（**顺序写死**）：
 *   `preflightLegacyStore`（先迁移标记、再「全新安装」标记、最后才看探测能力）→ 纯判定 →
 *   首次启动：自动写「全新安装」标记 → `openDatabaseAfterLegacyProbe` 开库 + 初始化 schema。
 *
 * 三条结构性保证：
 *   1. `refused` 这条路上 `io.open` / `io.initSchema` 一次都不调，也不写标记（所以不可能建出空库）；
 *   2. 写标记在开库**之前**，且写失败就不开库（不留下「库建了、标记没有」的半成品状态）；
 *   3. 探测只在标记**都不命中**时才可能发生 —— 有标记的机器零探测。
 */
export const runFirstRunGatedBoot = async <Driver>(
  input: FirstRunBootInput<Driver>,
): Promise<FirstRunBootOutcome<Driver>> => {
  const now = input.now ?? (() => Date.now())
  const markerOptions = input.marker === undefined ? {} : { marker: input.marker }

  const preflight = await preflightLegacyStore(input.probe, {
    ...markerOptions,
    freshInstall: input.freshInstall,
  })
  const preflightTrace: FirstRunBootTraceStep[] = [
    ...(input.marker === undefined ? [] : (['check-migration-marker'] as const)),
    'check-fresh-install-marker',
    'probe-legacy-store',
  ]

  const decision = decideFirstRunBoot({ preflight })
  if (decision.kind === 'refused') {
    return { kind: 'refused', code: decision.code, reason: decision.reason, preflight, trace: preflightTrace }
  }

  const writtenTrace: FirstRunBootTraceStep[] = []
  if (decision.writeFreshInstallMarker) {
    const committed = await input.freshInstall.commit({ confirmedAt: now() })
    if (committed.status !== 'confirmed') {
      return {
        kind: 'refused',
        code: FIRST_RUN_MARKER_WRITE_FAILED_CODE,
        reason:
          `「全新安装」标记没写成功（${committed.detail}）：本次不建库 —— ` +
          '否则会留下「库已建、标记没有」的半成品，下次启动无法确认本机状态',
        preflight,
        trace: preflightTrace,
      }
    }
    writtenTrace.push('write-fresh-install-marker')
  }

  const opened = await openDatabaseAfterLegacyProbe(input.probe, input.io, {
    ...markerOptions,
    freshInstall: input.freshInstall,
  })
  if (opened.kind === 'refused') {
    return {
      kind: 'refused',
      code: opened.code,
      reason: opened.reason,
      preflight: opened.preflight,
      trace: [...writtenTrace, ...opened.trace],
    }
  }
  return {
    kind: 'opened',
    driver: opened.driver,
    preflight: opened.preflight,
    path: decision.path,
    trace: [...writtenTrace, ...opened.trace],
  }
}
