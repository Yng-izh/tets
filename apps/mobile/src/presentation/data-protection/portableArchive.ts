/**
 * L4「可移植加密归档」—— **用户主动**导出 / 导入的那条链路（P0-07 入口接线）。
 *
 * 这一层只做「决定与校验」，不碰文件、不碰时钟、不碰平台库、不 import react：
 * 打包/解包、读写文件、系统分享面板、文件选择器、摘要算法全部由调用方（`useProtectionArchive.ts`）
 * 以端口注入。于是整条链路能在 `node --test` 里用真 `createBackupCrypto()` + 真 fflate 跑往返。
 *
 * ── 导出（只在用户点了「导出加密归档」且当场输入口令时发生）──────────────────────────
 *   1. `history.export()` 读出现有 A 类数据（会话 / 消息 / 分支 / 附件元数据 + 原件字节）；
 *   2. `pack()` 打成 ZIP 条目（明文只存在内存里，**不落盘**）；
 *   3. `crypto.encrypt()`（AES-256-GCM + PBKDF2-HMAC-SHA256，`@jingluo/infrastructure/backup/crypto`）
 *      加密封装；盐由 CSPRNG 现生成，随容器头一起走，**口令不落盘**；
 *   4. 交给 `deliver()`（系统分享 / 保存到用户选择的位置）；
 *   5. 回执只记「已交给系统分享面板的时间 / 文件名 / 范围 / 条数 / 密钥代次 / KDF 版本」。
 *      回执**不得**出现「已安全保管 / 已云端备份」这类本 App 无法证明的说法（用例逐字核对）。
 *
 * ── 导入（必须先预览、再由用户确认，未确认绝不写库）────────────────────────────────
 *   1. 校验容器（魔数 / 容器版本 / 头部长度 / 盐长度 / 密文段）；
 *   2. `crypto.decrypt()`：口令错与「文件被改过」在密码学上**同一种失败**，不区分（防口令预言机）；
 *   3. `unpack()` 解出条目 → `history.inspect()`（清单必须首位、版本/能力、路径安全 `../evil.json`、
 *      条目数/体积上限、会话树自洽）；
 *   4. **全量对象哈希校验**：清单里记了 `sha256` 的原件，逐条重算比对，不符整包拒绝；
 *   5. `history.plan()` 生成「新增 / 覆盖 / 合并 / 跳过 + 附件写入/保留/缺失」预览 —— **零写入**；
 *   6. 用户确认后才 `commitPortableImport` → `history.commit`（既有保护点 + 事务 + 失败整体回滚）。
 *
 * 六类失败一律**失败关闭**并给可执行提示，绝不部分导入；每一类都有独立文案（不折叠成「导入失败」）。
 */
import type { BackupCryptoPort } from '@jingluo/infrastructure/backup/crypto'
import {
  isBackupCipherContainer,
  isBackupCryptoError,
  parseBackupCipherText,
  serializeBackupCipherText,
} from '@jingluo/infrastructure/backup/crypto'
import type {
  ArchiveEntry,
  ArchiveInspection,
  ArchiveStats,
  ArchiveWarning,
  ExistingTarget,
  ImportPlan,
  ImportSessionAction,
  ImportStrategy,
} from '@jingluo/core/history'

import { inspectArchiveImport } from './archiveImport.js'

/** 本层容器格式版本。容器头里记它，导入时不认识就拒绝（不猜）。 */
export const PORTABLE_FORMAT_VERSION = 1
/** 容器魔数 `JLPK1`（与明文 ZIP 的 `PK` 不冲突；与备份密文 `JBK1` 也不冲突）。 */
const MAGIC = Uint8Array.of(0x4a, 0x4c, 0x50, 0x4b, 0x31)
/** 盐长度：16 字节（与备份加密端口 `assertKeyRef` 的 ≥8 字节下限相比更严，不复用）。 */
const SALT_BYTES = 16
/** 导入侧接受的盐下限：低于它按容器损坏处理（不拿 1 字节盐去派生密钥）。 */
export const MIN_SALT_BYTES = 8
/** 文件扩展名 / MIME：`.jlpk` = Jingluo Portable Keyed archive。 */
export const PORTABLE_FILE_EXTENSION = '.jlpk'
export const PORTABLE_MIME_TYPE = 'application/octet-stream'
/** 导出默认密钥代次（与备份加密端口的 `keyVersion` 轴同义）。 */
export const DEFAULT_KEY_VERSION = 1

const textEncoder = new TextEncoder()

// ───────────────────────────────────────────────────────── 失败口径

/**
 * 失败码。**逐类分开**，因为处置完全不同：口令错要重输、版本不认识要升级应用、
 * 越权路径整包拒、摘要不符说明文件被改过；折成一句「导入失败」会让用户把恶意包当成手滑。
 */
