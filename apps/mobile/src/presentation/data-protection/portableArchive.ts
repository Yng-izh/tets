/**
 * L4「可移植加密归档」—— **用户主动**导出 / 导入的那条链路（P0-07 入口接线）。
 *
 * 这一层只做「决定与校验」，不碰文件、不碰时钟、不碰平台库、不 import react：
 * 打包/解包、读写文件、系统分享面板、文件选择器、摘要算法全部由调用方（`useProtectionArchive.ts`）
 * 以端口注入（生产 = 与本地备份同一份引擎选择 `createMobileBackupCrypto()`，有原生宿主就走原生）。
 * 于是整条链路能在 `node --test` 里用真加密端口 + 真 fflate 跑往返。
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
  /** 诊断用的完整原因（含 HistoryError 的 reason / rollback）；不进默认可见文案。 */
  readonly rawDetail?: string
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

/** 失败值 → 完整诊断原因：Error 带上 `detail`（HistoryError 的 reason / rollback）与 `cause`。 */
const rawReasonOfError = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error)
  }
  const parts = [`${error.name}:${error.message}`]
  const detail = (error as { detail?: unknown }).detail
  if (typeof detail === 'object' && detail !== null) {
    for (const [key, value] of Object.entries(detail as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') {
        parts.push(`${key}=${String(value).slice(0, 2000)}`)
      }
    }
  }
  const cause = (error as { cause?: unknown }).cause
  if (cause instanceof Error) {
    parts.push(`cause=${cause.name}:${cause.message}`)
  }
  return parts.join(' | ')
}

