/**
 * Expo Router 根布局 —— 启动五态拦截（正常 / 发现旧数据 / 迁移中 / 迁移失败 / 只读安全模式）
 * 在壳上的**唯一挂载点**（W11-08：这一版的职责扩成「启动闭环」）。
 *
 * 这一层只做四件事，一件都不多做：
 *   1. 调 `startShell()`（src/shell/bootController.ts）—— 它负责「取端口 → composeRoot → runBootstrap」；
 *   2. 按结果选界面：`ready` 才渲染 `<Slot/>`，其余状态一律给救急页（可重试 / 可进只读安全模式）；
 *   3. 把 `unavailable` 的原因**原样**显示出来（缺哪个端口、等谁、为什么装配失败），不换成
 *      「加载失败，请重试」这种既不真也没用的话；
 *   4. 挂 `runStartupRecovery()`（src/shell/startupRecovery.ts）—— 把上次中断的流式回复恢复成中断态，
 *      并把「恢复了几条、每条多少字」交给界面。它**失败也不阻塞启动**，但必须把那句
 *      「未保存内容可能丢失」显示出来。
 *
 * 为什么端口加载器是 `createMobileEnvironmentLoader()`（featureWiring.ts）而不是直接传
 * composeRoot 的端口：W11-01..04 的四类端口（expo-sqlite 驱动 / WebView IDB 提取器 /
 * 原生网络·密钥·文件 / 四个原生模块适配器）与本包并行开发。featureWiring 把「谁提供什么」
 * 写成契约 + 零实现的注册点，于是**今天**（一个槽位都没到）这里会抛 `PortAssemblyError`、
 * 逐条点名缺哪个槽位；W11-01..04 合入后只需调 `registerPortSlot`，**本文件不用改**。
 * 缺省加载器继续抛错：绝不用假端口把启动走绿（WP 公约第 4 条）。
 *
 * 「迁移失败不许自动重试、不许清库」在这里同样是结构性的保证：本文件没有重试循环、
 * 没有清库调用，`startShell` 每次挂载 / 每次点「重试」只跑一次；重试是**用户点出来的动作**。
 */
import { Link, Slot } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { startShell } from '../src/shell/bootController'
import type { ShellResult } from '../src/shell/bootController'
import type { BootPhase } from '../src/shell/bootstrap'
import { createMobileEnvironmentLoader, describePortSlots } from '../src/shell/featureWiring'
import { MobileProviders, MOBILE_THEME, ShellRuntimeProvider } from '../src/shell/providers'
import type { ShellRuntime } from '../src/shell/providers'
import { runStartupRecovery } from '../src/shell/startupRecovery'
import type { StartupRecoveryReport } from '../src/shell/startupRecovery'

/**
 * 启动恢复报告的横幅。三种状态各说各的话：
 *   · `recovered` —— 恢复了几条、每条多少字（用户能对上「那条被截断的回复」）；
 *   · `failed` / `not-wired` —— **原样**显示「未保存内容可能丢失」，不做安慰性改写；
 *   · `clear` —— 什么都不说（没东西可恢复不是需要打扰用户的事）。
 */
const RecoveryNotice = ({ report }: { readonly report: StartupRecoveryReport | null }): ReactNode => {
  if (report === null || report.notice === null) {
    return null
  }
  const warning = report.notice.level === 'warning'
  return (
    <View style={[styles.banner, warning ? styles.bannerWarn : styles.bannerInfo]}>
      <Text style={styles.line}>{report.notice.text}</Text>
      {report.recovered.length > 0 ? (
        <Text style={styles.line}>
          逐条：{report.recovered.map((entry) => `${entry.messageId}（${entry.savedChars} 字）`).join('、')}
        </Text>
      ) : null}
    </View>
  )
}

/**
 * 救急页：把「事实」摆出来（阶段 / 原因码 / 可走的路径 / 缺哪个端口），不做任何自动动作。
 * 两个按钮的语义不同，别混：「重试」= 再跑一次 startShell（用户主动）；「只读安全模式」= 进壳但不许写。
 */
const RescueScreen = ({
  result,
  report,
  phases,
  onRetry,
  onEnterReadOnly,
}: {
  readonly result: ShellResult
  readonly report: StartupRecoveryReport | null
  readonly phases: readonly BootPhase[]
  readonly onRetry: () => void
  readonly onEnterReadOnly: () => void
}): ReactNode => {
  const bootstrap = result.bootstrap
  const lines: string[] = []
  if (result.failure !== null) {
    lines.push(`原因：${result.failure.message}（${result.failure.code}）`)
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
  // 「本机还没接上哪些端口」—— 未接线的槽位逐个点名（等谁、交付物），不让用户对着空白猜。
  const missing = describePortSlots().filter((slot) => slot.state === 'missing')
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>
        {result.state === 'unavailable' ? '本机装配失败，无法进入应用' : '数据恢复入口'}
      </Text>
      <Text style={styles.body}>
        {result.state === 'unavailable'
          ? '这台机器缺少运行所需的端口，应用不会以「看起来正常」的状态启动。'
          : '数据保持原样：本页不重试迁移、不清理、不写入。请按下面列出的路径处理。'}
      </Text>
      <RecoveryNotice report={report} />
      {lines.map((line) => (
        <Text style={styles.line} key={line}>
          {line}
        </Text>
      ))}
      {missing.length > 0 ? (
        <View>
          <Text style={styles.subtitle}>还没接上的端口（装配契约）</Text>
          {missing.map((slot) => (
            <Text style={styles.line} key={slot.slot}>
              · {slot.slot}：等 {slot.owner} 的 {slot.deliverable}
            </Text>
          ))}
        </View>
      ) : null}
      <Pressable style={styles.button} onPress={onRetry}>
        <Text style={styles.buttonText}>重试启动（不会清库、不会重跑已完成的迁移）</Text>
      </Pressable>
      {bootstrap !== null ? (
        <Pressable style={styles.button} onPress={onEnterReadOnly}>
          <Text style={styles.buttonText}>进入只读安全模式（禁止写入，只能查看与导出）</Text>
        </Pressable>
      ) : (
        <Text style={styles.hint}>
          没有可用的用例容器，只读安全模式也不可用：这种情况下连「读」都没有可信来源。
        </Text>
      )}
    </ScrollView>
  )
}

