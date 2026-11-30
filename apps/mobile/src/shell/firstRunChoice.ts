/**
 * 首启显式选择（S01-3「迁移完成标记」的姐妹口）—— 解「全新安装也被卡在 RescueScreen」的死锁。
 *
 * ## 病灶（修前）
 * `_layout` 调用 `openDatabaseAfterLegacyProbe()` 时没有把迁移完成标记交进去，而旧库探测桥
 * 已整套删除（`resolveLegacyProbeBridge()` 恒 `undefined`）⇒ 预检恒 `capability-blocked`
 * ⇒ 恒拒绝打开新库 ⇒ `BootDatabaseRefusedError` ⇒ **新老用户都永久停在救急页**。
 *
 * ## 修后的顺序（不许颠倒）
 *   1. `preflightLegacyStore()`：**先**问迁移完成标记 —— 命中 ⇒ 直接 ready（零探测、零阻塞）；
 *   2. 无标记 ⇒ **不自动建库、不自动判全新**：落成「首启显式选择」两选一
 *      ① 全新开始（用户确认设备上确实没有旧数据）② 从旧版本导入（先看说明页，不建库）；
 *   3. 只有用户在①里、或在②的说明页里点「创建空聊天库并去导入」并**二次确认**之后
 *      （{@link FIRST_RUN_IMPORT_CONFIRMED}），才写「全新安装」标记（{@link FRESH_INSTALL_MARKER_KEY}）
 *      并重新走 `openDatabaseAfterLegacyProbe()` 建库（此后这台机器每次启动都零探测 ready）。
 *      ②的标记语义是「用户已显式同意在这台手机上创建空库」：备份在库外的文件里，
 *      导入由「聊天记录与备份」页在库就绪后完成；
 *   4. `unknown` / `legacy-unreadable` / `version-unknown` / `probe-failed` —— 用户选什么
 *      **都不许**建空库（那是「把不知道说成没有」的最后一道门；②的确认也一样越不过去）。
 *
 * ## `capability-blocked` 的语义（这次改的就是它）
 * 既然已经放弃 WebView 探测，「本机没有探测能力」就是**已知事实**，不是运行时故障：
 *   · 它只让「自动判定」不可用（所以不许自动判全新、不许自动建库）；
 *   · 它**不再单独否决启动** —— 用户明确选择之后，启动照走；
 *   · 反过来，`unreadable` / `version-unknown` / `probe-failed` 是「探测跑了但结论不可信」，
 *     那说明旧数据**可能还在**，用户的选择也不能覆盖（见 {@link NEVER_OPEN_STATUSES}）。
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

// ───────────────────────── 首启：两选一（没有第三项） ─────────────────────────

export const FIRST_RUN_CHOICES = ['start-fresh', 'import-from-old-version'] as const
/** 首启页上用户能点的两个选项（没有第三项）。 */
export type FirstRunOptionId = (typeof FIRST_RUN_CHOICES)[number]

/**
 * 「导入旧版聊天记录」页上用户**二次确认**后的选择（不是首启页的第三个选项，页面上不存在这个按钮）：
 * 「我明确要导入备份，并同意先在这台手机上创建一个空的聊天库」。
 * 只有它（和 `start-fresh`）能让闸门建库；单纯点了「导入旧版聊天记录」（`import-from-old-version`）仍然不建库。
 */
export const FIRST_RUN_IMPORT_CONFIRMED = 'import-confirmed' as const

export type FirstRunChoice = FirstRunOptionId | typeof FIRST_RUN_IMPORT_CONFIRMED

export type FirstRunOption = {
  readonly id: FirstRunOptionId
  readonly label: string
  readonly detail: string
}

/**
 * 两个选项的面向用户文案（页面上直接显示，规格 `docs/product/FILE-STORAGE-UX-SPEC.md` §1）。
 * 建空库的动作只有两个，都必须经过二次确认：
 *   · 「直接开始使用」（见 {@link FIRST_RUN_CONFIRM_COPY}）；
 *   · 「导入旧版聊天记录」→ 说明页 →「创建空聊天库并去导入」（见 {@link FIRST_RUN_IMPORT_COPY}.confirm）。
 * 点「导入旧版聊天记录」本身不建库，只是打开说明页。
 */
export const FIRST_RUN_OPTIONS: readonly FirstRunOption[] = Object.freeze([
  {
    id: 'start-fresh',
    label: '直接开始使用',
    detail: '如果是第一次使用，直接开始即可。',
  },
  {
    id: 'import-from-old-version',
    label: '导入旧版聊天记录',
    detail: '如果你之前用过旧版本，建议先导入旧版的备份。',
  },
])

