/**
 * 「聊天记录与备份」页的**用户可见文案**与**错误翻译表**（规格 §2 / §3 / §6）。
 *
 * 两条纪律：
 *   1. 默认可见界面上的每一句话都来自本文件的 `COPY` 或 `toUserMessage`，页面组件里不再散写长句；
 *      这样 `ux-page-no-jargon` 只需要扫「本文件 + 页面组件」就能证明没有禁用词。
 *   2. 原始原因（错误码、底层报错、端口名）**只**进「技术与诊断信息」折叠区与 console，
 *      绝不进 `toUserMessage` 的返回值。
 *
 * 纯函数、无 RN 依赖：`node --test` 可直接加载。
 */
import { BACKUP_COPY, CRYPTO_UNAVAILABLE_MESSAGE } from './backupCopy.js'
import { formatBytesHuman } from './storageSummaryPort.js'

export interface UserMessage {
  /** 直接显示给用户的整句话（保证非空，不含技术词） */
  readonly text: string
  /** 可选的补充一句（怎么办）；规格表里的行已把「怎么办」写进 text，通常为空 */
  readonly hint?: string
}

/** 失败发生在哪个动作里：只影响「其它未归类」兜底句的动词，以及导入回滚的措辞。 */
export type UserMessageContext = 'backup' | 'restore' | 'import' | 'export' | 'storage'

export interface UserMessageInput {
  /** 稳定的结论码（如 `crypto-unavailable` / `commit-failed` / `passphrase-or-tamper`） */
  readonly code?: string | null
  /** 底层原始原因（报错信息）。只用于归类，不会出现在返回值里 */
  readonly reason?: string | null
  /** 空间预算的拦截原因 */
  readonly blockedBy?: 'insufficient' | 'unknown' | null
  /** 还差多少字节才够（空间不足时用来写「至少需要腾出 X」） */
  readonly shortfallBytes?: number | null
}

// ───────────────────────────────────────────────────────── 文案表

export const COPY = Object.freeze({
  // 自动备份相关文案（只在折叠区出现）：文案放在 backupCopy.ts，这里原样并入，保持 `COPY.xxx` 的调用方式
  ...BACKUP_COPY,

  pageTitle: '聊天记录与备份',
  loading: '正在读取…',

  // 导出：不设密码，点一下直接生成文件并拉起系统分享
  exportButton: '导出所有聊天记录',
  exportHint: '换手机或卸载应用前，请先导出。文件没有设置密码，请只发给你信任的人。',
  exportDone: '聊天记录文件已生成',

  // 导入：按文件头自动识别，只有带密码的旧文件才问密码
  importButton: '导入聊天记录',
  importPassphraseTitle: '请输入密码',
  importPassphraseNote: (fileName: string | null): string =>
    `这个文件设置了密码，请输入导出时设置的密码${fileName === null ? '' : `（文件：${fileName}）`}。`,
  importPassphraseLabel: '密码',
  importPassphrasePlaceholder: '输入密码',
  importPassphraseRequired: '请输入密码',
  importSubmit: '继续',
  cancel: '取消',
  confirmImport: '确认导入',
  confirmImportTitle: '导入聊天记录',
  confirmImportBody: (conversations: number, attachments: number): string =>
    `识别到 ${String(conversations)} 个对话、${String(attachments)} 个附件。导入后将与现有记录合并，不会覆盖当前对话。`,
  /**
   * 导入回执（如实）：只看新增数。
   *   · 新增 0（含「只合并了已有对话」）：这些对话已经在手机里了，没有重复导入；
   *   · 有新增、无合并：导入完成，新增 N 个对话；
   *   · 有新增、有合并：导入完成，新增 N 个，合并 M 个已有对话。
   */
  importDone: (added: number, merged: number): string =>
    added <= 0
      ? '这些对话已经在手机里了，没有重复导入'
      : merged > 0
        ? `导入完成，新增 ${String(added)} 个，合并 ${String(merged)} 个已有对话`
        : `导入完成，新增 ${String(added)} 个对话`,
  viewChats: '去查看',
  linkImportButton: '从链接导入',
  linkImportNote: '粘贴聊天记录文件的下载链接（以 https:// 开头）。',
  linkImportLabel: '文件链接',
  linkImportPlaceholder: 'https://',
  linkImportSubmit: '下载并导入',
  linkInvalid: '请使用以 https:// 开头的链接',
  linkDownloadFailed: '下载没有成功，请检查网络和链接后重试',
  busyExporting: '正在生成聊天记录文件…',
  busyReading: '正在读取文件…',
  busyDownloading: '正在下载文件…',
  busyChecking: '正在检查文件…',
  busyImporting: '正在导入…',
  readFileFailed: '读取文件没有成功，请重新选择文件后重试',
  unavailable: '暂不可用',

  // 存储：「已使用 X」是右侧值行，不可点；清理缓存是一行
  storageUsedLabel: '已使用',
  storageUsed: (size: string): string => `已使用 ${size}`,
  storageUnreadable: '暂时无法读取占用情况',
  storageDedupe: (size: string): string => `已自动合并重复文件，节省 ${size}`,
  clearCacheButton: '清理缓存',
  clearCachePromise: '只清理缓存，不会删除聊天记录和附件',
  clearCacheFreed: (size: string): string => `已清理 ${size}`,
  clearCacheNothing: '没有需要清理的内容',

  // 折叠区入口：页面最底部一行很小的灰字
  diagnosticsToggleOpen: '遇到问题？查看诊断信息',
  diagnosticsToggleClose: '收起诊断信息',
  copyDiagnostics: '复制诊断信息',
  copyDiagnosticsDone: '诊断信息已复制',
  copyDiagnosticsFailed: '复制没有成功，请稍后重试',
  copyDiagnosticsUnavailable: '暂不可用',

  // 安全模式（页面顶部的一句话；细节进折叠区）
  safeModeBanner: '应用目前处于安全模式，暂时只能查看，不能导入或恢复。',
})

