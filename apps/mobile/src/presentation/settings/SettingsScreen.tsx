// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * 设置页内容层 —— 旧版 Android App「设置」那套 6 个子页 + 主页的全部呈现，只做渲染。
 *
 * 结构（旧版无障碍树实测，1080×2280、密度 3.0、dp = px / 3）：
 *   · 外壳由 `@jingluo/ui-native` 的 `SettingsDialogShell` 承担（顶 88 / 高 648 / 只圆上两角 24 /
 *     标题 17·24·600 居中 / 关闭钮 30×30 @ right12 top14 / 返回 61×32 @ left12 +54 / 内容从 +94 起）；
 *   · 卡片的左右外边距 16、卡内再缩 16（文字从 32 起）、圆角 13、一级行 56 高；
 *   · 组标题 12/16/500、字距 0.24、色 `tokens.color.groupTitle`、`margin: 0 0 7px 4px`、组间距 22。
 *
 * 主页 = 5 组（账户 / 应用 / 数据 / 公告 / 关于）+ 7 个一级行，行高 56：
 *   账户与消费 ›｜外观（当前值）›｜通用 · 语音｜数据管理｜公告栏（● 未读数）｜开发团队社媒（值 + 卡内第二行灰字）。
 * 子页 = 外壳 + 各自的内容块，路由见 `apps/mobile/app/(main)/settings/*.tsx`。
 *
 * 数据与事件一律来自 `SettingsPanelsView` 与调用方回调（`settings.tsx` 装配）：
 * 本文件不读端口、不做业务判定，缺数据就如实画空 —— 要补数据得去内核补，不在这里编。
 */
import { useRouter } from 'expo-router'
import { presentation } from '../../../../../packages/design-tokens/presentation.js'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Pressable, Share, StyleSheet, Text as RNText, TextInput, View } from 'react-native'

import type { TextTone, Tokens } from '@jingluo/ui-native'
import {
  ANNOUNCEMENT_LABELS_ZH,
  AnnouncementList,
  AppText,
  SectionCard,
  Button,
  type AnnouncementView,
  IconAnnounceOutline16,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCopyOutline16,
  IconDarkOutline16,
  IconDataOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconMicOutline16,
  IconRefreshOutline16,
  IconSettingsOutline16,
  IconSocialOutline16,
  IconUserOutline16,
  IconWalletOutline16,
  Modal,
  itemTestId,
  testId,
  useTokens,
} from '@jingluo/ui-native'
import { SETTINGS_CONTENT_PADDING_H, SettingsDialogShell } from '../../../../../packages/ui-native/src/settings/SettingsDialogShell.js'

// 公告栏数据来自壳容器（`features.announcements`）。设置屏仍只渲染：`container === null` 时画空。
import { useShellRuntime } from '../../shell/providers.js'

import { useAccountEntry } from './useAccountEntry.js'
import { useDataManagement } from './useDataManagement.js'
import { FeedbackSheet } from './FeedbackSheet.js'
import { readFeedbackPorts } from './feedbackRuntime.js'
import type { DangerousActionId } from './dangerousAction.js'
import type { SettingsBlockId } from './settingsBlocks.js'
import type { SettingsPage } from './settingsNavContext.js'
import { useSettingsNav, type SettingsExternalRoute } from './settingsNavContext.js'
import { useRouteAction } from './useRouteAction.js'
import type { SettingsPanelBlock, SettingsPanelsView, ThemePreference } from './settingsPanelsViewModel.js'
/**
 * 应用更新（旧版 `AppUpdateField` + `UpdateDialog` 的复刻）—— 与以前一样用相对路径深引，
 * 因为 `packages/ui-native/package.json` 的 `exports` 表不在本工作包写域。
 */
import {
  AppUpdateField,
  UPDATE_CACHE_PREVIEW_ROWS,
  updatePublishedText,
  updateSizeText,
  updateSnapshotText,
  type UpdateDialogProps,
  type UpdateDialogState,
} from '../../../../../packages/ui-native/src/update/index.js'

/** 静态度量（间距 / 圆角与配色无关，两种外观下取值相同） */
const metrics = pickMetrics()

/** 兼容旧写法：`pickTokens('light')` 的静态间距 / 圆角取值 */
function pickMetrics(): { readonly radius: { readonly pill: number }; readonly space: { readonly xs: number } } {
  // 只用到两档：pill 圆角（下拉胶囊）与 xs 间距
  return { radius: { pill: 999 }, space: { xs: 8 } }
}

/* ── 度量常量（旧版无障碍树 + `Settings.module.css` 双证据，改前先回去对）──────────────── */

/** 组间距：旧 `.group { margin-bottom: 22px }`，最后一组 4 */
const GROUP_GAP = presentation.sectionGap
const GROUP_GAP_LAST = 4
/** 组标题：`margin: 0 0 7px 4px` */
const GROUP_TITLE_INSET = 4
const GROUP_TITLE_GAP = 7
/** 卡片：圆角 13 / 横向内边距 0 16 */
const CARD_RADIUS = presentation.cardRadius
const CARD_PADDING_H = 16
/** 一级行 56 高；图标位 20 + 12 间距（分隔线内缩 32） */
const ROW_MIN_HEIGHT = presentation.settingsRowHeight
const ICON_SIZE = 20
const ICON_GAP = 12
const ROW_DIVIDER_INSET = ICON_SIZE + ICON_GAP
/** chevron 14 + 左间距 6 */
const CHEVRON_SIZE = 14
const CHEVRON_GAP = 6
/** 主题三选卡：高 82、圆角 12、间距 12（两大一小：142 + 12 + 142 = 296） */
const THEME_OPTION_HEIGHT = 82
const THEME_OPTION_RADIUS = 12
const THEME_OPTION_GAP = 12
/** 下拉胶囊高 40（旧版「简体中文 ⌄」实测 192..232） */
const PILL_HEIGHT = 40

/** 缓存兜底里的一行（旧版 `AppUpdateField.tsx:671-676`：版本号 · 包大小 · 渠道名） */
export interface SettingsUpdateCacheRow {
  readonly version: string
  readonly sizeBytes: number
  readonly channelLabel?: string | null
}

/** 检查结果弹窗的数据（三档：有新版本 / 已最新 / 检查失败），只承载事实，不承载排版 */
export interface SettingsUpdateDialogView {
  readonly state: UpdateDialogState
  readonly titleKey: string
  readonly version: string
  readonly currentVersion: string
  readonly sizeBytes: number
  readonly releasedAt?: string | null
  readonly changes: readonly string[]
  readonly notice?: string | null
  readonly reason?: string | null
  readonly endNote?: string | null
  readonly statusMessage?: string | null
  readonly progress?: { readonly received: number; readonly total: number } | null
  readonly primaryLabel: string
  readonly secondaryLabel?: string | null
  readonly busy?: boolean
  readonly dismissible?: boolean
  readonly cache?: { readonly savedAtMs: number; readonly rows: readonly SettingsUpdateCacheRow[] } | null
  readonly diagnostics?: readonly { readonly label: string; readonly value: string }[] | null
  readonly copyLabel?: string | null
}

/** 设置页「应用更新」区块：字段行 + 结果弹窗 + 全部回调 */
export interface SettingsAppUpdateView {
  readonly version: string
  readonly busy: boolean
  readonly onCheck: () => void
  readonly dialog: SettingsUpdateDialogView | null
  readonly onDialogPrimary: () => void
  readonly onDialogSecondary: () => void
  readonly onDialogClose: () => void
  readonly onDialogManual: () => void
  readonly onDialogCopy: () => void
}

/**
 * 每个子页 / 主页拿到的全部入参与回调。
 *
 * 形状与改动前一致（`view` / `t` / `insets` / 五个回调）+ `onSelectTheme`：
 * 旧版外观页是三选卡「点哪张选哪档」，所以右值/选档走 `onSelectTheme`。
 *
 * 原来的 `onCycleTheme`（主页那行「循环切主题」）已删除：主页「外观」行早就改成
 * `router.push('/settings/appearance')`，三选卡只在子页里，那个回调**没有任何调用点**，
 * 留着只会让下一个人以为主页那行还能循环切档。
 */
