import { formatDate } from '../../utils/format.js'
import { captureStateSnapshot, errorMeta, record, recordAction, recordEvent } from '../diagnostics/collector.js'
import { buildMeta, type Stage } from '../diagnostics/fields.js'
import { createStageTimer } from '../diagnostics/timing.js'
import * as db from './db.js'
import { fail } from './history/errors.js'
import { formatImportBytes, maxImportMegabytes, resolveMaxImportBytes } from './history/importLimit.js'
import { parseSessionPath } from './history/paths.js'
import { listArchivePaths } from './history/zipReader.js'
import type { CryptoPort } from './history/encryptedArchive.js'
import { createHistoryCommitGuard, type HistoryCommitGuard } from './protection/guard.js'
import { createMergeCommitGuard } from './protection/mergeGuard.js'
import { openIdbLiveSource, type LiveSourceHandle } from './protection/idbBackends.js'
import { resolveActiveScope, type ActiveScopePort } from './protection/activeScope.js'
import { listSnapshots } from './protection/restoreList.js'
import { previewRestore, type RestorePreview } from './protection/restorePreview.js'
import {
  openIdbRestoreTarget,
  openIdbSnapshotCatalog,
  openRetentionGuardBackends,
  restoreFromIdb,
  type TargetHandle,
} from './protection/restoreIdb.js'
import { RestoreError } from './protection/restoreTypes.js'
import type { SnapshotInfo } from './protection/restoreTypes.js'
import { readPersistedTombstones } from './protection/tombstoneStore.js'
import { openSnapshotCryptoOptions, type SnapshotCryptoProvisionOptions } from './protection/snapshotKeyManager.js'
import { DEFAULT_SNAPSHOT_LIMITS } from './protection/types.js'
import { webCryptoSha256 } from './protection/canonical.js'
import type { ImportMode } from './history/mergeSessions.js'
import * as chatStore from './store.js'
import type { SessionRepositoryWithFiles } from './storage/sessionRepository.js'
import type { Session } from './types.js'

export { BackupError } from './history/errors.js'

// 导入、导出与全部删除串行处理，避免读取归档时数据被清空或两个替换事务交错。
let backupQueue: Promise<unknown> = Promise.resolve()

const enqueueBackup = <T>(run: () => Promise<T>): Promise<T> => {
  const task = backupQueue.then(run)
  backupQueue = task.catch(() => {})
  return task
}

