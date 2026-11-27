/**
 * 单行/多行文本输入。
 *
 * 为什么不用 RN 的 TextInput 直传：三件事每次都有人忘 ——
 *   1. 中文输入法组合态：组合态里按 Enter 只是确认候选词，此时触发「发送」会把半截拼音发出去。
 *      本组件不自己判断（RN 没有组合态 API），而是把 `onKeyPress` / `onSubmitEditing` 原样上抛，
 *      由 ViewModel 按 `composing` 标记守门（见 apps/mobile/.../chatViewModel.ts 的 submit 守卫）。
 *   2. 无障碍：输入框必须有 label 与错误播报，否则读屏只念「文本栏」。
 *   3. 上限：有 maxLength 时必须显示计数器，否则用户不知道为什么打不进去。
 */
import { StyleSheet, TextInput } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { AppText } from './Text.js'

export interface InputProps {
  readonly value: string
  readonly onChangeText: (text: string) => void
  readonly placeholder?: string
  readonly label: string
  /** 校验失败的文案；给了即进入错误态（红边 + 读屏 assertive） */
  readonly errorText?: string
  readonly maxLength?: number
  readonly multiline?: boolean
  readonly editable?: boolean
  readonly autoFocus?: boolean
  readonly returnKeyType?: 'done' | 'go' | 'next' | 'search' | 'send' | 'default'
  readonly accessibilityHint?: string
  readonly onKeyPress?: (event: { nativeEvent: { key: string } }) => void
  readonly onSubmitEditing?: () => void
  readonly onFocus?: () => void
  readonly onBlur?: () => void
  readonly testID: string
}

export function Input(props: InputProps) {
  const tokens = useTokens()
  const invalid = props.errorText !== undefined && props.errorText !== ''
  return (
    <>
      <TextInput
        testID={props.testID}
        value={props.value}
        onChangeText={props.onChangeText}
        onKeyPress={props.onKeyPress}
        onSubmitEditing={props.onSubmitEditing}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        placeholder={props.placeholder}
        placeholderTextColor={tokens.color.textMuted}
        maxLength={props.maxLength}
        multiline={props.multiline}
        editable={props.editable}
        autoFocus={props.autoFocus}
        returnKeyType={props.returnKeyType}
        scrollEnabled={props.multiline === true}
        accessibilityLabel={props.label}
        accessibilityHint={props.accessibilityHint}
        accessibilityState={{ disabled: props.editable === false }}
        style={[
          styles.field,
          {
            minHeight: tokens.control.inputMinHeight,
            paddingHorizontal: tokens.space.md,
            paddingVertical: tokens.space.sm,
            borderRadius: tokens.radius.md,
            borderColor: invalid ? tokens.color.danger : tokens.color.border,
            backgroundColor: tokens.color.bgSunken,
            color: tokens.color.text,
            fontSize: tokens.type.body.fontSize,
            lineHeight: tokens.type.body.lineHeight,
          },
          props.multiline === true ? styles.multiline : null,
        ]}
      />
      {invalid ? (
        <AppText variant="caption" tone="danger" testID={TEST_IDS.common.inputError}>
          {props.errorText ?? ''}
        </AppText>
      ) : null}
      {props.maxLength !== undefined ? (
        <AppText variant="caption" tone="muted" align="left" testID={TEST_IDS.common.inputCounter}>
          {`${props.value.length}/${props.maxLength}`}
        </AppText>
      ) : null}
    </>
  )
}

const styles = StyleSheet.create({
  field: {
    borderWidth: 1,
  },
  multiline: {
    maxHeight: 132,
    textAlignVertical: 'top',
  },
})
