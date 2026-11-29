/** Adaptive settings sheet. Visual metrics come from the shared WhaleFall presentation system.
 * Keep the established return/close callbacks and scroll content; only the presentation changes.
 * Historical exported constants are retained for compatibility, not used as absolute coordinates.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { presentation, presentationColors, sheetTopGap } from '../../../design-tokens/presentation.js'
import { Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'

import { useReducedMotion } from 'react-native-reanimated'

import { IconCloseOutline16, IconChevronLeftOutline14 } from '../icons/index.js'
import { testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

/* ── 度量常量（对应旧版无障碍树的实测坐标，改这里之前先回去对 XML）───────────────── */

/** 弹层顶边：`Dialog bounds` 的 y1 = 264px / 3 = 88dp */
export const SETTINGS_DIALOG_TOP = 88
/** 只圆上两角：基准实测 y=280 处遮罩仍占 x 0..25，反解圆角 ≈ 24dp */
export const SETTINGS_DIALOG_RADIUS = presentation.sheetRadius
/** 标题行盒相对弹层顶：105 - 88 = 17 */
export const SETTINGS_TITLE_TOP = 17
/** 标题行高：129 - 105 = 24 */
export const SETTINGS_TITLE_LINE = 24
/** 关闭钮 30×30 / top 14 / right 12 */
export const SETTINGS_CLOSE_SIZE = presentation.sheetCloseSize
export const SETTINGS_CLOSE_TOP = 14
export const SETTINGS_CLOSE_RIGHT = 12
/** 关闭钮底色：旧版 `.dialog` 关闭钮实测 `#ebecee`（比 `tokens.color.selectorFill` 深一档） */
export const SETTINGS_CLOSE_FILL = presentationColors.light.close
/** 返回钮 61×32 / left 12 / 相对弹层顶 +54（= 142 - 88） */
export const SETTINGS_BACK_WIDTH = 61
export const SETTINGS_BACK_HEIGHT = 32
export const SETTINGS_BACK_LEFT = 12
export const SETTINGS_BACK_TOP = 54
/** 内容区左右各 16dp（卡片外边距）；卡内再缩 16 由页面自己给 */
export const SETTINGS_CONTENT_PADDING_H = presentation.pageGutter
/** 有返回行时内容从 +94 起（182 - 88）；返回行下沿 +86 → 间隔 8 */
export const SETTINGS_CONTENT_TOP_WITH_BACK = presentation.sheetContentGap
/** 没有返回行（主页）时内容从 +55 起 → 标题下沿 41，间隔 14 */
export const SETTINGS_CONTENT_TOP_NO_BACK = 14

/**
 * 返回钮的两档外观：`link`（蓝色文字链 `‹ 返回`，无底色，基准 6 页实测都是这一档）/
 * `pill`（61×32 浅底药丸，留作备选 —— 基准截图里没有出现过，别默认开）。
 */
export type SettingsBackVariant = 'link' | 'pill'

export interface SettingsDialogShellProps {
  /** 标题（居中，17/24/600） */
  readonly title: string
  /** 右上关闭钮：旧版是「关掉整个设置」，路由层翻译成 `router.back()` */
  readonly onClose: () => void
  /** 不传 = 这一页没有返回行（主页 `/settings` 就是这样） */
  readonly onBack?: (() => void) | null
  readonly backVariant?: SettingsBackVariant
  /** 返回文字（默认「返回」；调用方负责按语言给） */
  readonly backLabel?: string
  readonly backTestID?: string
  readonly closeLabel?: string
  /** 底部安全区（系统导航条高度）。默认 0：窗口高已经减过就不该再减第二次 */
  readonly bottomInset?: number
  readonly testID?: string
  readonly children: ReactNode
  /** Own-scroll screens use a flex body, avoiding nested vertical scrollers. */
  readonly scrollContent?: boolean
  readonly opaqueBackdrop?: boolean
  readonly topInset?: number
  /** Internal page identity, not data revision. Keeps the sheet chrome mounted. */
  readonly contentKey?: string
  readonly contentDirection?: -1 | 1
}

