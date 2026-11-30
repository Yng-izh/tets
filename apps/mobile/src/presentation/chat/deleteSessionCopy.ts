/**
 * 删除会话确认的补充提示（规格 `docs/product/FILE-STORAGE-UX-SPEC.md` §4）。
 * 会话抽屉（`app/(screen)/sessions.tsx`）与主聊天页（`app/index.tsx`）两处确认弹窗共用同一句，
 * 追加在原有正文之后，不替换原文。
 */
export const DELETE_SESSION_BACKUP_NOTE = '删除后将永久移除，不会从备份中恢复。'

/** 拼出完整正文：原正文 + 一句备份提示。 */
export const withDeleteSessionBackupNote = (description: string): string =>
  `${description}${DELETE_SESSION_BACKUP_NOTE}`