const failureOf = (code: PortableFailureCode, detail?: string, rawDetail?: string): PortableFailure => {
  const text = FAILURE_TEXT[code]
  return {
    code,
    titleKey: text.titleKey,
    title: text.title,
    hintKey: text.hintKey,
    hint: text.hint,
    ...(detail === undefined || detail === '' ? {} : { detail }),
    ...(rawDetail === undefined || rawDetail === '' ? {} : { rawDetail }),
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

/**
 * 认证加密端口（生产 = `createMobileBackupCrypto()` 的 `crypto`）。
 *
 * 为什么不是「就地造一个 WebCrypto 端口」：Hermes 上没有 `crypto.subtle`，那样造出来的端口
 * 在真机上**装配看着成功、点导出必然失败**。本地备份这条链路早已改成「有原生宿主（quick-crypto）
 * 就走原生、没有才走 WebCrypto」，用户主动归档必须用**同一个**选择 ——
 * 否则同一台设备会出现「本地备份能加密、主动归档不能」的分裂。
 * 引擎不可用时 `encrypt` 抛 `unavailable`，本层**绝不降级明文**。
 */
export type PortableCryptoPort = Pick<BackupCryptoPort, 'kdf' | 'encrypt' | 'decrypt'>

/** 引擎自检结论（真跑一次加解密往返得出的，不是「属性存不存在」）。 */
export interface PortableCryptoProbeResult {
  readonly available: boolean
  /** 只在 `available:false` 时出现（`no-subtle` / `aes-gcm-unavailable` / 原生自检失败…）。 */
  readonly reason?: string
}

/**
 * 归档加密端口的**来源**：与本地备份共用的那份引擎选择（`createMobileBackupCrypto()`）。
 *
 * 形状取「选择结果」而不是「端口」，是因为三件事必须一起给：
 *   · `crypto`：真加密用的端口（原生或 WebCrypto，格式与容器头完全相同，两边互解）；
 *   · `probe`：能力自检 —— 能力分级（可用 / 只能救援 / 彻底不可用）必须由**真自检**推，
 *     不许由「看起来有 WebCrypto」猜；
 *   · `newSalt`：PBKDF2 盐的 CSPRNG 来源 —— 原生路径走宿主 `randomBytes`
 *     （Hermes 上未必有 `crypto.getRandomValues`，盐造不出来等于导出不了）。
 */
export interface PortableCryptoSelection {
  readonly crypto: PortableCryptoPort
  readonly kind: 'native' | 'webcrypto'
  readonly probe: () => Promise<PortableCryptoProbeResult>
  /** 一句话说明这次加密走谁（进诊断，不含任何密钥材料）。 */
  readonly detail: string
  /** CSPRNG 盐（16 字节）：原生走宿主 `randomBytes`，WebCrypto 走宿主 `getRandomValues`。 */
  readonly newSalt: () => Uint8Array
}

/** 选择结果 → 归档侧端口。`crypto: null` = 这台机器**没有**可用引擎，此时不接线。 */
export interface PortableCryptoResolution {
  readonly crypto: PortableCryptoPort | null
  readonly newSalt: (() => Uint8Array) | null
  readonly kind: 'native' | 'webcrypto' | 'none'
  readonly detail: string
}

/**
 * 选择结果 → 归档侧端口（**唯一**入口）。
 *
 * `null` 就是真的没有引擎（原生宿主没链接、宿主也没有可用的 WebCrypto）：此时返回
 * `crypto: null`，界面据此如实禁用加密导出 / 导入 —— 不塞一个「看起来能加密」的假实现，
 * 也不因此把整个面板关死（救援导出与读旧归档另有许可位，见 {@link PORTABLE_CAPABILITY_RIGHTS}）。
 */
export const resolvePortableCryptoSelection = (selection: PortableCryptoSelection | null): PortableCryptoResolution => {
  if (selection === null) {
    return {
      crypto: null,
      newSalt: null,
      kind: 'none',
      detail: 'archive-crypto-unavailable：没有可用的加密引擎（原生宿主未链接，宿主也没有可用的 WebCrypto）',
    }
  }
  return { crypto: selection.crypto, newSalt: selection.newSalt, kind: selection.kind, detail: selection.detail }
}

/**
 * 「备份加密引擎选择」→ 归档加密端口来源。
 *
 * 这一步之所以独立成函数：`createMobileBackupCrypto()` 的 `probe` 返回的是基础设施那层的
 * 能力对象（还带算法名、自检迭代次数、引擎标识），而归档这层只关心
 * 「能不能加密 / 不能的原因码」。**只做字段收敛，不做判断** ——
 * 免得两处各自实现一遍「什么算可用」，最后一份说可用、另一份说不可用。
 *
 * `newSalt` 由调用方给：原生路径的 CSPRNG 是宿主的 `randomBytes`（Hermes 上常常没有
 * `crypto.getRandomValues`），本层不认识平台库，所以只收一个函数。
 */
export const portableCryptoSelectionOf = (
  mobile: {
    readonly crypto: PortableCryptoPort
    readonly kind: 'native' | 'webcrypto'
    readonly probe: () => Promise<{ readonly available: boolean; readonly reason?: string; readonly detail?: string }>
    readonly detail: string
  },
  newSalt: () => Uint8Array,
): PortableCryptoSelection => ({
  crypto: mobile.crypto,
  kind: mobile.kind,
  probe: async () => {
    const probed = await mobile.probe()
    return probed.reason === undefined
      ? { available: probed.available }
      : { available: probed.available, reason: probed.reason }
  },
  detail: mobile.detail,
  newSalt,
})

/**
 * 归档能力分级（三档）的**唯一**判据：引擎真自检 + 打包/交付通道是否在线。
 *
 * 加密不可用时落到 `read-only-rescue`（读旧归档 + 明文救援导出仍可用、**禁建保护点**），
 * 不是 `blocked`、更不是「悄悄写一个明文保护点」。这把「能不能加密导出」与
 * 「能不能保住数据」分开 —— 后者恰恰是用户在加密不可用时唯一的退路。
 */
export const resolvePortableArchiveCapability = async (input: {
  readonly selection: PortableCryptoSelection | null
  readonly packAndDeliverAvailable: boolean
  readonly readArchiveAvailable?: boolean
}): Promise<PortableCapability> => {
  const probed: PortableCryptoProbeResult =
    input.selection === null
      ? { available: false, reason: 'no-engine' }
      : await input.selection.probe()
  return resolvePortableCapability({
    cryptoAvailable: probed.available,
    ...(probed.reason === undefined ? {} : { cryptoReason: probed.reason }),
    packAndDeliverAvailable: input.packAndDeliverAvailable,
    ...(input.readArchiveAvailable === undefined ? {} : { readArchiveAvailable: input.readArchiveAvailable }),
  })
}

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
    missing.push('本机没有可用的加密引擎（原生宿主未链接、宿主也没有可用的 WebCrypto）：归档无法加解密')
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
      failure: failureOf(
        'commit-failed',
        error instanceof Error ? `${error.name}:${error.message}` : String(error),
        // 完整原因：`HistoryError` 的 message 只是错误码，真原因在 detail.reason / detail.rollback（只进诊断，不进可见文案）
        rawReasonOfError(error),
      ),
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

// ═══════════════════════════════════════════════════════════════════════════════════
// S02：能力分级（可用 / 只能救援读 / 彻底不可用）+ 临时敏感数据的访问限制与生命周期
// ═══════════════════════════════════════════════════════════════════════════════════
//
// 为什么这两件事放在同一层（可移植归档的**决定与校验**层）：
//   · 「加密不可用」不是一个布尔值，它要回答三件不同的事：**能不能加密导出**、
//     **能不能仍然读/导出旧东西（救援）**、**能不能创建保护点**。把三者折成一个
//     `cryptoAvailable` 布尔，就一定会出现「要么全禁（用户被锁死，连导出都做不了，
//     而导出恰恰是他保住数据的唯一办法），要么全放过（明文保护点被当成加密备份）」。
//   · 导出/导入过程中的暂存区与撤销记录里是**明文用户数据**。它们必须：scope 隔离
//     （跨账号读不到）、路径受限于本事务目录（不能写到别处）、到期即清（不留在磁盘上过夜）、
//     提交/回滚后立即清（不靠「下次再说」）。

/** 能力分级：**只三档**，每档的许可集合都写死在下表里，不在调用点临场判断。 */
export type PortableCapabilityLevel =
  /** 认证加密可用：可加密导出、可导入、可创建保护点。 */
  | 'full'
  /**
   * 只能救援：加密不可用，但打包/交付通道还在。
   * 允许读旧归档、允许导出**明文**（用户唯一的自保手段）；**禁止创建保护点**。
   */
  | 'read-only-rescue'
  /** 彻底不可用：连打包/交付都做不了（此时什么也不做，并如实说清原因）。 */
  | 'blocked'

/** 一档能力到底允许什么。`false` 就是禁止，调用点不许改写这张表。 */
export type PortableCapabilityRights = {
  /** 加密导出（口令 + AES-256-GCM）。 */
  readonly encryptedExport: boolean
  /** 明文救援导出（**仅供用户自保，不算保护点**）。 */
  readonly plaintextRescueExport: boolean
  /**
   * 创建保护点（本 App 里的加密快照 / 备份集）。
   * 加密不可用时**恒为 false**：写一个明文保护点会让用户以为「已经有一份加密备份」。
   */
  readonly createProtectionPoint: boolean
  /** 读取既有归档（列表 / 预览 / 校验；只读，不改主库）。 */
  readonly readArchive: boolean
  /** 导入（写主库）。加密不可用时无法解密，恒为 false。 */
  readonly importArchive: boolean
}

export const PORTABLE_CAPABILITY_RIGHTS: Readonly<Record<PortableCapabilityLevel, PortableCapabilityRights>> =
  Object.freeze({
    full: Object.freeze({
      encryptedExport: true,
      plaintextRescueExport: false,
      createProtectionPoint: true,
      readArchive: true,
      importArchive: true,
    }),
    'read-only-rescue': Object.freeze({
      encryptedExport: false,
      plaintextRescueExport: true,
      createProtectionPoint: false,
      readArchive: true,
      importArchive: false,
    }),
    blocked: Object.freeze({
      encryptedExport: false,
      plaintextRescueExport: false,
      createProtectionPoint: false,
      readArchive: false,
      importArchive: false,
    }),
  })

export type PortableCapabilityEvidence = {
  /** 认证加密**真实自检**的结论（不是「宿主有没有某个属性」）。 */
  readonly cryptoAvailable: boolean
  /** 加密不可用的原因码（原样上报：`no-engine` / `no-subtle` / `aes-gcm-unavailable` / 原生自检失败…）。 */
  readonly cryptoReason?: string
  /** 打包 + 交付通道（fflate + 分享面板）可用。缺了连明文救援都做不了。 */
  readonly packAndDeliverAvailable: boolean
  /** 读取既有归档的能力（历史明文 ZIP 备份也要能读）。 */
  readonly readArchiveAvailable?: boolean
}

export interface PortableCapability {
  readonly level: PortableCapabilityLevel
  readonly rights: PortableCapabilityRights
  /** 给界面用的一句话（不含技术细节）。 */
  readonly label: string
  /** 进日志/诊断的原因（不含用户内容）。 */
  readonly detail: string
}

/**
 * 由**证据**推能力分级，不由「想要什么」推。
 *
 * 三档判定顺序（顺序本身就是结论的一部分）：
 *   ① 打包+交付不可用 ⇒ `blocked`（连救援都做不到，不画饼）；
 *   ② 加密不可用但打包可用 ⇒ `read-only-rescue`（保住用户的退路，禁明文保护点）；
 *   ③ 都可用 ⇒ `full`。
 */
export const resolvePortableCapability = (evidence: PortableCapabilityEvidence): PortableCapability => {
  const readArchiveAvailable = evidence.readArchiveAvailable ?? true
  if (!evidence.packAndDeliverAvailable) {
    return {
      level: 'blocked',
      rights: PORTABLE_CAPABILITY_RIGHTS.blocked,
      label: '本机无法导出归档（没有打包或交付通道）',
      detail: 'pack-and-deliver-unavailable：连明文救援导出都做不了，此时不提供任何导出入口',
    }
  }
  if (!evidence.cryptoAvailable) {
    return {
      level: 'read-only-rescue',
      rights: { ...PORTABLE_CAPABILITY_RIGHTS['read-only-rescue'], readArchive: readArchiveAvailable },
      label: '本机不支持加密备份：可以读旧备份、可以导出明文自保，但不会创建保护点',
      detail: `crypto-unavailable:${evidence.cryptoReason ?? 'unknown'}`,
    }
  }
  return {
    level: 'full',
    rights: { ...PORTABLE_CAPABILITY_RIGHTS.full, readArchive: readArchiveAvailable },
    label: '已加密（AES-256-GCM，口令只在你手里）',
    detail: 'crypto-available',
  }
}

/**
 * 保护点闸门：加密不可用时**抛错**，而不是返回一个「看起来成功」的结果。
 *
 * 为什么单独一个函数：创建保护点的入口不止一个（自动备份、用户手动备份、恢复前快照）。
 * 每个入口各写一遍 `if (!available) return` 一定会漏一个 —— 漏的那个正好会写出明文保护点。
 * 这里把「禁止」做成一个会抛的断言，漏掉就等于没编译过。
 */
export const assertPortableProtectionPoint = (capability: PortableCapability): void => {
  if (!capability.rights.createProtectionPoint) {
    throw new PortableArchiveError('crypto-unavailable', {
      detail: `能力等级 ${capability.level}（${capability.detail}）不允许创建保护点：加密不可用时只允许读旧备份 / 导出明文救援，绝不写明文保护点`,
    })
  }
}

/** 导出入口的闸门：加密导出与明文救援导出各走各的许可位。 */
export const assertPortableExportAllowed = (
  capability: PortableCapability,
  mode: 'encrypted' | 'plaintext-rescue',
): void => {
  const allowed =
    mode === 'encrypted' ? capability.rights.encryptedExport : capability.rights.plaintextRescueExport
  if (!allowed) {
    throw new PortableArchiveError('crypto-unavailable', {
      detail: `能力等级 ${capability.level} 不允许 ${mode} 导出（${capability.detail}）`,
    })
  }
}

/** 本层的统一错误类型（只带失败码与诊断细节，不带用户内容）。 */
export class PortableArchiveError extends Error {
  /** 失败码（与 `PortableFailureCode` 同族；这里放宽成字符串，好让「暂存区满/过期」这类过程态也能带码）。 */
  readonly code: string
  readonly detail: string

  constructor(code: string, options: { readonly detail: string }) {
    super(`${code}: ${options.detail}`)
    this.name = 'PortableArchiveError'
    this.code = code
    this.detail = options.detail
  }
}

// ───────────────────────── 临时敏感数据：暂存区与撤销记录 ─────────────────────────

/**
 * 暂存区/撤销记录只需要文件端口的这五个方法（不引平台、不引仓储）。
 *
 * 与 `@jingluo/contracts/files` 的 `FilePort` 结构一致 —— 装配层直接把手上的 `FilePort`
 * 传进来即可，本文件不 import 那个包（这一层只做决定与校验）。
 */
export type PortableStagingFilePort = {
  readBytes(path: string): Promise<Uint8Array>
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  exists(path: string): Promise<boolean>
  remove(path: string): Promise<void>
  list(prefix: string): Promise<string[]>
}

/**
 * 临时数据的一条登记（进内存索引；不落盘 —— 落盘的那份就是「谁 temporaries 在哪」的清单，
 * 别把清单本身留在磁盘上）。
 */
export type PortableStagingEntry = {
  readonly txId: string
  readonly dir: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly files: readonly string[]
}

/** 临时数据的生命周期（缺省 30 分钟；到期由 `sweep()` 清）。 */
export const PORTABLE_STAGING_TTL_MS = 30 * 60 * 1000
/** 同一 scope 下最多同时存在几个暂存事务（超了就先把过期的清掉，仍超则拒绝新事务）。 */
export const PORTABLE_STAGING_MAX_ENTRIES = 4
/** 撤销记录最多保留几条（按时间从旧到新丢；旧的丢了意味着那条事务已不可回滚 —— 所以只在提交/回滚后才轮转）。 */
export const PORTABLE_UNDO_RETENTION = 4

/** 合法的事务 id：只允许这些字符，长度有界（防路径穿越与超长名）。 */
const TX_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** 校验事务 id。非法就抛 —— 不「净化一下继续」，那会让两个事务落到同一个目录。 */
const assertTxId = (txId: string): string => {
  if (typeof txId !== 'string' || !TX_ID_PATTERN.test(txId)) {
    throw new PortableArchiveError('invalid-input', {
      detail: `事务 id 不合法（只允许 [A-Za-z0-9_-]{1,64}）：${String(txId)}`,
    })
  }
  return txId
}

/** 校验一个文件名（不含分隔符、不是 `.` / `..`）。 */
const assertFileName = (name: string): string => {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || /[\\/\u0000]/.test(name)) {
    throw new PortableArchiveError('invalid-input', { detail: `暂存文件名不合法：${String(name)}` })
  }
  return name
}

export type PortableStagingAreaOptions = {
  readonly files: PortableStagingFilePort
  /** 暂存区根（生产 = 应用私有目录下的 `staging/portable`）。 */
  readonly root: string
  /** 当前账号 scope（跨账号一律读不到：目录名由 scope 派生）。 */
  readonly scopeId: string
  readonly now?: () => number
  readonly ttlMs?: number
  readonly maxEntries?: number
}

export type PortableStagingArea = {
  /** 开一个事务目录（返回目录逻辑路径）。**不写任何内容**，只登记。 */
  open(txId: string): Promise<PortableStagingEntry>
  /** 写一个暂存文件（路径受限于本事务目录）。 */
  write(txId: string, name: string, bytes: Uint8Array): Promise<string>
  /** 读回一个暂存文件（校验用；不存在就抛）。 */
  read(txId: string, name: string): Promise<Uint8Array>
  /** 关掉一个事务并**立即删除**它的整个目录（提交与回滚都走这里）。 */
  close(txId: string): Promise<number>
  /** 清掉所有过期事务，返回删掉的目录数。 */
  sweep(): Promise<number>
  /** 当前登记的条目（诊断用；不含内容）。 */
  list(): Promise<readonly PortableStagingEntry[]>
}

/**
 * 造一个暂存区。
 *
 * 访问限制（四条，逐条对应一次真实泄漏）：
 *   ① **scope 隔离**：目录是 `<root>/<scopeKey>/<txId>`，另一个账号的 scopeKey 不同 ⇒ 读不到；
 *   ② **路径限制**：txId 与文件名都按白名单校验，不接受 `../`、绝对路径、分隔符；
 *   ③ **不落清单**：登记表只在内存里，磁盘上只有数据本身（没有「谁在什么时候存了什么」的索引）；
 *   ④ **单事务上限**：同一 scope 同时最多 `maxEntries` 个事务，超了先扫过期再拒绝。
 *
 * 生命周期：`ttlMs` 到期后 `sweep()` 删除；`close()` 在提交/回滚时立即删除 ——
 * 不依赖「下次启动再说」。
 */
export const createPortableStagingArea = (options: PortableStagingAreaOptions): PortableStagingArea => {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? PORTABLE_STAGING_TTL_MS
  const maxEntries = options.maxEntries ?? PORTABLE_STAGING_MAX_ENTRIES
  const baseDir = `${options.root}/${portableScopeKey(options.scopeId)}`
  const entries = new Map<string, { entry: PortableStagingEntry; files: string[] }>()

  const dirOf = (txId: string): string => `${baseDir}/${assertTxId(txId)}`

  const close = async (txId: string): Promise<number> => {
    const dir = dirOf(txId)
    const known = entries.get(txId)
    const registered = known === undefined ? [] : known.files.map((name) => `${dir}/${name}`)
    const listed = await options.files.list(dir).catch(() => [] as string[])
    const targets = [...new Set([...registered, ...listed])]
    let removed = 0
    for (const path of targets) {
      try {
        await options.files.remove(path)
        removed += 1
      } catch {
        // 删不掉的留给下一次 sweep：不因为清理失败就让事务结果变成「失败」。
      }
    }
    entries.delete(txId)
    return removed
  }

  const sweep = async (): Promise<number> => {
    const cut = now()
    let removed = 0
    for (const [txId, record] of [...entries.entries()]) {
      if (record.entry.expiresAt <= cut) {
        await close(txId)
        removed += 1
      }
    }
    return removed
  }

  return {
    open: async (txId) => {
      assertTxId(txId)
      if (entries.has(txId)) {
        throw new PortableArchiveError('invalid-input', { detail: `事务 ${txId} 已经在暂存区里` })
      }
      if (entries.size >= maxEntries) {
        const cleaned = await sweep()
        if (cleaned === 0 && entries.size >= maxEntries) {
          throw new PortableArchiveError('staging-full', {
            detail: `同一 scope 下已有 ${entries.size} 个暂存事务（上限 ${maxEntries}）：先收尾再开新的`,
          })
        }
      }
      const startedAt = now()
      const entry: PortableStagingEntry = {
        txId,
        dir: dirOf(txId),
        createdAt: startedAt,
        expiresAt: startedAt + ttlMs,
        files: [],
      }
      entries.set(txId, { entry, files: [] })
      return entry
    },
    write: async (txId, name, bytes) => {
      const record = entries.get(txId)
      if (record === undefined) {
        throw new PortableArchiveError('invalid-input', {
          detail: `事务 ${txId} 没有在暂存区登记：先 open() 再写（否则文件会落在没人清理的地方）`,
        })
      }
      if (record.entry.expiresAt <= now()) {
        await close(txId)
        throw new PortableArchiveError('staging-expired', {
          detail: `事务 ${txId} 已过期（超过 ${ttlMs}ms）：已清理，请重新开始`,
        })
      }
      if (!(bytes instanceof Uint8Array)) {
        throw new PortableArchiveError('invalid-input', { detail: '暂存内容必须是 Uint8Array' })
      }
      const path = `${record.entry.dir}/${assertFileName(name)}`
      await options.files.writeBytes(path, bytes)
      record.files.push(assertFileName(name))
      return path
    },
    read: async (txId, name) => {
      const record = entries.get(txId)
      if (record === undefined) {
        throw new PortableArchiveError('invalid-input', { detail: `事务 ${txId} 没有在暂存区登记` })
      }
      const path = `${record.entry.dir}/${assertFileName(name)}`
      if (!(await options.files.exists(path))) {
        throw new PortableArchiveError('corrupt-container', { detail: `暂存文件不存在：${path}` })
      }
      return options.files.readBytes(path)
    },
    close,
    sweep,
    list: async () => [...entries.values()].map((record) => record.entry),
  }
}

/** scope → 目录段（与 `dataProtectionDeps.ts` 的 `scopeKeyOf` 同口径：净化 + 短哈希后缀防撞）。 */
export const portableScopeKey = (scopeId: string): string => {
  let clean = ''
  for (const ch of scopeId) {
    clean += /[A-Za-z0-9._-]/.test(ch) ? ch : '_'
  }
  let hash = 0x811c9dc5
  for (let index = 0; index < scopeId.length; index += 1) {
    hash ^= scopeId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, '0')
  const head = clean.slice(0, 48)
  return head === '' ? `scope-${suffix}` : `${head}-${suffix}`
}

// ───────────────────────── 撤销记录（前像） ─────────────────────────

/** 撤销记录里的一条前像：某个对象在**写之前**长什么样（`null` = 之前不存在）。 */
export type PortableUndoEntry = {
  readonly id: string
  readonly kind: 'session' | 'attachment' | 'section'
  readonly previous: string | null
}

export type PortableUndoRecord = {
  readonly schema: 1
  readonly txId: string
  readonly scopeId: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly entries: readonly PortableUndoEntry[]
}

export type PortableUndoJournalOptions = {
  readonly files: PortableStagingFilePort
  readonly root: string
  readonly scopeId: string
  readonly now?: () => number
  readonly ttlMs?: number
  readonly retention?: number
}

export type PortableUndoJournal = {
  /** 落一条撤销记录（覆盖同 txId 的旧记录）。 */
  write(record: Omit<PortableUndoRecord, 'schema' | 'scopeId' | 'createdAt' | 'expiresAt'>): Promise<string>
  /** 读一条（不存在 / 读不懂 ⇒ `null`；调用方据此拒绝「假装已回滚」）。 */
  read(txId: string): Promise<PortableUndoRecord | null>
  /** 删一条（提交或回滚完成后立即调）。 */
  clear(txId: string): Promise<void>
  /** 清过期记录 + 把超出保留条数的旧记录删掉；返回删掉的文件数。 */
  sweep(): Promise<number>
  /** 当前存在的撤销记录 id（诊断用）。 */
  list(): Promise<readonly string[]>
}

const isUndoRecord = (value: unknown): value is PortableUndoRecord => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Partial<PortableUndoRecord>
  return (
    record.schema === 1 &&
    typeof record.txId === 'string' &&
    typeof record.scopeId === 'string' &&
    typeof record.createdAt === 'number' &&
    typeof record.expiresAt === 'number' &&
    Array.isArray(record.entries)
  )
}