export interface SettingsScreenProps {
  readonly view: SettingsPanelsView
  readonly t: (key: string) => string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly appUpdate?: SettingsAppUpdateView | null
  readonly onSelectTheme: (preference: ThemePreference) => void
  readonly onOpenDataProtection: () => void
  readonly onOpenStorage: () => void
  readonly onArmDangerous: (id: DangerousActionId) => void
  readonly onAcknowledgeIrreversible: (acknowledged: boolean) => void
  readonly onConfirmDangerous: () => void
  readonly onCancelDangerous: () => void
}

/**
 * 旧版弹层的两个出口（6 个子页 + 主页共用一份实现）：
 *   · `onClose`（右上 ×）= 退出整个设置，回聊天主界面；能回上一屏就回上一屏；
 *   · `onBack`（左上「‹ 返回」）= 回上一屏；栈里没有上一屏（深链直接进子页）时回落 `/settings`。
 */
export const useSettingsDialogNav = (): { readonly onClose: () => void; readonly onBack: () => void } => {
  const router = useRouter()
  const onClose = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
      return
    }
    router.replace('/')
  }, [router])
  const onBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
      return
    }
    router.replace('/settings')
  }, [router])
  return useMemo(() => ({ onClose, onBack }), [onClose, onBack])
}

/**
 * 打开一个设置子页 —— 全仓库唯一的入口，7 处一级行都走这里。
 *
 * 两种运行形态：
 *   · **在弹层容器里**（`app/(main)/settings.tsx` 挂的 `SettingsNavProvider`）：只换容器内部那一块内容，
 *     不推任何原生 Screen —— 这正是「切页不卡」的关键；
 *   · **不在容器里**（独立路由页、测试、将来的其它入口）：回落到原来的 `router.push('/settings/xxx')`，
 *     行为与改动前一致。回落分支存在是有意的：宁可多推一层，也不要让这些调用点因为缺 context 崩掉。
 */
const useOpenSettingsPage = (): ((page: SettingsPage) => void) => {
  const router = useRouter()
  const nav = useSettingsNav()
  return useCallback(
    (page: SettingsPage) => {
      if (nav !== null) {
        nav.openPage(page)
        return
      }
      // 没有容器时只能走路由；`home` 没有对应的子页路由，落回设置主页本身
      if (page === 'home') {
        router.push('/settings')
        return
      }
      router.push(`/settings/${page}`)
    },
    [nav, router]
  )
}

/** 一级行的图标渲染：20×20，颜色 `--dsw-alias-label-secondary` = `tokens.color.textSecondary` */
type IconRenderer = (props: { size?: number; color?: string }) => ReactNode

const renderRowIcon = (Icon: IconRenderer, tokens: Tokens): ReactNode => (
  <Icon size={ICON_SIZE} color={tokens.color.textSecondary} />
)

/**
 * `AppText` 的 tone → 颜色的本地副本。
 *
 * 为什么重复一遍：右侧当前值在旧版是 **15/20**，而 `tokens.type` 里没有 15/20 这一档，
 * `AppText` 又只接受 5 档语义字号、不接受裸样式 —— 值只能用 `RNText` + 显式字号写，
 * 颜色也就得自己按 tone 取。映射规则与 `components/Text.tsx` 完全一致。
 */
const toneColor = (tokens: Tokens, tone: TextTone): string => {
  switch (tone) {
    case 'secondary':
      return tokens.color.textSecondary
    case 'muted':
      return tokens.color.textMuted
    case 'danger':
      return tokens.color.danger
    case 'warning':
      return tokens.color.warning
    case 'ok':
      return tokens.color.ok
    case 'onAccent':
      return tokens.color.onAccent
    case 'primary':
    default:
      return tokens.color.text
  }
}

/** 把「检查结果」数据翻成更新弹窗的属性（三档共用一套排版，差异只在标题、说明条与按钮） */
/** 「检查结果」弹窗：数据全部来自 `appUpdate.dialog`，这里只做事实 → 文案的翻译 */
const buildUpdateDialogProps = (
  appUpdate: SettingsAppUpdateView,
  t: (key: string) => string
): Omit<UpdateDialogProps, 'visible'> | null => {
  const dialog = appUpdate.dialog
  if (dialog === null) {
    return null
  }
  const facts = [
    { label: '当前版本', value: dialog.currentVersion },
    { label: '安装包大小', value: updateSizeText(dialog.sizeBytes) },
    {
      label: '发布时间',
      value:
        dialog.releasedAt === null || dialog.releasedAt === undefined
          ? '未知'
          : updatePublishedText(dialog.releasedAt),
    },
  ]
  const cacheData = dialog.cache ?? null
  const cache =
    cacheData === null
      ? null
      : {
          title: '上次检查的结果',
          note: `快照时间 ${updateSnapshotText(cacheData.savedAtMs)}，共 ${String(cacheData.rows.length)} 条`,
          rows: cacheData.rows
            .slice(0, UPDATE_CACHE_PREVIEW_ROWS)
            .map(
              (row) =>
                `${row.version} · ${updateSizeText(row.sizeBytes)}${
                  row.channelLabel === null || row.channelLabel === undefined ? '' : ` · ${row.channelLabel}`
                }`
            ),
          manualLabel: '手动下载',
          onManual: appUpdate.onDialogManual,
        }
  const diagnosticsData = dialog.diagnostics ?? null
  const copyLabel = dialog.copyLabel ?? null
  const diagnostics =
    diagnosticsData === null || copyLabel === null
      ? null
      : { facts: diagnosticsData, copyLabel, onCopy: appUpdate.onDialogCopy }
  return {
    state: dialog.state,
    title: t(dialog.titleKey),
    version: dialog.version,
    facts,
    changesTitle: '更新内容',
    changes: dialog.changes,
    notice: dialog.notice ?? null,
    reason: dialog.reason ?? null,
    endNote: dialog.endNote ?? null,
    statusMessage: dialog.statusMessage ?? null,
    progress: dialog.progress ?? null,
    cache,
    manualEntry: cache === null ? { label: '手动下载', onPress: appUpdate.onDialogManual } : null,
    diagnostics,
    primaryLabel: dialog.primaryLabel,
    onPrimary: appUpdate.onDialogPrimary,
    secondaryLabel: dialog.secondaryLabel ?? null,
    onSecondary: appUpdate.onDialogSecondary,
    busy: dialog.busy ?? false,
    dismissible: dialog.dismissible ?? true,
    onRequestClose: appUpdate.onDialogClose,
  }
}

/* ── 基础零件 ──────────────────────────────────────────────────────────────── */

/** 分组：卡片外一行灰色小字标题 + 圆角白卡（组间距 22，最后一组 4） */
export const SettingsGroup = (props: {
  readonly title?: string | null
  readonly testID?: string
  readonly last?: boolean
  readonly children: ReactNode
}): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={{ marginBottom: props.last === true ? GROUP_GAP_LAST : GROUP_GAP }}>
      {props.title === null || props.title === undefined ? null : (
        <RNText numberOfLines={1} style={[styles.groupTitle, { color: tokens.color.groupTitle }]}>
          {props.title}
        </RNText>
      )}
      <SectionCard testID={props.testID} style={[styles.card, { paddingVertical: 0, gap: 0, borderRadius: CARD_RADIUS }]}>
        {props.children}
      </SectionCard>
    </View>
  )
}

