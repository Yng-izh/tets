/**
 * 「自动备份 / 本机备份」相关文案，**只在折叠区「遇到问题？查看诊断信息」展开后出现**。
 *
 * 为什么单独一个文件：「聊天记录与备份」页的默认可见文案（`userMessages.ts` 的 `COPY`、`ProtectionScreen.tsx`）
 * 对小白用户一律不得出现「加密 / 密钥 / 恢复点 / 本机保护」之类的词（`ux-page-v2-no-jargon` 逐条扫）。
 * 自动备份由后台调度器静默运行，手动「立即备份」与「从本机备份恢复」只放在折叠区里，
 * 这些文案允许带技术词，所以拆到本文件；`ux-page-v2-no-jargon` 把本文件与 `DiagnosticsPanel.tsx`
 * 一起归为「折叠区内部」，并另有一条钉住：默认可见文件里**不得**再 import / 复述这里的句子。
 *
 * 纯数据、无依赖：`node --test` 可直接加载。
 */
export const BACKUP_COPY = Object.freeze({
  protectedTitle: '聊天记录已加密保护',
  protectedSubtitle: (when: string): string => `上次备份：${when}`,
  noBackupTitle: '尚未备份',
  noBackupSubtitle: '点击下方按钮，立即为聊天记录生成一份本机保护',
  backingUpTitle: '正在备份…',
  backingUpSubtitle: '请稍候，期间可以继续使用',
  errorTitle: '备份暂时不可用',
  backupButton: '立即备份',
  backupDone: '备份完成',
  /** 折叠区里恢复点列表的小标题 */
  restoreSectionTitle: '从本机备份恢复',
})

/** 「加密环境异常」那一句：只在自动备份 / 立即备份被拒时出现；不会降级成未加密的备份（规格 I）。 */
export const CRYPTO_UNAVAILABLE_MESSAGE = '加密环境异常，已为你暂停备份（不会生成未加密的备份）。请重启应用后重试'
