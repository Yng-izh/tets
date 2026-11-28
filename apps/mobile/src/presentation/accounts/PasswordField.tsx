/**
 * 密码输入框（W14-02 子项 A5）：显示/隐藏切换 + 自动填充提示 + **明文不落日志**。
 *
 * 为什么不用 `@jingluo/ui-native` 的 `Input`：那个组件没有 `secureTextEntry` / `autoComplete`
 * 这类「密码专用」的 props（它是通用单行输入）。为了不改别人包的公开 API（也为了不再多一份
 * 密码框实现），这里直接在 RN 的 `TextInput` 上把密码该有的四件事一次做对：
 *
 *   1. `secureTextEntry`：默认遮住；`showPassword` 只是**用户主动**切换的临时态；
 *   2. `autoComplete` / `textContentType`：让系统密码管理器能认出来并自动填充
 *      （没有这两个属性时 iOS 的「自动填充密码」不会出现，用户只能手打长密码）；
 *   3. `autoCorrect={false}` / `autoCapitalize="none"`：密码里出现智能纠错或首字母大写是灾难；
 *   4. **本组件里没有任何 console / 任何把 value 拼进错误的语句** —— 明文只经 `onChangeText`
 *      回到 ViewModel 的 `state.password`，不写日志、不进错误对象（用例静态扫描守着）。
 *
 * 无障碍：切换按钮带 `accessibilityRole="button"` 与读屏标签，且**不显示明文时也念得出**「显示密码」。
 */
import { Pressable, StyleSheet, TextInput, View } from 'react-native'

import { AppText, useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from './accountTestIds.js'

export interface PasswordFieldProps {
  readonly value: string
  readonly onChangeText: (text: string) => void
  readonly label: string
  readonly placeholder: string
  readonly visible: boolean
  readonly onToggleVisible: () => void
  readonly showLabel: string
  readonly hideLabel: string
  /** 自动填充用的语义：当前密码 / 新密码 / 一次性验证码 */
  readonly autoComplete: 'current-password' | 'new-password' | 'one-time-code'
  readonly errorText?: string
  readonly testID: string
  readonly toggleTestID: string
  readonly editable?: boolean
  readonly onSubmitEditing?: () => void
  readonly autoFocus?: boolean
}

export function PasswordField(props: PasswordFieldProps) {
  const tokens = useTokens()
  const invalid = props.errorText !== undefined && props.errorText !== ''
  return (
    <View style={styles.wrap}>
      <AppText variant="caption" tone="secondary">
        {props.label}
      </AppText>
      <View style={styles.row}>
        <TextInput
          testID={props.testID}
          value={props.value}
          onChangeText={props.onChangeText}
          placeholder={props.placeholder}
          placeholderTextColor={tokens.color.textMuted}
          secureTextEntry={!props.visible}
          autoComplete={props.autoComplete}
          textContentType={props.autoComplete === 'new-password' ? 'newPassword' : 'password'}
          autoCorrect={false}
          autoCapitalize="none"
          editable={props.editable}
          autoFocus={props.autoFocus}
          onSubmitEditing={props.onSubmitEditing}
          returnKeyType="done"
          accessibilityLabel={props.label}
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
            },
          ]}
        />
        <Pressable
          testID={props.toggleTestID}
          onPress={props.onToggleVisible}
          accessibilityRole="button"
          accessibilityLabel={props.visible ? props.hideLabel : props.showLabel}
          style={[styles.toggle, { minHeight: tokens.control.minTouchTarget, minWidth: tokens.control.minTouchTarget }]}
        >
          <AppText variant="caption" tone="secondary">
            {props.visible ? props.hideLabel : props.showLabel}
          </AppText>
        </Pressable>
      </View>
      {invalid ? (
        <AppText variant="caption" tone="danger">
          {props.errorText ?? ''}
        </AppText>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  field: { flex: 1, borderWidth: 1 },
  toggle: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
})

/** 登录页与 2FA 页共用的默认 testID 组合，避免每处各拼一份 */
export const LOGIN_PASSWORD_TEST_IDS = {
  field: ACCOUNT_TEST_IDS.loginPassword,
  toggle: ACCOUNT_TEST_IDS.loginPasswordToggle,
} as const