export type PortableFailureCode =
  /** 不是本 App 的加密归档（魔数不对 / 选错文件） */
  | 'not-archive'
  /** 容器头或密文段被截断 / 头部 JSON 坏 */
  | 'corrupt-container'
  /** 容器版本 / 加密算法 / KDF 版本不认识（含内层归档的格式版本更高） */
  | 'unsupported-version'
  /** 认证失败：口令错**或**内容被改动（密码学上不可区分，故意的） */
  | 'passphrase-or-tamper'
  /** 口令为空 / 全空白 */
  | 'passphrase-required'
  /** 空包（没有条目） */
  | 'empty'
  /** 清单不在首位 */
  | 'manifest-not-first'
  /** 条目数与清单声明不符（拷贝没完成） */
  | 'truncated'
  /** 条目路径越权（`../evil.json` / 绝对路径 / 盘符 / 反斜杠 / 控制字符） */
  | 'path-traversal'
  /** 同名条目 */
  | 'duplicate-entry'
  /** 条目数 / 单条体积 / 总量超限 */
  | 'too-large'
  /** 原件字节与清单记录的摘要不符 */
  | 'hash-mismatch'
  /** 只读安全模式 */
  | 'read-only'
  /** 没有确认就想写库 */
  | 'not-confirmed'
  /** 本机没有分享 / 保存面板 */
  | 'share-unavailable'
  /** 本机没有 WebCrypto（AES-GCM 不可用）—— 不降级成明文 */
  | 'crypto-unavailable'
  /** 没有可导出的会话 */
  | 'empty-export'
  /** 参数不合法（空口令字节 / 非字节输入） */
  | 'invalid-input'
  /** 导入事务失败（已回滚） */
  | 'commit-failed'

export interface PortableFailure {
  readonly code: PortableFailureCode
  /** 有现成文案 key 时优先用它（复用既有 i18n，不新造第二套） */
  readonly titleKey: string | null
  readonly title: string
  readonly hintKey: string | null
  readonly hint: string
  /** 诊断细节（错误码 / 路径 / 摘要），界面上作为补充一行 */
  readonly detail?: string
}

/**
 * 失败码 → 一句结论 + 一句可执行建议。
 *
 * 能对上既有 key 的（空包 / 清单不在首位 / 截断 / 越权路径 / 同名条目）**复用**
 * `protection.import.error.*`，措辞不再重写一遍；加密归档特有的四类（版本、认证、摘要、面板）
 * 在既有 i18n 里没有对应 key，这里给等价的整句（i18n 片段不在本切片的写域内）。
 */
const FAILURE_TEXT: Readonly<Record<PortableFailureCode, { titleKey: string | null; title: string; hintKey: string | null; hint: string }>> =
  Object.freeze({
    'not-archive': {
      titleKey: null,
      title: '这不是本 App 导出的加密归档（文件头不是 JLPK1）',
      hintKey: null,
      hint: '确认选的是 .jlpk 加密归档；普通 .zip 明文归档请到「设置 → 数据管理」导入。本机数据没有被改动。',
    },
    'corrupt-container': {
      titleKey: null,
      title: '加密归档已损坏或被截断（容器头 / 密文段不完整）',
      hintKey: null,
      hint: '重新拷贝一次原始文件，不要用预览工具另存；拷贝没完成的包解不开。本机数据没有被改动。',
    },
    'unsupported-version': {
      titleKey: null,
      title: '这份归档的格式或密钥参数版本本版不认识（可能是更新版本导出的）',
      hintKey: null,
      hint: '本版不会猜着解。升级应用后再导入；也不要用旧版应用去试解新包。本机数据没有被改动。',
    },
    'passphrase-or-tamper': {
      titleKey: null,
      title: '口令不对，或这份文件被改动过（两种情况密码学上无法区分）',
      hintKey: null,
      hint: '先确认口令大小写与输入法，再试一次；仍然失败说明文件确实被改过，请不要继续用这份文件。本机数据没有被改动。',
    },
    'passphrase-required': {
      titleKey: null,
      title: '口令不能为空',
      hintKey: null,
      hint: '口令只用于当场解密，本 App 不保存口令；请输入导出时用的那一句。',
    },
    empty: {
      titleKey: 'protection.import.error.empty',
      title: '空包（没有任何条目）',
      hintKey: 'protection.import.error.empty.hint',
      hint: '空包通常是导出中断留下的。请重新导出一次完整归档。',
    },
    'manifest-not-first': {
      titleKey: 'protection.import.error.manifestNotFirst',
      title: '清单不是包里的第一个条目（无法确认数据完整性）',
      hintKey: 'protection.import.error.manifestNotFirst.hint',
      hint: '条目顺序被改过的包一律不认。请只导入本 App 自己导出的包。',
    },
    truncated: {
      titleKey: 'protection.import.error.truncated',
      title: '包被截断（清单声明的条目数与实际不符）',
      hintKey: 'protection.import.error.truncated.hint',
      hint: '下载或拷贝没有完成。请重新拷贝原始文件，不要用预览工具另存。',
    },
    'path-traversal': {
      titleKey: 'protection.import.error.pathTraversal',
      title: '条目路径试图越出备份目录（形如 ../evil.json）',
      hintKey: 'protection.import.error.pathTraversal.hint',
      hint: '这类条目一律拒绝，不会被解析成本地路径；请只导入本 App 自己导出的包。',
    },
    'duplicate-entry': {
      titleKey: 'protection.import.error.duplicateEntry',
      title: '同一个包里有同名条目（无法判断该信任哪一个）',
      hintKey: 'protection.import.error.duplicateEntry.hint',
      hint: '同名条目可能是拼接或重打包的包。请重新导出一份干净归档。',
    },
    'too-large': {
      titleKey: null,
      title: '归档超出本机允许的处理上限（条目过多或单条过大）',
      hintKey: null,
      hint: '只导入本 App 自己导出的归档；分多份导出后再分别导入。本机数据没有被改动。',
    },
    'hash-mismatch': {
      titleKey: null,
      title: '包里的原件字节和清单记录的摘要对不上',
      hintKey: null,
      hint: '包被改动过，或导出时原件就读坏了。整包拒绝，一个对象都没有写入。',
    },
    'read-only': {
      titleKey: null,
      title: '只读安全模式下不能导入',
      hintKey: null,
      hint: '导入会覆盖现场。先退出安全模式（重启应用、修好存储问题）再试；本机数据没有被改动。',
    },
    'not-confirmed': {
      titleKey: null,
      title: '还没有看过预览并确认，就不能写库',
      hintKey: null,
      hint: '先看「将新增 / 覆盖 / 冲突」的预览，再点确认。本机数据没有被改动。',
    },
    'share-unavailable': {
      titleKey: null,
      title: '本机没有可用的分享 / 保存面板，文件没有交到你手里',
      hintKey: null,
      hint: '文件只写进了应用缓存，可能被系统清理，因此**不算导出成功**；换一台有系统分享面板的设备再导出。',
    },
    'crypto-unavailable': {
      titleKey: null,
      title: '本机没有可用的加密能力（WebCrypto），无法加密导出 / 解密导入',
      hintKey: null,
      hint: '本版不会降级成明文导出，也不会假装成功；请在有 WebCrypto 的运行时上操作，或等本机加密端口接线后再用。',
    },
    'empty-export': {
      titleKey: null,
      title: '本机没有可导出的会话',
      hintKey: null,
      hint: '先有会话再导出；没有内容时不会生成空归档。',
    },
    'invalid-input': {
      titleKey: null,
      title: '参数不合法（口令或归档字节）',
      hintKey: null,
      hint: '重新输入口令 / 重新选择文件再试；本机数据没有被改动。',
    },
    'commit-failed': {
      titleKey: null,
      title: '导入事务失败，已按撤销记录回滚',
      hintKey: null,
      hint: '本机数据没有被改动。把下面这行错误码记下来后再重试或换一份归档。',
    },
  })

