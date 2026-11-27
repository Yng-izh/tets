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
import type { ComponentType, ReactNode } from 'react'
import type { StyleProp, Style } from 'react-native'
import { StyleSheet, TextInput, View } from 'react-native'

import { AppText, Button, TEST_IDS, useTokens } from '@jingluo/ui-native'

import { isSubmitKey } from './imeGuard.js'
import type { ComposerBlockedReason } from './chatScreenModel.js'

/**
 * 组合态输入框的最小 props 面。
 *
 * 为什么需要 cast：`react-native` 目前用的是 `packages/ui-native/src/types/react-native.d.ts`
 * 这份最小声明（W8-18，属 W11-05 的范围），它没有 `onCompositionStart/End`。
 * 本 WP 不改别人的声明文件，所以在这里做**一次**受控断言，把两个组合事件透传下去；
 * 装上真 RN 后应删掉这个 cast（届时官方类型自带这两个 props）。
 */
type CompositionTextInputProps = {
  readonly value: string
  readonly onChangeText: (text: string) => void
  readonly onKeyPress: (event: { nativeEvent: { key: string } }) => void
  readonly onSubmitEditing: () => void
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
  readonly placeholder: string
  readonly maxLength: number
  readonly multiline: boolean
  readonly blurOnSubmit: boolean
  readonly style: StyleProp<Style>
  readonly testID: string
  readonly placeholderTextColor: string
  readonly editable: boolean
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
        blurOnSubmit={false}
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