/** 判定中：只有这一态允许转圈，并且把已经走过的阶段显示出来（卡在哪一步要看得见）。 */
const LoadingScreen = ({ phases }: { readonly phases: readonly BootPhase[] }): ReactNode => (
  <View style={styles.centered}>
    <ActivityIndicator />
    <Text style={styles.body}>正在检查本地数据…</Text>
    {phases.length > 0 ? <Text style={styles.hint}>{phases.join(' → ')}</Text> : null}
  </View>
)

/** 只读安全模式的常驻横幅：进了壳也要一直提醒「现在不许写」。 */
const ReadOnlyBanner = ({
  report,
  onExit,
}: {
  readonly report: StartupRecoveryReport | null
  readonly onExit: () => void
}): ReactNode => (
  <View style={[styles.banner, styles.bannerWarn]}>
    <Text style={styles.line}>只读安全模式：壳不执行任何写入动作，恢复 / 导入 / 删除全部禁用。</Text>
    <RecoveryNotice report={report} />
    <Link href="/data-protection">打开数据保护（只读）</Link>
    <Pressable onPress={onExit}>
      <Text style={styles.link}>重新启动以退出只读模式</Text>
    </Pressable>
  </View>
)

const Shell = (): ReactNode => null
export default function RootLayout(): ReactNode {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<ShellResult | null>(null)
  const [report, setReport] = useState<StartupRecoveryReport | null>(null)
  const [phases, setPhases] = useState<readonly BootPhase[]>([])
  const [readOnlyMode, setReadOnlyMode] = useState(false)

  useEffect(() => {
    let alive = true
    setResult(null)
    setPhases([])
    // 启动恢复与启动判定**并行**跑：恢复读检查点，判定读迁移状态，互不等待。
    // 恢复失败不许挡住启动 —— `runStartupRecovery` 自己不抛，只把事实带出来。
    void runStartupRecovery().then((next) => {
      if (alive) {
        setReport(next)
      }
    })
    // 只跑一次（含用户点「重试」）：不轮询、不自增长循环、不重跑迁移。
    void startShell(createMobileEnvironmentLoader(), {
      onPhase: (phase) => {
        if (alive) {
          setPhases((prev) => [...prev, phase])
        }
      },
    }).then((next) => {
      if (alive) {
        setResult(next)
      }
    })
    return () => {
      // 卸载时只解除回调，不 dispose 容器：容器随进程存活，句柄由 App 退出时统一关闭。
      alive = false
    }
  }, [attempt])

  const retry = useCallback(() => {
    setReadOnlyMode(false)
    setAttempt((value) => value + 1)
  }, [])

  const runtime: ShellRuntime = {
    state: result === null ? 'loading' : result.state,
    container: result === null ? null : result.container,
    // 只读由壳判定：非 ready 一律只读；ready 时看用户是否主动进了只读模式。
    readOnly: readOnlyMode || (result !== null && result.state !== 'ready'),
    startupRecovery: report,
  }

  return (
    <MobileProviders>
      <ShellRuntimeProvider value={runtime}>
        <Shell />
        {result === null ? <LoadingScreen phases={phases} /> : null}
        {result !== null && readOnlyMode ? (
          <View style={styles.flex}>
            <ReadOnlyBanner report={report} onExit={retry} />
            <Slot />
          </View>
        ) : null}
        {result !== null && !readOnlyMode && result.state === 'ready' ? (
          <View style={styles.flex}>
            <RecoveryNotice report={report} />
            <Slot />
          </View>
        ) : null}
        {result !== null && !readOnlyMode && result.state !== 'ready' ? (
          <RescueScreen
            result={result}
            report={report}
            phases={phases}
            onRetry={retry}
            onEnterReadOnly={() => setReadOnlyMode(true)}
          />
        ) : null}
      </ShellRuntimeProvider>
    </MobileProviders>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { padding: 24, gap: 12 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  subtitle: { fontSize: 15, fontWeight: '600', marginTop: 8 },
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
  link: { fontSize: 14, color: MOBILE_THEME.color.danger },
})
