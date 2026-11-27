/**
 * 「本机快照」区块（W6-B / T2）：让恢复链路有用户摸得到的入口。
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
 * 本文件只做渲染与端口装配（`openRestoreRuntime`）。文案直接写在组件里：这一批的写集不含
 * `src/i18n/zh.ts` / `en.ts`，加不进翻译键 —— 与 `src/main.tsx` 的只读恢复入口同一口径。
 */
import { useEffect, useRef, useState } from 'react'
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
const formatTime = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '时间未知'
  }
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 操作名 → 人话。未知操作名原样显示（不编一个更好听的）。 */
const operationText = (operation: string): string => {
  switch (operation) {
    case 'import-overwrite':
      return '覆盖导入前'
    case 'import-merge':
      return '增量导入前'
    case 'clear-history':
      return '清空历史前'
    case 'pre-restore':
      return '恢复前回滚点'
    default:
      return operation
  }
}

/** 一代快照的一行摘要（进入选中态之前的只读信息）。 */
const rowSummary = (row: SnapshotRow): string =>
  `第 ${row.generation} 代 · ${formatTime(row.createdAt)} · ${operationText(row.operation)} · ${
    row.protected ? '已保护' : '未保护'
  } · 会话 ${row.sessions} · 附件 ${row.files} · 对象 ${row.objects} · ${formatBytes(row.bytes)}`

/** 差异一句话：恢复后哪些会消失 / 被覆盖 / 不变。 */
const diffText = (preview: NonNullable<RestoreEntryState['preview']>): string | null => {
  const { diff } = preview
  if (diff === null) {
    return null
  }
  return (
    `会话：快照多出 ${diff.sessions.added} 个、内容不同 ${diff.sessions.changed} 个、` +
    `现场独有 ${diff.sessions.removed} 个（恢复后会消失）、相同 ${diff.sessions.same} 个；` +
    `附件：快照多出 ${diff.files.added} 个、内容不同 ${diff.files.changed} 个、` +
    `现场独有 ${diff.files.removed} 个（恢复后会消失）、相同 ${diff.files.same} 个。`
  )
}

/** 失败文案：把「停在哪一步」与「现场有没有变」一起说清，不留模糊的「失败请重试」。 */
const failureText = (failure: RestoreFailure): string => {
  if (failure.step === 'list') {
    return `读取本机快照失败：${failure.detail}。这一步只读列表，没有改动任何数据。`
  }
  if (failure.step === 'protect') {
    return `标记保护点失败：${failure.detail}。快照内容没有被改动。`
  }
  if (failure.step === 'preview') {
    const reason = failure.code === 'snapshot-invalid' ? `这一代没有通过校验（${failure.detail}）` : failure.detail
    return `无法预览这一代，因此不能确认它可以恢复：${reason}。预览是只读的，本机数据没有被改动。`
  }
  const phase = failure.phase === null ? '' : `（停在 ${failure.phase} 阶段）`
  if (failure.dataState === 'unchanged') {
    const rollback =
      failure.rollbackPointIds.length > 0 ? `已为恢复前的现场留下回滚点：${failure.rollbackPointIds.join('、')}。` : ''
    return `恢复失败${phase}：${failure.detail}。本机数据没有被改动。${rollback}`
  }
  if (failure.dataState === 'changed') {
    return `恢复已提交，但提交后的核对没有通过${phase}：${failure.detail}。请对照快照列表人工核对当前数据；已落盘的回滚点：${
      failure.rollbackPointIds.length > 0 ? failure.rollbackPointIds.join('、') : '无'
    }（不会自动删除）。`
  }
  return `恢复过程报错${phase}：${failure.detail}。无法确认本机数据是否已被改动，请对照快照列表人工核对。`
}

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
}) => (
  <li className={styles.traceRow} data-testid="snapshot-row" data-snapshot-id={row.snapshotId}>
    <span className={styles.traceText}>
      {rowSummary(row)}
      {row.valid ? null : `（校验未通过：${row.invalidReasons.join('; ') || '未知原因'}，不能用于恢复）`}
    </span>
    <span className={styles.cellActions}>
      <Button
        variant={selected ? 'primary' : 'outlined'}
        size="s"
        disabled={busy || !row.valid}
        data-testid="snapshot-select"
        onClick={onSelect}
      >
        {selected ? '已选中' : '选中这一代'}
      </Button>
      <Button
        variant="outlined"
        size="s"
        disabled={busy}
        data-testid="snapshot-protect"
        onClick={onToggleProtected}
      >
        {row.protected ? '取消保护' : '标记为保护点'}
      </Button>
    </span>
  </li>
)

