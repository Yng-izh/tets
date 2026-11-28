/**
 * 输入区附件托盘（W14-04 子项 D 的接线层）。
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
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import * as DocumentPicker from 'expo-document-picker'

import { AppText, AttachmentChip, CHAT_TOOL_IDS, useTokens } from '@jingluo/ui-native'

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
  readonly parseDocument: (picked: PickedDocument) => Promise<{ readonly text: string }>
  /** 「移除并发送」之后真的发送（剩下的是已过滤的草稿） */
  readonly onSend: (remaining: readonly DraftAttachment[]) => void
  /** 覆盖文件选择器（测试 / 其它平台）；缺省走 `expo-document-picker` */
  readonly pickDocument?: () => Promise<PickedDocument | null>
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

export function AttachmentTray(props: AttachmentTrayProps): ReactNode {
  const tokens = useTokens()
  const [views, setViews] = useState<Readonly<Record<string, AttachmentView>>>({})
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
      props.onDraftsChange([...props.drafts, draft])
      setView(attachmentId, attachmentView({ name: picked.name, phase: 'parsing' }))
      try {
        const parsed = await props.parseDocument(picked)
        setView(attachmentId, attachmentView({ name: picked.name, phase: 'parsed', chars: parsed.text.length }))
      } catch (error) {
        // 只把这一条标成失败：草稿保留（用户还能决定移除或换文件），正文与其它附件不受影响
        setView(attachmentId, attachmentView({ name: picked.name, phase: 'failed', error }))
      }
    } finally {
      setBusy(false)
    }
  }

  const removeAndSend = (): void => {
    const remaining = removeAndSendDrafts(props.drafts, view)
    props.onDraftsChange(remaining)
    props.onSend(remaining)
  }

  return (
    <View style={{ gap: tokens.space.xs }}>
      {view.blockedMessage === null ? null : (
        <AppText variant="caption" tone="danger" selectable>
          {view.blockedMessage}
        </AppText>
      )}
      {props.drafts.length === 0 ? null : (
        <View style={[styles.chips, { gap: tokens.space.sm }]}>
          {props.drafts.map((draft) => {
            const state = views[draft.attachmentId] ?? attachmentView({ name: draft.name, phase: 'parsed' })
            return (
              <AttachmentChip
                key={draft.attachmentId}
                name={draft.name}
                phase={state.phase}
                label={state.label}
                tone={state.tone}
              />
            )
          })}
        </View>
      )}
      <View style={[styles.row, { gap: tokens.space.md }]}>
        {view.showAttachButton ? (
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
    </View>
  )
}

const styles = StyleSheet.create({
  chips: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center' },
})
