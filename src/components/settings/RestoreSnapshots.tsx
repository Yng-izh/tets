/**
 * 「本机快照」区块（W6-B / T2，W7-5 收口）：让恢复链路有用户摸得到的入口。
 *
 * 三件事，每件都能在界面上看见结果或「为什么不行」：
 *   1. 列出本机快照（代数 / 时间 / 操作名 / 是否受保护 / 对象数 / 字节 / 校验结论），可标记保护点；
 *   2. 选中一代 → 预览（只读）→ 展示「将丢失 / 将恢复」的边界；
 *   3. 用户二次确认后才执行恢复，并把结果（回滚点、会话/附件数）写回来。
 *
 * 失败关闭（10 §5.9 DS05/DS10）：读不到列表就不显示「暂无快照」；预览失败就不出现「可恢复」；
 * 执行失败按 `failure.dataState` 说清现场是「未改动 / 可能已提交 / 无法确认」，绝不替实现担保。
 *
 * 编排逻辑在 `./restoreEntry.ts`（无 React / 无 IndexedDB，可裸 Node 断言）；
 * 本文件只做渲染与端口装配（`openRestoreRuntime`）。
 *
 * 文案（W7-5）：一律走 `t()`，键在 `src/i18n/zh.ts` / `en.ts` 同步登记。失败文案的契约在编排层 ——
 * `RestoreFailure` 直接带 `textKey` + `params`（与 `BackupError` 同一口径），本文件只做
 * `t(textKey, params)` 与排版（阶段后缀、回滚点句子），不再自己拼「失败请重试」这类自由文本。
 *
 * 导入互斥（W7-5）：覆盖导入 / 删除历史都会整体改写本机会话，与「恢复」是同一份数据的两条破坏性链路，
 * 不能并发。锁的来源是**真实状态**：`useChatStore(s => s.importingHistory)`（store 里的覆盖导入执行期）
 * 与调用方传下来的 `historyBusy`（`SettingsDialog` 的 `historyImport.busy || historyDelete.busy || replacingHistory`，
 * 覆盖文件解析中 / 删除确认中这些还没翻 `importingHistory` 的本地态）。任一为真即锁全部入口。
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslate, type TranslationKey, type TranslationParams } from '../../i18n/index.js'
import { useChatStore } from '../../services/chat/store.js'
import { openRestoreRuntime, type RestoreRuntime, type SnapshotRow } from '../../services/chat/backup.js'
import { Button } from '../base/Button.js'
import styles from './Settings.module.css'
import {
  createRestoreEntry,
  type RestoreEntry,
  type RestoreEntryState,
  type RestoreFailure,
} from './restoreEntry.js'

/** 字节数（快照库里的对象总量）：三位有效数字够用，不在这一层做单位换算的讲究。 */
const formatBytes = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes}B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}KB`
  }
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

/** 本地时间（快照时间只用于「哪一代更新」，不做时区承诺）。 */
const formatTime = (t: ReturnType<typeof useTranslate>, ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) {
    return t('snapshotRestoreTimeUnknown')
  }
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 操作名 → 词表 key。未知操作名原样显示（不编一个更好听的）。
 * key 写成字面量，i18n 门禁（R4）能静态看到引用，`TranslationKey` 也会挡住写错的键名。
 */
const OPERATION_KEYS: Record<string, TranslationKey> = {
  'import-overwrite': 'snapshotRestoreOperationImportOverwrite',
  'import-merge': 'snapshotRestoreOperationImportMerge',
  'clear-history': 'snapshotRestoreOperationClearHistory',
  'pre-restore': 'snapshotRestoreOperationPreRestore',
}

type Translate = ReturnType<typeof useTranslate>

const operationText = (t: Translate, operation: string): string => {
  const key = OPERATION_KEYS[operation]
  return key === undefined ? operation : t(key)
}

/** 一代快照的一行摘要（进入选中态之前的只读信息）。 */
const rowSummary = (t: Translate, row: SnapshotRow): string =>
  t('snapshotRestoreRowSummary', {
    generation: row.generation,
    time: formatTime(t, row.createdAt),
    operation: operationText(t, row.operation),
    protection: row.protected ? t('snapshotRestoreProtected') : t('snapshotRestoreUnprotected'),
    sessions: row.sessions,
    files: row.files,
    objects: row.objects,
    bytes: formatBytes(row.bytes),
  })

/** 差异一句话：恢复后哪些会消失 / 被覆盖 / 不变。 */
const diffText = (t: Translate, preview: NonNullable<RestoreEntryState['preview']>): string | null => {
  const { diff } = preview
  if (diff === null) {
    return null
  }
  return (
    t('snapshotRestoreDiffSessions', diff.sessions) + t('snapshotRestoreDiffFiles', diff.files)
  )
}

/**
 * 失败文案的排版（`t(textKey, params)` 的两个补充参数，不改任何语义）：
 *   - `phase`：端口阶段名，非 null 时包成「（停在 x 阶段）」后缀 —— 为 null 就留空，
 *     不让用户看到「停在 阶段」这种半句话；
 *   - `rollback`：「已留下回滚点」整句，只有真的留了回滚点才出现。
 */
const failureParams = (t: Translate, failure: RestoreFailure): TranslationParams => ({
  ...failure.params,
  phase: failure.phase === null ? '' : t('snapshotRestoreFailurePhase', { phase: failure.phase }),
  rollback:
    failure.rollbackPointIds.length === 0
      ? ''
      : t('snapshotRestoreFailureRollbackKept', { rollbackPoints: failure.rollbackPointIds.join(', ') }),
})

/** 一行快照：只读摘要 + 选中 + 保护点开关。 */
const SnapshotRowView = ({
  row,
  selected,
  busy,
  onSelect,
  onToggleProtected,
}: {
  row: SnapshotRow
  selected: boolean
  busy: boolean
  onSelect: () => void
  onToggleProtected: () => void
}) => {
  const t = useTranslate()
  return (
    <li className={styles.traceRow} data-testid="snapshot-row" data-snapshot-id={row.snapshotId}>
      <span className={styles.traceText}>
        {rowSummary(t, row)}
        {row.valid
          ? null
          : t('snapshotRestoreRowInvalid', {
              reasons: row.invalidReasons.join('; ') || t('snapshotRestoreRowInvalidReasonUnknown'),
            })}
      </span>
      <span className={styles.cellActions}>
        <Button
          variant={selected ? 'primary' : 'outlined'}
          size="s"
          disabled={busy || !row.valid}
          data-testid="snapshot-select"
          onClick={onSelect}
        >
          {selected ? t('snapshotRestoreSelected') : t('snapshotRestoreSelect')}
        </Button>
        <Button
          variant="outlined"
          size="s"
          disabled={busy}
          data-testid="snapshot-protect"
          onClick={onToggleProtected}
        >
          {row.protected ? t('snapshotRestoreUnprotect') : t('snapshotRestoreProtect')}
        </Button>
      </span>
    </li>
  )
}

export const RestoreSnapshots = ({
  heading,
  hint,
  historyBusy = false,
  onRestored,
}: {
  heading?: string
  hint?: string
  /** 调用方的历史忙碌态（导入解析 / 删除确认 / 覆盖导入执行期）：与「恢复」互斥。 */
  historyBusy?: boolean
  onRestored?: () => void
}) => {
  const t = useTranslate()
  // 覆盖导入执行期在 store 里：即使调用方漏传 `historyBusy`，这条也是最硬的那把锁。
  const importingHistory = useChatStore((state) => state.importingHistory)
  const [entry, setEntry] = useState<RestoreEntry | null>(null)
  const [view, setView] = useState<RestoreEntryState | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const runtime = useRef<RestoreRuntime | null>(null)

  // 端口生命周期跟着组件走：卸载时关掉连接（否则设置弹窗反复开关会攒着 IndexedDB 连接）。
  useEffect(
    () => () => {
      runtime.current?.close()
      runtime.current = null
    },
    []
  )

  useEffect(() => {
    if (entry === null) {
      return
    }
    setView(entry.getState())
    return entry.subscribe(() => setView(entry.getState()))
  }, [entry])

  const open = async (): Promise<void> => {
    setOpenError(null)
    setOpening(true)
    try {
      const next = await openRestoreRuntime()
      // 换新端口前先关旧的：`openRestoreRuntime` 每次开 3 条 IndexedDB 连接（catalog / live / target，
      // 都在 `backup.ts` 内），漏一条就是 3 条常驻连接。
      runtime.current?.close()
      runtime.current = next
      setEntry(createRestoreEntry(next))
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      setOpening(false)
    }
  }

  const busy = view !== null && (view.stage === 'listing' || view.stage === 'previewing' || view.stage === 'restoring')
  // 导入互斥：任一方忙，恢复链路的每个入口都关掉（不是只关「恢复」那一个按钮）。
  const locked = historyBusy || importingHistory
  const blocked = busy || locked
  const preview = view?.preview ?? null
  const previewDiff = preview === null ? null : diffText(t, preview)
  const selected = view?.selectedId ?? null
  const confirming = view?.stage === 'confirming'
  const failure = view?.failure ?? null

  return (
    <div className={styles.cell} data-testid="restore-snapshots">
      <div className={styles.text}>
        <div className={styles.label}>{heading ?? t('snapshotRestoreTitle')}</div>
        <div className={styles.description}>{hint ?? t('snapshotRestoreHint')}</div>
        {locked ? (
          <div className={styles.description} data-testid="restore-locked">
            {t('snapshotRestoreLocked')}
          </div>
        ) : null}
        {openError === null ? null : (
          <div className={styles.errorBox}>
            <div className={styles.error}>
              {t('snapshotRestoreOpenFailed', { detail: openError })}
            </div>
          </div>
        )}
        {failure === null ? null : (
          <div className={styles.errorBox}>
            <div className={styles.error} data-testid="restore-failure">
              {t(failure.textKey, failureParams(t, failure))}
            </div>
          </div>
        )}
        {view?.result ? (
          <div className={styles.description} data-testid="restore-result">
            {t('snapshotRestoreResult', {
              sessions: view.result.restored.sessions,
              files: view.result.restored.files,
              missing:
                view.result.restored.missingFiles > 0
                  ? t('snapshotRestoreResultMissing', { missing: view.result.restored.missingFiles })
                  : '',
              rollbackPoints:
                view.result.rollbackPointIds.length > 0
                  ? view.result.rollbackPointIds.join(', ')
                  : t('snapshotRestoreRollbackNone'),
            })}
          </div>
        ) : null}
        {view?.lastProtect ? (
          <div className={styles.description} data-testid="restore-protect-notice">
            {view.lastProtect.protected
              ? t('snapshotRestoreProtectMarked', { snapshotId: view.lastProtect.snapshotId })
              : t('snapshotRestoreProtectCleared', { snapshotId: view.lastProtect.snapshotId })}
          </div>
        ) : null}
        {view === null || !view.loaded ? (
          <div className={styles.description}>
            {view === null ? t('snapshotRestoreIdle') : t('snapshotRestoreReading')}
          </div>
        ) : view.rows.length === 0 ? (
          // loaded=true 才敢说「没有」：读不到列表只显示错误，不冒充空。
          <div className={styles.description}>{t('snapshotRestoreEmpty')}</div>
        ) : (
          <ul className={styles.traceList} data-testid="snapshot-list">
            {view.rows.map((row) => (
              <SnapshotRowView
                key={row.snapshotId}
                row={row}
                selected={row.snapshotId === selected}
                busy={blocked}
                onSelect={() => entry?.select(row.snapshotId)}
                onToggleProtected={() => void entry?.toggleProtected(row.snapshotId)}
              />
            ))}
          </ul>
        )}
        {preview === null ? null : (
          <div className={styles.description} data-testid="restore-preview">
            {t('snapshotRestorePreviewSummary', {
              sessions: preview.counts.sessions,
              files: preview.counts.files,
              messages: preview.counts.messages,
            })}
            {preview.counts.missing > 0
              ? t('snapshotRestorePreviewMissing', { missing: preview.counts.missing })
              : ''}
            {previewDiff === null
              ? t('snapshotRestorePreviewNoDiff')
              : t('snapshotRestorePreviewCompared', { diff: previewDiff })}
          </div>
        )}
        {confirming ? (
          <div className={styles.errorBox}>
            <div className={styles.error} data-testid="restore-confirm-hint">
              {t('snapshotRestoreConfirmHint')}
            </div>
          </div>
        ) : null}
      </div>
      <div className={styles.cellActions}>
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={blocked || opening}
          data-testid="snapshot-refresh"
          onClick={() => {
            if (entry === null) {
              void open()
              return
            }
            void entry.refresh({ keepSelection: true })
          }}
        >
          {entry === null
            ? opening
              ? t('snapshotRestoreLoading')
              : t('snapshotRestoreLoad')
            : t('snapshotRestoreRefresh')}
        </Button>
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={blocked || entry === null || selected === null || confirming}
          data-testid="snapshot-preview"
          onClick={() => void entry?.preview()}
        >
          {t('snapshotRestorePreviewAction')}
        </Button>
        <Button
          variant={confirming ? 'danger' : 'outlined'}
          size="m"
          className={styles.cellButton}
          disabled={blocked || entry === null || (confirming ? false : preview === null || selected === null)}
          data-testid="snapshot-restore"
          onClick={() => {
            if (entry === null) {
              return
            }
            if (!confirming) {
              entry.requestRestore()
              return
            }
            void entry.confirm().then(() => {
              if (entry.getState().result !== null) {
                onRestored?.()
              }
            })
          }}
        >
          {confirming ? t('snapshotRestoreConfirmAction') : t('snapshotRestoreRestoreAction')}
        </Button>
        {confirming ? (
          <Button
            variant="outlined"
            size="m"
            className={styles.cellButton}
            disabled={blocked}
            data-testid="snapshot-restore-cancel"
            onClick={() => entry?.cancel()}
          >
            {t('cancel')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