/**
 * 造一个撤销记录日志。
 *
 * 访问限制与暂存区同一套（scope 目录 + 白名单 txId），另外多两条：
 *   · **只存前像，不存口令**：记录里没有 KEK、没有用户口令、没有明文密钥；
 *   · **到期即失效**：`read()` 对过期记录返回 `null`（过期记录不能再用来「回滚」，
 *     否则回滚的是几十个小时前的现场）。
 */
export const createPortableUndoJournal = (options: PortableUndoJournalOptions): PortableUndoJournal => {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? PORTABLE_STAGING_TTL_MS
  const retention = options.retention ?? PORTABLE_UNDO_RETENTION
  const dir = `${options.root}/${portableScopeKey(options.scopeId)}/undo`
  const pathOf = (txId: string): string => `${dir}/${assertTxId(txId)}.undo.json`

  const clear = async (txId: string): Promise<void> => {
    try {
      await options.files.remove(pathOf(txId))
    } catch {
      // 删不掉就留着：sweep 会再试，正确性不受影响。
    }
  }

  return {
    write: async (input) => {
      const startedAt = now()
      const record: PortableUndoRecord = {
        schema: 1,
        txId: assertTxId(input.txId),
        scopeId: options.scopeId,
        createdAt: startedAt,
        expiresAt: startedAt + ttlMs,
        entries: [...input.entries],
      }
      const path = pathOf(record.txId)
      await options.files.writeBytes(path, new TextEncoder().encode(JSON.stringify(record)))
      return path
    },
    read: async (txId) => {
      const path = pathOf(txId)
      let bytes: Uint8Array
      try {
        bytes = await options.files.readBytes(path)
      } catch {
        return null
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown
      } catch {
        return null
      }
      if (!isUndoRecord(parsed) || parsed.txId !== txId || parsed.scopeId !== options.scopeId) {
        return null
      }
      if (parsed.expiresAt <= now()) {
        // 过期的前像不能再用（回滚几十小时前的现场比不回滚更危险）。
        return null
      }
      return parsed
    },
    clear,
    sweep: async () => {
      let listed: string[]
      try {
        listed = await options.files.list(dir)
      } catch {
        return 0
      }
      const cut = now()
      const alive: { path: string; createdAt: number }[] = []
      let removed = 0
      for (const path of listed) {
        if (!path.endsWith('.undo.json')) {
          continue
        }
        let record: PortableUndoRecord | null = null
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(await options.files.readBytes(path)))
          record = isUndoRecord(parsed) ? parsed : null
        } catch {
          record = null
        }
        if (record === null || record.expiresAt <= cut) {
          try {
            await options.files.remove(path)
            removed += 1
          } catch {
            // 留给下一次
          }
          continue
        }
        alive.push({ path, createdAt: record.createdAt })
      }
      alive.sort((left, right) => right.createdAt - left.createdAt)
      for (const stale of alive.slice(retention)) {
        try {
          await options.files.remove(stale.path)
          removed += 1
        } catch {
          // 留给下一次
        }
      }
      return removed
    },
    list: async () => {
      try {
        return (await options.files.list(dir)).filter((path) => path.endsWith('.undo.json'))
      } catch {
        return []
      }
    },
  }
}