/** 没有组标题的白卡（子页顶部的第一个块就是这样：旧版 `外观` 页的卡片不带组标题） */
export const SettingsCard = (props: {
  readonly testID?: string
  readonly style?: { readonly marginBottom?: number }
  readonly children: ReactNode
}): ReactNode => {
  return (
    <SectionCard testID={props.testID} style={[styles.card, { paddingVertical: 0, gap: 0, borderRadius: CARD_RADIUS, marginBottom: props.style?.marginBottom ?? 0 }]}>
      {props.children}
    </SectionCard>
  )
}

/**
 * 卡片内行分隔线：只从文字起始处开始（图标行内缩 32，无图标行 0）。
 *
 * `overlay`：一级行（`SettingsRow`）专用。旧版这条线是行自己上沿的 1px 内阴影
 * （`Settings.module.css` `.cell + .cell { box-shadow: inset 0 1px 0 0 … }`），**不占布局高度**；
 * 之前它是 1dp 高的流式子节点，把带线的行撑成 57dp，后面每一行都再多漂一格。
 * overlay 时改成 `position: absolute` 贴在父节点上沿（父节点必须是行的外层容器），
 * 不参与高度计算；其余非一级行的块（思考过程 / 回车键等）保持流式，行为不变。
 */
export const CardDivider = (props: { readonly inset?: number; readonly overlay?: boolean }): ReactNode => {
  const tokens = useTokens()
  const inset = props.inset === undefined ? ROW_DIVIDER_INSET : props.inset
  if (props.overlay === true) {
    return (
      <View
        // 纯装饰：不拦截触摸，落在这 1dp 上的点击直接归下层的行（Pressable）
        pointerEvents="none"
        style={[styles.dividerOverlay, { left: inset, backgroundColor: tokens.color.borderSoft }]}
      />
    )
  }
  return <View style={[styles.divider, { marginLeft: inset, backgroundColor: tokens.color.borderSoft }]} />
}

/**
 * 一级行：20 图标位 + 标题（16/22）+ 右侧当前值（15/20 三级色）+ chevron 14。
 *
 * `valueNode` 用于「不是纯文字」的右值（公告栏的未读红点 + 计数、关于页的账号 + 复制图标）。
 */
export const SettingsRow = (props: {
  readonly label: string
  readonly value?: string | null
  readonly valueNode?: ReactNode
  readonly tone?: TextTone
  readonly detail?: string | null
  /** 说明是否再缩进一个图标位（默认缩进；关于页那行按基准从 x=32 起，故传 false） */
  readonly detailIndent?: boolean
  readonly testID?: string
  readonly icon?: ReactNode
  readonly valueTestID?: string
  readonly valueMono?: boolean
  readonly chevron?: boolean
  readonly dividerBefore?: boolean
  readonly dividerInset?: number
  readonly onPress?: () => void
}): ReactNode => {
  const tokens = useTokens()
  const hasDetail = props.detail !== null && props.detail !== undefined && props.detail !== ''
  const value = props.value ?? null
  const rowStyle = [styles.row, hasDetail ? styles.rowWithDetail : null]
  const content = (
    <>
      {props.icon == null ? null : <View style={styles.rowIcon}>{props.icon}</View>}
      <View style={styles.rowMain}>
        <View style={styles.rowTop}>
          <RNText numberOfLines={1} style={[styles.rowLabel, { color: tokens.color.text }]}>
            {props.label}
          </RNText>
          {props.valueNode !== undefined ? (
            <View style={styles.rowValueSlot}>{props.valueNode}</View>
          ) : value === null ? (
            <View style={styles.rowSpacer} />
          ) : (
            <RNText
              testID={props.valueTestID}
              numberOfLines={1}
              style={[
                styles.rowValue,
                props.valueMono === true ? { fontFamily: tokens.type.fontFamily.mono.android } : null,
                { color: props.tone === undefined ? tokens.color.textMuted : toneColor(tokens, props.tone) },
              ]}
            >
              {value}
            </RNText>
          )}
          {props.chevron === true ? (
            <IconChevronRightOutline14 size={CHEVRON_SIZE} color={tokens.color.labelCaption} style={styles.chevron} />
          ) : null}
        </View>
        {hasDetail ? (
          <RNText
            selectable
            style={[styles.rowDetail, props.detailIndent === false ? null : { paddingLeft: ICON_GAP }, { color: tokens.color.textMuted }]}
          >
            {props.detail}
          </RNText>
        ) : null}
      </View>
    </>
  )
  /**
   * 分隔线必须**在可点区域里面**。
   *
   * 真机实测（「我的钱包」行，旧版无障碍树给的行上沿是 dp y≈238、行高 56）：该行是账户页里
   * 第一条带 `dividerBefore` 的行。旧版 Android 把 1dp 分隔线画在**行自己的上沿**上，点那一像素
   * 仍属于这一行；而本文件原来把 `CardDivider` 放在 `Pressable` **外面**当兄弟节点 ——
   * 那 1dp 就成了一条谁都不响应的死带：点在上沿什么也不发生，看起来正是「点这一行没反应」。
   * 现在分隔线放进同一个 `Pressable`，上沿那一像素也计入该行的点击区；并且它是绝对定位的叠层
   * （`top: 0`，不占高度），行高恒为 56，不会再因为这 1dp 把后面的行整体下推。
   * 没有 `onPress` 的展示行保持原样：它们不需要点击区，也就不该多包一层。
   */
  if (props.onPress === undefined) {
    return (
      <View>
        <View testID={props.testID} style={rowStyle}>
          {content}
        </View>
        {/* 画在行内容之后（绘制顺序在上），绝对定位不占高度 */}
        {props.dividerBefore === true ? <CardDivider overlay inset={props.dividerInset ?? (props.icon == null ? 0 : ROW_DIVIDER_INSET)} /> : null}
      </View>
    )
  }
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.rowTouch,
        pressed ? { backgroundColor: tokens.color.interactiveHover } : null,
      ]}
    >
      <View style={rowStyle}>{content}</View>
      {/* 分隔线仍是 Pressable 的子节点（点上沿那 1dp 照样触发本行），但绝对定位、不占高度：
          行恒为 minHeight 56，带线与不带线一致 */}
      {props.dividerBefore === true ? <CardDivider overlay inset={props.dividerInset ?? (props.icon == null ? 0 : ROW_DIVIDER_INSET)} /> : null}
    </Pressable>
  )
}

/** 卡片里的一段说明（13/20 三级色） */
const SectionNote = (props: { readonly children: string; readonly inset?: boolean }): ReactNode => {
  const tokens = useTokens()
  return (
    <RNText
      selectable
      style={[styles.note, props.inset === false ? null : { paddingLeft: ICON_SIZE + ICON_GAP }, { color: tokens.color.textMuted }]}
    >
      {props.children}
    </RNText>
  )
}

/** 下拉胶囊（旧版「简体中文 ⌄」/「折叠 ⌄」/「回车发送（Shift + 回车换行）⌄」） */
const ValuePill = (props: {
  readonly label: string
  readonly testID: string
  readonly disabled?: boolean
  readonly onPress?: () => void
  readonly align?: 'right' | 'left'
}): ReactNode => {
  const tokens = useTokens()
  const disabled = props.disabled === true
  return (
    <View style={props.align === 'left' ? null : styles.pillRowRight}>
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={props.onPress}
        style={({ pressed }) => [
          styles.pill,
          {
            backgroundColor: tokens.color.selectorFill,
            opacity: disabled ? 0.55 : pressed ? 0.75 : 1,
          },
        ]}
      >
        <RNText numberOfLines={1} style={[styles.pillLabel, { color: tokens.color.text }]}>
          {props.label}
        </RNText>
        <IconChevronDownOutline14 size={14} color={tokens.color.textMuted} />
      </Pressable>
    </View>
  )
}