export const RestoreSnapshots = ({
  heading = '本机快照',
  hint = '每次覆盖导入、清空历史、恢复之前都会在本机留一代快照。恢复会把会话与附件整体换回某一代，执行前会先给当前现场再留一个回滚点。',
  onRestored,
}: {
  heading?: string
  hint?: string
  onRestored?: () => void
}) => {
  const [entry, setEntry] = useState<RestoreEntry | null>(null)
  const [view, setView] = useState<RestoreEntryState | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const runtime = useRef<RestoreRuntime | null>(null)

  // 端口生命周期跟着组件走：卸载时关掉三个连接（否则设置弹窗反复开关会攒着 IndexedDB 连接）。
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
      runtime.current = next
      setEntry(createRestoreEntry(next))
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      setOpening(false)
    }
  }

  const busy = view !== null && (view.stage === 'listing' || view.stage === 'previewing' || view.stage === 'restoring')
  const preview = view?.preview ?? null
  const selected = view?.selectedId ?? null
  const confirming = view?.stage === 'confirming'

  return (
    <div className={styles.cell} data-testid="restore-snapshots">
      <div className={styles.text}>
        <div className={styles.label}>{heading}</div>
        <div className={styles.description}>{hint}</div>
        {openError === null ? null : (
          <div className={styles.errorBox}>
            <div className={styles.error}>读取本机快照库失败：{openError}。没有改动任何数据。</div>
          </div>
        )}
        {view?.failure ? (
          <div className={styles.errorBox}>
            <div className={styles.error} data-testid="restore-failure">
              {failureText(view.failure)}
            </div>
          </div>
        ) : null}
        {view?.result ? (
          <div className={styles.description} data-testid="restore-result">
            {`已恢复：会话 ${view.result.restored.sessions} 个、附件 ${view.result.restored.files} 个${
              view.result.restored.missingFiles > 0
                ? `（其中 ${view.result.restored.missingFiles} 个附件在快照里就是缺失状态，恢复后仍是缺图）`
                : ''
            }。已为恢复前的现场留下回滚点：${
              view.result.rollbackPointIds.length > 0 ? view.result.rollbackPointIds.join('、') : '无'
            }（不会自动删除）。请重新打开会话列表查看当前数据。`}
          </div>
        ) : null}
        {view?.lastProtect ? (
          <div className={styles.description} data-testid="restore-protect-notice">
            {`已${view.lastProtect.protected ? '标记为' : '取消'}保护点：${view.lastProtect.snapshotId}。`}
          </div>
        ) : null}
        {view === null || !view.loaded ? (
          <div className={styles.description}>
            {view === null ? '还没有读取本机快照。' : '正在读取本机快照…'}
          </div>
        ) : view.rows.length === 0 ? (
          // loaded=true 才敢说「没有」：读不到列表只显示错误，不冒充空。
          <div className={styles.description}>本机还没有快照。</div>
        ) : (
          <ul className={styles.traceList} data-testid="snapshot-list">
            {view.rows.map((row) => (
              <SnapshotRowView
                key={row.snapshotId}
                row={row}
                selected={row.snapshotId === selected}
                busy={busy}
                onSelect={() => entry?.select(row.snapshotId)}
                onToggleProtected={() => void entry?.toggleProtected(row.snapshotId)}
              />
            ))}
          </ul>
        )}
        {preview === null ? null : (
          <div className={styles.description} data-testid="restore-preview">
            {`这一代可以恢复：会话 ${preview.counts.sessions} 个、附件 ${preview.counts.files} 个、消息 ${preview.counts.messages} 条。`}
            {preview.counts.missing > 0
              ? `其中 ${preview.counts.missing} 个附件在快照里就是缺失状态，恢复后仍然缺图（不会被伪造成字节）。`
              : ''}
            {diffText(preview) === null ? '（未与当前现场比对。）' : ` 与当前现场相比 —— ${diffText(preview)}`}
          </div>
        )}
        {confirming ? (
          <div className={styles.errorBox}>
            <div className={styles.error} data-testid="restore-confirm-hint">
              {'即将用这一代快照整体替换本机现有的会话与附件：现场独有的记录会消失。这一步需要人工确认后执行，执行期间请不要关闭应用。'}
            </div>
          </div>
        ) : null}
      </div>
      <div className={styles.cellActions}>
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={busy || opening}
          data-testid="snapshot-refresh"
          onClick={() => {
            if (entry === null) {
              void open()
              return
            }
            void entry.refresh({ keepSelection: true })
          }}
        >
          {entry === null ? (opening ? '正在打开…' : '读取本机快照') : '刷新快照列表'}
        </Button>
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={busy || entry === null || selected === null || confirming}
          data-testid="snapshot-preview"
          onClick={() => void entry?.preview()}
        >
          预览选中的一代
        </Button>
        <Button
          variant={confirming ? 'danger' : 'outlined'}
          size="m"
          className={styles.cellButton}
          disabled={
            busy || entry === null || (confirming ? false : preview === null || selected === null)
          }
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
          {confirming ? '确认恢复（需人工确认后执行）' : '恢复这一代（需二次确认）'}
        </Button>
        {confirming ? (
          <Button
            variant="outlined"
            size="m"
            className={styles.cellButton}
            disabled={busy}
            data-testid="snapshot-restore-cancel"
            onClick={() => entry?.cancel()}
          >
            取消
          </Button>
        ) : null}
      </div>
    </div>
  )
}