/** 规格 §3 的七行文案（`ux-page-user-messages` 逐行钉住；不要在别处复述这些句子）。 */
export const MESSAGES = Object.freeze({
  spaceInsufficient: (shortfall: string | null): string =>
    shortfall === null
      ? '手机剩余空间不足，请先腾出一些空间后再试'
      : `手机剩余空间不足，至少需要腾出 ${shortfall} 后再试`,
  spaceUnknown: '暂时无法确认剩余空间，请稍后重试；仍失败请先清理手机存储',
  cryptoUnavailable: CRYPTO_UNAVAILABLE_MESSAGE,
  rollbackDone: '操作未完成，你的聊天记录保持原样，没有受到影响',
  rollbackResidue: '上次操作没有完全结束，应用会在下次启动时自动处理，请先不要卸载应用',
  notOwned: '这条记录不属于当前账号，已跳过',
  fallback: '备份暂时没有成功。请重试；仍失败请在下方复制诊断信息反馈给我们',
})

/** 规格 §2 的导入类文案。 */
export const IMPORT_MESSAGES = Object.freeze({
  wrongPassphrase: '密码不正确，请重试',
  unrecognized: '这个文件无法识别，请确认选择的是鲸落导出的聊天记录文件或 DeepSeek 导出的 ZIP',
  /** 带密码的旧文件在本机打不开（解密引擎不可用）：导入场景专用，不借用「暂停备份」那一句 */
  cannotOpenProtected: '这台手机暂时无法打开这个带密码的文件，请重启应用后重试',
  rolledBack: '导入未完成，你原来的聊天记录没有受到任何影响，可以重试。',
})

const FALLBACK_BY_CONTEXT: Readonly<Record<UserMessageContext, string>> = Object.freeze({
  backup: MESSAGES.fallback,
  restore: '恢复暂时没有成功。请重试；仍失败请在下方复制诊断信息反馈给我们',
  import: '导入暂时没有成功。请重试；仍失败请在下方复制诊断信息反馈给我们',
  export: '导出暂时没有成功。请重试；仍失败请在下方复制诊断信息反馈给我们',
  storage: '清理暂时没有成功。请重试；仍失败请在下方复制诊断信息反馈给我们',
})

// ───────────────────────────────────────────────────────── 归类

const CODE_SHAPE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** 「文件无法识别 / 损坏 / 不是备份」类结论码（写成正则：码名里的 manifest 之类不是界面文案）。 */
const UNRECOGNIZED_CODE_PATTERN =
  /^(?:not-archive|not-zip|corrupt-container|empty|manifest-not-first|truncated|path-traversal|duplicate-entry|too-large|hash-mismatch|invalid-input|unrecognized)$/

const ROLLBACK_DONE_CODES: ReadonlySet<string> = new Set([
  'rolled-back',
  'rollback-complete',
  'commit-failed',
  'writeback-failed',
  'verify-failed',
  'apply-failed',
  'safety-backup-failed',
])

const RESIDUE_CODES: ReadonlySet<string> = new Set(['applying', 'rollback-residue', 'rollback-residual', 'residual'])

const CRYPTO_CODES: ReadonlySet<string> = new Set([
  'crypto-unavailable',
  'key-slot-unreadable',
  'key-slot-absent',
  'encryption-unavailable',
])

