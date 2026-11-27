/**
 * 归档口令输入（W6-B）：导出时选填、导入加密包时必填。
 *
 * 只负责输入与提示：口令由调用方持有并**一次性**交给 `exportHistory` / `importHistory`，
 * 本组件不写 localStorage、不写日志、不进诊断字段（`backup.ts` 也不存口令）。
 */
import styles from './Settings.module.css'

export const ArchivePassphraseField = ({
  label,
  hint,
  value,
  disabled = false,
  testId,
  onChange,
}: {
  label: string
  hint: string
  value: string
  disabled?: boolean
  testId: string
  onChange: (next: string) => void
}) => (
  <div className={styles.text}>
    <div className={styles.label}>{label}</div>
    <div className={styles.apiKeyInput}>
      <input
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        aria-label={label}
        data-testid={testId}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </div>
    <div className={styles.description}>{hint}</div>
  </div>
)
