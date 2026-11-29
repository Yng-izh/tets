/**
 * 消息里的附件 —— 逐属性复刻旧版 `src/components/messages/MessageFile.tsx`(193 行) +
 * `MessageFile.module.css`(149 行)。
 *
 * 两个分支（旧版 `MessageFile.tsx:91-192`）：
 *   · **图片**：`min(120px, 27vw)` 方块缩略图（与文档混排时 64px），上传中 / 上传失败可重试 /
 *     上传失败不可重试 / 正常态四档；点开走应用内预览（`onOpen`）；压缩过的图（旧版 #552）在底部
 *     渐变上标出真正发出去的格式与体积（`sentLabel`）。
 *   · **文档**：交给 `./FileCard.tsx`（旧版 `files/FileCard.tsx`），本文件只做三态映射。
 *
 * 每块样式的旧版出处写在样式块上方：「对应旧版 <文件>:<行号> <选择器>」。
 * 颜色一律取 `tokens`：CSS 变量 → token 的对照逐个写在用它的那一行旁边。
 *
 * 组件**只画**：上传三态、失败原因、发出形态都由调用方算好传进来
 * （与会话层 `MessageFileView` 同形，屏幕层直接透传，不做二次转换）。
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  Animated,
  Easing,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native'

import { IconPhotoErrorFill20, IconRefreshOutline16 } from '../icons/index.js'
import { useTokens } from '../theme/useTokens.js'
import { FileCard, fileCardDescription } from './FileCard.js'

/**
 * 缩略图上限：`width: var(--message-file-image-size, min(120px, 27vw))`
 * （`MessageFile.module.css:16-17`，`#818` 的说明在 `:7-15`）。
 */
const IMAGE_SIZE_MAX = 120
/** `27vw` 里的 vw 系数（`MessageFile.module.css:16`） */
const IMAGE_SIZE_VIEWPORT_RATIO = 0.27
/** `.filesWithDocuments` 把 `--message-file-image-size` 覆盖成 64px（`UserMessage.module.css:25-31`） */
const IMAGE_SIZE_WITH_DOCUMENTS = 64
/** `.image { border-radius: 16px }`（`MessageFile.module.css:20`） */
const IMAGE_RADIUS = 16
/** `.image { border: 1px solid var(--dsw-alias-border-l2) }`（`MessageFile.module.css:21`） */
const IMAGE_BORDER_WIDTH = 1
/** `.failedIcon { width/height: 36px }`（`MessageFile.module.css:48-55`） */
const FAILED_ICON_SIZE = 36
/** `.overlay svg { width/height: 20px }`（`MessageFile.module.css:70-73`）：重试图标也是 20 档 */
const OVERLAY_ICON_SIZE = 20
/**
 * `.reason` / `.meta` 的 11px / 14px / 500（`MessageFile.module.css:99-101` / `:121-123`）。
 * `tokens.type.micro` 是 12/18，比它大一号 —— 这两处是**盖在缩略图底部的辅助文案**，
 * 换成 12/18 在 64px 档会溢出，所以按旧版数值就地给（与 `components/ChatBubble.tsx` 同口径）。
 */
const REASON_FONT_SIZE = 11
const REASON_LINE_HEIGHT = 14
const REASON_FONT_WEIGHT = '500' as const
/** `.reason { min-height: min(60px, 100%); padding: 0 4px 8px }`（`MessageFile.module.css:97-98`） */
const REASON_MIN_HEIGHT = 60
const REASON_PADDING_HORIZONTAL = 4
const REASON_PADDING_BOTTOM = 8
/** `.meta { padding: 0 4px 6px }`（`MessageFile.module.css:119-120`） */
const META_PADDING_BOTTOM = 6
/** `.spinner { width/height: 20px; border: 2px solid rgba(255,255,255,.4) }`（`MessageFile.module.css:135-142`） */
const SPINNER_SIZE = 20
const SPINNER_BORDER_WIDTH = 2
/**
 * `.spinner` 转一圈 0.8s linear（`MessageFile.module.css:142` `animation: spin 0.8s linear infinite`）。
 * 旧版这两条是 CSS 里写死的动画参数，没有对应令牌（令牌只有过渡时长 200/300ms），就地标注。
 */
