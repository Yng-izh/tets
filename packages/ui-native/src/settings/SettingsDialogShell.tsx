/**
 * 设置弹层外壳 —— 旧版 Android App 那套「设置」弹层的**唯一**外观实现。
 *
 * 为什么单独抽一个文件：旧版 6 个子页（通用 / 账户与消费 / 外观 / 语音 / 数据管理 / 公告栏）
 * 与主页共用同一个 `android.app.Dialog`，只有标题、返回行与内容不同。以前每个页面各画一遍外框，
 * 结果 6 处圆角、6 处标题基线、6 处关闭钮位置迟早对不上；这里把外框收成一份，页面只交内容。
 *
 * 尺寸真源 = 旧版无障碍树实测（1080×2280、密度 3.0、dp = px / 3）：
 *   · `android.app.Dialog bounds="[0,264][1080,2208]"` → **全宽 360 / 顶 88 / 底 736 / 高 648**；
 *   · 标题 `TextView bounds="[137,105][223,129]"` → 相对弹层顶 +17，行高 24（17dp/24dp/600）；
 *   · 关闭钮 `Button bounds="[318,102][348,132]"` → 30×30、`right: 12`、`top: 14`、底 `#ebecee`（圆形）；
 *   · 返回钮 `Button bounds="[12,142][73,174]"` → 61×32、`left: 12`、相对弹层顶 +54；
 *   · 内容区首个文字块 y = 182（相对弹层顶 +94），卡片左右各 16dp、卡内再缩 16（文字从 32 起）。
 *
 * 只圆上两角 24dp，下面两角是直角 —— 旧版弹层压在屏幕底部（736 = 760 - 24 系统导航条）。
 *
 * 底色用 `tokens.color.sidebarFill`（旧版 `.dialog` 的 `--dsw-specific-sidebar-fill`），
 * 卡片白底由调用方在内容里给；本文件不画卡片，也不认识任何业务。
 */
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'

import { IconCloseOutline16 } from '../icons/index.js'
import { testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

/* ── 度量常量（对应旧版无障碍树的实测坐标，改这里之前先回去对 XML）───────────────── */

/** 弹层顶边：`Dialog bounds` 的 y1 = 264px / 3 = 88dp */
export const SETTINGS_DIALOG_TOP = 88
/** 只圆上两角：基准实测 y=280 处遮罩仍占 x 0..25，反解圆角 ≈ 24dp */
export const SETTINGS_DIALOG_RADIUS = 24
/** 标题行盒相对弹层顶：105 - 88 = 17 */
export const SETTINGS_TITLE_TOP = 17
/** 标题行高：129 - 105 = 24 */
export const SETTINGS_TITLE_LINE = 24
/** 关闭钮 30×30 / top 14 / right 12 */
export const SETTINGS_CLOSE_SIZE = 30
export const SETTINGS_CLOSE_TOP = 14
export const SETTINGS_CLOSE_RIGHT = 12
/** 关闭钮底色：旧版 `.dialog` 关闭钮实测 `#ebecee`（比 `tokens.color.selectorFill` 深一档） */
export const SETTINGS_CLOSE_FILL = '#ebecee'
/** 返回钮 61×32 / left 12 / 相对弹层顶 +54（= 142 - 88） */
export const SETTINGS_BACK_WIDTH = 61
export const SETTINGS_BACK_HEIGHT = 32
export const SETTINGS_BACK_LEFT = 12
export const SETTINGS_BACK_TOP = 54
/** 内容区左右各 16dp（卡片外边距）；卡内再缩 16 由页面自己给 */
export const SETTINGS_CONTENT_PADDING_H = 16
/** 有返回行时内容从 +94 起（182 - 88）；返回行下沿 +86 → 间隔 8 */
export const SETTINGS_CONTENT_TOP_WITH_BACK = 8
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
  readonly closeLabel?: string
  /** 底部安全区（系统导航条高度）。默认 0：窗口高已经减过就不该再减第二次 */
  readonly bottomInset?: number
  readonly testID?: string
  readonly children: ReactNode
}