/** 首启页的固定文案（规格 §1）。页面只读这里，测试逐字钉住。 */
export const FIRST_RUN_COPY = Object.freeze({
  title: '欢迎使用鲸落',
  intro: '如果你之前用过旧版本，建议先导入旧版的备份；如果是第一次使用，直接开始即可。',
})

/** 点「直接开始使用」后的二次确认（规格 §1）：确认前不写标记、不建库。 */
export const FIRST_RUN_CONFIRM_COPY = Object.freeze({
  title: '确认这台手机上没有旧版聊天记录吗？',
  message: '确认后将开始全新使用，旧记录无法自动找回。',
  confirmLabel: '确认开始',
  cancelLabel: '再想想',
})

/**
 * 导入旧版聊天记录页的固定文案。
 * 如实讲清两步：先在这台手机上创建一个空的聊天库，再在「聊天记录与备份」里导入备份。
 * 按钮点下去之后会先弹 {@link FIRST_RUN_IMPORT_COPY}.confirm，用户确认才建库，随后自动打开「聊天记录与备份」。
 */
export const FIRST_RUN_IMPORT_COPY = Object.freeze({
  title: '导入旧版聊天记录',
  body: '导入需要分两步：先在这台手机上创建一个空的聊天库，再选择备份文件、输入口令并导入。',
  openLabel: '创建空聊天库并去导入',
  backLabel: '返回',
  confirm: Object.freeze({
    title: '先创建一个空的聊天库吗？',
    message: '会先在这台手机上创建一个空的聊天库，再把备份导入进去。',
    confirmLabel: '创建并去导入',
    cancelLabel: '再想想',
  }),
})

/**
 * 探测结论不可信而被拒绝时给用户看的话（不含技术字样；仍然不许建库）。
 * 此时数据库没有打开，导入无处可写，所以**不许**再说「先导入旧版备份」：只给兑现得了的下一步。
 */
export const FIRST_RUN_UNSURE_MESSAGE =
  '暂时无法确认这台手机上有没有旧记录，旧数据可能还在，所以没有新建任何空白记录。请完全关闭应用后重新打开再试，并先不要卸载应用。'

/** 导入说明页「创建并去导入」之后，库就绪时要自动打开的页面（「聊天记录与备份」）。 */
export const FIRST_RUN_IMPORT_ENTRY_ROUTE = '/data-protection' as const

/**
 * 库就绪之后要不要把用户送去导入入口（纯判定，`FirstRunImportEntryJump` 只负责执行）：
 * 必须同时满足「用户确认过要导入」「主界面已就绪（容器非空，导航器已挂载）」「还没跳过」。
 */
export const shouldJumpToImportEntry = (input: {
  readonly pending: boolean
  readonly ready: boolean
  readonly navigationReady: boolean
  readonly alreadyJumped: boolean
}): boolean => input.pending && input.ready && input.navigationReady && !input.alreadyJumped

/** 「从旧版本导入」的落点（数据保护屏的导入入口）；建库并就绪之后才去。 */
export const FIRST_RUN_IMPORT_ENTRY = FIRST_RUN_IMPORT_ENTRY_ROUTE

/** 启动被「首启选择」挡下的原因码（界面据此渲染选择页，而不是救急页）。 */
export const FIRST_RUN_CHOICE_REQUIRED_CODE = 'first-run-choice-required'
/** 用户选了「从旧版本导入」的原因码（界面据此渲染导入入口，不建库）。 */
export const FIRST_RUN_IMPORT_REQUIRED_CODE = 'first-run-import-required'
/** 「全新安装」标记没写成功：不建库（否则下次启动又掉回选择态）。 */
export const FIRST_RUN_MARKER_WRITE_FAILED_CODE = 'first-run-marker-write-failed'

// ───────────────────────── 「全新安装」标记（只在①里写） ─────────────────────────

export const FRESH_INSTALL_MARKER_SCHEMA = 'jingluo.first-run.fresh-install' as const
/** 标记格式版本。**只增不改**：字段语义变了就 bump，未登记版本一律不认。 */
export const FRESH_INSTALL_MARKER_VERSION = 1
export const FRESH_INSTALL_MARKER_VERSIONS: readonly number[] = Object.freeze([1])
/** 存储键（SecureStore / 键值存储都按它取）。 */
export const FRESH_INSTALL_MARKER_KEY = 'jingluo.first-run.fresh-install.v1'

/**
 * 一条「全新安装」标记。
 *
 * 它**不是**迁移完成标记（那是「我迁过」的证据，字段来自迁移回执），而是
 * 「用户在这台设备上显式确认过：没有旧数据」的收据。两者都不许互相冒充：
 *   · 标记只由 {@link createFreshInstallMarkerStore} 在用户点下①之后写出；
 *   · `state: 'confirmed'` + `userConfirmed: true` 写死成字面量，让「没确认也标完成」写不出来。
 */