const SPINNER_DURATION_MS = 800
/** 环底色 `rgba(255,255,255,0.4)` 的白底不透明度（`MessageFile.module.css:140`）：用 `onAccent` + 0.4 光栅等价表达 */
const SPINNER_TRACK_OPACITY = 0.4

/** 旧版 `MessageFile.tsx:36-44` `useUploadState` 的三态，收敛成会话层已有的枚举 */
export type MessageFileState = 'pending' | 'done' | 'failed'

export interface MessageFileProps {
  /** `image` = 旧版 `file.isImage` 分支（`:91-181`）；`doc` = 落到 `FileCard`（`:183-192`） */
  readonly kind: 'image' | 'doc'
  readonly name: string
  /** 原始字节数（文档卡片第二行 `扩展名 大小`） */
  readonly sizeBytes?: number
  /** 原件本地地址；`undefined` = 旧版「原件还没加载出来」的占位（`MessageFile.tsx:177-180`） */
  readonly uri?: string
  /** 补传三态（旧版 `useUploadState`）：uploading → `pending`、error → `failed` */
  readonly state: MessageFileState
  /** 失败原因（旧版 `.reason` 里那行字；不可重试时也贴到底部） */
  readonly failureReason?: string
  /** 上传失败**可重试**：红色描边 + 蒙层刷新图标（`MessageFile.tsx:138-157`） */
  readonly retryable?: boolean
  readonly onRetry?: () => void
  /**
   * 真正发出去的形态与体积（旧版 `#552` 的 `sentLabel`，例 `WEBP · 218 KB`）。
   * 只在正常态、且不与文档混排时显示（`:85-129` `.meta` 的可见性与失败原因同一档）。
   */
  readonly sentLabel?: string
  /** `.filesWithDocuments` 档（`UserMessage.module.css:25-31`）：缩到 64 且收起底部文案 */
  readonly withDocuments?: boolean
  /** 屏宽（算 `27vw`）；不传则用 `useWindowDimensions()`,屏幕层透传可避免列表内每行各自量屏 */
  readonly windowWidth?: number
  /** 正常态点开预览（旧版 `setPreviewOpen(true)`，`:159-176`） */
  readonly onOpen?: () => void
  /** 预览按钮读屏文案（旧版 `t('imagePreviewOpen')`） */
  readonly openLabel?: string
  readonly testID?: string
}

export function MessageFile(props: MessageFileProps): ReactNode {
  if (props.kind === 'doc') {
    return <MessageDocumentFile {...props} />
  }
  return <MessageImageFile {...props} />
}

/** 文档分支：旧版 `MessageFile.tsx:183-192`，三态映射到 `FileCard` 的档位 */
function MessageDocumentFile(props: MessageFileProps): ReactElement {
  const uploading = props.state === 'pending'
  const failed = props.state === 'failed'
  return (
    <FileCard
      testID={props.testID}
      name={props.name}
      // 旧版 `<FileCard name size status error onRetry onOpen>`：副标题就是 `扩展名 大小`，
      // 拼法复用 `FileCard.fileCardDescription()`（唯一真源，别在组件里各拼一份）
      description={fileCardDescription(props.name, props.sizeBytes)}
      status={uploading ? 'pending' : failed ? 'failed' : 'done'}
      statusText={failed ? props.failureReason : undefined}
      onRetry={failed && props.retryable === true ? props.onRetry : undefined}
      onPress={props.onOpen}
      accessibilityLabel={props.name}
    />
  )
}

