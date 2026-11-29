/**
 * 导入归档的**逐类诊断**（子项 B5）：非 ZIP / 空包 / 清单不是第一个 / 被截断 / 路径穿越 / 同名条目。
 *
 * 为什么必须逐类：这六种的处置完全不同 —— 「不是 ZIP」是选错文件，「空包」是导出中断，
 * 「清单不在最前」是顺序被改过，「被截断」是拷贝没完成，「路径穿越」和「同名条目」是**恶意或被重打包**。
 * 合并成一句「导入失败」会让用户把恶意包当成自己操作失误，再试一次。
 *
 * 两条硬约束：
 *   T1 **不落可疑路径**：只要出现一条越界条目，整包拒绝，并且返回的 `accepted` 一定为空 ——
 *      绝不存在「先写进去一部分再报错」这种中间态。`../evil.json` 永远不会变成任何本地路径。
 *   T2 **解码后判断**：路径按原样判断，不做百分号解码（与 `FilePort.normalizeLogicalPath` 同口径）：
 *      `%2e%2e/evil.json` 只是「一个名字里有百分号的文件」，而 `../evil.json` 是越界，必须拒。
 *
 * 纯函数：不解压、不 IO。ZIP 解包仍由既有内核（fflate）完成，本层只校验解出来的条目清单。
 */
export const MANIFEST_ENTRY_NAME = 'manifest.json'

export type ArchiveImportErrorCode =
  | 'not-zip'
  | 'empty'
  | 'manifest-not-first'
  | 'truncated'
  | 'path-traversal'
  | 'duplicate-entry'

/** 每类错误一句话 + 一条可操作建议（两个 key 都必须存在，用例逐条核对）。 */
export const ARCHIVE_IMPORT_TEXT: Readonly<Record<ArchiveImportErrorCode, { titleKey: string; hintKey: string }>> =
  Object.freeze({
    'not-zip': {
      titleKey: 'protection.import.error.notZip',
      hintKey: 'protection.import.error.notZip.hint',
    },
    empty: { titleKey: 'protection.import.error.empty', hintKey: 'protection.import.error.empty.hint' },
    'manifest-not-first': {
      titleKey: 'protection.import.error.manifestNotFirst',
      hintKey: 'protection.import.error.manifestNotFirst.hint',
    },
    truncated: { titleKey: 'protection.import.error.truncated', hintKey: 'protection.import.error.truncated.hint' },
    'path-traversal': {
      titleKey: 'protection.import.error.pathTraversal',
      hintKey: 'protection.import.error.pathTraversal.hint',
    },
    'duplicate-entry': {
      titleKey: 'protection.import.error.duplicateEntry',
      hintKey: 'protection.import.error.duplicateEntry.hint',
    },
  })

/** 六类错误码（顺序即检查顺序；用例按这个顺序造 6 份坏包）。 */
export const ARCHIVE_IMPORT_ERROR_CODES: readonly ArchiveImportErrorCode[] = Object.freeze([
  'not-zip',
  'empty',
  'manifest-not-first',
  'truncated',
  'path-traversal',
  'duplicate-entry',
])

export interface ArchiveEntryInput {
  readonly name: string
  /** 未压缩字节数（校验用；未知可省） */
  readonly bytes?: number | null
}

export interface ArchiveInspectionInput {
  /** 文件头是否是 ZIP（由解包层给出的第一手事实） */
  readonly looksLikeZip: boolean
  readonly entries: readonly ArchiveEntryInput[]
  /** 清单里声明的条目总数（用于判断「被截断」）；未知传 null */
  readonly declaredCount?: number | null
  /** 清单条目名；缺省 `manifest.json` */
  readonly manifestName?: string
}

export interface ArchiveRejectedEntry {
  readonly name: string
  readonly code: ArchiveImportErrorCode
}

export interface ArchiveInspection {
  readonly ok: boolean
  /** 唯一的**主**错误（第一个命中的类别） */
  readonly code: ArchiveImportErrorCode | null
  readonly titleKey: string | null
  readonly hintKey: string | null
  /** 允许落地的条目名；校验不通过时**必定**为空数组（T1） */
  readonly accepted: readonly string[]
  readonly rejected: readonly ArchiveRejectedEntry[]
  /** 全部命中的类别（便于界面一次说清；`code` 仍是主因） */
  readonly codes: readonly ArchiveImportErrorCode[]
}

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}
const DRIVE_LETTER = /^[a-zA-Z]:/