export type FreshInstallMarker = {
  readonly schema: typeof FRESH_INSTALL_MARKER_SCHEMA
  readonly markerVersion: number
  /** 用户确认时刻（ms since epoch，注入时钟）。 */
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
    return { status: 'invalid', detail: '「全新安装」标记没有用户确认证据：不许当成「确认过没有旧数据」' }
  }
  const confirmedAt = raw['confirmedAt']
  if (!isSafeCountOf(confirmedAt)) {
    return { status: 'invalid', detail: `「全新安装」标记 confirmedAt 不合法：${String(confirmedAt)}` }
  }
  return {
    status: 'confirmed',
    detail: `用户已确认这台设备没有旧数据（${new Date(confirmedAt).toISOString()}）`,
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
  /** 记一条「用户确认全新安装」。已经确认过就直接返回它（幂等）。 */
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
      return { status: 'absent', detail: '存储里没有「全新安装」标记（这台机器还没做过首启选择）' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return { status: 'invalid', detail: '「全新安装」标记的 JSON 解不开（当没有，本次显式确认会覆盖它）' }
    }
    return parseFreshInstallMarker(parsed)
  }

  const commit = async (input: { readonly confirmedAt: number }): Promise<FreshInstallMarkerPin> => {
    const existing = await read()
    if (existing.status === 'confirmed') {
      return existing
    }
    // 坏标记不构成「用户确认过」的证据；用户**这一次**的显式确认是更新的证据，允许覆盖。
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
 * 「探测不可用 / 没探过 / 确认全新」—— 这三种**只有**用户显式选择能接管（选①才建库）。
 * 注意 `not-found` 也在里面：探测真跑完了也只说明「这次没看到旧库」，不许替用户下结论。
 */
export const EXPLICIT_CHOICE_OVERRIDABLE: readonly string[] = [
  'capability-blocked',
  'not-probed',
  'not-found',
]

/**
 * 「探测跑了，但结论不可信」—— 旧数据**可能还在**，用户选什么都不许建空库。
 * 这三种落 `refused`（救急页如实报原因），不是落「选择页」。
 */
export const NEVER_OPEN_STATUSES: readonly string[] = ['unreadable', 'version-unknown', 'probe-failed']

export type FirstRunOpenPath =
  /** 迁移完成标记命中：老用户，零探测直接开库。 */
  | 'already-migrated'
  /** 「全新安装」标记命中：之前已经显式确认过，零探测直接开库。 */
  | 'fresh-install-confirmed'
  /** 真的探到了旧库：必须先迁移（这一步本身不建空库）。 */
  | 'legacy-data-found'
  /** 用户这一次的显式确认：先写标记，再开库。 */
  | 'explicit-choice-confirmed'
  /** 用户明确要导入备份、并确认先建空库：同样先写标记，再开库；就绪后由界面送去导入入口。 */
  | 'explicit-import-confirmed'

export type FirstRunBootDecision =
  | {
      readonly kind: 'open'
      readonly path: FirstRunOpenPath
      /** 只有 `explicit-choice-confirmed` 为 true：**先写标记再开库**。 */
      readonly writeFreshInstallMarker: boolean
      readonly reason: string
    }
  | { readonly kind: 'choose'; readonly reason: string; readonly options: readonly FirstRunOption[] }
  | { readonly kind: 'import'; readonly reason: string; readonly importEntry: string }
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string }

/**
 * 纯判定：预检结论 + 用户选择 ⇒ 这一次启动做什么。**不做任何 IO**（所以能逐条钉住）。
 *
 * 顺序即语义：标记/旧库优先于用户选择 —— 用户选了①，但预检说「旧库真的在」，
 * 那就必须先迁移（{@link FirstRunOpenPath} 的 `legacy-data-found`），不许拿「全新开始」覆盖。
 */