/** 图片分支：旧版 `MessageFile.tsx:91-181` 的四个出口 */
function MessageImageFile(props: MessageFileProps): ReactElement {
  const tokens = useTokens()
  const screen = useWindowDimensions()
  /** 旧版 `MessageFile.tsx:67` `failedUrl`：解码失败的地址单独记，避免把坏图再喂给 `<Image>` */
  const [brokenUri, setBrokenUri] = useState<string | null>(null)
  const size = props.withDocuments === true
    ? IMAGE_SIZE_WITH_DOCUMENTS
    : Math.min(IMAGE_SIZE_MAX, (props.windowWidth ?? screen.width) * IMAGE_SIZE_VIEWPORT_RATIO)
  /** `.image` 盒模型（`MessageFile.module.css:1-31`）：底色 `--dsw-alias-markdown-placeholder` */
  const box = {
    width: size,
    height: size,
    borderRadius: IMAGE_RADIUS,
    borderWidth: IMAGE_BORDER_WIDTH,
    backgroundColor: tokens.color.markdownPlaceholder,
  }
  /** 旧版 `MessageFile.tsx:92-100` `preview`：坏图换成 photo-error（`.failedIcon`，36×36） */
  const broken = props.uri !== undefined && props.uri === brokenUri
  const preview: ReactNode =
    props.uri === undefined || broken ? (
      <View style={styles.failedIcon}>
        <IconPhotoErrorFill20 color={tokens.color.textSecondary} />
      </View>
    ) : (
      <Image
        source={{ uri: props.uri }}
        style={styles.cover}
        resizeMode="cover"
        accessibilityLabel={props.name}
        onError={() => setBrokenUri(props.uri ?? null)}
      />
    )
  /** `.reason`（`MessageFile.module.css:86-107`）：11px/14px/500 白字、两行截断 */
  const reason =
    props.failureReason === undefined ? null : (
      <View style={[styles.reason, { minHeight: Math.min(REASON_MIN_HEIGHT, size) }]}>
        <Text
          numberOfLines={2}
          style={[styles.reasonText, { color: tokens.color.onAccent }]}
        >
          {props.failureReason}
        </Text>
      </View>
    )

  // 旧版 `MessageFile.tsx:102-112` 上传中：本地原件垫在蒙层下，蒙层里一颗 20px 双色环
  if (props.state === 'pending') {
    return (
      <View testID={props.testID} accessibilityLabel={props.name} style={[styles.image, box]}>
        {preview}
        <View style={[styles.overlay, { backgroundColor: tokens.color.overlay }]}>
          <UploadSpinner />
        </View>
      </View>
    )
  }

  const failed = props.state === 'failed'
  const retryable = failed && props.retryable === true && props.onRetry !== undefined
  /**
   * `--message-file-reason-display`（`UserMessage.module.css:25-31`）：与文档混排的 64px 档
   * 把它设成 `none`，底部文案（失败原因 / 发出形态）一律不显示 —— 放不下就会盖住缩略图。
   */
  const showBottomText = props.withDocuments !== true

  // 旧版 `MessageFile.tsx:120-136` 失败且不可重试：保留缩略图 + 底部原因，不换描边
  if (failed && !retryable) {
    return (
      <View testID={props.testID} accessibilityLabel={props.failureReason ?? props.name} style={[styles.image, box]}>
        {preview}
        {showBottomText ? reason : null}
      </View>
    )
  }

  // 旧版 `MessageFile.tsx:138-157` 失败且可重试：红色描边 + 深一档蒙层 + 刷新图标 + 底部原因
  if (retryable) {
    return (
      <Pressable
        testID={props.testID}
        onPress={props.onRetry}
        accessibilityRole="button"
        accessibilityLabel={props.failureReason ?? props.name}
        style={[styles.image, box, { borderColor: tokens.color.danger }]}
      >
        {preview}
        <View style={[styles.overlay, { backgroundColor: tokens.color.overlay }]}>
          <IconRefreshOutline16 size={OVERLAY_ICON_SIZE} color={tokens.color.onAccent} />
        </View>
        {showBottomText ? reason : null}
      </Pressable>
    )
  }

  // 旧版 `MessageFile.tsx:159-181`：正常态点开预览；`uri` 还没加载出来就是一块空占位
  if (props.uri === undefined) {
    return <View testID={props.testID} accessibilityLabel={props.name} style={[styles.image, box]} />
  }
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onOpen}
      disabled={props.onOpen === undefined}
      accessibilityRole="button"
      accessibilityLabel={props.openLabel ?? props.name}
      style={[styles.image, box, { borderColor: tokens.color.border }]}
    >
      {preview}
      {showBottomText && props.sentLabel !== undefined ? (
        <View style={styles.meta}>
          <Text numberOfLines={2} style={[styles.reasonText, { color: tokens.color.onAccent }]}>
            {props.sentLabel}
          </Text>
        </View>
      ) : null}
    </Pressable>
  )
}

