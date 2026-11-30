/**
 * 救援页 / 启动失败页的**用户可见文案**（规格 docs/product/FILE-STORAGE-UX-SPEC.md §3 §6）。
 *
 * 纪律：
 *   · 默认可见的每一句话都从这里出，页面文件里不手写中文 JSX 文本，机检才查得住；
 *   · 原始原因 / 端口清单 / 装配契约 / 错误码一律不进这里，只进 `RescueDiagnostics.tsx` 的折叠区与 console；
 *   · 不出现「卸载重装」「重装」，只给正向提示：请先不要卸载应用，卸载会清除本机聊天记录；
 *   · 纯数据 + 纯函数，不 import react-native，裸 node 可加载（`tests/unit/ux-rescue-*.test.mjs`）。
 */
import type { StartupRecoveryReport } from '../../shell/startupRecovery'

export const RESCUE_COPY = {
  /** 标题（装配失败 / 恢复入口共用，用户不需要区分两种内部状态） */
  title: '应用暂时无法启动',
  reassure: '别担心，你的聊天记录没有被删除。',
  nextStep: '请重试；如果仍然失败，请展开下方「查看技术与诊断信息」，点「复制诊断信息」发给我们。',
  keepInstalled: '请先不要卸载应用，卸载会清除本机聊天记录。',
  retry: '重试',
  retryHint: '重试不会删除你的任何记录。',
  viewOnly: '先查看聊天记录（暂时不能修改）',
  viewOnlyUnavailable: '现在还看不了聊天记录，请先点「重试」。',
  /** 按失败原因分类的一句话 */
  reason: {
    legacyUnconfirmed:
      '暂时无法确认这台手机上有没有旧版聊天记录，所以应用先不继续启动，也没有新建任何空白记录。请点「重试」；如果仍然不行，请完全关闭应用后重新打开。',
    legacyUnreadable:
      '旧版聊天记录暂时读不出来，所以应用先不继续启动，也没有新建任何空白记录。请点「重试」；如果仍然不行，请完全关闭应用后重新打开。',
    generic: '应用启动时遇到了问题，我们没有改动你的任何记录。',
  },
  fold: {
    toggleClosed: '查看技术与诊断信息',
    toggleOpen: '收起技术与诊断信息',
    copy: '复制诊断信息',
    copied: '已复制，可以粘贴发给我们。',
    copyFailed: '没能复制，请截图发给我们。',
  },
  /** 启动恢复没能执行 / 有记录没能恢复：统一说这一句 */
  unfinished: '上次操作没有完全结束，应用会自动处理，请先不要卸载应用。',
  versionTooNew: {
    title: '需要升级应用',
    body: '你的聊天记录来自更新的版本，请先升级应用再打开。记录没有丢失。',
    hint: '为保护你的聊天记录，当前版本不会修改任何记录。',
    retry: '升级后重试',
  },
  readOnly: {
    banner: '当前只能查看聊天记录，修改、导入、删除暂时不可用。',
    openBackup: '打开「聊天记录与备份」（仅查看）',
    exit: '退出查看模式并重试',
  },
} as const

export type RescueReasonKind = 'legacy-unconfirmed' | 'legacy-unreadable' | 'generic'

const LEGACY_PREFIX = 'legacy-store-'
const LEGACY_UNREADABLE_CODES: readonly string[] = ['legacy-store-unreadable', 'legacy-store-version-unknown']

/**
 * 按 `BootDatabaseRefusedError.code` 分类（`legacy-store-capability-blocked` / `-unreadable` /
 * `-version-unknown` / `-probe-failed` …）。`legacy-store-` 开头但没见过的新码，按「无法确认」归类：
 * 对用户的动作一样（重试 / 重新打开），也不会把它说成通用故障。
 *
 * 注意：这两类文案**不许**再引导「先去导入旧版备份」——救援态数据库根本没打开（`startupSequence.ts` 的 blocked 分支
 * `container: null`），「聊天记录与备份」页拿不到容器，导入写不了库，那句话兑现不了。
 */
export const classifyRescueReason = (code: string | null): RescueReasonKind => {
  if (code === null || !code.startsWith(LEGACY_PREFIX)) return 'generic'
  return LEGACY_UNREADABLE_CODES.includes(code) ? 'legacy-unreadable' : 'legacy-unconfirmed'
}

export const rescueReasonLine = (kind: RescueReasonKind): string =>
  kind === 'legacy-unconfirmed'
    ? RESCUE_COPY.reason.legacyUnconfirmed
    : kind === 'legacy-unreadable'
      ? RESCUE_COPY.reason.legacyUnreadable
      : RESCUE_COPY.reason.generic

export type RecoveryNoticeView = {
  readonly level: 'info' | 'warning'
  /** 默认可见的一句话 */
  readonly text: string
  /** 只进折叠区：原始提示、原始错误、逐条消息 id */
  readonly detail: readonly string[]
}

/**
 * 启动恢复报告 → 给用户看的提示。`startupRecovery.ts` 里的原句（「启动恢复没能执行…未保存内容可能丢失」
 * 「形状不认识」）只留给诊断，默认可见的一律换成人话。
 */
export const describeRecoveryNotice = (report: StartupRecoveryReport | null): RecoveryNoticeView | null => {
  if (report === null || report.notice === null) return null
  const detail: string[] = [report.notice.text]
  if (report.failure !== null) detail.push(`${report.failure.message}（${report.failure.code}）`)
  if (report.status === 'recovered') {
    for (const entry of report.recovered) detail.push(`逐条：${entry.messageId}（${entry.savedChars} 字）`)
    const partial = report.dropped > 0 ? '另有部分内容暂时没能恢复。' : ''
    return {
      level: report.notice.level,
      text: `已恢复 ${report.recovered.length} 条中断的回复。${partial}`,
      detail,
    }
  }
  return { level: 'warning', text: RESCUE_COPY.unfinished, detail }
}