/**
 * 条目名是否越界/非法（T2：不解码，只看原样）。
 *
 * 拒绝：绝对路径（`/x`）、盘符（`C:x`）、反斜杠、控制字符、空段（`a//b`、结尾 `/`）、
 * `.` / `..` 段（`../evil.json`、`a/../../b`）。
 */
export const isUnsafeEntryName = (name: unknown): boolean => {
  if (typeof name !== 'string' || name === '') {
    return true
  }
  if (name.startsWith('/') || name.includes('\\') || DRIVE_LETTER.test(name) || hasControlChar(name)) {
    return true
  }
  for (const segment of name.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return true
    }
  }
  return false
}

const fail = (code: ArchiveImportErrorCode, rejected: readonly ArchiveRejectedEntry[] = []): ArchiveInspection => {
  const text = ARCHIVE_IMPORT_TEXT[code]
  return {
    ok: false,
    code,
    titleKey: text.titleKey,
    hintKey: text.hintKey,
    accepted: [],
    rejected,
    codes: [code],
  }
}

/**
 * 校验一个包能不能导入。检查顺序是**从包级到条目级**：
 *   1. `not-zip`（文件头不对，后面的都不必看）
 *   2. `empty`（零条目）
 *   3. `manifest-not-first`（清单不在第一个 / 根本没有清单）
 *   4. `truncated`（声明条目数与实际不符）
 *   5. `path-traversal`（任一条目越界 → 整包拒）
 *   6. `duplicate-entry`（同名条目 → 整包拒）
 * 全过才 `ok:true` 并给出 `accepted`（此时它等于全部条目名）。
 */
export const inspectArchiveImport = (input: ArchiveInspectionInput): ArchiveInspection => {
  if (input.looksLikeZip !== true) {
    return fail('not-zip')
  }
  const entries = input.entries ?? []
  if (entries.length === 0) {
    return fail('empty')
  }
  const manifestName = input.manifestName ?? MANIFEST_ENTRY_NAME
  const manifestIndex = entries.findIndex((entry) => entry.name === manifestName)
  if (manifestIndex !== 0) {
    return fail('manifest-not-first')
  }
  const declared = input.declaredCount
  if (typeof declared === 'number' && Number.isFinite(declared) && declared !== entries.length) {
    return fail('truncated')
  }

  const unsafe = entries.filter((entry) => isUnsafeEntryName(entry.name))
  if (unsafe.length > 0) {
    return fail(
      'path-traversal',
      unsafe.map((entry) => ({ name: entry.name, code: 'path-traversal' as const })),
    )
  }

  const seen = new Map<string, string>()
  const duplicates: ArchiveRejectedEntry[] = []
  for (const entry of entries) {
    // 大小写折叠：Windows / 部分 Android 文件系统上 `A.json` 与 `a.json` 会撞成同一个落点
    const key = entry.name.toLowerCase()
    const previous = seen.get(key)
    if (previous !== undefined && previous !== entry.name) {
      duplicates.push({ name: entry.name, code: 'duplicate-entry' })
      continue
    }
    if (previous !== undefined) {
      // 完全同名：也算重复（同一个包里出现两次，无法判断该信任哪一个）
      duplicates.push({ name: entry.name, code: 'duplicate-entry' })
      continue
    }
    seen.set(key, entry.name)
  }
  if (duplicates.length > 0) {
    return fail('duplicate-entry', duplicates)
  }

  return {
    ok: true,
    code: null,
    titleKey: null,
    hintKey: null,
    accepted: entries.map((entry) => entry.name),
    rejected: [],
    codes: [],
  }
}

/** 导出/导入走的是既有加密内核（PBKDF2 600k + AES-GCM）；这里只把事实写死，避免 UI 自述成别的东西。 */
export const ARCHIVE_CRYPTO_FACTS = Object.freeze({
  kdf: 'PBKDF2-HMAC-SHA256',
  iterations: 600_000,
  cipher: 'AES-GCM',
  /** 口令不落盘：导出/导入都需要用户当场输入 */
  passphrasePersisted: false,
})
