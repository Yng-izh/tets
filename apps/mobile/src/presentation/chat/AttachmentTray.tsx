/**
 * 输入区附件托盘（W14-04 子项 D 的接线层）—— 本轮把「卡片本体」换成逐属性复刻的 `FileCard`，
 * 并补上附件独有的两件东西：`partial` 态的黄色告警角标与点卡片弹出的详情浮层。
 *
 * 真源（只读）：`src/components/attachments/Attachments.module.css`(248 行) +
 * `src/components/files/FileCard.module.css`(255 行) + `src/components/files/FileIcon.tsx`(133 行)。
 * 卡片本体的每一个属性在 `packages/ui-native/src/chat/FileCard.tsx` 里逐条注明行号；
 * 本文件只负责 `Attachments.module.css` 的那几段：`.list`(11-37) / `.warnCorner`(52-73) /
 * `.panel`(81-203) 与列表的负偏移收口（`.list` 的 `padding: 6px 6px 0 0`，`:15-16`）。
 *
 * 四件事，每件都对应一条上游口径：
 *
 * 1. **选文件 → 三态**（解析中 / 解析完成 / 解析失败）：选完立刻插一条 `parsing` 的条目，
 *    再等 `parseDocument` 的 promise 落定改状态。`await` 期间禁用附件按钮，
 *    避免用户连点两次同一份 20MB 的 PDF。
 *
 * 2. **失败按类型给文案**：五类（加密 / 损坏 / 不支持 / 无解析能力 / 超限）的分派在
 *    ViewModel 的 `attachmentView()` 里，本组件只显示它给的那一句 —— 所以界面上永远不会
 *    出现笼统的「解析失败」。PDF 走的是 `no-capability` 那一档（当前构建确实没有 PDF 解析器）。
 *
 * 3. **官方渠道按钮结构上不出现**：`showAttachButton === false` 时**根本不渲染**那个按钮
 *    （不是 disabled、不是灰掉）。灰按钮仍然暗示「有这条路」，用户会一直点它。
 *    但**历史残留的草稿附件仍然渲染**，并给出唯一出路「移除并发送」——
 *    只拦不给路，用户就卡在「发不出去也删不掉」的死角里（#813 / #978 的原始事故形态）。
 *
 * 4. 解析抛错时**只影响这一条附件**：错误被就地吃成 `failed` 状态，不冒泡、不清空草稿、
 *    不影响正文（#955 的同一条纪律在输入区的对应面）。
 */
import { useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native'
import * as DocumentPicker from 'expo-document-picker'

import {
  AppText,
  CHAT_TOOL_IDS,
  FileCard,
  IconButton,
  IconCloseFill14,
  IconWarningOutline16,
  fileCardDescription,
  useTokens,
  type FileCardStatus,
} from '@jingluo/ui-native'

import type { DraftAttachment } from '../../../../../src/features/attachments/index.js'
import {
  attachmentView,
  chatRichText,
  composerAttachmentView,
  removeAndSendDrafts,
  type AttachmentView,
} from './chatRichViewModel.js'

/** 选中的文件（只带「选出来」的元数据，字节由装配层按 uri 去读）。 */
export interface PickedDocument {
  readonly uri: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
}

export interface AttachmentTrayProps {
  /** 渠道标识（`services/api/providers.ts` 的原始 kind、`ChannelKind` 或 `deepseek-official` 都收；也可传 `channel` 别名） */
  readonly providerKind?: string
  readonly channel?: string
  readonly drafts: readonly DraftAttachment[]
  readonly onDraftsChange: (next: readonly DraftAttachment[]) => void
  /**
   * 解析注入：真实实现由装配层用 W13-04 的 `parsers`（txt / docx 真解析、pdf 明确失败）提供。
   * 抛出的错误必须是 `AttachmentParseError`，失败分类才判得出来。
   */
  readonly parseDocument: (picked: PickedDocument, attachmentId: string) => Promise<{ readonly text: string }>
  /** 「移除并发送」之后真的发送（剩下的是已过滤的草稿） */
  readonly onSend: (remaining: readonly DraftAttachment[]) => void
  /** 覆盖文件选择器（测试 / 其它平台）；缺省走 `expo-document-picker` */
  readonly pickDocument?: () => Promise<PickedDocument | null>
  /**
   * 输入框里的回形针要触发同一个「选文件」：托盘把自己的 `pick` 挂到这个 ref 上，
   * 回形针只调用它（选择、草稿、解析状态仍然只有托盘一个持有者）。
   */
  readonly pickerRef?: { current: (() => void) | null }
  /** 触发器由外层（输入框工具栏的回形针）接管时置 true：托盘只管草稿卡片 / 详情 / 提示，不再自带文字「附件」按钮（旧版没有这一行） */
  readonly hideAttachButton?: boolean
}

/** 默认选择器：`expo-document-picker`（依赖已在 apps/mobile/package.json 里）。 */
export const pickDocumentWithSystemPicker = async (): Promise<PickedDocument | null> => {
  const result = await DocumentPicker.getDocumentAsync({
    type: '*/*',
    copyToCacheDirectory: true,
    multiple: false,
  })
  if (result.canceled) {
    return null
  }
  const asset = result.assets[0]
  if (asset === undefined) {
    return null
  }
  return {
    uri: asset.uri,
    name: asset.name,
    mimeType: asset.mimeType ?? 'application/octet-stream',
    size: asset.size ?? 0,
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 列表与详情浮层的尺寸常量（旧版写死，令牌阶梯里没有对应档的那些）
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 列表内边距 `6px 6px 0 0`（`Attachments.module.css:16`）。**这 6px 不是装饰**：
 * 告警角标是 `top/right: -6px` 的负偏移（`:54-55`），靠这里的 padding 才能收进可视区，
 * 否则卡片右上角会顶出容器、在横向不可滚动的列表里被裁掉一半。
 */
const LIST_PADDING_TOP = 6
const LIST_PADDING_RIGHT = 6
/** 详情浮层定宽 300（`Attachments.module.css:85` `width: 300px`） */
const PANEL_WIDTH = 300
/** 视口左右余量 32（`:86` `max-width: calc(100vw - 32px)`） */
const PANEL_VIEWPORT_GUTTER = 32
/**
 * 面板圆角 14（`:89` `border-radius: 14px`）。旧版这里**写死** 14，不是令牌档
 * （`radius.panel`=12 / `radius.lg`=16 都不是它），所以照抄字面值并注明，不硬塞进某一档。
 */
const PANEL_RADIUS = 14
/** 面板最大高度：旧版靠 `overflow-y: auto` 顶住长内容，RN 用 `maxHeight = 屏高 × 0.6` 等价 */
const PANEL_MAX_HEIGHT_RATIO = 0.6
/** 面板标题两行截断（`:107-110` `-webkit-line-clamp: 2`）→ `numberOfLines={2}` */
const PANEL_TITLE_LINES = 2
/** 面板标题行高 20（`:111-113` `font-size: 14px; line-height: 20px; font-weight: 500`） */
const PANEL_TITLE_LINE_HEIGHT = 20
/** 原始文本块 11/16（`:148-157` `.raw`）：字号 11 与行高 16 在阶梯里都没有对应档 */
const RAW_FONT_SIZE = 11
const RAW_LINE_HEIGHT = 16
/** 原始文本块内边距 6/8（同一条 `.raw` 的 `padding: 6px 8px`）与圆角 8（`border-radius: 8px`） */
const RAW_PADDING_VERTICAL = 6
const RAW_PADDING_HORIZONTAL = 8
/** 警告行图标列高 20（`:183-190` `.warningIcon` `height: 20px; margin-right: 6px`） */
const WARNING_ICON_HEIGHT = 20
const WARNING_ICON_MARGIN_RIGHT = 6

/** 视图三态 → 卡片状态（旧版 `AttachmentCard.tsx:37-44` `CARD_STATUS` 去掉上传那两档） */
const cardStatusOf = (view: AttachmentView): FileCardStatus => {
  if (view.phase === 'parsing') {
    return 'parsing'
  }
  return view.phase === 'parsed' ? 'done' : 'failed'
}

/**
 * 详情浮层（`Attachments.module.css:81-203` `.panel` 一段）。
 *
 * 旧版是 portal 到 `body` 的 fixed popover（锚在卡片旁）；RN 里没有「相对某个组件定位的浮层」
 * 这种原语，等价物是 `Modal` + 居中的定宽面板：视口边缘收口 → `maxWidth = 屏宽 - 32`，
 * 长内容 → `maxHeight + ScrollView`，点外部/Esc 关闭 → 遮罩 `onPress` 与 `onRequestClose`。
 *
 * 内容严格按 §3.5「不展示文档全文」：标题 + 元信息（类型 / 大小）+ 失败原因 + 技术原文 +
 * 警告列表。**动作行（重新解析 / 移除）没搬**：i18n 片段 `w14-04` 没有 `attachRetry` /
 * `attachRemove` 键，而组件不许自拼中文、也不许改 i18n 键（见 gaps）。
 */
function AttachmentDetailPanel(props: {
  readonly visible: boolean
  readonly name: string
  readonly meta: string
  /** 失败原因（人话，直接来自 ViewModel，绝不笼统） */
  readonly failureTitle?: string
  /** 解析器抛出的技术原文（`:148-168` `.raw` / `.rawLabel` / `.rawText`） */
  readonly rawText?: string
  /** 警告列表文案：VM 目前还没有这一项（旧版 `attachmentWarnings()`），拿到就传 */
  readonly warnings?: readonly string[]
  readonly warningsTitle?: string
  readonly closeLabel: string
  readonly onClose: () => void
}): ReactElement {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const warnings = props.warnings ?? []
  const panelWidth = Math.min(PANEL_WIDTH, windowWidth - PANEL_VIEWPORT_GUTTER)
  const shadow = tokens.shadow.popover
  return (
    <Modal
      visible={props.visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={props.onClose}
    >
      {/* 遮罩：点外部关闭（旧版 `useDismiss` 的等价物） */}
      <View style={styles.panelLayer}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay }]}
          onPress={props.onClose}
          accessibilityRole="button"
          accessibilityLabel={props.closeLabel}
        />
        <View
          style={[
            styles.panel,
            {
              width: panelWidth,
              maxHeight: windowHeight * PANEL_MAX_HEIGHT_RATIO,
              // 对应旧版 Attachments.module.css:88-91：12 内边距 / 14 圆角 / --dsw-specific-menu 底 / --dsw-shadow-lv3
              padding: tokens.space.md,
              borderRadius: PANEL_RADIUS,
              backgroundColor: tokens.color.bgLayer3,
              shadowColor: shadow.shadowColor,
              shadowOffset: shadow.shadowOffset,
              shadowOpacity: shadow.shadowOpacity,
              shadowRadius: shadow.shadowRadius,
              elevation: shadow.elevation,
            },
          ]}
          accessibilityRole="alert"
        >
          <ScrollView>
            {/* 对应旧版 Attachments.module.css:97-119 `.header` / `.title` / `.header button` */}
            <View style={styles.panelHeader}>
              <Text
                numberOfLines={PANEL_TITLE_LINES}
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: tokens.type.ui.fontSize,
                  lineHeight: PANEL_TITLE_LINE_HEIGHT,
                  fontWeight: '500',
                  color: tokens.color.text,
                }}
              >
                {props.name}
              </Text>
              <View style={{ marginLeft: tokens.space.sm }}>
                <IconButton
                  size="xs"
                  tone="primary"
                  accessibilityLabel={props.closeLabel}
                  onPress={props.onClose}
                >
                  <IconCloseFill14 size={14} color={tokens.color.text} />
                </IconButton>
              </View>
            </View>

            {/* 对应旧版 Attachments.module.css:121-127 `.meta`：12/18、三级文字 */}
            <Text style={[tokens.type.caption, styles.panelMeta, { color: tokens.color.textMuted }]}>
              {props.meta}
            </Text>

            {/* 对应旧版 Attachments.module.css:137-157 `.failure` / `.failureTitle` / `.raw` */}
            {props.failureTitle === undefined ? null : (
              <View style={{ marginTop: tokens.space.xxs }}>
                <Text
                  style={{
                    marginTop: tokens.space.xs,
                    fontSize: tokens.type.chip.fontSize,
                    lineHeight: tokens.type.chip.lineHeight,
                    color: tokens.color.danger,
                  }}
                >
                  {props.failureTitle}
                </Text>
                {props.rawText === undefined ? null : (
                  <View
                    style={{
                      marginTop: tokens.space.sm - 2,
                      paddingVertical: RAW_PADDING_VERTICAL,
                      paddingHorizontal: RAW_PADDING_HORIZONTAL,
                      borderRadius: tokens.radius.item,
                      backgroundColor: tokens.color.inputFill,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: RAW_FONT_SIZE,
                        lineHeight: RAW_LINE_HEIGHT,
                        color: tokens.color.textMuted,
                      }}
                    >
                      {props.rawText}
                    </Text>
                  </View>
                )}
              </View>
            )}

            {/* 对应旧版 Attachments.module.css:170-196 `.warningList` / `.warning` / `.warningIcon` / `.warningText` */}
            {warnings.length === 0 ? null : (
              <View>
                <Text
                  style={[
                    tokens.type.caption,
                    { marginTop: tokens.space.md, fontWeight: '500', color: tokens.color.textSecondary },
                  ]}
                >
                  {props.warningsTitle ?? ''}
                </Text>
                {warnings.map((warning, index) => (
                  <View key={`${index}:${warning}`} style={[styles.warningRow, { marginTop: tokens.space.sm - 2 }]}>
                    <View
                      style={{
                        height: WARNING_ICON_HEIGHT,
                        alignItems: 'center',
                        marginRight: WARNING_ICON_MARGIN_RIGHT,
                      }}
                    >
                      <IconWarningOutline16 size={16} color={tokens.palette.amber500} />
                    </View>
                    <Text
                      style={[
                        tokens.type.chip,
                        { flex: 1, minWidth: 0, color: tokens.color.textSecondary },
                      ]}
                    >
                      {warning}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}

export function AttachmentTray(props: AttachmentTrayProps): ReactNode {
  const tokens = useTokens()
  const [views, setViews] = useState<Readonly<Record<string, AttachmentView>>>({})
  /** 每条附件的原始字节数：副标题「扩展名 大小」要用（草稿本身不带 size，选文件那一刻记下来） */
  const [sizes, setSizes] = useState<Readonly<Record<string, number>>>({})
  /** 解析失败的技术原文：只给详情浮层的 `.raw` 块看（§3.5：不展示正文，展示「为什么读不出」） */
  const [rawTexts, setRawTexts] = useState<Readonly<Record<string, string>>>({})
  /** 当前展开详情的附件 id（旧版 `AttachmentPanel` 的 `open` 局部态） */
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const counter = useRef(0)

  const effectiveProviderKind = props.providerKind ?? props.channel ?? 'unknown'
  const view = useMemo(
    () => composerAttachmentView({ providerKind: effectiveProviderKind, drafts: props.drafts }),
    [effectiveProviderKind, props.drafts]
  )

  const setView = (attachmentId: string, next: AttachmentView): void => {
    setViews((current) => ({ ...current, [attachmentId]: next }))
  }

  const pick = async (): Promise<void> => {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      const picked = await (props.pickDocument ?? pickDocumentWithSystemPicker)()
      if (picked === null) {
        return
      }
      counter.current += 1
      const attachmentId = `att-draft-${counter.current}`
      const draft: DraftAttachment = {
        attachmentId,
        name: picked.name,
        kind: 'document',
        readable: true,
      }
      setSizes((current) => ({ ...current, [attachmentId]: picked.size }))
      props.onDraftsChange([...props.drafts, draft])
      setView(attachmentId, attachmentView({ name: picked.name, phase: 'parsing' }))
      try {
        const parsed = await props.parseDocument(picked, attachmentId)
        setView(attachmentId, attachmentView({ name: picked.name, phase: 'parsed', chars: parsed.text.length }))
      } catch (error) {
        // 只把这一条标成失败：草稿保留（用户还能决定移除或换文件），正文与其它附件不受影响
        setView(attachmentId, attachmentView({ name: picked.name, phase: 'failed', error }))
        setRawTexts((current) => ({
          ...current,
          [attachmentId]: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }))
      }
    } finally {
      setBusy(false)
    }
  }

  if (props.pickerRef !== undefined) {
    props.pickerRef.current = () => {
      void pick()
    }
  }

  const removeAndSend = (): void => {
    const remaining = removeAndSendDrafts(props.drafts, view)
    props.onDraftsChange(remaining)
    props.onSend(remaining)
  }

  /** 单条移除（卡片右上角圆钮 / 详情浮层里的移除）：不发送，只把这一条从草稿里摘掉 */
  const removeDraft = (attachmentId: string): void => {
    props.onDraftsChange(props.drafts.filter((draft) => draft.attachmentId !== attachmentId))
    setViews((current) => {
      const next = { ...current }
      delete next[attachmentId]
      return next
    })
    setSizes((current) => {
      const next = { ...current }
      delete next[attachmentId]
      return next
    })
    setRawTexts((current) => {
      const next = { ...current }
      delete next[attachmentId]
      return next
    })
    setOpenId((current) => (current === attachmentId ? null : current))
  }

  const stateOf = (draft: DraftAttachment): AttachmentView =>
    views[draft.attachmentId] ?? attachmentView({ name: draft.name, phase: 'parsed' })

  const openDraft = props.drafts.find((draft) => draft.attachmentId === openId)
  const openView = openDraft === undefined ? null : stateOf(openDraft)

  return (
    <View style={{ gap: tokens.space.xs }}>
      {view.blockedMessage === null ? null : (
        <AppText variant="caption" tone="danger" selectable>
          {view.blockedMessage}
        </AppText>
      )}
      {/* 对应旧版 Attachments.module.css:11-33 `.list`（换行排列、顶端对齐、右/上各留 6 收住 -6px 角标）；
          逐个卡片的 10px 间距（`:31-33` `.list > * { margin: 0 10px 10px 0 }`）在这里用 gap 表达 */}
      {props.drafts.length === 0 ? null : (
        <View
          style={[
            styles.list,
            {
              gap: tokens.space.gap,
              paddingTop: LIST_PADDING_TOP,
              paddingRight: LIST_PADDING_RIGHT,
            },
          ]}
        >
          {props.drafts.map((draft) => {
            const state = stateOf(draft)
            return (
              <FileCard
                key={draft.attachmentId}
                testID={CHAT_TOOL_IDS.attachmentChip}
                name={draft.name}
                description={fileCardDescription(draft.name, sizes[draft.attachmentId])}
                status={cardStatusOf(state)}
                statusText={state.label}
                // 解析中：VM 还没有百分比（旧版 `parsePercent(view.progress)`），走不确定态来回滑
                progress={state.phase === 'parsing' ? null : undefined}
                onPress={() => setOpenId(draft.attachmentId)}
                expanded={openId === draft.attachmentId}
                onRemove={() => removeDraft(draft.attachmentId)}
                removeLabel={chatRichText('chat.attachment.remove')}
                accessibilityLabel={draft.name}
              />
            )
          })}
        </View>
      )}
      <View style={[styles.row, { gap: tokens.space.md }]}>
        {view.showAttachButton && props.hideAttachButton !== true ? (
          <Pressable
            testID={CHAT_TOOL_IDS.attachmentAttach}
            onPress={() => void pick()}
            disabled={busy}
            hitSlop={tokens.control.hitSlop}
            accessibilityRole="button"
            accessibilityLabel={chatRichText('chat.attachment.attach')}
            accessibilityState={{ disabled: busy }}
          >
            <AppText variant="caption" tone={busy ? 'muted' : 'secondary'}>
              {chatRichText('chat.attachment.attach')}
            </AppText>
          </Pressable>
        ) : null}
        {view.showRemoveAndSend ? (
          <Pressable
            testID={CHAT_TOOL_IDS.attachmentRemoveAndSend}
            onPress={removeAndSend}
            hitSlop={tokens.control.hitSlop}
            accessibilityRole="button"
            accessibilityLabel={view.removeAndSendLabel}
          >
            <AppText variant="caption" tone="danger">
              {view.removeAndSendLabel}
            </AppText>
          </Pressable>
        ) : null}
      </View>
      {openDraft === undefined || openView === null ? null : (
        <AttachmentDetailPanel
          visible
          name={openDraft.name}
          meta={fileCardDescription(openDraft.name, sizes[openDraft.attachmentId])}
          failureTitle={openView.phase === 'failed' ? openView.label : undefined}
          rawText={rawTexts[openDraft.attachmentId]}
          closeLabel={chatRichText('chat.branch.cancel')}
          onClose={() => setOpenId(null)}
        />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 Attachments.module.css:11-17 `.list`
  list: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start' },
  row: { flexDirection: 'row', alignItems: 'center' },
  // 详情浮层的居中层（旧版是 portal 到 body 的 fixed popover，RN 用 Modal 居中承接）
  panelLayer: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  // 对应旧版 Attachments.module.css:81-95 `.panel`
  panel: { overflow: 'hidden' },
  // 对应旧版 Attachments.module.css:97-101 `.header`（顶端对齐、两端分开）
  panelHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  // 对应旧版 Attachments.module.css:121-127 `.meta`
  panelMeta: { marginTop: 2 },
  // 对应旧版 Attachments.module.css:176-181 `.warning`（顶端对齐）
  warningRow: { flexDirection: 'row', alignItems: 'flex-start' },
})