export function SettingsDialogShell(props: SettingsDialogShellProps) {
  const tokens = useTokens()
  const { height: windowHeight } = useWindowDimensions()
  const bottomInset = props.bottomInset ?? 0
  const onBack = props.onBack ?? null
  const backVariant = props.backVariant ?? 'link'
  /**
   * 弹层高度：`Dialog` 实测高 648 = 760（基准屏高）- 88（顶）- 24（系统导航条）。
   * 这里用窗口高替代「基准屏高」，底部安全区由调用方给；下限 320 防止极端情况下内容被压成 0。
   */
  const dialogHeight = Math.max(320, windowHeight - SETTINGS_DIALOG_TOP - bottomInset)
  const backColor = backVariant === 'pill' ? tokens.color.text : tokens.color.brandText

  return (
    <View style={styles.root}>
      <View
        testID={props.testID ?? testId('settings', 'dialog')}
        style={[
          styles.dialog,
          {
            height: dialogHeight,
            backgroundColor: tokens.color.sidebarFill,
            borderTopLeftRadius: SETTINGS_DIALOG_RADIUS,
            borderTopRightRadius: SETTINGS_DIALOG_RADIUS,
          },
        ]}
      >
        <View style={styles.header}>
          <Text numberOfLines={1} accessibilityRole="header" style={[styles.title, { color: tokens.color.text }]}>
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
            { backgroundColor: SETTINGS_CLOSE_FILL, opacity: pressed ? 0.7 : 1 },
          ]}
        >
          <IconCloseOutline16 size={16} color={tokens.color.text} />
        </Pressable>

        {onBack === null ? null : (
          <Pressable
            testID={testId('settings', 'dialogBack')}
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
            <Text style={[styles.backGlyph, { color: backColor }]}>‹</Text>
            <Text numberOfLines={1} style={[styles.backLabel, { color: backColor }]}>
              {props.backLabel ?? '返回'}
            </Text>
          </Pressable>
        )}

        <ScrollView
          testID={props.testID === undefined ? testId('settings', 'dialogContent') : undefined}
          style={styles.scroll}
          contentContainerStyle={[
            styles.content,
            {
              paddingTop: onBack === null ? SETTINGS_CONTENT_TOP_NO_BACK : SETTINGS_CONTENT_TOP_WITH_BACK,
            },
          ]}
        >
          {props.children}
        </ScrollView>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  dialog: {
    // 顶 88 由外层 root 的上外边距给出（root 不铺满时弹层会贴顶）
    marginTop: SETTINGS_DIALOG_TOP,
    width: '100%',
    overflow: 'hidden',
  },
  // 标题行：paddingTop 17 + 行高 24 = 41，标题盒正好落在 105..129
  header: {
    flexShrink: 0,
    paddingTop: SETTINGS_TITLE_TOP,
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
    top: SETTINGS_CLOSE_TOP,
    right: SETTINGS_CLOSE_RIGHT,
    width: SETTINGS_CLOSE_SIZE,
    height: SETTINGS_CLOSE_SIZE,
    borderRadius: SETTINGS_CLOSE_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 返回行：left 12 / 相对弹层顶 54（标题下沿 41 → 间距 13），61×32
  back: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: SETTINGS_BACK_TOP - (SETTINGS_TITLE_TOP + SETTINGS_TITLE_LINE),
    marginLeft: SETTINGS_BACK_LEFT,
    width: SETTINGS_BACK_WIDTH,
    height: SETTINGS_BACK_HEIGHT,
    gap: 2,
  },
  backGlyph: {
    fontSize: 19,
    lineHeight: 22,
  },
  backLabel: {
    fontSize: 15,
    lineHeight: 20,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: SETTINGS_CONTENT_PADDING_H,
    paddingBottom: 16,
  },
})
