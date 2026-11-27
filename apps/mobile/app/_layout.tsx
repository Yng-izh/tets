/**
 * Expo Router 根布局 —— 启动五态拦截（正常 / 发现旧数据 / 迁移中 / 迁移失败 / 只读安全模式）
 * 在壳上的**唯一挂载点**。
 *
 * 这一层的职责只有三件：
 *   1. 调 `startShell()`（src/shell/bootController.ts）——它负责「取端口 → composeRoot → runBootstrap」；
 *   2. 按结果选界面：`ready` 才渲染 `<Slot/>`，其余状态一律给恢复入口；
 *   3. 把 `unavailable` 的原因**原样**显示出来（缺哪个端口、为什么装配失败），不换成
 *      「加载失败，请重试」这种既不真也没用的话。
 *
 * 为什么不在本文件里写 composeRoot 的端口：端口实现（expo-sqlite / SecureStore / FileSystem）
 * 属 P4，本包没有真实现。所以这里传的是 `unavailableEnvironment`（**抛错**的加载器），
 * 于是当前构建的移动端壳会如实落在 `unavailable`，而不是用假端口把启动走绿 —— 那正是公约第 4 条
 * 禁止的伪成功。P4 接线时只改一处：把 `unavailableEnvironment` 换成真实加载器。
 *
 * 「迁移失败不许自动重试、不许清库」在这里同样是结构性的保证：本文件没有重试循环、
 * 没有清库调用，`startShell` 每次挂载只跑一次。重试是用户在恢复入口点的动作
 * （`bootstrap.recoveryOptions` 里带 `retry-migration`）。
 */
import { Slot } from 'expo-router'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native'

import { startShell, unavailableEnvironment } from '../src/shell/bootController'
import type { ShellResult } from '../src/shell/bootController'
import { MobileProviders } from '../src/shell/providers'

/** 恢复入口：把「事实」摆出来（阶段 / 原因码 / 可走的路径），不做任何自动动作。 */
const RecoveryScreen = ({ result }: { readonly result: ShellResult }): ReactNode => {
  const bootstrap = result.bootstrap
  const lines: string[] = []
  if (result.failure !== null) {
    lines.push(`原因：${result.failure.message}（${result.failure.code}）`)
  }
  if (bootstrap !== null) {
    lines.push(`阶段：${bootstrap.phase}`)
    lines.push(`判定：${bootstrap.decision.state}`)
    lines.push(`已走流程：${bootstrap.phases.join(' → ')}`)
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
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>
        {result.state === 'unavailable' ? '本机装配失败，无法进入应用' : '数据恢复入口'}
      </Text>
      <Text style={styles.body}>
        {result.state === 'unavailable'
          ? '这台机器缺少运行所需的端口，应用不会以「看起来正常」的状态启动。'
          : '数据保持原样：本页不重试、不清理、不写入。请按下面列出的路径处理。'}
      </Text>
      {lines.map((line) => (
        <Text style={styles.line} key={line}>
          {line}
        </Text>
      ))}
    </ScrollView>
  )
}

/**
 * 判定中：只有这一态允许转圈。它对应 `bootstrap.phases` 里还没有终态的空窗期。
 */
const LoadingScreen = (): ReactNode => (
  <View style={styles.container}>
    <ActivityIndicator />
    <Text style={styles.body}>正在检查本地数据…</Text>
  </View>
)

export default function RootLayout(): ReactNode {
  const [result, setResult] = useState<ShellResult | null>(null)

  useEffect(() => {
    let alive = true
    // 只跑一次：不重试、不轮询。启动失败的各种事实已经由 startShell 落成 state/failure。
    void startShell(unavailableEnvironment).then((next) => {
      if (alive) {
        setResult(next)
      }
    })
    return () => {
      // 卸载时只解除回调，不 dispose 容器：容器随进程存活，句柄由 App 退出时统一关闭。
      alive = false
    }
  }, [])

  return (
    <MobileProviders>
      {result === null ? <LoadingScreen /> : null}
      {result !== null && result.state === 'ready' ? <Slot /> : null}
      {result !== null && result.state !== 'ready' ? <RecoveryScreen result={result} /> : null}
    </MobileProviders>
  )
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  body: { fontSize: 14, lineHeight: 20 },
  line: { fontSize: 13, lineHeight: 18 },
})