const failureOf = (code: PortableFailureCode, detail?: string): PortableFailure => {
  const text = FAILURE_TEXT[code]
  return {
    code,
    titleKey: text.titleKey,
    title: text.title,
    hintKey: text.hintKey,
    hint: text.hint,
    ...(detail === undefined || detail === '' ? {} : { detail }),
  }
}

/** 界面把 key 换成当前语言；没有 key 时用本层给的原句（两条路都不新造第二套文案系统）。 */
export const resolvePortableFailure = (
  failure: PortableFailure,
  translate: (key: string) => string,
): { readonly title: string; readonly hint: string } => ({
  title: failure.titleKey === null ? failure.title : translate(failure.titleKey),
  hint: failure.hintKey === null ? failure.hint : translate(failure.hintKey),
})

/** 端口 / 宿主能力抛出来的加密错误 → 本层失败码（一律失败关闭，绝不降级明文）。 */
const cryptoFailureOf = (error: unknown, what: 'export' | 'import'): PortableFailure => {
  const detail = error instanceof Error ? error.message : String(error)
  if (isBackupCryptoError(error)) {
    switch (error.kind) {
      case 'unavailable':
        return failureOf('crypto-unavailable', detail)
      case 'unsupported-version':
        return failureOf('unsupported-version', detail)
      case 'auth-failed':
        return failureOf('passphrase-or-tamper', detail)
      case 'invalid-input':
        return failureOf('invalid-input', detail)
      default:
        break
    }
  }
  return failureOf(what === 'export' ? 'crypto-unavailable' : 'corrupt-container', detail)
}

// ───────────────────────────────────────────────────────── 端口

/** `history` 用例（形状 = 装配层 `features.history`，只列本层用到的四个）。 */
export interface PortableHistoryPorts {
  export(options?: { readonly sessionIds?: readonly string[] }): Promise<{
    readonly entries: readonly ArchiveEntry[]
    readonly stats?: ArchiveStats
    readonly warnings?: readonly ArchiveWarning[]
  }>
  inspect(entries: readonly ArchiveEntry[]): ArchiveInspection
  plan(inspection: ArchiveInspection, existing: ExistingTarget, options: { readonly strategy: ImportStrategy }): ImportPlan
  commit(input: {
    readonly plan: ImportPlan
    readonly document: ArchiveInspection['document']
    readonly originals: ReadonlyMap<string, Uint8Array>
  }): Promise<unknown>
}

/** 认证加密端口（生产 = `createBackupCrypto()`）。缺 `subtle` 时 `encrypt` 抛 `unavailable`。 */
export type PortableCryptoPort = Pick<BackupCryptoPort, 'kdf' | 'encrypt' | 'decrypt'>

/** 交出归档的出口（生产 = 写缓存 + 系统分享面板）。`ok:false` = 没有真的交给用户。 */
export type PortableDelivery =
  | { readonly ok: true; readonly uri: string }
  | { readonly ok: false; readonly reason: string }