const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`

// ─────────────────────────────────────────────── 会话存储端口（P3-i 尾巴，W6-B 收口）

/**
 * 导出时读「未缓存的会话」走的是 store 的会话存储端口，不再直接 `db.loadSession`。
 *
 * 为什么：`store.ts` 已把全部会话读写收敛到 `configureSessionRepository` / `getSessionRepository`
 * （P3-i）。导出单独绕开端口的话，换 SQLite 适配器或测试替身接管后，导出仍然去 IndexedDB 读，
 * 于是「界面上看得见的会话」与「导出包里的会话」可能来自两套存储。
 *
 * 回退口径与 `store.ts` 的 `let repository = db` 一致：端口默认实现就是 `db.ts` 模块本身。
 * 旧用例里 `./store.js` 可能被换成一个只实现了 `useChatStore` / `importHistoryInto` 的替身
 * （没有这个访问器），那种情况下退回 `db`，行为与接线前完全一样 —— 这里用命名空间取值而不是
 * 具名 import，就是为了让「替身没这个导出」退化成 undefined，而不是 ESM 链接期报错。
 */
const sessionRepository = (): SessionRepositoryWithFiles => {
  const accessor = (chatStore as { getSessionRepository?: () => SessionRepositoryWithFiles })
    .getSessionRepository
  return typeof accessor === 'function' ? accessor() : db
}

// ───────────────────────────────────────────────────────────── 快照守卫装配（P3-i / B07）

/**
 * 快照库总量配额：超过就从最旧的可淘汰点开始删。
 * 取值与 `DEFAULT_SNAPSHOT_LIMITS.maxTotalBytes` 是同一个数，不在这里另写一个魔法数字。
 */
export const SNAPSHOT_QUOTA_BYTES = DEFAULT_SNAPSHOT_LIMITS.maxTotalBytes

export type SnapshotGuardOptions = {
  /** 配额（字节）；不传用 `SNAPSHOT_QUOTA_BYTES`。 */
  quotaBytes?: number
  /**
   * W7-1：快照密钥端口。不传 = **生产默认**（宿主存储 + WebCrypto + 密钥版本 `v1`，见
   * `snapshotKeyManager.openSnapshotCryptoOptions`）；单测用替身塞 `{ store, crypto, keyVersion }`。
   *
   * 注意：**没有**「传 null 关掉加密」这个口子。开机之后唯一的关闭方式是密钥环里没有密钥，
   * 而生产默认永远会先 `ensureKey()`，所以"静默明文"这条历史路径在生产上不再存在。
   */
  crypto?: SnapshotCryptoProvisionOptions
}

/** 三个生产快照守卫共用的后端开法：认受保护点、按配额淘汰（B07）。
 *
 * 接线前：`guard.ts` 的默认后端是 DP-2 的 `openIdbSnapshotStore`，提交时只按「最近 N 代」剪枝，
 * 完全不认受保护点 —— 用户在恢复页标好的保护点会被配额淘汰一起删掉（B07 的失效点）。
 * 接线后：换成 `restoreIdb.openRetentionGuardBackends`，提交走 `commitWithRetention` →
 * `planRetention`（最近 N 代 ∪ 最近一代非空 ∪ 受保护点；配额淘汰只从「可淘汰点」里挑）。
 * 打开失败一律向上抛，守卫照旧失败关闭（不跑破坏性操作）。
 *
 * W7-1：这里同时是"开机"的地方 —— 先 `openSnapshotCryptoOptions()` 拿（或首次生成）密钥，再交给
 * `openRetentionGuardBackends({ crypto })`。拿不到密钥就抛错 ⇒ 破坏性操作不执行（失败关闭）。
 */
const openRetentionBackends = (options: SnapshotGuardOptions) => async () =>
  openRetentionGuardBackends({
    quotaBytes: options.quotaBytes ?? SNAPSHOT_QUOTA_BYTES,
    crypto: await openSnapshotCryptoOptions(options.crypto),
  })

/**
 * 覆盖导入前的保护点（操作名 `'import-overwrite'`）。
 * P3-i 之前这里走 DP-2 的 `openDefault`，不认保护点也不算配额：配额淘汰会把用户标了保护的代一起删掉。
 */
export const createImportOverwriteSnapshotGuard = (
  options: SnapshotGuardOptions = {}
): HistoryCommitGuard =>
  createHistoryCommitGuard('import-overwrite', { open: openRetentionBackends(options) })

/** 清空历史前的保护点（操作名 `'clear-history'`）。 */
export const createClearHistorySnapshotGuard = (
  options: SnapshotGuardOptions = {}
): HistoryCommitGuard => createHistoryCommitGuard('clear-history', { open: openRetentionBackends(options) })

/**
 * 恢复前回滚点守卫（T4 链路 3）：操作名 `'pre-restore'` 随代记录落盘。
 * P3-i 之前这个操作名不在 `DestructiveOperation` 里，生产代码要接恢复入口只能写假类型。
 */
export const createPreRestoreSnapshotGuard = (
  options: SnapshotGuardOptions = {}
): HistoryCommitGuard => createHistoryCommitGuard('pre-restore', { open: openRetentionBackends(options) })

// ───────────────────────────────────────────────────── 加密导出 / 导入（P3-g + P3-h）

/** 加密包后缀：内容形态由文件头判定（`JLENCARC`），后缀只让人在文件管理器里一眼看出是密文。 */
const ENCRYPTED_SUFFIX = '.enc'
/** 加密包文件头长度：读这么多就能判定，不必先把整个包读进内存。 */
const ENCRYPTED_MAGIC_LENGTH = 8

/**
 * 口令与密码学端口的来源：**只能**由调用方传入（导出对话框 / 恢复流程），
 * 本文件不存口令、不猜口令、也不把它写进日志或 state。
 */
export type ArchiveCryptoOptions = {
  /** 口令；不传就是「不加密导出 / 不是加密包」的普通路径。 */
  passphrase?: string
  /** 密码学端口：Web 端 `createWebCryptoPort()`，测试用 Node 适配器。加密路径必填。 */
  crypto?: CryptoPort
}

const requireCrypto = (port: CryptoPort | undefined, what: string): CryptoPort => {
  if (!port) {
    throw new TypeError(`${what} requires an injected CryptoPort`)
  }
  return port
}

/**
 * 界面取密码学端口的**唯一**入口（W6-B）：返回真实的 `createWebCryptoPort()`。
 * 界面层不自己实现密码学，也不直接 import 那个适配器（只在真要加密 / 解封时才把它拉进来）。
 */
export const createArchiveCryptoPort = async (): Promise<CryptoPort> => {
  const { createWebCryptoPort } = await import('./history/encryptedArchiveWebCrypto.js')
  return createWebCryptoPort()
}

/**
 * 判定用户挑的文件是不是加密包（只看 `JLENCARC` 魔数，不看后缀）。
 * 导入入口用它决定「要不要先问口令」——与 `importHistory` 内部 `openArchiveInput` 同一口径。
 */
export const archiveNeedsPassphrase = async (file: File): Promise<boolean> => {
  // 拿不到 Blob 切片能力（个别调用方传的是轻量文件替身）时按「不是加密包」处理，与导入路径同口径。
  if (typeof (file as Blob).slice !== 'function') {
    return false
  }
  const head = new Uint8Array(await file.slice(0, ENCRYPTED_MAGIC_LENGTH).arrayBuffer())
  const { isEncryptedArchive } = await import('./history/encryptedArchive.js')
  return isEncryptedArchive(head)
}


/** 导出进度：已打包会话数 / 会话总数（#336 §1）。 */
export type ExportProgress = { exported: number; total: number }

/**
 * 导出范围（#390）：不传 `sessionIds` = 导出全部会话；传了就只导出勾选的这些。
 */
export type ExportHistoryOptions = ArchiveCryptoOptions & {
  /** 会话列表里勾选的会话 id。传空数组直接报错，不产出一个「看着像备份、其实空的」包。 */
  sessionIds?: readonly string[]
  /** 每条会话打包完成后回调；界面用它显示「已导出 N / 共 M」（#336 §1）。不传就是纯打包。 */
  onProgress?: (progress: ExportProgress) => void
}

/** 导出结果：加密与否由 `encrypted` 明示，界面不必再看后缀去猜。 */
export type ExportHistoryResult = {
  name: string
  blob: Blob
  sessions: number
  encrypted: boolean
}

/**
 * 体积超限的类型判定（#336 §3）。
 *
 * `zipWriter.js` 是**动态导入**的（fflate 只该进导出那一块，不进首屏 chunk），
 * 所以这里不能用 `instanceof`（那会把 fflate 拉回静态依赖图），只按 name 认 —— 类名由本仓库固定。
 */
const isExportTooLarge = (error: unknown): error is { expectedBytes: number; limitBytes: number } =>
  error instanceof Error && error.name === 'ExportTooLargeError'

/**
 * 导出为历史会话导出格式的 ZIP，可再次导入。
 * 选择性导出只缩小 `sessionIds`，包结构（manifest / 条目顺序 / 图片路径）与全量导出完全一致。
 */
export const exportHistory = (
  options: ExportHistoryOptions = {}
): Promise<ExportHistoryResult> =>
  enqueueBackup(async () => {
    // 列表和已加载内容保留导出开始时的快照；未打开的会话逐条读取，不填满详情缓存。
    const { sessions, sessionCache } = chatStore.useChatStore.getState()
    const sessionIds = options.sessionIds
    const selected = sessionIds === undefined ? undefined : new Set(sessionIds)
    // 空选择（一条都没勾）与「勾了的会话刚好都被删了」都要明确报错，不能静默导出空包。
    const exportable =
      selected === undefined ? sessions : sessions.filter((summary) => selected.has(summary.id))
    if (selected !== undefined && exportable.length === 0) {
      fail('historyExportEmptySelection')
    }
    async function* readSessions(): AsyncGenerator<Session> {
      // 端口只取一次：同一个导出包里的所有会话必须来自同一个存储实现，不中途换源。
      const repository = sessionRepository()
      for (const summary of exportable) {
        const session = Object.hasOwn(sessionCache, summary.id)
          ? sessionCache[summary.id]
          : await repository.loadSession(summary.id)
        if (!session) {
          throw new Error(`History session disappeared during export: ${summary.id}`)
        }
        // 详情读取期间可能重命名，归档标题与开始时的列表保持一致。
        yield { ...session, ...summary }
      }
    }
    const { exportArchive } = await import('./history/exportArchive.js')
    const now = new Date()
    let blob: Blob
    try {
      blob = await exportArchive(readSessions(), {
        ...(selected === undefined ? {} : { sessionIds }),
        // 总数用开始时的可导出列表快照：进度里的 M 与最终包里的会话数必须是同一个数。
        total: exportable.length,
        onProgress: options.onProgress,
      })
    } catch (error) {
      // 超限发生在「字节数算准、一个字节没写」那一刻，此时还没走到保存出口（#336 §3）。
      if (isExportTooLarge(error)) {
        fail('historyExportTooLarge', {
          size: maxImportMegabytes(error.limitBytes),
          actual: formatImportBytes(error.expectedBytes),
        })
      }
      throw error
    }
    const plainName = backupFileName(now)
    if (options.passphrase === undefined) {
      return { name: plainName, blob, sessions: exportable.length, encrypted: false }
    }
    // P3-g 加密导出（真实入口）：给了口令就把刚打好的 ZIP 字节封装成
    // 「口令 → KEK 包裹随机 CEK → AES-256-GCM 内容」的信封。加密发生在打包之后，
    // 信封里就是普通导出包逐字节相同的内容，所以解密回来能直接走同一条导入路径。
    const { encryptArchive } = await import('./history/encryptedArchive.js')
    const sealed = await encryptArchive(
      new Uint8Array(await blob.arrayBuffer()),
      options.passphrase,
      requireCrypto(options.crypto, 'encrypted export')
    )
    return {
      name: plainName + ENCRYPTED_SUFFIX,
      blob: new Blob([sealed as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }),
      sessions: exportable.length,
      encrypted: true,
    }
  })

/** 导入进度：已处理会话数 / 会话总数（拿不到总数时不传）。 */
export type ImportProgress = { sessions: number; totalSessions?: number; images?: number }

export type ImportHistoryOptions = ArchiveCryptoOptions & {
  /** 取消：条目边界中断，暂存被清空，正式数据不变。 */
  signal?: AbortSignal
  /** 有回调时才会多解析一次中央目录拿会话总数（n/总数 进度），本地文件导入不需要。 */
  onProgress?: (progress: ImportProgress) => void
  /** 大小上限（字节）；默认 DEFAULT_MAX_IMPORT_BYTES，与「从链接导入」同一个数字。UI 不传。 */
  maxBytes?: number
  /**
   * 导入方式（#390）：merge（默认，保留本地会话、按 id/更新时间取舍冲突）/ skip（本地已有同 id 就跳过）/
   * overwrite（整包覆盖，现有行为）。解析与暂存路径三种模式完全相同，只在提交那一步分叉。
   */
  mode?: ImportMode
}

/**
 * 把「用户选的文件」变成「真正要解析的 ZIP」：加密包先用口令解封装（P3-g），普通包原样返回。
 *
 * 判定只看文件头（`JLENCARC`），不看后缀 —— 用户可能自己改过名。
 * 加密包没给口令 / 口令错 / 包被改：一律在写暂存**之前**失败关闭，正式数据一个字节都不动。
 */
const openArchiveInput = async (
  file: File,
  options: ImportHistoryOptions
): Promise<{ archive: File; encrypted: boolean }> => {
  // 只读文件头判定，不先读整个包。拿不到 Blob 切片能力（个别调用方传的是轻量文件替身）时
  // 不当作加密包 —— 没有 slice 就不是 Blob，也就不可能是带 JLENCARC 头的信封。
  const probe = typeof (file as Blob).slice === 'function' ? file.slice(0, ENCRYPTED_MAGIC_LENGTH) : null
  const head = probe ? new Uint8Array(await probe.arrayBuffer()) : new Uint8Array(0)
  // 说明符必须是字面量且**写在同一行**：check:architecture 的 ARCH-DYNAMIC 是静态扫描，换行会判成动态导入。
  const { EncryptedArchiveError, decryptArchive, isEncryptedArchive } = await import('./history/encryptedArchive.js')
  if (!isEncryptedArchive(head)) {
    return { archive: file, encrypted: false }
  }
  const passphrase = options.passphrase
  if (typeof passphrase !== 'string' || passphrase === '') {
    // 加密包没给口令：不给「当成坏 ZIP」的模糊报错，明确说缺口令（decryptArchive 同口径 fail-closed）。
    throw new EncryptedArchiveError('invalid-input')
  }
  const port = requireCrypto(options.crypto, 'encrypted import')
  const plain = await decryptArchive(new Uint8Array(await file.arrayBuffer()), passphrase, port)
  return { archive: new File([plain as Uint8Array<ArrayBuffer>], file.name, { type: 'application/zip' }), encrypted: true }
}

/** 与「从链接导入」复用同一条提示文案：都是「这个包太大，先别导」，都要说清上限与实测体积（#195）。 */
const tooLarge = (limitBytes: number, measuredBytes: number): never =>
  fail('historyImportUrlTooLarge', {
    size: maxImportMegabytes(limitBytes),
    actual: formatImportBytes(measuredBytes),
  })

/** 会话总数：只读中央目录的条目名，不读条目内容；目录异常时返回 undefined（退化为只显示已处理数）。 */
const countSessions = async (file: File): Promise<number | undefined> => {
  const total = (await listArchivePaths(file)).filter((path) => parseSessionPath(path) !== null).length
  return total > 0 ? total : undefined
}

/**
 * 确认导入方式后调用：先查大小上限，再检查 ZIP 格式与版本，校验失败时保留正在生成的回答；
 * 通过后从 ZIP 流式写入暂存，成功才按模式落到正式数据（整包覆盖 / 增量合并）。返回导入结果摘要。
 */
export const importHistory = (
  file: File,
  options: ImportHistoryOptions = {}
): Promise<chatStore.HistoryImportSummary> =>
  enqueueBackup(async () => {
    const mode = options.mode ?? 'merge'
    const startedAt = Date.now()
    // 分阶段计时（#306）：每个 import_stage 都带自己那一段的 durationMs，卡在哪个阶段不用再靠时间戳相减
    const timer = createStageTimer()
    // 关键业务动作：只记字节数、阶段与耗时，归档内容不进日志
    let stage: Stage = 'import.check'
    recordAction('import_start', 'import-history', {
      bytes: file.size,
      totalBytes: file.size,
      source: 'file',
      mode,
      ...buildMeta({ flow: 'import', stage: 'import.check', attempt: 1, status: 'ok' }),
    })
    try {
      // 上限检查放在最前：超限的包不看格式、不写暂存，直接给一句人话（issue #34）
      const maxBytes = resolveMaxImportBytes(options.maxBytes)
      if (file.size > maxBytes) {
        stage = 'import.size'
        tooLarge(maxBytes, file.size)
      }
      const { checkArchiveFormat, importArchive } = await import('./history/importArchive.js')
      // 加密包在这里解封装：之后的格式检查 / 会话计数 / 暂存写入全部针对明文 ZIP，
      // 与未加密包走**完全同一条**路径（不复制第二套导入逻辑）。
      const { archive } = await openArchiveInput(file, options)
      recordEvent('import_stage', 'import: check archive format', {
        bytes: file.size,
        ...buildMeta({
          flow: 'import',
          stage: 'import.check',
          attempt: 1,
          status: 'ok',
          durationMs: timer.lap(),
          bytes: file.size,
        }),
      })
      await checkArchiveFormat(archive)
      stage = 'import.stage'
      const totalSessions = options.onProgress ? await countSessions(archive) : undefined
      recordEvent('import_stage', 'import: write staging stores', {
        ...buildMeta({
          flow: 'import',
          stage: 'import.stage',
          attempt: 1,
          status: 'ok',
          durationMs: timer.lap(),
          bytes: file.size,
        }),
      })
      const summary = await chatStore.importHistoryInto(
        () =>
          importArchive(archive, {
            signal: options.signal,
            totalSessions,
            onProgress: options.onProgress,
          }),
        mode,
        // 覆盖导入会清空本地会话与附件：提交前必须先过快照守卫（P3-i 起走 B07 受保护点 + 配额那套）；
        // merge/skip 只在会覆盖本地会话 / 附件时才快照（D4，预判见 protection/mergeGuard.ts）。
        mode === 'overwrite'
          ? createImportOverwriteSnapshotGuard()
          : createMergeCommitGuard(mode)
      )
      recordAction('import_done', 'import-history', {
        count: summary.count,
        mode: summary.mode,
        added: summary.added,
        overwritten: summary.overwritten,
        conflictSkipped: summary.skipped,
        ...buildMeta({
          flow: 'import',
          stage: 'import.commit',
          attempt: 1,
          status: 'ok',
          durationMs: Date.now() - startedAt,
          totalBytes: file.size,
          // 平均写入速率：同样 200MB，3MB/s 和 20MB/s 是两种问题
          speedBps: file.size > 0 && Date.now() > startedAt
            ? Math.round((file.size / Math.max(1, Date.now() - startedAt)) * 1000)
            : undefined,
        }),
      })
      void captureStateSnapshot('after-import')
      return summary
    } catch (error) {
      // 失败必录：error 级 + 阶段 + 耗时 + 错误原文（BackupError 的 message 就是中文原因）
      record('import_error', 'error', `import failed at ${stage}`, {
        ...buildMeta({
          flow: 'import',
          stage,
          attempt: 1,
          status: 'error',
          durationMs: Date.now() - startedAt,
          bytes: file.size,
        }),
        ...errorMeta(error),
      })
      throw error
    }
  })

/** 确认删除后调用：以空历史原子替换全部本地会话与附件，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  enqueueBackup(async () => {
    // 清空历史：与覆盖导入同一条提交路径（空暂存替换），提交前先过快照守卫（DP-2）。
    await chatStore.importHistoryInto(async () => {}, 'overwrite', createClearHistorySnapshotGuard())
  })

// ───────────────────────────────────────────── 快照恢复入口（W6-B / T2：真实可用的端口装配）

/**
 * 恢复入口的对外类型（界面只读这几项，不碰 protection/ 的内部结构）：
 *   · `SnapshotRow`  = 快照列表行（代数 / 时间 / 操作名 / 是否受保护 / 对象数 / 字节 / 校验结论）
 *   · `RestorePreviewRow` = 预览（将恢复多少会话与附件；与现场逐对象比对的差异）
 *   · `RestoreOutcome` = 恢复结果（成功带回滚点；失败带停在哪一步，由界面说明现场有没有变）
 */
export type SnapshotRow = SnapshotInfo

export type RestorePreviewRow = Pick<RestorePreview, 'snapshotId' | 'counts' | 'diff'>

export type RestoreOutcome =
  | { ok: true; rollbackPointIds: readonly string[]; restored: { sessions: number; files: number; missingFiles: number } }
  | { ok: false; phase: string; code: string; detail: string; rollbackPointIds: readonly string[] }

/** 界面注入的恢复端口（编排逻辑在 components/settings/restoreEntry.ts，测试用假替身即可覆盖）。 */
export type RestorePort = {
  list(): Promise<SnapshotRow[]>
  preview(snapshotId: string): Promise<RestorePreviewRow>
  setProtected(snapshotId: string, value: boolean): Promise<void>
  restore(snapshotId: string): Promise<RestoreOutcome>
}

export type RestoreRuntime = RestorePort & { close(): void }

/**
 * 失败原因原样带出：`phase` 是恢复流程停在哪一步（restoreSnapshot 的保证：除 post-commit 外
 * 正式数据原样未动），`rollbackPointIds` 是已落盘的 pre-restore 回滚点。不在这里改写语义。
 */
const describeRestoreError = (
  error: unknown
): { phase: string; code: string; detail: string; rollbackPointIds: readonly string[] } => {
  const read = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
  const shaped = error as { phase?: unknown; code?: unknown; message?: unknown; rollbackPointIds?: unknown }
  const ids = Array.isArray(shaped.rollbackPointIds) ? shaped.rollbackPointIds : []
  return {
    phase: read(shaped.phase) ?? 'unknown',
    code: read(shaped.code) ?? (error instanceof Error ? error.name : 'unknown'),
    detail: (error instanceof Error ? error.message : String(error)).slice(0, 400),
    rollbackPointIds: ids.filter((id): id is string => typeof id === 'string'),
  }
}

/**
 * 恢复用的判定上下文（W10-04）：**归属 + 墓碑**，两样都必须显式取到。
 *
 * 接线前这里根本没有这道门：`restoreSnapshot` 拿不到 `protection` 就退回目录自带的默认值
 * （`device-global` + 空墓碑集），等于"谁登录都算设备全局、本机从没永久删过东西" —— 被永久删除的
 * 会话只要还在旧快照里就会被装回来（B12 的失效形态）。
 *
 * 现在的取值口径：
 *   - 归属：先问 `activeScope` 的端口（账号层落地后由它回答）；取不到就退化成 `device-global`，
 *     **并且这次退化会被写进诊断**（`resolveActiveScope` 负责，不静默）；
 *   - 墓碑：从落盘后端读（`tombstoneStore`），逐条重校验。**读不出来 ≠ 没有墓碑** ——
 *     读失败一律折成 `tombstones-unavailable` 拒绝恢复，绝不折成空集放行。
 */
const restoreProtectionFor = async (
  scope?: ActiveScopePort | null
): Promise<{ activeScopeId: string; tombstones: readonly unknown[] }> => {
  const resolution = await resolveActiveScope(scope, 'restore')
  try {
    return { activeScopeId: resolution.scopeId, tombstones: await readPersistedTombstones() }
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    throw new RestoreError('preview', 'tombstones-unavailable', `deletion tombstone store unreadable (${detail})`.slice(0, 400))
  }
}

/**
 * 装配真实恢复端口：快照目录（只读）+ 现场只读视图（预览差异）+ 落盘的删除墓碑（W10-04）。
 *
 * 打开失败一律抛出（界面显示「读不到本机快照」并保持只读态），**不**降级成「没有快照」。
 * 调用方必须 `close()`；连接受同一生命周期约束，谁打开失败就关掉已打开的。
 *
 * W10-04 接线口径：
 *   - 恢复**改走 `restoreFromIdb`**（W9-03 的判定入口），并把 `activeScopeId` 与落盘墓碑传进去；
 *     不是"再写一套恢复"，判定仍由 `restoreSnapshot` 的第 0 阶段执行。
 *   - 这里打开 `target` 只为**开运行时就把"现场库不可恢复"暴露出来**（早失败，界面进只读态），
 *     真正写回由 `restoreFromIdb` 自己开一套句柄并在结束时关掉。
 */
export type RestoreRuntimeOptions = SnapshotGuardOptions & {
  /**
   * 活动账号 scope 端口。不传 = 用 `activeScope` 注册的那个；都没有 ⇒ 退化 `device-global` 并记诊断。
   * 单测用它注入假账号层，证明"有真账号时按真账号写 / 判"。
   */
  scope?: ActiveScopePort | null
}

export const openRestoreRuntime = async (options: RestoreRuntimeOptions = {}): Promise<RestoreRuntime> => {
  // W7-1：目录也要走同一套密钥端口，否则开机后写下的密封代次在这里会读不出来（缺密封副本 ⇒ manifest-unreadable）。
  const crypto = await openSnapshotCryptoOptions(options.crypto)
  const catalog = await openIdbSnapshotCatalog(crypto)
  let live: LiveSourceHandle
  try {
    live = await openIdbLiveSource()
  } catch (error) {
    catalog.close()
    throw error
  }
  let target: TargetHandle
  try {
    target = await openIdbRestoreTarget()
  } catch (error) {
    live.close()
    catalog.close()
    throw error
  }
  const hash = webCryptoSha256
  const close = (): void => {
    target.close()
    live.close()
    catalog.close()
  }
  return {
    list: () => listSnapshots({ catalog, hash }),
    preview: (snapshotId) => previewRestore(snapshotId, { catalog, hash, live }),
    setProtected: (snapshotId, value) => catalog.setProtected(snapshotId, value),
    restore: async (snapshotId) => {
      try {
        const protection = await restoreProtectionFor(options.scope)
        const result = await restoreFromIdb(snapshotId, { protection, crypto })
        return { ok: true, rollbackPointIds: result.rollbackPointIds, restored: result.restored }
      } catch (error) {
        return { ok: false, ...describeRestoreError(error) }
      }
    },
    close,
  }
}