/**
 * 旧版 `.spinner`（`MessageFile.module.css:135-149`）：20px 双色环，`0.8s linear infinite` 转一圈。
 *
 * 颜色 `rgba(255,255,255,0.4)` + `border-top-color: #fff` → 同一颗 `tokens.color.onAccent`（`#ffffff`，
 * `--dsw-alias-label-primary-foreground`，theme.css:146）分两层表达：整环 0.4 不透明度的底环
 * + 实心的顶弧。不用字面色值，也不用 `ActivityIndicator` —— 旧版是固定 20px 的环，系统转圈大小不可控。
 */
function UploadSpinner(): ReactElement {
  const tokens = useTokens()
  const spin = useRef(new Animated.Value(0)).current
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: SPINNER_DURATION_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    )
    loop.start()
    return () => loop.stop()
  }, [spin])
  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] })
  return (
    <Animated.View style={[styles.spinner, { transform: [{ rotate }] }]}>
      <View
        style={[
          styles.spinnerRing,
          { borderColor: tokens.color.onAccent, opacity: SPINNER_TRACK_OPACITY },
        ]}
      />
      <View style={[styles.spinnerRing, styles.spinnerArc, { borderTopColor: tokens.color.onAccent }]} />
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  /**
   * 对应旧版 `MessageFile.module.css:1-31` `.image` 的排布部分：
   * `display: flex; align-items: center; justify-content: center; flex-shrink: 0;
   *  box-sizing: border-box; overflow: hidden`。尺寸 / 圆角 / 描边 / 底色随状态给在渲染处。
   */
  image: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  },
  /** 对应 `MessageFile.module.css:26-32` `img { width: 100%; height: 100%; object-fit: cover }` */
  cover: { width: '100%', height: '100%' },
  /** 对应 `MessageFile.module.css:48-55` `.failedIcon`（36×36 居中，色 `--dsw-alias-label-secondary`） */
  failedIcon: {
    width: FAILED_ICON_SIZE,
    height: FAILED_ICON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应 `MessageFile.module.css:61-74` `.overlay`（`position: absolute; inset: 0` + 居中） */
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * 对应 `MessageFile.module.css:86-107` `.reason`：贴底、`align-items: flex-end`、
   * `justify-content: center`、`padding: 0 4px 8px`（左右 4、下 8）。
   * `min-height` 见渲染处的 `min(60px, 100%)`。
   */
  reason: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingHorizontal: REASON_PADDING_HORIZONTAL,
    paddingBottom: REASON_PADDING_BOTTOM,
  },
  /** 对应 `MessageFile.module.css:112-129` `.meta`（贴底、居中、`padding: 0 4px 6px`） */
  meta: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingHorizontal: REASON_PADDING_HORIZONTAL,
    paddingBottom: META_PADDING_BOTTOM,
  },
  /** 对应 `MessageFile.module.css:99-104` / `:121-126`：11px / 14px / 500、居中、两行截断 */
  reasonText: {
    fontSize: REASON_FONT_SIZE,
    lineHeight: REASON_LINE_HEIGHT,
    fontWeight: REASON_FONT_WEIGHT,
    textAlign: 'center',
  },
  /** 对应 `MessageFile.module.css:135-139` `.spinner`（20×20 的定位盒） */
  spinner: {
    width: SPINNER_SIZE,
    height: SPINNER_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应 `MessageFile.module.css:139-143` `.spinner { border-radius: 50%; border: 2px solid … }` */
  spinnerRing: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: SPINNER_SIZE / 2,
    borderWidth: SPINNER_BORDER_WIDTH,
    borderColor: 'transparent',
  },
  /** 对应 `MessageFile.module.css:141` `border-top-color: #fff`：只有顶弧是实色，转起来才是环 */
  spinnerArc: { borderTopColor: 'transparent' },
})
