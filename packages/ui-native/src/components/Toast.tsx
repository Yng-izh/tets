/**
 * 轻提示（Toast）。**纯展示**：没有定时器、没有自动消失。
 *
 * 为什么不做自动消失：定时器写在组件里就没法测，也没法在"用户正在读错误原因"时取消 ——
 * 消失时机属于屏幕状态机（ViewModel 给出 `toast: {message, tone, id} | null`，由它决定何时清空，
 * 时长取 tokens.motion.toastVisibleMs）。组件只渲染，出现/消失由 `toast` 是否为 null 决定。
 *
 * 无障碍：容器 `accessibilityLiveRegion='polite'`，tone='danger' 时用 assertive ——
 * 错误必须被读屏念出来，不能只是"变红了一下"。
 */
import { StyleSheet, View } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { Button } from './Button.js'
import { AppText } from './Text.js'

export type ToastTone = 'info' | 'success' | 'danger'

export interface ToastProps {
  readonly message: string
  readonly tone?: ToastTone
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly testID?: string
}

export function Toast(props: ToastProps) {
  const tokens = useTokens()
  const tone = props.tone ?? 'info'
  const showAction = props.actionLabel !== undefined && props.onAction !== undefined
  return (
    <View
      testID={props.testID ?? TEST_IDS.common.toast}
      accessibilityLiveRegion={tone === 'danger' ? 'assertive' : 'polite'}
      style={[
        styles.bar,
        {
          backgroundColor: tone === 'danger' ? tokens.color.dangerBg : tokens.color.toastBg,
          borderColor: tone === 'danger' ? tokens.color.danger : tokens.color.toastBg,
          borderRadius: tokens.radius.md,
          paddingHorizontal: tokens.space.md,
          paddingVertical: tokens.space.sm,
          gap: tokens.space.sm,
        },
      ]}
    >
      <AppText variant="body" tone={tone === 'danger' ? 'danger' : 'onAccent'} numberOfLines={3} selectable>
        {props.message}
      </AppText>
      {showAction ? (
        <Button
          testID={TEST_IDS.common.toastAction}
          label={props.actionLabel ?? ''}
          variant="ghost"
          onPress={props.onAction ?? (() => undefined)}
        />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
  },
})