const SPACE_INSUFFICIENT_PATTERN = /space[-_ ]?insufficient|insufficient|空间不足/i
const SPACE_UNKNOWN_PATTERN = /space[-_ ]?unknown|无法确认.*空间|free[-_ ]?bytes.*unknown/i
const CRYPTO_PATTERN = /crypto[-_ ]?unavailable|密钥槽|密钥|加密环境|encryption[-_ ]?unavailable|keyslot|key[-_ ]?slot|keyRef/i
const RESIDUE_PATTERN = /applying|回滚.{0,6}残留|残留|rollback[-_ ]?(?:residu|incomplete)/i
const ROLLBACK_DONE_PATTERN = /已回滚|回滚完成|rolled[-_ ]?back|rollback[-_ ]?(?:done|complete)/i
const NOT_OWNED_PATTERN = /墓碑|tombstone|权限|permission|scope|越权|forbidden|not[-_ ]?owned|不属于/i

/** 加密环境类结论在各场景下的人话：「暂停备份」那句只属于备份 / 恢复。 */
const cryptoTextFor = (context: UserMessageContext): string =>
  context === 'backup' || context === 'restore'
    ? MESSAGES.cryptoUnavailable
    : context === 'import'
      ? IMPORT_MESSAGES.cannotOpenProtected
      : FALLBACK_BY_CONTEXT[context]

const normalizeInput = (input: unknown): UserMessageInput => {
  if (typeof input === 'string') {
    return CODE_SHAPE.test(input) ? { code: input } : { reason: input }
  }
  if (input instanceof Error) {
    return { reason: input.message }
  }
  if (typeof input === 'object' && input !== null) {
    return input as UserMessageInput
  }
  return {}
}

/**
 * 原始原因 / 错误码 / 拦截原因 → 用户看到的话（规格 §3 全表 + §2 的导入文案 + 兜底）。
 * 永不抛、永不返回空串；返回值里不含原始原因。
 */
export const toUserMessage = (input: unknown, context: UserMessageContext = 'backup'): UserMessage => {
  const parsed = normalizeInput(input)
  const code = typeof parsed.code === 'string' ? parsed.code : ''
  const reason = typeof parsed.reason === 'string' ? parsed.reason : ''
  const haystack = `${code} ${reason}`

  // ① 导入口令 / 文件类（精确码，优先于模糊匹配）
  if (code === 'passphrase-or-tamper') {
    return { text: IMPORT_MESSAGES.wrongPassphrase }
  }
  if (code === 'passphrase-required') {
    return { text: COPY.importPassphraseRequired }
  }
  if (code === 'unsupported-version') {
    return { text: '这个备份来自更新版本的鲸落，请先升级应用后再导入' }
  }
  if (UNRECOGNIZED_CODE_PATTERN.test(code)) {
    return { text: IMPORT_MESSAGES.unrecognized }
  }
  if (code === 'read-only') {
    return { text: COPY.safeModeBanner }
  }
  if (code === 'empty-export') {
    return { text: '现在还没有可以导出的聊天记录' }
  }
  if (code === 'share-unavailable') {
    return { text: '这台手机没有可用的分享面板，聊天记录文件没有保存成功，请换一种方式重试' }
  }
  if (code === 'not-confirmed') {
    return { text: '请先确认后再导入' }
  }

  // ② 空间（§3 前两行）
  if (parsed.blockedBy === 'insufficient' || code === 'insufficient' || code === 'space-insufficient') {
    const shortfall =
      typeof parsed.shortfallBytes === 'number' && Number.isFinite(parsed.shortfallBytes) && parsed.shortfallBytes > 0
        ? formatBytesHuman(parsed.shortfallBytes)
        : null
    return { text: MESSAGES.spaceInsufficient(shortfall) }
  }
  if (parsed.blockedBy === 'unknown' || code === 'unknown' || code === 'space-unknown') {
    return { text: MESSAGES.spaceUnknown }
  }

  // ③ 加密环境：只有备份 / 恢复场景才说「已暂停备份」；
  //    导入带密码的旧文件时换成导入专句；导出（不设密码）与清理根本不依赖加密，走各自的兜底句
  if (CRYPTO_CODES.has(code)) {
    return { text: cryptoTextFor(context) }
  }

  // ④ 回滚：残留要先于「已回滚」判断（残留句里没有「已回滚」，但 `applying` 与回滚码可能同现）
  if (RESIDUE_CODES.has(code) || RESIDUE_PATTERN.test(reason)) {
    return { text: MESSAGES.rollbackResidue }
  }
  if (ROLLBACK_DONE_CODES.has(code) || ROLLBACK_DONE_PATTERN.test(reason)) {
    return { text: context === 'import' ? IMPORT_MESSAGES.rolledBack : MESSAGES.rollbackDone }
  }

  // ⑤ 墓碑 / 权限 / 范围类
  if (code === 'tombstone-unreadable' || code === 'not-owned') {
    return code === 'not-owned' ? { text: MESSAGES.notOwned } : { text: FALLBACK_BY_CONTEXT[context] }
  }

  // ⑥ 其余按原始原因里的字样归类
  if (SPACE_INSUFFICIENT_PATTERN.test(haystack)) {
    return { text: MESSAGES.spaceInsufficient(null) }
  }
  if (SPACE_UNKNOWN_PATTERN.test(haystack)) {
    return { text: MESSAGES.spaceUnknown }
  }
  if (CRYPTO_PATTERN.test(haystack)) {
    return { text: cryptoTextFor(context) }
  }
  if (NOT_OWNED_PATTERN.test(haystack)) {
    return { text: MESSAGES.notOwned }
  }

  return { text: FALLBACK_BY_CONTEXT[context] }
}