/** 区块上的「为什么用不了」灰字 */
const BlockReasons = (props: { readonly block: SettingsPanelBlock; readonly t: (key: string) => string }): ReactNode => {
  const { block, t } = props
  return (
    <View style={styles.cell}>
      {block.reasonKey === null ? null : (
        <AppText variant="caption" tone="muted" selectable>
          {t(block.reasonKey)}
        </AppText>
      )}
      {block.missingLabelKey === null ? null : (
        <AppText variant="caption" tone="muted" selectable>
          {`${t(block.missingLabelKey)} ${block.missingCapabilities.join(' / ')}`}
        </AppText>
      )}
    </View>
  )
}

/* ── 公告栏数据（主页红点 + 公告栏页共用一份）────────────────────────────────── */

interface AnnouncementsState {
  readonly items: readonly AnnouncementView[] | null
  readonly unread: number
  readonly markRead: (id: string) => void
  readonly markAllRead: () => void
}

/**
 * 公告数据：读壳容器的 `features.announcements`（`list` / `markRead`），不在屏幕里重写已读逻辑。
 * `container === null`（装配未完成）时 `items` 为 null —— 调用方按「没有数据」画，不编空列表。
 */
const useAnnouncements = (): AnnouncementsState => {
  const runtime = useShellRuntime()
  const container = runtime.container
  const [items, setItems] = useState<readonly AnnouncementView[] | null>(null)
  const [unread, setUnread] = useState(0)
  const [refreshTick, setRefreshTick] = useState(0)

  useEffect(() => {
    if (container === null) {
      return
    }
    let alive = true
    container.features.announcements
      .list()
      .then((result) => {
        if (!alive) {
          return
        }
        setItems(result.items)
        // `unread: null` = 未知（断网 / 解析失败）：保持上一次的计数，不抹成「没有未读」
        setUnread(typeof result.unread === 'number' ? result.unread : 0)
      })
      .catch(() => {
        if (alive) {
          setItems(null)
        }
      })
    return () => {
      alive = false
    }
  }, [container, refreshTick])

  const reload = (): void => {
    setRefreshTick((prev) => prev + 1)
  }

  const markRead = (id: string): void => {
    if (container === null || items === null) {
      return
    }
    void container.features.announcements.markRead(id, items.length).then(reload)
  }

  /** 一键已读：逐条走同一个 `markRead`（业务层没有批量入口，UI 不发明第二套语义） */
  const markAllRead = (): void => {
    if (container === null || items === null) {
      return
    }
    const pending = items.filter((item) => !item.read)
    void Promise.all(pending.map((item) => container.features.announcements.markRead(item.id, items.length))).then(reload)
  }

  return { items, unread, markRead, markAllRead }
}

/* ── 主页：5 组 + 7 个一级行 ───────────────────────────────────────────────── */

/**
 * 主页**内容**（旧版弹层里那一块）：5 组 + 7 个一级行。
 *
 * 与 `SettingsScreen` 的分工：这里只画内容，外壳（标题 / 关闭钮 / 返回行 / 底边安全区）由调用方给。
 * 设置容器（`app/(main)/settings.tsx`）内部切页时，换的就是这一块 —— 全程只有一次装配、一个屏幕。
 */