export interface PortablePorts {
  readonly history: PortableHistoryPorts
  readonly crypto: PortableCryptoPort
  /** 条目 → ZIP 字节（生产 = `archiveZip.zipArchive`，Hermes 里没有可用的 File/Blob） */
  readonly pack: (entries: readonly ArchiveEntry[]) => Promise<Uint8Array>
  /** ZIP 字节 → 条目（生产 = `archiveZip.unzipArchive`） */
  readonly unpack: (bytes: Uint8Array) => Promise<readonly ArchiveEntry[]>
  /** 摘要（生产 = 与导入导出同一个 hash 端口：小写十六进制 SHA-256） */
  readonly sha256: (bytes: Uint8Array) => Promise<string>
  /** CSPRNG 盐（生产 = 宿主 `crypto.getRandomValues`） */
  readonly newSalt: () => Uint8Array
  /** 目标库已有内容（判断新增 / 覆盖 / 冲突） */
  readonly existing: () => Promise<ExistingTarget>
  readonly now: () => number
  /** 导出出口 */
  readonly deliver: (bytes: Uint8Array, fileName: string) => Promise<PortableDelivery>
  /** 密钥代次（`keyVersion`），缺省 {@link DEFAULT_KEY_VERSION} */
  readonly keyVersion?: number
}

/**
 * 「接线状态」的输入：任一为 null / false 就是真的没接上。
 *
 * `encryptedWired` **只能**由它算出来 —— 界面不许写死 true：写死等于让用户点一个必然失败的按钮，
 * 而且掩盖了「本机没有 WebCrypto」这类必须先修的事实。
 */
export interface PortableWiringParts {
  readonly history: PortableHistoryPorts | null
  readonly crypto: PortableCryptoPort | null
  readonly codec: boolean
  readonly deliver: boolean
}

export interface PortableWiring {
  /** 真实接线状态：四个端口一个不缺才是 true */
  readonly wired: boolean
  /** 缺哪几项（人话，逐条列全，不只报第一个） */
  readonly missing: readonly string[]
}

export const describePortableWiring = (parts: PortableWiringParts): PortableWiring => {
  const missing: string[] = []
  if (parts.history === null) {
    missing.push('history 用例（导出 / 校验 / 计划 / 提交）没装配')
  }
  if (parts.crypto === null) {
    missing.push('本机没有 WebCrypto：AES-GCM / PBKDF2 不可用，加密归档无法加解密')
  }
  if (!parts.codec) {
    missing.push('ZIP 编解码端口没接线')
  }
  if (!parts.deliver) {
    missing.push('系统分享 / 保存出口没接线')
  }
  return { wired: missing.length === 0, missing }
}

// ───────────────────────────────────────────────────────── 容器

export interface PortableHeader {
  readonly v: number
  readonly kdf: 'pbkdf2-sha256'
  /** 小写十六进制；盐必须随容器走，否则换一台设备就解不开（PBKDF2 派生出不同的 KEK） */
  readonly salt: string
}

const HEX = '0123456789abcdef'

const toHex = (bytes: Uint8Array): string => {
  let out = ''
  for (const byte of bytes) {
    out += HEX.charAt((byte >>> 4) & 0x0f) + HEX.charAt(byte & 0x0f)
  }
  return out
}

/** 十六进制 → 字节。奇数长度 / 非十六进制字符一律返回 null（调用方按容器损坏处理）。 */
const fromHex = (text: string): Uint8Array | null => {
  if (text.length === 0 || text.length % 2 !== 0) {
    return null
  }
  const out = new Uint8Array(text.length / 2)
  for (let index = 0; index < out.length; index += 1) {
    const high = HEX.indexOf(text.charAt(index * 2).toLowerCase())
    const low = HEX.indexOf(text.charAt(index * 2 + 1).toLowerCase())
    if (high < 0 || low < 0) {
      return null
    }
    out[index] = (high << 4) | low
  }
  return out
}

/** 头部只放「解密必需」的参数：范围 / 条数这类元数据只进用户回执，不写进明文头。 */
const encodeContainer = (header: PortableHeader, cipher: Uint8Array): Uint8Array => {
  const json = textEncoder.encode(JSON.stringify(header))
  if (json.length === 0 || json.length > 0xffff) {
    throw new TypeError('portable header too long')
  }
  const out = new Uint8Array(MAGIC.length + 2 + json.length + cipher.length)
  out.set(MAGIC, 0)
  out[MAGIC.length] = (json.length >>> 8) & 0xff
  out[MAGIC.length + 1] = json.length & 0xff
  out.set(json, MAGIC.length + 2)
  out.set(cipher, MAGIC.length + 2 + json.length)
  return out
}

/** 只认魔数；与 ZIP / JBK1 都不冲突。 */
export const isPortableContainer = (bytes: unknown): boolean => {
  if (!(bytes instanceof Uint8Array) || bytes.length < MAGIC.length) {
    return false
  }
  return MAGIC.every((code, index) => bytes[index] === code)
}

type DecodedContainer =
  | { readonly ok: true; readonly salt: Uint8Array; readonly cipher: Uint8Array }
  | { readonly ok: false; readonly failure: PortableFailure }

