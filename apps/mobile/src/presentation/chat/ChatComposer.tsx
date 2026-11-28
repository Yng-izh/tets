/**
 * 输入区（W11-06）：`TextInput` + 发送/停止按钮 + 中文输入法组合态接线。
 *
 * 为什么自己写一层而不是直接用 `@jingluo/ui-native` 的 `Composer`：
 *   组件库里那个 Composer 只接 `onChangeDraft/onSubmit`，**没有组合态入口**
 *   （`onCompositionStart/End` 不在它的 props 里，也不在 RN 的 stub 声明里）。
 *   「组合期间回车不发送」这条要求必须有一条真实的信号通路，所以这里单独包一层：
 *   判定仍在 `imeGuard.ts`（纯函数，用例直接驱动它），本组件只负责把事件送进判定。
 *
 * 已知边界（写进 W11-06 报告，别把注释当承诺）：
 *   · RN 原生 `TextInput` **没有**公开的 composition 事件 —— RN Web 由 DOM 提供，
 *     原生要靠桥接/输入法适配层转发（属 W11-05 的组合态适配器 + W11-08 的装配）。
 *     本组件把 `onCompositionStart/End` 挂在 TextInput 上（一次受控断言，见下面的 cast），
 *     平台不给这两个事件时它们不会被回调：那种情况下「组合中回车」由输入法自己吃掉，
 *     界面不会出现假发送，但**也没有**被拦下计数的证据 —— 真机行为 NOT_RUN。
 *   · 两条回车来源（`onKeyPress` 的 Enter / `onSubmitEditing`）都汇到同一个 `onSubmit`，
 *     重复触发由状态机挡（第二次会因为「正在生成」被拒），不会重复发送。
 */
import type { ComponentProps, ComponentType, ReactNode } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'

import { AppText, Button, TEST_IDS, useTokens } from '@jingluo/ui-native'

import { isSubmitKey } from './imeGuard.js'
import { AttachmentTray, type AttachmentTrayProps } from './AttachmentTray.js'
import type { ComposerBlockedReason } from './chatScreenModel.js'

/**
 * 组合态输入框的 props 面。
 *
 * 为什么不删这层 cast（W11-09 类型收口时复核）：`react-native` 现在解析到的是真 RN 0.88.1 的
 * `types_generated`（假桩 `packages/ui-native/src/types/react-native.d.ts` 已删），但官方
 * `TextInputProps` 里**仍然没有** `onCompositionStart/onCompositionEnd`
 * （`Libraries/Components/TextInput/TextInput.flow.d.ts` 全文无这两个 key）——
 * 这两个 prop 只能靠一次受控断言透传；平台不给这两个事件时它们不会被回调。
 *
 * 但**不再手抄一份 props**：直接 `ComponentProps<typeof TextInput>` 取官方全量类型，只 ADD
 * 两个组合事件。W11-06 的手抄版本把 `style` 写成 `StyleProp<ViewStyle>`，而真 RN 的
 * `TextInputBaseProps.style` 是 `TextStyleProp`（= `StyleProp<TextStyle>`，见同上文件 734 行），
 * `color` / 字号因此被判红 —— 那是手抄口径错，不是 RN 的类型。手抄面永远会漂，改成取官方类型。
 */
type CompositionTextInputProps = ComponentProps<typeof TextInput> & {
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
}

const CompositionTextInput = TextInput as unknown as ComponentType<CompositionTextInputProps>

export interface ChatComposerProps {
  readonly draft: string
  readonly composing: boolean
  /** 有一轮在飞：按钮切成「停止」 */
  readonly streaming: boolean
  readonly blockedReason: ComposerBlockedReason | null
  readonly blockedLabel: string | undefined
  readonly placeholder: string
  readonly sendLabel: string
  readonly stopLabel: string
  readonly maxLength: number
  readonly insetsBottom: number
  readonly onSubmit: () => void
  readonly onStop: () => void
  readonly onChangeDraft: (text: string) => void
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
  /** W15-04：可选的输入区文档附件托盘配置（未提供时不渲染托盘，完全向后兼容） */
  readonly attachmentTray?: AttachmentTrayProps
}

export function ChatComposer(props: ChatComposerProps): ReactNode {
  const tokens = useTokens()
  const sendDisabled = props.streaming || props.blockedReason === 'empty' || props.blockedReason === 'assembly-missing'
  return (
    <View
      testID={TEST_IDS.chat.composer}
      style={[
        styles.bar,
        {
          borderTopColor: tokens.color.border,
          backgroundColor: tokens.color.bgElevated,
          padding: tokens.space.md,
          paddingBottom: tokens.space.md + props.insetsBottom,
          gap: tokens.space.sm,
        },
      ]}
    >
      {props.attachmentTray === undefined ? null : <AttachmentTray {...props.attachmentTray} />}
      <CompositionTextInput
        testID={TEST_IDS.chat.composerInput}
        value={props.draft}
        onChangeText={props.onChangeDraft}
        onCompositionStart={props.onCompositionStart}
        onCompositionEnd={props.onCompositionEnd}
        onKeyPress={(event) => {
          // 硬键盘 / 输入法上报的回车：只认回车系按键（空格、Process、Unidentified 都不是发送意图）
          if (isSubmitKey(event.nativeEvent.key)) {
            props.onSubmit()
          }
        }}
        onSubmitEditing={props.onSubmit}
        placeholder={props.placeholder}
        placeholderTextColor={tokens.color.textMuted}
        maxLength={props.maxLength}
        multiline
        submitBehavior="submit"
        editable={props.blockedReason !== 'assembly-missing'}
        style={[
          styles.input,
          {
            color: tokens.color.text,
            backgroundColor: tokens.color.bg,
            borderColor: tokens.color.border,
            borderRadius: tokens.radius.md,
            padding: tokens.space.md,
          },
        ]}
      />
      {props.blockedReason !== null && props.blockedLabel !== undefined ? (
        <AppText variant="caption" tone="muted" testID={TEST_IDS.chat.composerBlocked}>
          {props.blockedLabel}
        </AppText>
      ) : null}
      <View style={[styles.actions, { gap: tokens.space.sm }]}>
        {props.streaming ? (
          <Button testID={TEST_IDS.chat.composerStop} label={props.stopLabel} variant="secondary" onPress={props.onStop} />
        ) : (
          <Button
            testID={TEST_IDS.chat.composerSend}
            label={props.sendLabel}
            disabled={sendDisabled}
            onPress={props.onSubmit}
          />
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { borderTopWidth: 1 },
  input: { borderWidth: 1, minHeight: 44, maxHeight: 160 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end' },
})
