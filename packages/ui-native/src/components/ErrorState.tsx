/**
 * 失败状态。必须给「错误码 + 是否可重试」，不许只给一句「出错了」。
 *
 * 为什么：
 *   1. 可重试与不可重试要长得不一样 —— 不可重试时重试按钮**不渲染**（而不是点了没反应）；
 *   2. 错误码要能选中复制，用户反馈问题时的第一手证据就在这里；
 *   3. 文案由上层（i18n + ViewModel）给，组件不拼中文句子，否则双端文案必然分叉。
 */
import { StyleSheet, View } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { Button } from './Button.js'
import { AppText } from './Text.js'

export interface ErrorStateProps {
  readonly title: string
  readonly description?: string
  /** 稳定错误码（如 DATA_PROTECTION_BACKUP_FAILED），给用户和工单用 */
  readonly code?: string
  readonly retryable: boolean
  readonly retryLabel?: string
  readonly onRetry?: () => void
  readonly testID?: string
}

export function ErrorState(props: ErrorStateProps) {
  const tokens = useTokens()
  const canRetry = props.retryable && props.onRetry !== undefined
  return (
    <View
      testID={props.testID ?? TEST_IDS.common.errorState}
      accessibilityRole="alert"
      style={[
        styles.wrap,
        {
          backgroundColor: tokens.color.dangerBg,
          borderColor: tokens.color.danger,
          borderRadius: tokens.radius.md,
          padding: tokens.space.lg,
          gap: tokens.space.sm,
        },
      ]}
    >
      <AppText variant="bodyStrong" tone="danger" accessibilityRole="header">
        {props.title}
      </AppText>
      {props.description !== undefined ? (
        <AppText variant="body" tone="secondary" selectable>
          {props.description}
        </AppText>
      ) : null}
      {props.code !== undefined ? (
        <AppText variant="mono" tone="muted" selectable>
          {props.code}
        </AppText>
      ) : null}
      {canRetry ? (
        <Button
          testID={TEST_IDS.common.errorStateRetry}
          label={props.retryLabel ?? 'retry'}
          variant="secondary"
          onPress={props.onRetry ?? (() => undefined)}
        />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: {
    borderWidth: 1,
  },
})
