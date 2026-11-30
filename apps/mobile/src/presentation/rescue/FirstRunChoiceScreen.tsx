/**
 * 首启显式选择页（`app/_layout.tsx` 在「没有迁移完成标记、也没有『全新安装』标记」时渲染它）。
 *
 * 为什么要有这一页：旧库探测通道（WebView 读旧 Capacitor 壳的 IDB）已整套删除，
 * `preflightLegacyStore()` 在这台运行环境上必然报 `capability-blocked`。那是**已知事实**，
 * 不该把新用户和老用户一起永久挡在救急页（RescueScreen 的语义是「出事了，请按路径处理」，
 * 而「第一次启动」根本不是故障）。所以这里给出**唯一**的两个正当前提：
 *   ① 全新开始 —— 用户自己确认「这台设备上确实没有旧数据」，之后才写标记、才建库；
 *   ② 从旧版本导入 —— 不建任何库，把用户引到「数据保护 → 导入加密归档」。
 *
 * 三条界面纪律：
 *   1. **不替用户回答**：页面上没有任何「默认选项」，两个按钮都得用户自己点；
 *   2. **不吓人也不哄人**：说清「自动判定为什么不可用」「选①会发生什么」「卸载重装救不回数据」；
 *   3. **本页不写任何东西**：点①只会让根布局重跑一次启动（写标记 + 建库都在
 *      `firstRunChoice.runFirstRunGatedBoot` 里，有单测逐条钉住），点②连启动都不跑。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { FIRST_RUN_IMPORT_ENTRY } from '../../shell/firstRunChoice.js'
import type { FirstRunChoice, FirstRunOption } from '../../shell/firstRunChoice.js'
import { MOBILE_THEME } from '../../shell/providers.js'

type ChoiceScreenProps = {
  /** 预检给出的一句话结论（原样显示，不换成「加载失败，请重试」）。 */
  readonly reason: string
  readonly options: readonly FirstRunOption[]
  readonly onChoose: (choice: FirstRunChoice) => void
}

/** 两选一：① 全新开始（唯一会建库的动作）② 从旧版本导入（不建库）。 */
export const FirstRunChoiceScreen = ({ reason, options, onChoose }: ChoiceScreenProps): ReactNode => (
  <ScrollView contentContainerStyle={styles.container}>
    <Text style={styles.title}>第一次在这台设备上启动</Text>
    <Text style={styles.body}>
      这台设备上既没有「已迁移」的记录，也没有「全新安装」的确认，所以应用不会自己替你决定 —
      自动判定需要读旧库的能力，而这条通道已经不在（已知事实，不是故障）。
    </Text>
    <Text style={styles.hint}>预检结论：{reason}</Text>
    {options.map((option, index) => (
      <View style={styles.card} key={option.id}>
        <Text style={styles.subtitle}>
          {index + 1}. {option.label}
        </Text>
        <Text style={styles.line}>{option.detail}</Text>
        <Pressable style={styles.button} onPress={() => onChoose(option.id)}>
          <Text style={styles.buttonText}>
            {option.id === 'start-fresh' ? '确认设备上没有旧数据，创建新库' : '去导入旧版本的加密归档'}
          </Text>
        </Pressable>
      </View>
    ))}
    <Text style={styles.hint}>
      两条路都不会删掉任何东西：选①之前请务必确认旧数据确实不在这台机器上；卸载重装救不回旧数据。
    </Text>
  </ScrollView>
)

type ImportScreenProps = {
  readonly reason: string
  /** 导入完成后重新走一遍启动（不会清库、不会重跑已完成的迁移）。 */
  readonly onRetry: () => void
}

/** 用户选了②：**不建库**，给导入入口 + 「导入完成后重新检查」。 */
export const FirstRunImportScreen = ({ reason, onRetry }: ImportScreenProps): ReactNode => {
  const router = useRouter()
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>从旧版本导入</Text>
      <Text style={styles.body}>
        应用没有创建任何新库（这一步不做任何写入）。请先在「数据保护」里导入旧版本的加密归档，
        导入完成后再回到这里继续启动。
      </Text>
      <Text style={styles.hint}>本次结论：{reason}</Text>
      <Pressable style={styles.button} onPress={() => router.push(FIRST_RUN_IMPORT_ENTRY)}>
        <Text style={styles.buttonText}>打开数据保护（导入加密归档）</Text>
      </Pressable>
      <Pressable style={styles.button} onPress={onRetry}>
        <Text style={styles.buttonText}>导入完成后重新检查（不会清库）</Text>
      </Pressable>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  subtitle: { fontSize: 15, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 14, lineHeight: 20 },
  line: { fontSize: 13, lineHeight: 18 },
  hint: { fontSize: 13, lineHeight: 18, color: MOBILE_THEME.color.textMuted },
  card: {
    gap: 8,
    padding: 12,
    borderRadius: MOBILE_THEME.radius.sm,
    borderColor: MOBILE_THEME.color.border,
    borderWidth: 1,
    backgroundColor: MOBILE_THEME.color.surface,
  },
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
