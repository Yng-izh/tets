/**
 * 首启显式选择页（`app/_layout.tsx` 在「没有迁移完成标记、也没有『全新安装』标记」时渲染它）。
 *
 * 界面文案按 `docs/product/FILE-STORAGE-UX-SPEC.md` §1，只讲人话，不出现任何技术字样：
 *   · 主按钮「直接开始使用」—— 先弹二次确认，用户点「确认开始」才通知根布局继续（唯一会建库的动作）；
 *   · 次按钮「导入旧版聊天记录」—— 只打开说明页，不建库；说明页「创建空聊天库并去导入」同样先弹二次确认，
 *     用户确认才通知根布局建库，库就绪后由 {@link FirstRunImportEntryJump} 自动打开「聊天记录与备份」。
 *     （此时没有任何导航器挂载，所以说明页自己**不做路由跳转**，跳转放到库就绪之后。）
 *
 * 三条界面纪律（底层不变）：
 *   1. **不替用户回答**：不确认就不建库、不自动判全新；
 *   2. **不吓人也不哄人**：只保留一句必要的风险提示（旧记录无法自动找回）；
 *   3. **本页不写任何东西**：写标记 + 建库都在 `firstRunChoice.runFirstRunGatedBoot` 里，有单测钉住。
 *
 * 不再显示探测结论：`reason` 仍由根布局传入（诊断用），但只留在日志里，不进可见文案。
 */
import { useRootNavigationState, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text } from 'react-native'

import {
  FIRST_RUN_CONFIRM_COPY,
  FIRST_RUN_COPY,
  FIRST_RUN_IMPORT_COPY,
  FIRST_RUN_IMPORT_CONFIRMED,
  FIRST_RUN_IMPORT_ENTRY_ROUTE,
  FIRST_RUN_OPTIONS,
  shouldJumpToImportEntry,
} from '../../shell/firstRunChoice.js'
import type { FirstRunChoice, FirstRunOption, FirstRunOptionId } from '../../shell/firstRunChoice.js'
import { MOBILE_THEME } from '../../shell/providers.js'

type ChoiceScreenProps = {
  /** 诊断原因（根布局传入；不显示给用户）。 */
  readonly reason?: string
  readonly options?: readonly FirstRunOption[]
  readonly onChoose: (choice: FirstRunChoice) => void
}

const labelOf = (options: readonly FirstRunOption[], id: FirstRunOptionId): string =>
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
  /** 用户在二次确认里点了「创建并去导入」：根布局据此建库（写标记 + 开库）。 */
  readonly onChoose: (choice: FirstRunChoice) => void
  /** 返回首启页（清掉本次选择，不建库）。 */
  readonly onBack: () => void
}

/**
 * 用户选了「导入旧版聊天记录」：先如实说明「要先创建一个空的聊天库，再导入」，
 * 点「创建空聊天库并去导入」→ 二次确认 → 确认才通知根布局建库。本页**不建库、不跳转**。
 */
export const FirstRunImportScreen = ({ onChoose, onBack }: ImportScreenProps): ReactNode => {
  const confirmCreateThenImport = (): void => {
    Alert.alert(FIRST_RUN_IMPORT_COPY.confirm.title, FIRST_RUN_IMPORT_COPY.confirm.message, [
      { text: FIRST_RUN_IMPORT_COPY.confirm.cancelLabel, style: 'cancel' },
      { text: FIRST_RUN_IMPORT_COPY.confirm.confirmLabel, onPress: () => onChoose(FIRST_RUN_IMPORT_CONFIRMED) },
    ])
  }
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{FIRST_RUN_IMPORT_COPY.title}</Text>
      <Text style={styles.body}>{FIRST_RUN_IMPORT_COPY.body}</Text>
      <Pressable style={styles.primaryButton} onPress={confirmCreateThenImport} accessibilityRole="button">
        <Text style={styles.primaryButtonText}>{FIRST_RUN_IMPORT_COPY.openLabel}</Text>
      </Pressable>
      <Pressable style={styles.button} onPress={onBack} accessibilityRole="button">
        <Text style={styles.buttonText}>{FIRST_RUN_IMPORT_COPY.backLabel}</Text>
      </Pressable>
    </ScrollView>
  )
}

type ImportEntryJumpProps = {
  /** 用户确认过「创建空库并导入」，且这次启动已经就绪（根布局只在主界面渲染时才挂载本组件）。 */
  readonly pending: boolean
  readonly ready: boolean
  /** 跳过之后通知根布局清掉 pending（只跳一次）。 */
  readonly onDone: () => void
}

/**
 * 库就绪后把用户送到「聊天记录与备份」。必须等根导航器真的挂载（`useRootNavigationState().key`）
 * 再 push，否则又会回到「点了没反应」。不渲染任何东西。
 */
export const FirstRunImportEntryJump = ({ pending, ready, onDone }: ImportEntryJumpProps): ReactNode => {
  const router = useRouter()
  const navigationKey = useRootNavigationState()?.key
  const jumped = useRef(false)
  const navigationReady = typeof navigationKey === 'string' && navigationKey.length > 0
  useEffect(() => {
    if (!shouldJumpToImportEntry({ pending, ready, navigationReady, alreadyJumped: jumped.current })) return
    jumped.current = true
    router.push(FIRST_RUN_IMPORT_ENTRY_ROUTE)
    onDone()
  }, [pending, ready, navigationReady, router, onDone])
  return null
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
