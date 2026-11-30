/**
 * 救援页 / 启动失败页（`app/_layout.tsx` 在启动没能进入主界面时渲染）。
 *
 * 界面文案按 `docs/product/FILE-STORAGE-UX-SPEC.md` §3 §6：只讲人话。
 *   · 默认可见：标题、「聊天记录没有被删除」、按失败原因分类的一句话、下一步、「请先不要卸载」、
 *     主按钮「重试」（附「重试不会删除你的任何记录」）；
 *   · 原因原文 / 缺口 / 端口清单 / 装配契约 / 阶段全部收进默认收起的「查看技术与诊断信息」（`RescueDiagnostics.tsx`）。
 * 页面里不手写中文文本：可见文案只从 `rescueCopy.ts` 取，机检 `ux-rescue-no-jargon` 才扫得住。
 *
 * 动作语义不变：「重试」= 再跑一次启动序列（用户主动）；「先查看聊天记录」= 进壳但不许写。本页不自动做任何事。
 */
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import type { BootState } from '../../bootstrap/index.js'
import type { ShellResult } from '../../shell/bootController'
import type { BootPhase } from '../../shell/bootstrap'
import { MOBILE_THEME } from '../../shell/providers.js'
import type { StartupRecoveryReport } from '../../shell/startupRecovery'
import { DiagnosticsFold, EMPTY_PORT_ROWS, buildRescueDiagnosticLines } from './RescueDiagnostics.js'
import type { RescuePortRows } from './RescueDiagnostics.js'
import { RESCUE_COPY, classifyRescueReason, describeRecoveryNotice, rescueReasonLine } from './rescueCopy.js'

/**
 * 启动恢复报告的横幅：默认只说一句人话；原始提示 / 原始错误 / 逐条消息 id 进折叠区。
 * `clear`（没东西可恢复）什么都不说。
 */
export const RecoveryNotice = ({ report }: { readonly report: StartupRecoveryReport | null }): ReactNode => {
  const notice = describeRecoveryNotice(report)
  if (notice === null) {
    return null
  }
  return (
    <View style={[styles.banner, notice.level === 'warning' ? styles.bannerWarn : styles.bannerInfo]}>
      <Text style={styles.line}>{notice.text}</Text>
      <DiagnosticsFold lines={notice.detail} />
    </View>
  )
}

export const RescueScreen = ({
  result,
  bootState,
  report,
  phases,
  ports = EMPTY_PORT_ROWS,
  onRetry,
  onEnterReadOnly,
}: {
  readonly result: ShellResult
  readonly bootState: BootState | null
  readonly report: StartupRecoveryReport | null
  readonly phases: readonly BootPhase[]
  /** 端口登记表的快照（装配契约，只进折叠区）。 */
  readonly ports?: RescuePortRows
  readonly onRetry: () => void
  readonly onEnterReadOnly: () => void
}): ReactNode => {
  const bootstrap = result.bootstrap
  const reasonLine = rescueReasonLine(classifyRescueReason(result.failure === null ? null : result.failure.code))
  const diagnosticLines = buildRescueDiagnosticLines({ result, bootState, phases, ports })
  const canViewOnly =
    bootstrap !== null || (bootState !== null && bootState.kind === 'recovering' && result.container !== null)
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{RESCUE_COPY.title}</Text>
      <Text style={styles.body}>{RESCUE_COPY.reassure}</Text>
      <Text style={styles.body}>{reasonLine}</Text>
      <RecoveryNotice report={report} />
      <Text style={styles.body}>{RESCUE_COPY.nextStep}</Text>
      <Text style={styles.hint}>{RESCUE_COPY.keepInstalled}</Text>
      <Pressable style={styles.button} accessibilityRole="button" onPress={onRetry}>
        <Text style={styles.buttonText}>{RESCUE_COPY.retry}</Text>
      </Pressable>
      <Text style={styles.hint}>{RESCUE_COPY.retryHint}</Text>
      {canViewOnly ? (
        <Pressable style={styles.button} accessibilityRole="button" onPress={onEnterReadOnly}>
          <Text style={styles.buttonText}>{RESCUE_COPY.viewOnly}</Text>
        </Pressable>
      ) : (
        <Text style={styles.hint}>{RESCUE_COPY.viewOnlyUnavailable}</Text>
      )}
      <DiagnosticsFold lines={diagnosticLines} />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  body: { fontSize: 14, lineHeight: 20 },
  line: { fontSize: 13, lineHeight: 18 },
  hint: { fontSize: 13, lineHeight: 18, color: MOBILE_THEME.color.textMuted },
  banner: { padding: 12, gap: 6, borderRadius: MOBILE_THEME.radius.sm },
  bannerWarn: { backgroundColor: '#fdf2f2', borderColor: MOBILE_THEME.color.danger, borderWidth: 1 },
  bannerInfo: { backgroundColor: MOBILE_THEME.color.surface },
  button: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: MOBILE_THEME.radius.md,
    backgroundColor: MOBILE_THEME.color.surface,
    borderColor: MOBILE_THEME.color.border,
    borderWidth: 1,
  },
  buttonText: { fontSize: 14, color: MOBILE_THEME.color.text },
})
