/**
 * 通用弹层（确认 / 说明）。
 *
 * 为什么必须显式要求 `onRequestClose`：Android 的系统返回键落在 Modal 上时，RN 只会调它；
 * 不传的话返回键变成"什么都不发生"的死键 —— 用户以为卡死了。iOS 的滑动关闭同理走这里。
 * 所以它在这个组件里是**必填**，而不是可选。
 *
 * 遮罩点击也走 onRequestClose（等价于"取消"）；危险确认（删除/恢复）不允许点遮罩关闭，
 * 由调用方传 `dismissible={false}` 显式声明 —— 默认开门是为了不误伤普通弹层，危险的自己关掉。
 */
import type { ReactNode } from 'react'
import { Modal as RNModal, Pressable, StyleSheet, View } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { Button } from './Button.js'
import { AppText } from './Text.js'

export interface ModalProps {
  readonly visible: boolean
  readonly title: string
  readonly children?: ReactNode
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly onConfirm?: () => void
  /** 关闭意图：系统返回键 / 遮罩点击 / 取消按钮全走这里（取消按钮 = 关闭，不额外造一个回调） */
  readonly onRequestClose: () => void
  readonly dismissible?: boolean
  readonly busy?: boolean
  readonly testID?: string
}

export function Modal(props: ModalProps) {
  const tokens = useTokens()
  const dismissible = props.dismissible !== false
  return (
    <RNModal
      visible={props.visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={props.onRequestClose}
      testID={props.testID ?? TEST_IDS.common.modal}
    >
      <View style={[styles.backdrop, { backgroundColor: tokens.color.overlay }]}>
        <Pressable
          testID={TEST_IDS.common.modalCancel}
          style={styles.backdropHit}
          disabled={!dismissible}
          accessibilityRole="button"
          accessibilityLabel={props.cancelLabel ?? 'cancel'}
          onPress={props.onRequestClose}
        />
        <View
          style={[
            styles.panel,
            {
              backgroundColor: tokens.color.bg,
              borderColor: tokens.color.border,
              borderRadius: tokens.radius.lg,
              padding: tokens.space.xl,
              gap: tokens.space.md,
            },
          ]}
        >
          <AppText variant="title" accessibilityRole="header">
            {props.title}
          </AppText>
          {props.children}
          <View style={[styles.footer, { gap: tokens.space.sm }]}>
            {dismissible ? (
              <Button
                testID={TEST_IDS.common.modalCancel}
                label={props.cancelLabel ?? 'cancel'}
                variant="secondary"
                onPress={props.onRequestClose}
              />
            ) : null}
            {props.onConfirm !== undefined ? (
              <Button
                testID={TEST_IDS.common.modalConfirm}
                label={props.confirmLabel ?? 'confirm'}
                busy={props.busy === true}
                onPress={props.onConfirm}
              />
            ) : null}
          </View>
        </View>
      </View>
    </RNModal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdropHit: {
    // W11-05：换成真 RN 类型后 `absoluteFillObject` 在 RN 0.88 的官方声明里已经不存在
    // （运行时只保留 deprecated 别名）。假类型桩过去把这条错误遮住了 —— 现在用官方名 `absoluteFill`。
    ...StyleSheet.absoluteFill,
  },
  panel: {
    width: '86%',
    maxWidth: 420,
    borderWidth: 1,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
})