const decodeContainer = (bytes: Uint8Array): DecodedContainer => {
  if (!isPortableContainer(bytes)) {
    return { ok: false, failure: failureOf('not-archive') }
  }
  const headerAt = MAGIC.length + 2
  if (bytes.length <= headerAt) {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  const headerLength = ((bytes[MAGIC.length] ?? 0) << 8) | (bytes[MAGIC.length + 1] ?? 0)
  if (headerLength === 0 || headerAt + headerLength > bytes.length) {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(headerAt, headerAt + headerLength)))
  } catch {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  const record = raw as Record<string, unknown>
  if (record.v !== PORTABLE_FORMAT_VERSION) {
    return { ok: false, failure: failureOf('unsupported-version', `container v=${String(record.v)}`) }
  }
  if (record.kdf !== 'pbkdf2-sha256') {
    return { ok: false, failure: failureOf('unsupported-version', `kdf=${String(record.kdf)}`) }
  }
  if (typeof record.salt !== 'string') {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  const salt = fromHex(record.salt)
  if (salt === null || salt.length < MIN_SALT_BYTES) {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  const cipher = bytes.subarray(headerAt + headerLength)
  if (!isBackupCipherContainer(cipher)) {
    return { ok: false, failure: failureOf('corrupt-container') }
  }
  return { ok: true, salt, cipher }
}

// ───────────────────────────────────────────────────────── 导出

export interface PortableExportReceipt {
  readonly exportedAtMs: number
  readonly fileName: string
  readonly formatVersion: number
  readonly keyVersion: number
  readonly kdfVersion: number
  readonly iterations: number
  /** 导出范围：都来自 `history.export()` 的真实统计，不按历史备份大小猜 */
  readonly sessions: number
  readonly messages: number
  readonly attachments: number
  readonly originals: number
  readonly missingOriginals: number
  readonly bytes: number
  /** 交出去的目标（系统分享面板 / uri） */
  readonly deliveredTo: string
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** `jingluo-archive-20261130-1455.jlpk`（本地时间；文件名只用于辨认，不承载语义）。 */
export const portableFileName = (atMs: number): string => {
  const at = new Date(atMs)
  return (
    `jingluo-archive-${String(at.getFullYear())}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}` +
    `-${pad2(at.getHours())}${pad2(at.getMinutes())}${PORTABLE_FILE_EXTENSION}`
  )
}

/**
 * 回执文案。**逐字受用例约束**：不许出现「已安全保管 / 已云端备份」这类本 App 证明不了的判断 ——
 * 我们只做了「把字节交给系统分享面板」，是否落盘、落在哪里由系统和用户决定。
 */
export const formatExportReceipt = (receipt: PortableExportReceipt): string => {
  const at = new Date(receipt.exportedAtMs)
  const when =
    `${String(at.getFullYear())}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ` +
    `${pad2(at.getHours())}:${pad2(at.getMinutes())}`
  const missing = receipt.missingOriginals > 0 ? `，缺原件 ${String(receipt.missingOriginals)} 个（只写了元数据）` : ''
  return (
    `已交给系统分享面板：${receipt.fileName}（${when}，${String(receipt.bytes)} 字节）。` +
    `范围：${String(receipt.sessions)} 个会话 / ${String(receipt.messages)} 条消息 / ` +
    `${String(receipt.attachments)} 个附件（原件 ${String(receipt.originals)} 个${missing}）；` +
    `加密 AES-256-GCM + PBKDF2-HMAC-SHA256（${String(receipt.iterations)} 次），` +
    `格式 v${String(receipt.formatVersion)}，密钥代次 v${String(receipt.keyVersion)}，KDF v${String(receipt.kdfVersion)}。` +
    '本机没有上传任何内容；是否保存成功、保存在哪里由系统面板与你决定，本 App 无法确认，也不代表已另存他处。'
  )
}

export interface SealPortableInput {
  readonly plain: Uint8Array
  readonly passphrase: string
  readonly crypto: PortableCryptoPort
  readonly salt: Uint8Array
  readonly keyVersion?: number
}

export type SealPortableResult =
  | { readonly ok: true; readonly container: Uint8Array; readonly keyVersion: number }
  | { readonly ok: false; readonly failure: PortableFailure }

/**
 * 把**任意**明文归档字节封成可移植加密容器（盐 / 密钥代次由调用方给）。
 *
 * 导出走它；同时它也是「我自己造一份包」的唯一入口 —— 例如用一份手工 ZIP 验证越权路径、
 * 未知版本、篡改这些负向路径，不必为了造一个坏包而在测试里重写一遍容器格式。
 */
export const sealPortableContainer = async (input: SealPortableInput): Promise<SealPortableResult> => {
  if (input.passphrase.trim() === '') {
    return { ok: false, failure: failureOf('passphrase-required') }
  }
  if (!(input.salt instanceof Uint8Array) || input.salt.length < SALT_BYTES) {
    return { ok: false, failure: failureOf('crypto-unavailable', 'salt too short or not bytes') }
  }
  const keyVersion = input.keyVersion ?? DEFAULT_KEY_VERSION
  try {
    const cipher = await input.crypto.encrypt(input.plain, {
      keyVersion,
      passphrase: input.passphrase,
      salt: input.salt,
    })
    const container = encodeContainer(
      { v: PORTABLE_FORMAT_VERSION, kdf: 'pbkdf2-sha256', salt: toHex(input.salt) },
      serializeBackupCipherText(cipher),
    )
    return { ok: true, container, keyVersion }
  } catch (error) {
    return { ok: false, failure: cryptoFailureOf(error, 'export') }
  }
}

export interface PortableExportInput {
  readonly ports: PortablePorts
  readonly passphrase: string
  readonly sessionIds?: readonly string[]
}

export type PortableExportResult =
  | { readonly ok: true; readonly receipt: PortableExportReceipt }
  | { readonly ok: false; readonly failure: PortableFailure }

/**
 * 导出（**只在用户主动点了导出并输入口令时被调用**；没有任何定时 / 自动 / 后台上传路径）。
 */
export const exportPortableArchive = async (input: PortableExportInput): Promise<PortableExportResult> => {
  const { ports } = input
  if (input.passphrase.trim() === '') {
    return { ok: false, failure: failureOf('passphrase-required') }
  }

  let exported: Awaited<ReturnType<PortableHistoryPorts['export']>>
  try {
    exported = await ports.history.export(input.sessionIds === undefined ? undefined : { sessionIds: input.sessionIds })
  } catch (error) {
    return {
      ok: false,
      failure: failureOf('invalid-input', error instanceof Error ? error.message : String(error)),
    }
  }
  if (exported.entries.length === 0) {
    return { ok: false, failure: failureOf('empty-export') }
  }

  let plain: Uint8Array
  try {
    plain = await ports.pack(exported.entries)
  } catch (error) {
    return {
      ok: false,
      failure: failureOf('invalid-input', error instanceof Error ? error.message : String(error)),
    }
  }

  let salt: Uint8Array
  try {
    salt = ports.newSalt()
  } catch (error) {
    return { ok: false, failure: failureOf('crypto-unavailable', error instanceof Error ? error.message : String(error)) }
  }

  const sealed = await sealPortableContainer({
    plain,
    passphrase: input.passphrase,
    crypto: ports.crypto,
    salt,
    ...(ports.keyVersion === undefined ? {} : { keyVersion: ports.keyVersion }),
  })
  if (!sealed.ok) {
    return { ok: false, failure: sealed.failure }
  }
  const container = sealed.container
  const keyVersion = sealed.keyVersion

  const fileName = portableFileName(ports.now())
  const delivered = await ports.deliver(container, fileName)
  if (!delivered.ok) {
    return { ok: false, failure: failureOf('share-unavailable', delivered.reason) }
  }

  const stats = exported.stats
  const warnings = exported.warnings ?? []
  return {
    ok: true,
    receipt: {
      exportedAtMs: ports.now(),
      fileName,
      formatVersion: PORTABLE_FORMAT_VERSION,
      keyVersion,
      kdfVersion: ports.crypto.kdf.version,
      iterations: ports.crypto.kdf.iterations,
      sessions: stats?.sessions ?? 0,
      messages: stats?.messages ?? 0,
      attachments: stats?.attachments ?? 0,
      originals: stats?.originals ?? 0,
      missingOriginals: warnings.filter((warning) => warning.code === 'original-missing').length,
      bytes: container.length,
      deliveredTo: delivered.uri,
    },
  }
}

// ───────────────────────────────────────────────────────── 导入

export interface PortableImportPreview {
  readonly strategy: ImportStrategy
  /** 会话四类动作的条数（预览要能一眼看出「会不会覆盖东西」） */
  readonly insert: number
  readonly replace: number
  readonly merge: number
  readonly skip: number
  readonly attachWrite: number
  readonly attachKeep: number
  readonly attachMissing: number
  /** 会发生「覆盖 / 合并」的会话（冲突明细，逐条给 id） */
  readonly conflicts: readonly { readonly sessionId: string; readonly action: ImportSessionAction }[]
  readonly warnings: readonly ArchiveWarning[]
  readonly stats: ArchiveStats
  /** 通过摘要校验 / 归档未记录摘要（无法校验）的原件数 */
  readonly verifiedOriginals: number
  readonly unverifiedOriginals: number
  readonly manifestFormatVersion: number
  readonly requiredFeatures: readonly string[]
  readonly keyVersion: number
  readonly kdfVersion: number
}

/** 预览通过后的「待确认导入」。**它不含任何写库动作**；写库只发生在 `commitPortableImport`。 */
export interface PortablePreparedImport {
  readonly preview: PortableImportPreview
  readonly plan: ImportPlan
  readonly document: ArchiveInspection['document']
  readonly originals: ReadonlyMap<string, Uint8Array>
  readonly entryCount: number
}

export interface PortableImportInput {
  readonly ports: PortablePorts
  readonly bytes: Uint8Array
  readonly passphrase: string
  readonly strategy: ImportStrategy
  readonly readOnly?: boolean
}

export type PortablePrepareResult =
  | { readonly ok: true; readonly prepared: PortablePreparedImport }
  | { readonly ok: false; readonly failure: PortableFailure }

const historyFailureOf = (error: unknown): PortableFailure => {
  const name = error instanceof Error ? error.name : ''
  const code = (error as { code?: unknown }).code
  const detail = typeof code === 'string' ? code : error instanceof Error ? error.message : String(error)
  if (name !== 'HistoryError') {
    return failureOf('corrupt-container', detail)
  }
  switch (code) {
    case 'archiveManifestNotFirst':
      return failureOf('manifest-not-first', detail)
    case 'archiveFormatUnsupported':
      return failureOf('unsupported-version', detail)
    case 'archivePathUnsafe':
      return failureOf('path-traversal', detail)
    case 'archiveEntryDuplicated':
      return failureOf('duplicate-entry', detail)
    case 'archiveTooManyEntries':
    case 'archiveEntryTooLarge':
    case 'archiveTooLarge':
    case 'archiveTooManySessions':
      return failureOf('too-large', detail)
    case 'historyAttachmentConflict':
      return failureOf('hash-mismatch', detail)
    case 'archiveUnreadable':
      return failureOf(
        (error as { detail?: { reason?: unknown } }).detail?.reason === 'empty' ? 'empty' : 'corrupt-container',
        detail,
      )
    default:
      return failureOf('corrupt-container', detail)
  }
}

/**
 * 准备导入：校验容器 → 解密 → 解包 → `inspect` → **全量摘要核对** → `plan` → 预览。
 * 全程**零写入**：调用方要拿到用户的确认才能走 `commitPortableImport`。
 */
export const preparePortableImport = async (input: PortableImportInput): Promise<PortablePrepareResult> => {
  const { ports } = input
  if (input.readOnly === true) {
    return { ok: false, failure: failureOf('read-only') }
  }
  if (input.passphrase.trim() === '') {
    return { ok: false, failure: failureOf('passphrase-required') }
  }

  const decoded = decodeContainer(input.bytes)
  if (!decoded.ok) {
    return { ok: false, failure: decoded.failure }
  }

  let cipherText: ReturnType<typeof parseBackupCipherText>
  try {
    // 未知容器版本 / 算法码 / KDF 版本在这里就抛（不猜参数）
    cipherText = parseBackupCipherText(decoded.cipher)
  } catch (error) {
    return { ok: false, failure: cryptoFailureOf(error, 'import') }
  }

  let plain: Uint8Array
  try {
    plain = await ports.crypto.decrypt(cipherText, {
      keyVersion: cipherText.keyVersion,
      passphrase: input.passphrase,
      salt: decoded.salt,
      kdfVersion: cipherText.kdf.version,
    })
  } catch (error) {
    // 口令错 / 内容被改：同一类失败，绝不返回半份明文
    return { ok: false, failure: cryptoFailureOf(error, 'import') }
  }

  // 六类诊断的第一道（与明文口同源：`archiveImport.inspectArchiveImport`）：
  // 非 ZIP / 空包 / 清单不在首位 / 条目数与清单不符 / 越权路径 / 同名条目。
  // 解密之后再判，所以这里「不是 ZIP」只可能是密文被换过（GCM 已挡一层），提示按「被改动」写。
  let entries: readonly ArchiveEntry[]
  try {
    entries = await ports.unpack(plain)
  } catch (error) {
    return {
      ok: false,
      failure: failureOf('corrupt-container', error instanceof Error ? error.message : String(error)),
    }
  }
  // 「是不是 ZIP」在这一步已经被 `unpack` 证实（解不出来就走上面的 corrupt-container 分支），
  // 所以这里如实传 true：六类诊断管的是条目清单本身（清单首位 / 数量 / 越权 / 同名）。
  const sixClass = inspectArchiveImport({
    looksLikeZip: true,
    entries: entries.map((entry) => ({ name: entry.path })),
  })
  if (!sixClass.ok && sixClass.code !== null) {
    const mapped: Record<string, PortableFailureCode> = {
      'not-zip': 'corrupt-container',
      empty: 'empty',
      'manifest-not-first': 'manifest-not-first',
      truncated: 'truncated',
      'path-traversal': 'path-traversal',
      'duplicate-entry': 'duplicate-entry',
    }
    return { ok: false, failure: failureOf(mapped[sixClass.code] ?? 'corrupt-container', sixClass.code) }
  }

  let inspection: ArchiveInspection
  try {
    inspection = ports.history.inspect(entries)
  } catch (error) {
    return { ok: false, failure: historyFailureOf(error) }
  }

  // 全量对象哈希校验：清单里记了摘要的原件逐条重算；不符就整包拒绝（此刻还一个字节都没写）
  let verifiedOriginals = 0
  let unverifiedOriginals = 0
  const byId = new Map<string, string | null>()
  for (const session of inspection.document.sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        if (!byId.has(attachment.id)) {
          byId.set(attachment.id, attachment.sha256)
        }
      }
    }
  }
  for (const [attachmentId, expected] of byId) {
    const bytes = inspection.originals.get(attachmentId)
    if (bytes === undefined) {
      // 缺原件是合法状态（inspect 已给出 original-missing 警告），不伪造、也不当作校验通过
      continue
    }
    if (expected === null) {
      unverifiedOriginals += 1
      continue
    }
    const actual = await ports.sha256(bytes)
    if (actual !== expected) {
      return { ok: false, failure: failureOf('hash-mismatch', `${attachmentId}: ${expected} != ${actual}`) }
    }
    verifiedOriginals += 1
  }

  let plan: ImportPlan
  try {
    plan = ports.history.plan(inspection, await ports.existing(), { strategy: input.strategy })
  } catch (error) {
    return { ok: false, failure: historyFailureOf(error) }
  }

  const countSessions = (action: ImportSessionAction): number =>
    plan.sessions.filter((session) => session.action === action).length
  const countAttachments = (action: 'write' | 'keep' | 'missing'): number =>
    plan.attachments.filter((attachment) => attachment.action === action).length

  return {
    ok: true,
    prepared: {
      preview: {
        strategy: plan.strategy,
        insert: countSessions('insert'),
        replace: countSessions('replace'),
        merge: countSessions('merge'),
        skip: countSessions('skip'),
        attachWrite: countAttachments('write'),
        attachKeep: countAttachments('keep'),
        attachMissing: countAttachments('missing'),
        conflicts: plan.sessions
          .filter((session) => session.action === 'replace' || session.action === 'merge')
          .map((session) => ({ sessionId: session.id, action: session.action })),
        warnings: plan.warnings,
        stats: plan.stats,
        verifiedOriginals,
        unverifiedOriginals,
        manifestFormatVersion: inspection.manifest.formatVersion,
        requiredFeatures: inspection.manifest.requiredFeatures,
        keyVersion: cipherText.keyVersion,
        kdfVersion: cipherText.kdf.version,
      },
      plan,
      document: inspection.document,
      originals: inspection.originals,
      entryCount: entries.length,
    },
  }
}

/** 预览的一句话摘要（界面直接用；不含「已导入」这类还没发生的事）。 */
export const formatImportPreview = (preview: PortableImportPreview): string => {
  const conflict = preview.conflicts.length === 0 ? '没有同 ID 会话会被覆盖' : `覆盖/合并 ${String(preview.conflicts.length)} 个同 ID 会话`
  const missing = preview.attachMissing > 0 ? `，${String(preview.attachMissing)} 个附件缺原件（只写元数据）` : ''
  return (
    `将新增 ${String(preview.insert)} 个会话 / 覆盖 ${String(preview.replace)} 个 / 合并 ${String(preview.merge)} 个 / ` +
    `跳过 ${String(preview.skip)} 个（${conflict}）；附件：写入 ${String(preview.attachWrite)} 个、` +
    `保留 ${String(preview.attachKeep)} 个${missing}；` +
    `摘要核对通过 ${String(preview.verifiedOriginals)} 个原件（未记录摘要 ${String(preview.unverifiedOriginals)} 个）。` +
    `归档格式 v${String(preview.manifestFormatVersion)}，密钥代次 v${String(preview.keyVersion)}，KDF v${String(preview.kdfVersion)}。` +
    '还没有写入任何数据 —— 确认后才写。'
  )
}

/** 确认凭据：调用方必须显式构造它，`null` / 缺字段一律拒绝（类型与运行期双保险）。 */
export interface PortableConfirmToken {
  readonly confirmed: true
}

export interface PortableCommitInput {
  readonly ports: Pick<PortablePorts, 'history'>
  readonly prepared: PortablePreparedImport
  readonly confirm: PortableConfirmToken | null | undefined
}

export type PortableCommitResult =
  | {
      readonly ok: true
      readonly added: number
      readonly replaced: number
      readonly merged: number
      readonly skipped: number
      readonly attachments: number
    }
  | { readonly ok: false; readonly failure: PortableFailure }

/**
 * 确认后写库（走既有 `history.commit`：保护点守卫 + 原子事务 + 失败整体回滚）。
 * 没有 `confirm` 就**一个字节都不写** —— 这是「未确认不得写库」的唯一执行点。
 */
export const commitPortableImport = async (input: PortableCommitInput): Promise<PortableCommitResult> => {
  if (input.confirm === null || input.confirm === undefined || input.confirm.confirmed !== true) {
    return { ok: false, failure: failureOf('not-confirmed') }
  }
  const { prepared } = input
  try {
    await input.ports.history.commit({
      plan: prepared.plan,
      document: prepared.document,
      originals: prepared.originals,
    })
  } catch (error) {
    return {
      ok: false,
      failure: failureOf('commit-failed', error instanceof Error ? `${error.name}:${error.message}` : String(error)),
    }
  }
  return {
    ok: true,
    added: prepared.preview.insert,
    replaced: prepared.preview.replace,
    merged: prepared.preview.merge,
    skipped: prepared.preview.skip,
    attachments: prepared.preview.attachWrite,
  }
}

/** 导入完成回执（同样只陈述「已经写进本机库」这件事，不承诺任何外部副本）。 */
export const formatImportReceipt = (result: Extract<PortableCommitResult, { ok: true }>): string =>
  `导入完成：新增 ${String(result.added)} 个会话、覆盖 ${String(result.replaced)} 个、合并 ${String(result.merged)} 个、` +
  `跳过 ${String(result.skipped)} 个；写入附件原件 ${String(result.attachments)} 个。` +
  '这份归档文件本身没有被改动，也没有被上传。'
