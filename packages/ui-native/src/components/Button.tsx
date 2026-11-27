/**
 * 按钮。四档语义（primary / secondary / ghost / danger），不提供自由配色 —— 配色走 tokens，
 * 这样深色模式与后续设计 token 迁移只改一处。
 *
 * 三条硬约定（都是有事故背景的）：
 *   1. `testID` 必填：按钮是最常被 E2E 与读屏点名的元素，缺 ID 就只能靠文案定位，文案一改脚本全断。
 *   2. 最小触控高度取 tokens.control.minTouchTarget（44）：不传 size，也不允许调用方压到 40 以下。
 *   3. `busy` 时按钮 disabled 且 `accessibilityState.busy`，文案换成 busyLabel —— 不做「假成功」：
 *      点了没反应比报错更坏，所以忙碌态必须有可见反馈。
 */
import { Pressable, StyleSheet } from 'react-native'

import type { Tokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { AppText } from './Text.js'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'

export interface ButtonProps {
  readonly label: string
  readonly onPress: () => void
  /** 忙碌态文案（例如「备份中…」）；不给就沿用 label */
  readonly busyLabel?: string
  readonly variant?: ButtonVariant
  readonly disabled?: boolean
  readonly busy?: boolean
  readonly fullWidth?: boolean
  readonly accessibilityHint?: string
  readonly testID: string
}

const palette = (tokens: Tokens, variant: ButtonVariant) => {
  switch (variant) {
    case 'secondary':
      return { background: tokens.color.bgElevated, border: tokens.color.border, text: tokens.color.text }
    case 'ghost':
      return { background: 'transparent', border: 'transparent', text: tokens.color.accent }
    case 'danger':
      return { background: tokens.color.dangerBg, border: tokens.color.danger, text: tokens.color.danger }
    case 'primary':
    default:
      return { background: tokens.color.accent, border: tokens.color.accent, text: tokens.color.onAccent }
  }
}

export function Button(props: ButtonProps) {
  const tokens = useTokens()
  const variant = props.variant ?? 'primary'
  const colors = palette(tokens, variant)
  const inactive = props.disabled === true || props.busy === true
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={inactive}
      hitSlop={tokens.control.hitSlop}
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: props.busy === true }}
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.busy === true ? (props.busyLabel ?? props.label) : props.label}
      style={(state) => [
        styles.base,
        {
          minHeight: tokens.control.minTouchTarget,
          paddingHorizontal: tokens.space.lg,
          borderRadius: tokens.radius.pill,
          borderColor: colors.border,
          backgroundColor: state.pressed ? tokens.color.bgPressed : colors.background,
          opacity: inactive ? 0.55 : 1,
        },
        props.fullWidth === true ? styles.fullWidth : null,
      ]}
    >
      <AppText variant="bodyStrong" tone={variant === 'primary' ? 'onAccent' : variant === 'danger' ? 'danger' : 'primary'}>
        {props.busy === true ? (props.busyLabel ?? props.label) : props.label}
      </AppText>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  base: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  fullWidth: {
    alignSelf: 'stretch',
  },
})
