/**
 * 首启显式选择页（`app/_layout.tsx` 在「没有迁移完成标记、也没有『全新安装』标记」时渲染它）。
 *
 * 界面文案按 `docs/product/FILE-STORAGE-UX-SPEC.md` §1，只讲人话，不出现任何技术字样：
 *   · 主按钮「直接开始使用」—— 先弹二次确认，用户点「确认开始」才通知根布局继续（唯一会建库的动作）；
 *   · 次按钮「导入旧版聊天记录」—— 不建库，把用户引到「聊天记录与备份」。
 *
 * 三条界面纪律（底层不变）：
 *   1. **不替用户回答**：不确认就不建库、不自动判全新；
 *   2. **不吓人也不哄人**：只保留一句必要的风险提示（旧记录无法自动找回）；
 *   3. **本页不写任何东西**：写标记 + 建库都在 `firstRunChoice.runFirstRunGatedBoot` 里，有单测钉住。
 *
 * 不再显示探测结论：`reason` 仍由根布局传入（诊断用），但只留在日志里，不进可见文案。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text } from 'react-native'

import {
  FIRST_RUN_CONFIRM_COPY,
  FIRST_RUN_COPY,
  FIRST_RUN_IMPORT_COPY,
  FIRST_RUN_IMPORT_ENTRY,
  FIRST_RUN_OPTIONS,
} from '../../shell/firstRunChoice.js'
import type { FirstRunChoice, FirstRunOption } from '../../shell/firstRunChoice.js'
import { MOBILE_THEME } from '../../shell/providers.js'

type ChoiceScreenProps = {
  /** 诊断原因（根布局传入；不显示给用户）。 */
  readonly reason?: string
  readonly options?: readonly FirstRunOption[]
  readonly onChoose: (choice: FirstRunChoice) => void
}

const labelOf = (options: readonly FirstRunOption[], id: FirstRunChoice): string =>
  options.find((option) => option.id === id)?.label ?? ''

/** 两选一：主按钮「直接开始使用」（二次确认后才建库）、次按钮「导入旧版聊天记录」（不建库）。 */
export const FirstRunChoiceScreen = ({ options = FIRST_RUN_OPTIONS, onChoose }: ChoiceScreenProps): ReactNode => {
  const confirmStartFresh = (): void => {
    Alert.alert(FIRST_RUN_CONFIRM_COPY.title, FIRST_RUN_CONFIRM_COPY.message, [
      { text: FIRST_RUN_CONFIRM_COPY.cancelLabel, style: 'cancel' },
      { text: FIRST_RUN_CONFIRM_COPY.confirmLabel, onPress: () => onChoose('start-fresh') },
    ])
  }
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{FIRST_RUN_COPY.title}</Text>
      <Text style={styles.body}>{FIRST_RUN_COPY.intro}</Text>
      <Pressable style={styles.primaryButton} onPress={confirmStartFresh} accessibilityRole="button">
        <Text style={styles.primaryButtonText}>{labelOf(options, 'start-fresh')}</Text>
      </Pressable>
      <Pressable
        style={styles.button}
        onPress={() => onChoose('import-from-old-version')}
        accessibilityRole="button"
      >
        <Text style={styles.buttonText}>{labelOf(options, 'import-from-old-version')}</Text>
      </Pressable>
    </ScrollView>
  )
}

type ImportScreenProps = {
  /** 诊断原因（不显示给用户）。 */
  readonly reason?: string
  /** 导入完成后重新走一遍启动（不会清库、不会重跑已完成的迁移）。 */
  readonly onRetry: () => void
}

/** 用户选了「导入旧版聊天记录」：**不建库**，给导入入口 + 「我已导入，继续」。 */
export const FirstRunImportScreen = ({ onRetry }: ImportScreenProps): ReactNode => {
  const router = useRouter()
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{FIRST_RUN_IMPORT_COPY.title}</Text>
      <Text style={styles.body}>{FIRST_RUN_IMPORT_COPY.body}</Text>
      <Pressable style={styles.primaryButton} onPress={() => router.push(FIRST_RUN_IMPORT_ENTRY)}>
        <Text style={styles.primaryButtonText}>{FIRST_RUN_IMPORT_COPY.openLabel}</Text>
      </Pressable>
      <Pressable style={styles.button} onPress={onRetry}>
        <Text style={styles.buttonText}>{FIRST_RUN_IMPORT_COPY.retryLabel}</Text>
      </Pressable>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 24, gap: 16 },
  title: { fontSize: 22, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 22 },
  primaryButton: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: MOBILE_THEME.radius.md,
    backgroundColor: MOBILE_THEME.color.text,
    alignItems: 'center',
  },
  primaryButtonText: { fontSize: 15, fontWeight: '600', color: MOBILE_THEME.color.surface },
  button: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: MOBILE_THEME.radius.md,
    backgroundColor: MOBILE_THEME.color.surface,
    borderColor: MOBILE_THEME.color.border,
    borderWidth: 1,
    alignItems: 'center',
  },
  buttonText: { fontSize: 15, color: MOBILE_THEME.color.text },
})