export function SettingsDialogShell(props: SettingsDialogShellProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion()
  const progress = useRef(new Animated.Value(1)).current
  const previousContentKey = useRef(props.contentKey)
  const direction = props.contentDirection ?? 1
  useLayoutEffect(() => {
    const changed = previousContentKey.current !== props.contentKey
    previousContentKey.current = props.contentKey
    if (reducedMotion) { progress.setValue(1); return }
    if (!changed) return
    // Never make the page completely transparent or animate layout dimensions.
    progress.setValue(0)
    const animation = Animated.timing(progress, { toValue: 1, duration: 160, easing: Easing.out(Easing.cubic), useNativeDriver: true })
    animation.start()
    return () => animation.stop()
  }, [props.contentKey, progress, reducedMotion])
  const motionStyle = props.contentKey === undefined || reducedMotion ? null : {
    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }),
    transform: [{ translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [6 * direction, 0] }) }],
  }
  const { height: windowHeight } = useWindowDimensions()
  const bottomInset = props.bottomInset ?? 0
  const onBack = props.onBack ?? null
  const backVariant = props.backVariant ?? 'link'
  // Use the actual parent flex height rather than forcing a window-sized child.
  const topGap = Math.max(props.topInset ?? 0, sheetTopGap(windowHeight, bottomInset))
  const backColor = backVariant === 'pill' ? tokens.color.text : tokens.color.brandText

  return (
    <View style={[styles.root, props.opaqueBackdrop ? { backgroundColor: tokens.scheme === 'dark' ? '#101011' : '#a3a3a3' } : null]}>
      <Pressable testID={testId('settings', 'dialogBackdrop')} accessible={false} onPress={props.onClose} style={{ height: topGap }} />
      <View
        testID={props.testID ?? testId('settings', 'dialog')}
        style={[
          styles.dialog,
          {
            marginBottom: Math.max(0, bottomInset),
            backgroundColor: tokens.color.sidebarFill,
            borderTopLeftRadius: SETTINGS_DIALOG_RADIUS,
            borderTopRightRadius: SETTINGS_DIALOG_RADIUS,
          },
        ]}
      >
        <View style={styles.header}>
          <Text numberOfLines={1} accessibilityRole="header" style={[tokens.type.title, styles.title, { color: tokens.color.text }]}>
            {props.title}
          </Text>
        </View>

        {/* 右上圆形关闭钮：30×30 / #ebecee 底 / 深色 × */}
        <Pressable
          testID={testId('settings', 'dialogClose')}
          accessibilityRole="button"
          accessibilityLabel={props.closeLabel ?? '关闭'}
          onPress={props.onClose}
          hitSlop={8}
          style={({ pressed }) => [
            styles.close,
            { opacity: pressed ? 0.7 : 1 },
          ]}
        >
          <View style={[styles.closeCircle, { backgroundColor: presentationColors[tokens.scheme].close }]}>
            <IconCloseOutline16 size={16} color={tokens.color.text} />
          </View>
        </Pressable>

        {onBack === null ? null : (
          <Pressable
            testID={props.backTestID ?? testId('settings', 'dialogBack')}
            accessibilityRole="button"
            accessibilityLabel={props.backLabel ?? '返回'}
            onPress={onBack}
            hitSlop={4}
            style={({ pressed }) => [
              styles.back,
              backVariant === 'pill' ? { backgroundColor: tokens.color.selectorFill } : null,
              pressed ? { opacity: 0.6 } : null,
            ]}
          >
            <IconChevronLeftOutline14 size={14} color={backColor} />
            <Text numberOfLines={1} style={[styles.backLabel, { color: backColor }]}>
              {props.backLabel ?? '返回'}
            </Text>
          </Pressable>
        )}

        <Animated.View style={[styles.scroll, motionStyle]}>
        {props.scrollContent === false ? <View style={styles.body}>{props.children}</View> : <ScrollView
          key={props.contentKey}
          testID={props.testID === undefined ? testId('settings', 'dialogContent') : undefined}
          style={styles.scroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            {
              paddingTop: onBack === null ? SETTINGS_CONTENT_TOP_NO_BACK : SETTINGS_CONTENT_TOP_WITH_BACK,
            },
          ]}
        >
          {props.children}
        </ScrollView>}
        </Animated.View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  dialog: {
    flex: 1,
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
  },
  // 标题行：paddingTop 17 + 行高 24 = 41，标题盒正好落在 105..129
  header: {
    flexShrink: 0,
    minHeight: presentation.sheetHeaderHeight,
    paddingHorizontal: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 17,
    lineHeight: SETTINGS_TITLE_LINE,
    fontWeight: '600',
    textAlign: 'center',
  },
  close: {
    position: 'absolute',
    top: 7,
    right: 4,
    width: presentation.touchTarget,
    height: presentation.touchTarget,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeCircle: { width: SETTINGS_CLOSE_SIZE, height: SETTINGS_CLOSE_SIZE, borderRadius: SETTINGS_CLOSE_SIZE / 2, alignItems: 'center', justifyContent: 'center' },
  // 返回行：left 12 / 相对弹层顶 54（标题下沿 41 → 间距 13），61×32
  back: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 0,
    marginLeft: 8,
    minWidth: SETTINGS_BACK_WIDTH,
    alignSelf: 'flex-start',
    paddingHorizontal: 2,
    minHeight: presentation.sheetBackHeight,
    gap: 2,
  },
  backLabel: {
    fontSize: 15,
    lineHeight: 20,
  },
  body: { flex: 1, minHeight: 0, paddingTop: presentation.sheetContentGap },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: SETTINGS_CONTENT_PADDING_H,
    paddingBottom: 24,
    width: '100%',
    maxWidth: presentation.contentMaxWidth,
    alignSelf: 'center',
  },
})