export const decideFirstRunBoot = (input: {
  readonly preflight: LegacyPreflight
  readonly choice: FirstRunChoice | null
}): FirstRunBootDecision => {
  const { preflight, choice } = input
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
      reason: '「全新安装」标记命中：用户此前已显式确认没有旧数据 ⇒ 跳过旧库探测，直接打开新库',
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
  if (NEVER_OPEN_STATUSES.includes(preflight.status)) {
    return {
      kind: 'refused',
      code: `legacy-store-${preflight.status}`,
      reason: FIRST_RUN_UNSURE_MESSAGE,
    }
  }
  // 到这里只剩 EXPLICIT_CHOICE_OVERRIDABLE：自动判定不可用，只有用户的显式选择能接管。
  // 上面 NEVER_OPEN_STATUSES 已经先 return：「导入」的二次确认同样**不能**越过那三类拒绝。
  if (choice === FIRST_RUN_IMPORT_CONFIRMED) {
    return {
      kind: 'open',
      path: 'explicit-import-confirmed',
      writeFreshInstallMarker: true,
      reason:
        '用户明确要导入备份，并已确认先在这台手机上创建空的聊天库：先写标记，再打开新库' +
        '（就绪后进入导入入口；此后每次启动零探测直达 ready）',
    }
  }
  if (choice === 'import-from-old-version') {
    return {
      kind: 'import',
      reason: '用户选择「从旧版本导入」但还没确认创建空库：本次不创建任何新库，只显示导入说明',
      importEntry: FIRST_RUN_IMPORT_ENTRY,
    }
  }
  if (choice === 'start-fresh') {
    return {
      kind: 'open',
      path: 'explicit-choice-confirmed',
      writeFreshInstallMarker: true,
      reason:
        '用户已显式确认这台设备上没有旧数据：先写「全新安装」标记，再打开新库' +
        '（此后每次启动零探测直达 ready）',
    }
  }
  return {
    kind: 'choose',
    reason:
      '没有迁移完成标记，也没有用户的显式选择：不自动建库、不自动判全新安装' +
      `（预检结论 ${preflight.status}）`,
    options: FIRST_RUN_OPTIONS,
  }
}

// ───────────────────────── 闭环：预检 → 选择 → （确认后）写标记 + 开库 ─────────────────────────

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
      readonly kind: 'needs-choice'
      readonly preflight: LegacyPreflight
      readonly options: readonly FirstRunOption[]
      readonly reason: string
      readonly trace: readonly FirstRunBootTraceStep[]
    }
  | {
      readonly kind: 'import-required'
      readonly preflight: LegacyPreflight
      readonly importEntry: string
      readonly reason: string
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
  /** 「全新安装」标记（只在用户点①之后写）。 */
  readonly freshInstall: FreshInstallMarkerStore
  /** 打开 / 初始化数据库的两个动作（**只有结论允许时才被调用**）。 */
  readonly io: BootDatabaseIo<Driver>
  /** 用户这次启动的选择；`null` = 还没选（⇒ 落 `needs-choice`）。 */
  readonly choice: FirstRunChoice | null
  readonly now?: () => number
}

/** 启动被「首启选择」挡下：界面临时渲染选择页，**不建库**。 */
export class FirstRunChoiceRequiredError extends Error {
  readonly code = FIRST_RUN_CHOICE_REQUIRED_CODE
  readonly outcome: { readonly reason: string; readonly options: readonly FirstRunOption[] }

  constructor(outcome: { readonly reason: string; readonly options: readonly FirstRunOption[] }) {
    super(outcome.reason)
    this.name = 'FirstRunChoiceRequiredError'
    this.outcome = outcome
  }
}

/** 用户选了「从旧版本导入」：界面给导入入口，**不建库**。 */
export class FirstRunImportRequiredError extends Error {
  readonly code = FIRST_RUN_IMPORT_REQUIRED_CODE
  readonly importEntry: string

  constructor(outcome: { readonly reason: string; readonly importEntry: string }) {
    super(outcome.reason)
    this.name = 'FirstRunImportRequiredError'
    this.importEntry = outcome.importEntry
  }
}

/**
 * 跑一遍首启闭环（**顺序写死**）：
 *   `preflightLegacyStore`（先标记、后能力）→ 纯判定 → 需要选择就停 →
 *   用户选了①：写「全新安装」标记 → `openDatabaseAfterLegacyProbe` 开库 + 初始化 schema。
 *
 * 三条结构性保证：
 *   1. `needs-choice` / `import-required` / `refused` 三条路上 `io.open` / `io.initSchema`
 *      一次都不调（所以不可能建出空库）；
 *   2. 写标记在开库**之前**，且写失败就不开库（不让「半确认」的机器每次启动都掉回选择态）；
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

  const decision = decideFirstRunBoot({ preflight, choice: input.choice })
  if (decision.kind === 'refused') {
    return { kind: 'refused', code: decision.code, reason: decision.reason, preflight, trace: preflightTrace }
  }
  if (decision.kind === 'choose') {
    return {
      kind: 'needs-choice',
      preflight,
      options: decision.options,
      reason: decision.reason,
      trace: preflightTrace,
    }
  }
  if (decision.kind === 'import') {
    return {
      kind: 'import-required',
      preflight,
      importEntry: decision.importEntry,
      reason: decision.reason,
      trace: preflightTrace,
    }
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
          '否则下次启动又会掉回选择态，用户会以为自己的确认没生效',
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
