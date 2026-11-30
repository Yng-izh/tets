/**
 * 「查看技术与诊断信息」折叠区（规格 §3：原始原因一律只进这里与 console，不进默认可见文案）。
 *
 * 本文件是**折叠区内部**：原因原文 / 缺口 / 端口清单 / 装配契约 / 阶段 / 版本号都在这里拼出来，
 * 允许出现技术词。`ux-rescue-no-jargon` 机检因此**不扫本文件**，但钉死两件事：
 *   1. 折叠区默认收起（`useState(false)`），内容只在展开后才渲染；
 *   2. 页面文件（`RescueScreen.tsx` / `_layout.tsx`）里没有任何内部词直接进可见文案。
 *
 * 「复制诊断信息」走仓库现有的剪贴板端口（`createProductionClipboardAudioPort().writeText`，
 * 即 expo-clipboard）。写不进去就如实提示，不假装已复制。
 */
import type { ReactNode } from 'react'
import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import type { BootState } from '../../bootstrap/index.js'
import type { ShellResult } from '../../shell/bootController'
import type { BootPhase } from '../../shell/bootstrap'
import { createProductionClipboardAudioPort } from '../../shell/adapters/productionPorts.js'
import { MOBILE_THEME } from '../../shell/providers.js'
import { RESCUE_COPY } from './rescueCopy.js'

export type RescuePortRows = {
  readonly wired: readonly { readonly slot: string; readonly origin: string | null }[]
  readonly missing: readonly { readonly slot: string; readonly owner: string; readonly deliverable: string }[]
}

export const EMPTY_PORT_ROWS: RescuePortRows = { wired: [], missing: [] }

/** 救援页的诊断行（原样保留原文）。顺序：原因 → 缺口 → 恢复阶段 → 流程 → 判定 → 端口清单。 */
export const buildRescueDiagnosticLines = (input: {
  readonly result: ShellResult
  readonly bootState: BootState | null
  readonly phases: readonly BootPhase[]
  readonly ports: RescuePortRows
  readonly extra?: readonly string[]
}): readonly string[] => {
  const { result, bootState, phases, ports } = input
  const bootstrap = result.bootstrap
  const lines: string[] = []
  if (result.failure !== null) {
    lines.push(`原因：${result.failure.message}（${result.failure.code}）`)
  }
  if (bootState !== null && bootState.kind === 'blocked') {
    for (const gap of bootState.gaps) {
      lines.push(`缺口 [${gap.kind}] ${gap.name}：${gap.detail}`)
    }
  }
  if (bootState !== null && bootState.kind === 'recovering') {
    lines.push(`恢复阶段：${bootState.phase}`)
    if (bootState.recoveryOptions.length > 0) {
      lines.push(`恢复选项：${bootState.recoveryOptions.join(' / ')}`)
    }
  }
  if (phases.length > 0) {
    lines.push(`已走流程：${phases.join(' → ')}`)
  }
  if (bootstrap !== null) {
    lines.push(`阶段：${bootstrap.phase}`)
    lines.push(`判定：${bootstrap.decision.state}`)
    if (bootstrap.failure !== undefined) {
      lines.push(`迁移失败：${bootstrap.failure.message}（${bootstrap.failure.code}）`)
    }
    for (const reason of bootstrap.decision.reasons) {
      lines.push(`- ${reason}`)
    }
    lines.push(`可走的恢复路径：${bootstrap.recoveryOptions.join(' / ') || '（无）'}`)
    if (bootstrap.safeMode !== undefined) {
      for (const reason of bootstrap.safeMode.reasons) {
        lines.push(`安全模式证据：${reason}`)
      }
    }
  }
  if (ports.wired.length > 0 && ports.missing.length === 0) {
    lines.push('已接上的端口（装配契约）')
    for (const slot of ports.wired) lines.push(`· ${slot.slot}：${slot.origin ?? '（来源未声明）'}`)
  }
  if (ports.missing.length > 0) {
    lines.push('还没接上的端口（装配契约）')
    for (const slot of ports.missing) lines.push(`· ${slot.slot}：等 ${slot.owner} 的 ${slot.deliverable}`)
  }
  if (input.extra !== undefined) lines.push(...input.extra)
  return lines
}

/** 版本过新拦截页的诊断行。 */
export const buildVersionTooNewLines = (input: {
  readonly reason: string
  readonly foundVersion: number | null
  readonly supportedVersion: number
}): readonly string[] => [
  `原因：${input.reason}`,
  `检测到的数据版本（foundVersion）：${input.foundVersion === null ? '未知' : String(input.foundVersion)}`,
  `当前应用支持版本（supportedVersion）：${String(input.supportedVersion)}`,
]

type CopyState = 'idle' | 'copied' | 'failed'

/**
 * 折叠区。**默认收起**；展开后才渲染诊断行与「复制诊断信息」。
 * `lines` 为空时整块不渲染（没有可诊断的东西就不放一个空折叠）。
 */
export const DiagnosticsFold = ({ lines }: { readonly lines: readonly string[] }): ReactNode => {
  const [open, setOpen] = useState(false)
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const clipboard = useMemo(() => createProductionClipboardAudioPort(), [])
  if (lines.length === 0) {
    return null
  }
  const copy = (): void => {
    clipboard.writeText(lines.join('\n')).then(
      () => setCopyState('copied'),
      () => setCopyState('failed'),
    )
  }
  return (
    <View style={styles.fold}>
      <Pressable accessibilityRole="button" onPress={() => setOpen((value) => !value)}>
        <Text style={styles.toggle}>{open ? RESCUE_COPY.fold.toggleOpen : RESCUE_COPY.fold.toggleClosed}</Text>
      </Pressable>
      {open ? (
        <View style={styles.body}>
          {lines.map((line, index) => (
            <Text style={styles.line} selectable key={`${index}:${line}`}>
              {line}
            </Text>
          ))}
          <Pressable style={styles.copyButton} accessibilityRole="button" onPress={copy}>
            <Text style={styles.copyText}>{RESCUE_COPY.fold.copy}</Text>
          </Pressable>
          {copyState === 'copied' ? <Text style={styles.line}>{RESCUE_COPY.fold.copied}</Text> : null}
          {copyState === 'failed' ? <Text style={styles.line}>{RESCUE_COPY.fold.copyFailed}</Text> : null}
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  fold: { gap: 8 },
  toggle: { fontSize: 14, color: MOBILE_THEME.color.textMuted, textDecorationLine: 'underline' },
  body: { gap: 6 },
  line: { fontSize: 13, lineHeight: 18 },
  copyButton: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: MOBILE_THEME.radius.md,
    backgroundColor: MOBILE_THEME.color.surface,
    borderColor: MOBILE_THEME.color.border,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  copyText: { fontSize: 14, color: MOBILE_THEME.color.text },
})
