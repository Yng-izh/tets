/**
 * 流式光标。**不带动画逻辑、不带定时器**：只表示"这一行还在增长"。
 *
 * 为什么不做呼吸动画：动画节奏（tokens.motion.cursorPulseMs）要跟着"合并刷新间隔 30–60ms"之外的
 * 另一条时间线走，写在组件里就意味着组件自己持有一个定时器，页面切走时还得记得清（清漏了就是
 * 后台持续重排）。本包只做视觉占位：出现 = 正在流式；消失 = 终态。真动画由后续 shell 层用
 * RN Animated 驱动，属另一个工作包。
 */
import { StyleSheet, View } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

export interface StreamCursorProps {
  /** 无障碍文案（例如「正在生成」）；读屏用户看不到光标，必须靠这句话 */
  readonly accessibilityLabel: string
  readonly testID?: string
}

export function StreamCursor(props: StreamCursorProps) {
  const tokens = useTokens()
  return (
    <View
      testID={props.testID ?? TEST_IDS.chat.streamCursor}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ busy: true }}
      style={[
        styles.cursor,
        {
          width: tokens.space.sm,
          height: tokens.type.body.lineHeight - tokens.space.xs,
          marginLeft: tokens.space.xxs,
          backgroundColor: tokens.color.cursor,
          borderRadius: tokens.radius.sm / 2,
        },
      ]}
    />
  )
}

const styles = StyleSheet.create({
  cursor: {
    alignSelf: 'flex-end',
  },
})