export function SettingsHomePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const themeRow = view.preferenceRows.find((row) => row.id === 'theme') ?? null
  const announcements = useAnnouncements()
  const openSettingsPage = useOpenSettingsPage()

  return (
    <>
      {/* 只读模式 / 存储被阻止：都是「现在能不能继续用」的第一条信息，排在分组之前 */}
      {view.readOnlyBanner.visible ? (
        <View testID={testId('settings', 'readOnlyBanner')} style={styles.banner}>
          <AppText variant="bodyStrong" tone="warning" selectable>
            {t(view.readOnlyBanner.bannerKey)}
          </AppText>
          {view.readOnlyBanner.requiredVersionCode === null || view.readOnlyBanner.requiredVersionKey === null ? null : (
            <AppText variant="caption" tone="warning" selectable>
              {t(view.readOnlyBanner.requiredVersionKey).replace('{code}', String(view.readOnlyBanner.requiredVersionCode))}
            </AppText>
          )}
        </View>
      ) : null}

      <SettingsGroup title="账户">
        <SettingsRow
          testID={testId('settings', 'homeAccount')}
          icon={renderRowIcon(IconWalletOutline16, tokens)}
          label="账户与消费"
          chevron
          onPress={() => {
            openSettingsPage('account')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="应用">
        {/* 外观：右值是当前主题（跟随系统 / 浅色 / 深色），点整行**进子页** `/settings/appearance`
            —— 旧版 `base-appearance.xml` 里这一行是导航入口，三选卡只在子页里（子页点哪张选哪档）。
            改动前这里错绑成「循环切主题」，导致点了不跳转、界面停在主页。 */}
        <SettingsRow
          testID={testId('settings', 'themeOption')}
          icon={renderRowIcon(IconLightOutline16, tokens)}
          label="外观"
          value={themeRow === null ? null : t(themeRow.valueKey)}
          chevron
          onPress={() => {
            openSettingsPage('appearance')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'homeGeneral')}
          icon={renderRowIcon(IconSettingsOutline16, tokens)}
          label="通用"
          dividerBefore
          chevron
          onPress={() => {
            openSettingsPage('general')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'homeVoice')}
          icon={renderRowIcon(IconMicOutline16, tokens)}
          label="语音"
          dividerBefore
          chevron
          onPress={() => {
            openSettingsPage('voice')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="数据">
        <SettingsRow
          testID={testId('settings', 'homeData')}
          icon={renderRowIcon(IconDataOutline16, tokens)}
          label="数据管理"
          chevron
          onPress={() => {
            openSettingsPage('data')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="公告">
        <SettingsRow
          testID={testId('settings', 'homeAnnounce')}
          icon={renderRowIcon(IconAnnounceOutline16, tokens)}
          label={ANNOUNCEMENT_LABELS_ZH.sectionTitle}
          valueNode={
            announcements.unread <= 0 ? undefined : (
              <View style={styles.unreadSlot}>
                <View style={[styles.unreadDot, { backgroundColor: tokens.color.danger }]} />
                <RNText style={[styles.unreadCount, { color: tokens.color.danger }]}>{String(announcements.unread)}</RNText>
              </View>
            )
          }
          chevron
          onPress={() => {
            openSettingsPage('announce')
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="关于" last>
        <SettingsRow
          testID={testId('settings', 'homeSocial')}
          icon={renderRowIcon(IconSocialOutline16, tokens)}
          label="开发团队社媒"
          valueNode={
            <View style={styles.socialSlot}>
              <RNText numberOfLines={1} style={[styles.rowValue, { color: tokens.color.textMuted }]}>
                shiro_0824
              </RNText>
              <IconCopyOutline16 size={16} color={tokens.color.textMuted} />
            </View>
          }
          detail="本软件的安装完全免费。如有人向你收取下载费用或安装费用，请通过这个渠道联系我们举报。"
          detailIndent={false}
          onPress={copySocialHandle}
        />
      </SettingsGroup>
    </>
  )
}

/**
 * 「自己带外壳」的主页整页 —— **保留**，因为它是改动前的公开用法（`app/(main)/settings.tsx` 以外的
 * 调用点、测试、将来的独立入口都按 `<SettingsScreen {...model} />` 用它）。
 *
 * 现在它只剩三根线：标题、右上关闭、底边安全区；内容全部交给 `SettingsHomePage`。
 * 设置容器内部切页时**不**走这里（容器自己画外壳，外壳要跨子页复用，不能被切页拆掉重挂）。
 */
export function SettingsScreen(props: SettingsScreenProps): ReactNode {
  const nav = useSettingsDialogNav()
  return (
    <SettingsDialogShell
      title={props.t(props.view.titleKey)}
      onClose={nav.onClose}
      /**
       * 底部让开系统导航条：旧版弹层 `Dialog bounds="[0,264][1080,2208]"` ⇒ 底边 2208px = 736dp
       * = 760（基准屏高）− 24（导航条）。外壳的高度算式 `windowHeight − 88 − bottomInset`
       * 早就写好了，但**这里没把 `props.insets.bottom` 传下去** ⇒ 缺省 0 ⇒ 弹层一路铺到 2280。
       * 装配层（`app/(main)/settings.tsx`）已经用 `useSafeAreaInsets()` 拿到真值了，只差这一根线。
       */
      topInset={props.insets.top}
      bottomInset={props.insets.bottom}
    >
      <SettingsHomePage {...props} />
    </SettingsDialogShell>
  )
}

/**
 * 开发团队社媒：把账号名交给系统「分享/复制」面板。
 * 不是直接写剪贴板：工程没有装 expo-clipboard（构建机离线，禁止新增原生依赖），壳里的
 * `clipboardAudio` 端口在生产里是内存替身（写不进系统剪贴板）。RN core 的 `Share` 面板里带「复制」，
 * 与聊天消息复制（ChatWorkbench）同一条兜底；接上真剪贴板端口后只需替换这一个函数体。
 */
const SOCIAL_HANDLE = 'shiro_0824'
const copySocialHandle = (): void => {
  void Share.share({ message: SOCIAL_HANDLE }).catch(() => undefined)
}

/* ── 子页：账户与消费 ─────────────────────────────────────────────────────── */

export function SettingsAccountPage(props: SettingsScreenProps): ReactNode {
  const router = useRouter()
  const tokens = useTokens()
  const { t } = props
  const account = useAccountEntry()
  const openSettingsPage = useOpenSettingsPage()
  const nav = useSettingsNav()
  const runRouteAction = useRouteAction()
  const openRoute = (route: SettingsExternalRoute) => {
    if (nav) nav.openRoute(route)
    else runRouteAction(() => router.push(route))
  }

  /**
   * 旧版这一页只有一张卡、三行：模型来源 / 我的钱包 / 账号。
   * 以前这里还塞了「模型与 API Key」「额度与卡密」两整段 —— 旧版没有，那两段的内容各有归属：
   *   · 卡密兑换 / 流水 / 订单 → 「我的钱包」页（`/wallet`，WalletScreen 已有这些 Tab）；
   *   · 重置 API Key（危险动作）→ 「数据管理」页的危险区（旧版所有「清除类」动作都在那里）。
   * 已登录点「账号」进账户详情页（`/settings/profile`），退出登录也在那一页，不再堆在这里。
   */
  return (
    <>
      <SettingsGroup last>
        <SettingsRow
          testID={testId('settings', 'openModels')}
          icon={renderRowIcon(IconSettingsOutline16, tokens)}
          label="模型来源"
          chevron
          onPress={() => {
            openRoute('/models')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'openWallet')}
          icon={renderRowIcon(IconWalletOutline16, tokens)}
          label="我的钱包"
          dividerBefore
          chevron
          onPress={() => {
            openRoute('/wallet')
          }}
        />
        <SettingsRow
          testID={testId('settings', 'openAccount')}
          icon={renderRowIcon(IconUserOutline16, tokens)}
          label="账号"
          value={account.signedIn ? (account.email ?? t('auth.status.signedIn')) : '登录 / 注册'}
          dividerBefore
          chevron
          onPress={() => {
            if (account.signedIn) {
              openSettingsPage('profile')
              return
            }
            openRoute('/login')
          }}
        />
      </SettingsGroup>
    </>
  )
}

/* ── 子页：账户详情（已登录点「账号」进入；旧版弹层标题「账户」）──────────────────── */

/** 旧版账号 ID 展示成「0000 0001」：纯数字补齐到 8 位、每 4 位一组；非纯数字原样显示 */
export const formatAccountId = (raw: string): string => {
  if (!/^\d+$/.test(raw)) {
    return raw
  }
  const padded = raw.padStart(8, '0')
  return padded.replace(/(\d{4})(?=\d)/g, '$1 ')
}

export function SettingsProfilePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const { t } = props
  const account = useAccountEntry()
  const email = account.email ?? ''
  const initial = email.length > 0 ? email.slice(0, 1).toUpperCase() : '?'

  return (
    <>
      {/* 头部：56 圆头像 + 两行邮箱（旧版基准 dp：头像左 32、文字从 x=102 起） */}
      <View style={styles.profileHead}>
        <View style={[styles.profileAvatar, { backgroundColor: tokens.color.selectorFill }]}>
          <RNText style={[styles.profileAvatarText, { color: tokens.color.text }]}>{initial}</RNText>
        </View>
        <View style={styles.profileHeadText}>
          <RNText numberOfLines={1} style={[styles.profileName, { color: tokens.color.text }]}>
            {email}
          </RNText>
          <RNText numberOfLines={1} style={[styles.profileSub, { color: tokens.color.textMuted }]}>
            {email}
          </RNText>
        </View>
      </View>

      <SettingsGroup last>
        <SettingsRow
          testID={testId('settings', 'profileAccountId')}
          label="账户 ID"
          value={account.accountId === null ? '—' : formatAccountId(account.accountId)}
        />
        <SettingsRow
          testID={testId('settings', 'profileEmail')}
          label="关联邮箱"
          value={email.length > 0 ? email : '—'}
          dividerBefore
        />
        <SettingsRow testID={testId('settings', 'profileMethod')} label="登录方式" value="邮箱" dividerBefore />
      </SettingsGroup>

      {account.noticeKey === null ? null : (
        <RNText
          testID={testId('settings', 'accountNotice')}
          selectable
          style={[styles.rowDetail, { color: tokens.color.warning, paddingHorizontal: 16, paddingVertical: 8 }]}
        >
          {t(account.noticeKey)}
        </RNText>
      )}

      {/* 退出登录：整宽白卡、红字居中（旧版基准 dp[32,672][328,724]） */}
      <Pressable
        testID={testId('settings', 'accountLogout')}
        accessibilityRole="button"
        disabled={account.busy}
        onPress={() => {
          Alert.alert(t('auth.profile.logout'), '退出后本机会清除登录状态与账号缓存，其它设备不受影响。', [
            { text: '取消', style: 'cancel' },
            { text: t('auth.profile.logout'), style: 'destructive', onPress: account.onLogout },
          ])
        }}
        style={[styles.logoutCard, { backgroundColor: tokens.color.bg, opacity: account.busy ? 0.5 : 1 }]}
      >
        <RNText style={[styles.logoutText, { color: tokens.color.danger }]}>{t('auth.profile.logout')}</RNText>
      </Pressable>
    </>
  )
}

/* ── 子页：外观 ───────────────────────────────────────────────────────────── */

const THEME_OPTIONS: readonly {
  readonly pref: ThemePreference
  readonly label: string
  readonly testIdSuffix: string
  readonly Icon: IconRenderer
}[] = [
  { pref: 'light', label: '浅色', testIdSuffix: 'themeCardLight', Icon: IconLightOutline16 },
  { pref: 'dark', label: '深色', testIdSuffix: 'themeCardDark', Icon: IconDarkOutline16 },
  { pref: 'system', label: '跟随系统', testIdSuffix: 'themeCardSystem', Icon: IconFollowsystemOutline16 },
]

export function SettingsAppearancePage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const view = props.view
  const themeRow = view.preferenceRows.find((row) => row.id === 'theme') ?? null
  const currentTheme: ThemePreference | null =
    themeRow === null
      ? null
      : themeRow.valueKey === 'settings.preference.theme.light'
        ? 'light'
        : themeRow.valueKey === 'settings.preference.theme.dark'
          ? 'dark'
          : 'system'

  return (
    <SettingsGroup last>
      {/* 主题：两张一行 + 跟随系统整行（142×82 / 间距 12） */}
      <View style={styles.blockTop}>
        <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>主题</RNText>
      </View>
      <View style={styles.themeGrid}>
        {THEME_OPTIONS.map((option) => {
          const selected = currentTheme === option.pref
          const Icon = option.Icon
          return (
            <Pressable
              key={option.pref}
              testID={testId('settings', option.testIdSuffix)}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              onPress={() => props.onSelectTheme(option.pref)}
              style={({ pressed }) => [
                styles.themeOption,
                option.pref === 'system' ? styles.themeOptionWide : null,
                {
                  backgroundColor: selected ? tokens.color.selectorFill : tokens.color.bgElevated,
                  borderColor: selected ? tokens.color.selectorFill : tokens.color.border,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
            >
              <Icon size={20} color={tokens.color.text} />
              <RNText numberOfLines={1} style={[styles.themeOptionLabel, { color: tokens.color.text }]}>
                {option.label}
              </RNText>
            </Pressable>
          )
        })}
      </View>

      <CardDivider inset={0} />

      {/* 默认背景 */}
      <View style={styles.block}>
        <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>默认背景</RNText>
        <SectionNote inset={false}>新会话默认使用；单独设置过的会话不受影响</SectionNote>
        <View style={styles.actionsRow}>
          <Button
            testID={testId('settings', 'backgroundUpload')}
            label="上传"
            variant="secondary"
            size="l"
            disabled
            accessibilityHint="本版未接入聊天背景读写，暂不可用"
            onPress={() => undefined}
          />
          <Button
            testID={testId('settings', 'backgroundClear')}
            label="清除"
            variant="secondary"
            size="l"
            disabled
            accessibilityHint="本版未接入聊天背景读写，暂不可用"
            onPress={() => undefined}
          />
        </View>
      </View>

      <CardDivider inset={0} />

      {/* 字体 / 字号 / 预览 */}
      <View style={styles.block}>
        <RNText style={[styles.blockSubtitle, { color: tokens.color.textMuted }]}>字体</RNText>
        <View style={styles.fontRow}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>字号</RNText>
          <Pressable
            testID={testId('settings', 'fontReset')}
            accessibilityRole="button"
            disabled
            style={styles.inlineAction}
          >
            <IconRefreshOutline16 size={16} color={tokens.color.textMuted} />
            <RNText style={[styles.inlineActionLabel, { color: tokens.color.textMuted }]}>恢复默认</RNText>
          </Pressable>
        </View>
        <View style={styles.actionsRow}>
          <Button
            testID={testId('settings', 'fontPreview')}
            label="预览字体大小"
            variant="primary"
            size="l"
            disabled
            accessibilityHint="本版未接入对话字号读写，暂不可用"
            onPress={() => undefined}
          />
        </View>
        <View style={[styles.noteBox, { backgroundColor: tokens.color.bgSunken }]}>
          <RNText style={[styles.noteBoxText, { color: tokens.color.text }]}>
            拖动或点击下方滑块，调整对话中的文字大小。
          </RNText>
        </View>
      </View>
    </SettingsGroup>
  )
}

/* ── 子页：通用 ───────────────────────────────────────────────────────────── */

export function SettingsGeneralPage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const appUpdate = props.appUpdate ?? null
  const updateDialog = appUpdate === null ? null : buildUpdateDialogProps(appUpdate, t)
  const streamFlushRow = view.preferenceRows.find((row) => row.id === 'streamFlush') ?? null
  const updates = view.blocks.find((block) => block.id === 'updates') ?? null
  const otherRows = view.preferenceRows.filter((row) => row.id !== 'theme' && row.id !== 'streamFlush')

  return (
    <>
      <SettingsGroup>
        {/* 语言：本版只有中文档（`translateUntrusted` 只会回中文），所以「简体中文」是如实值 */}
        <SettingsRow
          testID={testId('settings', 'generalLanguage')}
          label="语言"
          valueNode={<ValuePill label="简体中文" testID={testId('settings', 'generalLanguagePill')} disabled onPress={() => undefined} />}
        />

        {/* 思考过程：内核里没有这份偏好，胶囊只显示旧版默认值并置灰，不假装可切换 */}
        <View>
          <CardDivider inset={0} />
          <View style={styles.block}>
            <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>思考过程</RNText>
            <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
              深度思考开启后，思考内容在消息里怎么显示；切换后立即对已打开的会话生效。
            </RNText>
            <ValuePill label="折叠" testID={testId('settings', 'generalThinkingPill')} disabled onPress={() => undefined} />
          </View>
        </View>

        {/* 回车键行为：同上 */}
        <View>
          <CardDivider inset={0} />
          <View style={styles.block}>
            <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>回车键行为</RNText>
            <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
              回车发送换行、或只换行靠发送按钮，按你的习惯选；手机软键盘的回车键会跟着变。
            </RNText>
            <ValuePill
              label="回车发送（Shift + 回车换行）"
              testID={testId('settings', 'generalEnterPill')}
              disabled
              onPress={() => undefined}
            />
          </View>
        </View>
      </SettingsGroup>

      {/* 流式刷新节奏 + 被夹取时的说明 */}
      <SettingsGroup title={t('settingDialogAsideGeneralOptionLabel')}>
        <SettingsRow
          icon={renderRowIcon(IconRefreshOutline16, tokens)}
          label={streamFlushRow === null ? t('settings.block.streamFlush.label') : t(streamFlushRow.labelKey)}
          value={
            streamFlushRow === null
              ? null
              : streamFlushRow.valueText === null
                ? t(streamFlushRow.valueKey)
                : t(streamFlushRow.valueKey).replace('{ms}', streamFlushRow.valueText)
          }
        />
        {view.clampNoticeKey === null ? null : (
          <View style={styles.cellNote}>
            <AppText variant="caption" tone="warning" selectable>
              {t(view.clampNoticeKey)}
            </AppText>
          </View>
        )}
        {otherRows.map((row, index) => (
          <SettingsRow
            key={row.id}
            dividerBefore={index > 0}
            label={t(row.labelKey)}
            value={row.valueText === null ? t(row.valueKey) : t(row.valueKey).replace('{ms}', row.valueText)}
          />
        ))}
      </SettingsGroup>

      {/* 应用更新：有 `appUpdate` 就复刻旧版 AppUpdateField，没有就如实说不可用 */}
      <SettingsGroup title={'应用更新'} last>
        {appUpdate === null ? (
          updates === null ? (
            <View style={styles.cell}>
              <AppText variant="caption" tone="muted" selectable>
                {t('settings.block.updates.label')}
              </AppText>
            </View>
          ) : (
            <BlockReasons block={updates} t={t} />
          )
        ) : (
          <AppUpdateField
            testID={testId('settings', 'appUpdate')}
            checkTestID={testId('settings', 'appUpdateCheck')}
            label={'应用更新'}
            versionLabel={'当前版本'}
            version={appUpdate.version}
            checkLabel="检查更新"
            busy={appUpdate.busy}
            onCheck={appUpdate.onCheck}
            dialog={updateDialog}
          />
        )}
      </SettingsGroup>
    </>
  )
}

/* ── 子页：语音 ───────────────────────────────────────────────────────────── */

export function SettingsVoicePage(_props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()

  return (
    <SettingsGroup last>
      {/* 朗读音色：内核没有语音引擎，右侧当前值如实为空（不编一个音色名） */}
      <SettingsRow
        testID={testId('settings', 'voiceName')}
        icon={renderRowIcon(IconMicOutline16, tokens)}
        label="朗读音色"
        value={null}
      />
      <View style={styles.cell}>
        <AppText variant="caption" tone="muted" selectable>
          本版未接入语音朗读引擎，暂无可选音色。
        </AppText>
      </View>
    </SettingsGroup>
  )
}

/* ── 子页：数据管理 ───────────────────────────────────────────────────────── */

/** 数据管理里那几颗「导入 / 导出 / 反馈」按钮的统一说明：能力没接，按钮置灰但说清原因 */
const DATA_ACTION_HINT = '本版未接入该通道，暂不可用'

export function SettingsDataPage(props: SettingsScreenProps): ReactNode {
  const tokens = useTokens()
  const { view, t } = props
  const blockOf = (id: SettingsBlockId): SettingsPanelBlock | null => view.blocks.find((block) => block.id === id) ?? null
  const feedback = blockOf('feedback')
  /**
   * 导入 / 导出这四颗按钮以前是硬编码 `disabled` —— 能力早就装好了（`features.history`），
   * 只是没人接线，所以整块「点不动」。现在经 `useDataManagement` 走真实链路：
   * 选文件 → 解压 → inspect → plan → commit（写入带 data-protection 保护点）。
   */
  const data = useDataManagement()
  const [linkText, setLinkText] = useState('')
  /**
   * 反馈：`features.feedback.preview/submit` 已在容器里装配（assembleFeatures），
   * 之前只是没人接。`integrity` 为 true 时同一个弹层直接展开「日志完整性自检」。
   */
  const runtime = useShellRuntime()
  const feedbackPorts = useMemo(() => readFeedbackPorts(runtime.container), [runtime.container])
  const [feedbackOpen, setFeedbackOpen] = useState({ open: false, integrity: false })

  return (
    <>
      {data.status === null ? null : (
        <View
          testID={testId('settings', 'dataActionStatus')}
          style={[
            styles.dataStatus,
            {
              backgroundColor:
                data.status.tone === 'ok'
                  ? tokens.color.selectorFill
                  : data.status.tone === 'busy'
                    ? tokens.color.selectorFill
                    : tokens.color.dangerBg,
            },
          ]}
        >
          <RNText
            selectable
            style={[
              styles.note,
              { color: data.status.tone === 'error' ? tokens.color.danger : tokens.color.text },
            ]}
          >
            {data.status.text}
          </RNText>
        </View>
      )}
      {/* 存储被阻止 / 版本过新：标题 + 说明 + 「数据没有丢失」。诊断信息，放在数据页最上面 */}
      {view.storage.block === null ? null : (
        <SettingsGroup>
          <View testID={testId('settings', 'storageBlockHint')} style={styles.cell}>
            <AppText variant="bodyStrong" tone="danger" selectable>
              {t(view.storage.block.titleKey)}
            </AppText>
            <AppText variant="caption" tone="danger" selectable>
              {t(view.storage.block.bodyKey)}
            </AppText>
            <AppText variant="caption" tone="ok" selectable>
              {t(view.storage.block.dataNotLostKey)}
            </AppText>
          </View>
        </SettingsGroup>
      )}

      <SettingsGroup>
        {/* 导入历史会话 */}
        <View style={styles.block}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>导入历史会话</RNText>
          <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
            导入历史会话时会先选择导入方式（合并 / 跳过已存在 / 整包覆盖），支持 DeepSeek 导出的 ZIP 文件。
          </RNText>
          <View style={styles.actionsRow}>
            <Button
              testID={testId('settings', 'importZipButton')}
              label={data.busy ? '处理中…' : '上传'}
              variant="secondary"
              size="l"
              disabled={!data.ready || data.busy}
              accessibilityHint={data.ready ? undefined : DATA_ACTION_HINT}
              onPress={data.importFromFile}
            />
          </View>
        </View>

        <CardDivider inset={0} />

        {/* 从链接导入 */}
        <View style={styles.block}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>从链接导入</RNText>
          <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
            粘贴 DeepSeek 导出的 ZIP 下载链接，由 App 直接下载后导入（仅 Android App 支持）。
          </RNText>
          <TextInput
            testID={testId('settings', 'importLinkInput')}
            value={linkText}
            onChangeText={setLinkText}
            placeholder="https://…/history.zip"
            placeholderTextColor={tokens.color.labelCaption}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={[styles.linkInput, { color: tokens.color.text, borderColor: tokens.color.border }]}
          />
          <View style={styles.actionsRow}>
            <Button
              testID={testId('settings', 'importLinkButton')}
              label={data.busy ? '处理中…' : '导入'}
              variant="secondary"
              size="l"
              disabled={!data.ready || data.busy || linkText.trim().length === 0}
              accessibilityHint={data.ready ? undefined : DATA_ACTION_HINT}
              onPress={() => data.importFromLink(linkText)}
            />
          </View>
        </View>

        <CardDivider inset={0} />

        {/* 导入分享会话 */}
        <View style={styles.block}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>导入分享会话</RNText>
          <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
            粘贴 DeepSeek 官方分享链接，导入后可在本机继续编辑
          </RNText>
          <View style={styles.actionsRow}>
            <Button
              testID={testId('settings', 'importShareButton')}
              label="导入"
              variant="secondary"
              size="l"
              disabled
              accessibilityHint="本版未内置 DeepSeek 分享链接解析，暂不可用；可改用上面的「上传」或「从链接导入」"
              onPress={() => undefined}
            />
          </View>
        </View>

        <CardDivider inset={0} />

        {/* 导出所有历史对话 */}
        <View style={styles.block}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>导出所有历史对话</RNText>
          <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
            当前没有可导出的对话
          </RNText>
          <View style={styles.actionsRow}>
            <Button
              testID={testId('settings', 'exportAllButton')}
              label={data.busy ? '打包中…' : '下载'}
              variant="secondary"
              size="l"
              disabled={!data.ready || data.busy}
              accessibilityHint={data.ready ? undefined : DATA_ACTION_HINT}
              onPress={data.exportAll}
            />
          </View>
        </View>

        <CardDivider inset={0} />

        {/* 反馈与日志 */}
        <View style={styles.block}>
          <RNText style={[styles.blockTitle, { color: tokens.color.text }]}>反馈与日志</RNText>
          <RNText selectable style={[styles.note, { color: tokens.color.textMuted }]}>
            提交问题反馈时会附上最近的操作日志（已在本机脱敏），不包含对话内容与 API Key
          </RNText>
          {feedback === null ? null : (
            <View style={styles.cellActionsBlock}>
              {feedback.reasonKey === null ? null : (
                <AppText variant="caption" tone="muted" selectable>
                  {t(feedback.reasonKey)}
                </AppText>
              )}
            </View>
          )}
          <View style={styles.actionsRow}>
            <Button
              testID={testId('settings', 'feedbackWrite')}
              label="写反馈"
              variant="secondary"
              size="l"
              disabled={feedbackPorts === null}
              accessibilityHint={feedbackPorts === null ? DATA_ACTION_HINT : undefined}
              onPress={() => setFeedbackOpen({ open: true, integrity: false })}
            />
            <Button
              testID={testId('settings', 'feedbackCheckLogs')}
              label="检查日志完整性"
              variant="secondary"
              size="l"
              disabled={feedbackPorts === null}
              accessibilityHint={feedbackPorts === null ? DATA_ACTION_HINT : undefined}
              onPress={() => setFeedbackOpen({ open: true, integrity: true })}
            />
          </View>
        </View>
      </SettingsGroup>

      {/* 数据保护（本地恢复点）*/}
      <SettingsGroup title={t('settings.block.dataProtection.label')} testID={itemTestId('settings', 'block', 'dataProtection')}>
        <View style={styles.cellActionsBlock}>
          <Button
            testID={itemTestId('settings', 'open', 'dataProtection')}
            label={t('settings.action.openProtection')}
            variant="secondary"
            size="m"
            onPress={props.onOpenDataProtection}
          />
        </View>
      </SettingsGroup>

      {/* 存储与迁移状态 */}
      <SettingsGroup title={t('settings.storage.title')} testID={itemTestId('settings', 'block', 'storage')}>
        <View testID={testId('settings', 'storageRows')}>
          {view.storage.rows.map((row, index) => (
            <SettingsRow
              key={row.id}
              dividerBefore={index > 0}
              testID={itemTestId('settings', 'storageRow', row.id)}
              label={t(row.labelKey)}
              value={row.valueText === null ? t(row.valueKey) : row.valueText}
              tone={row.tone}
              detail={row.detailText}
            />
          ))}
        </View>
        <View style={styles.cellActionsBlock}>
          <Button
            testID={itemTestId('settings', 'open', 'storage')}
            label={t('settings.action.openStorage')}
            variant="secondary"
            size="m"
            onPress={props.onOpenStorage}
          />
        </View>
      </SettingsGroup>

      {/* 反馈 / 日志自检弹层（数据页发起，故挂在数据页） */}
      <FeedbackSheet
        visible={feedbackOpen.open}
        onClose={() => setFeedbackOpen({ open: false, integrity: feedbackOpen.integrity })}
        ports={feedbackPorts}
        integrity={feedbackOpen.integrity}
      />

    </>
  )
}

/* ── 子页：公告栏 ─────────────────────────────────────────────────────────── */

export function SettingsAnnouncePage(_props: SettingsScreenProps): ReactNode {
  const announcements = useAnnouncements()

  return (
    <SettingsGroup last>
      <AnnouncementList
        items={announcements.items ?? []}
        onMarkRead={announcements.markRead}
        testID={testId('settings', 'announceList')}
      />
      <View style={styles.markAllRow}>
        <Button
          testID={testId('settings', 'announceMarkAll')}
          label="一键已读"
          variant="secondary"
          size="m"
          disabled={announcements.unread <= 0}
          onPress={announcements.markAllRead}
        />
      </View>
    </SettingsGroup>
  )
}

/* ── 危险动作确认弹窗 ─────────────────────────────────────────────────────── */

export function DangerConfirmDialog(props: SettingsScreenProps): ReactNode {
  const { view, t } = props
  const dialog = view.dangerDialog
  return (
    <Modal
      visible={dialog.visible}
      title={t(dialog.titleKey)}
      confirmLabel={t(dialog.confirmLabelKey)}
      cancelLabel={t(dialog.cancelLabelKey)}
      onConfirm={props.onConfirmDangerous}
      onRequestClose={props.onCancelDangerous}
      dismissible={false}
      testID={testId('settings', 'dangerDialog')}
    >
      <AppText variant="body" tone="danger" selectable>
        {t(dialog.bodyKey)}
      </AppText>
      <AppText variant="caption" tone="danger" selectable>
        {t(dialog.irreversibleKey)}
      </AppText>
      {dialog.unavailableReasonKey === null ? null : (
        <AppText variant="caption" tone="warning" selectable>
          {t(dialog.unavailableReasonKey)}
        </AppText>
      )}
      <Button
        testID={testId('settings', 'dangerAcknowledge')}
        label={t(dialog.acknowledgeLabelKey)}
        variant={dialog.acknowledged ? 'secondary' : 'ghost'}
        size="m"
        onPress={() => props.onAcknowledgeIrreversible(!dialog.acknowledged)}
      />
    </Modal>
  )
}

/** 供路由页复用的度量（页面自己画内容时可对齐卡片边距） */
export const SETTINGS_PAGE_PADDING_H = SETTINGS_CONTENT_PADDING_H

const styles = StyleSheet.create({
  group: {
    flexShrink: 0,
    marginBottom: GROUP_GAP,
  },
  groupTitle: {
    marginLeft: GROUP_TITLE_INSET,
    marginBottom: GROUP_TITLE_GAP,
    fontSize: 13,
    lineHeight: 20,
    fontWeight: '500',
  },
  card: {
    flexShrink: 0,
    paddingHorizontal: CARD_PADDING_H,
    overflow: 'hidden',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  /** 行上沿的叠层分隔线：脱离文档流，所以带线的行与不带线的行同高（56） */
  dividerOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: ROW_MIN_HEIGHT,
  },
  /** 可点行的外层：分隔线叠层与行内容同在其中，让分隔线那一像素也在点击区里 */
  rowTouch: {
    flexShrink: 0,
  },
  rowWithDetail: {
    paddingVertical: 12,
    alignItems: 'flex-start',
  },
  rowIcon: {
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: ICON_SIZE,
    height: ICON_SIZE,
    marginRight: ICON_GAP,
  },
  rowMain: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: 'column',
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 22,
  },
  rowLabel: {
    flexShrink: 1,
    maxWidth: '65%',
    fontSize: 16,
    lineHeight: 22,
  },
  rowValue: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    marginLeft: 10,
    fontSize: 15,
    lineHeight: 20,
    textAlign: 'right',
  },
  rowValueSlot: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  rowSpacer: {
    flexGrow: 1,
    flexShrink: 1,
  },
  rowDetail: {
    marginTop: 4,
    fontSize: 13,
    lineHeight: 20,
  },
  chevron: {
    marginLeft: CHEVRON_GAP,
  },
  note: {
    marginTop: 4,
    fontSize: 13,
    lineHeight: 20,
  },
  banner: {
    gap: metrics.space.xs,
    paddingVertical: metrics.space.xs,
  },
  cell: {
    flexShrink: 0,
    paddingVertical: 12,
    gap: 4,
  },
  cellNote: {
    paddingBottom: 12,
  },
  cellActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
  },
  cellActionsBlock: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    paddingVertical: 12,
    gap: 8,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
    marginTop: 8,
  },
  block: {
    paddingVertical: 14,
    gap: 6,
  },
  blockTop: {
    paddingTop: 12,
  },
  blockTitle: {
    fontSize: 16,
    lineHeight: 22,
  },
  blockSubtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  themeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: THEME_OPTION_GAP,
    paddingTop: 10,
    paddingBottom: 14,
  },
  themeOption: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 140,
    height: THEME_OPTION_HEIGHT,
    borderWidth: 1,
    borderRadius: THEME_OPTION_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  themeOptionWide: {
    flexBasis: '100%',
    minWidth: '100%',
  },
  themeOptionLabel: {
    fontSize: 14,
    lineHeight: 22,
    textAlign: 'center',
  },
  fontRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 40,
  },
  inlineAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    height: 38,
  },
  inlineActionLabel: {
    fontSize: 15,
    lineHeight: 20,
  },
  noteBox: {
    marginTop: 8,
    padding: 14,
    borderRadius: 12,
  },
  noteBoxText: {
    fontSize: 16,
    lineHeight: 26,
  },
  pillRowRight: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 6,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: PILL_HEIGHT,
    paddingHorizontal: 16,
    borderRadius: metrics.radius.pill,
    maxWidth: '100%',
  },
  pillLabel: {
    flexShrink: 1,
    fontSize: 15,
    lineHeight: 20,
  },
  dataStatus: {
    marginHorizontal: 16,
    marginBottom: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
  },
  linkInput: {
    marginHorizontal: 16,
    marginTop: 10,
    height: 44,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  profileHead: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 20,
    gap: 14,
  },
  profileAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileAvatarText: {
    fontSize: 22,
    lineHeight: 28,
    fontWeight: '600',
  },
  profileHeadText: {
    flex: 1,
    minWidth: 0,
  },
  profileName: {
    fontSize: 17,
    lineHeight: 24,
    fontWeight: '600',
  },
  profileSub: {
    fontSize: 14,
    lineHeight: 20,
  },
  logoutCard: {
    marginTop: 16,
    height: 52,
    borderRadius: CARD_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoutText: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '500',
  },
  unreadSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginLeft: 10,
  },
  /**
   * 未读数字。不能复用 `rowValue`：那个样式 `flexGrow: 1` + 右对齐，会把数字撑到槽的最右端，
   * 红点就被留在左边、和数字分家。旧版是「● 2」紧挨着一起靠右，数字只占自己的宽度。
   */
  unreadCount: {
    fontSize: 15,
    lineHeight: 20,
  },
  socialSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  markAllRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    paddingTop: 16,
    paddingBottom: 16,
  },
  dangerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: ROW_MIN_HEIGHT,
    paddingVertical: 12,
    gap: 8,
  },
  dangerText: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: 'column',
    gap: 4,
    paddingRight: 8,
  },
  dangerLabel: {
    fontSize: 16,
    lineHeight: 22,
  },
})