/** 把一条 `UserMessage` 拼成一段可直接显示的话（有补充句就接在后面）。 */
export const joinUserMessage = (message: UserMessage): string =>
  message.hint === undefined || message.hint === '' ? message.text : `${message.text}。${message.hint}`

/** 诊断文本里单个字段值的上限：原因要完整，但不能让一条超长错误撑爆 console / 折叠区。 */
const RAW_DETAIL_LIMIT = 2000

const clipRaw = (text: string): string => (text.length > RAW_DETAIL_LIMIT ? `${text.slice(0, RAW_DETAIL_LIMIT)}…` : text)

/**
 * 一个 Error 的**完整**诊断文本：`name: message`，再接上它自带的 `detail`（`HistoryError` 把真正的
 * 原因放在 `detail.reason` / `detail.rollback`，`message` 只是错误码）和 `cause` 链。
 * 没有 detail / cause 的普通 Error 文本与旧版逐字相同。
 */
const describeErrorChain = (error: Error, depth = 0): string => {
  const parts = [`${error.name}: ${error.message}`]
  const detail = (error as { detail?: unknown }).detail
  if (typeof detail === 'object' && detail !== null) {
    for (const [key, value] of Object.entries(detail as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') {
        parts.push(`${key}=${clipRaw(String(value))}`)
      }
    }
  }
  const cause = (error as { cause?: unknown }).cause
  if (depth < 4 && cause instanceof Error) {
    parts.push(`cause=${describeErrorChain(cause, depth + 1)}`)
  }
  return parts.join(' | ')
}

/**
 * 供**归类**用的简短原因（旧版 `rawReasonOf` 的口径）：`name: message`，不含 detail / cause。
 * 用户可见文案由 `toUserMessage` 按这段文字里的字样归类；把完整原因也喂进去会让同一个失败
 * 因为 reason 里碰巧出现「残留」之类的词而换一句话 —— 可见文案必须不变，所以归类仍用这份。
 */
export const briefReasonOf = (input: unknown): string => {
  if (input instanceof Error) {
    return `${input.name}: ${input.message}`
  }
  return rawReasonOf(input)
}

/** 任意失败值 → 给诊断区看的原始原因（只进折叠区与 console，不进默认可见文案）。 */
export const rawReasonOf = (input: unknown): string => {
  if (typeof input === 'string') {
    return input
  }
  if (input instanceof Error) {
    return describeErrorChain(input)
  }
  if (typeof input === 'object' && input !== null) {
    const parsed = input as UserMessageInput
    const parts = [parsed.code, parsed.reason, parsed.blockedBy].filter(
      (part): part is string => typeof part === 'string' && part !== '',
    )
    return parts.length === 0 ? '' : parts.join(' | ')
  }
  return String(input ?? '')
}

// ───────────────────────────────────────────────────────── 时间

const pad2 = (value: number): string => String(value).padStart(2, '0')

const startOfLocalDay = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

/**
 * 毫秒 → 人话时间：今天 14:30 / 昨天 09:12 / 12月3日（跨年时带年份）。
 * `nowMs` 由调用方给（本函数不读时钟）；非法值返回空串，由调用方决定显示什么。
 */
export const formatFriendlyTime = (ms: number | null | undefined, nowMs: number): string => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || !Number.isFinite(nowMs)) {
    return ''
  }
  const at = new Date(ms)
  const now = new Date(nowMs)
  if (Number.isNaN(at.getTime()) || Number.isNaN(now.getTime())) {
    return ''
  }
  const dayDiff = Math.round((startOfLocalDay(now) - startOfLocalDay(at)) / 86_400_000)
  const clock = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`
  if (dayDiff === 0) {
    return `今天 ${clock}`
  }
  if (dayDiff === 1) {
    return `昨天 ${clock}`
  }
  const monthDay = `${String(at.getMonth() + 1)}月${String(at.getDate())}日`
  return at.getFullYear() === now.getFullYear() ? monthDay : `${String(at.getFullYear())}年${monthDay}`
}
