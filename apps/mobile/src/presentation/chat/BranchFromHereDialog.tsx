/**
 * 消息上的「从这里分支」入口 + 确认弹层（W14-04 子项 E 的接线层）。
 *
 * 流程：点「从这里分支」→ 弹层（显示带入 N 条 / **之后的 M 条不会带入**）→ 确认 →
 * 调注入的 `createBranch`（装配层用 W13-05 的 `forkSession`）→ 成功则 `onCreated(新会话 id)`，
 * 由调用方把路由跳到新会话。
 *
 * 为什么创建与跳转分开：本包只被允许动 `presentation/chat/**`，路由（`apps/mobile/app/**`）
 * 不在改动范围；把 `onCreated` 留成回调，路由接线就是一行 `router.push`，且不引入
 * 「组件里直接 push」这种只能在真机上验证的耦合。
 *
 * 数字（kept / dropped）只来自 `branchConfirmView` → `branchPointOf`。组件不数、不猜。
 * 失败时**不关闭**弹层：关掉之后用户不知道分支没建成，会以为自己点漏了。
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { BranchFromHereSheet, CopyChip, CHAT_TOOL_IDS } from '@jingluo/ui-native'

import type { Session } from '../../../../../src/services/contracts/chat.js'
import { branchConfirmView, chatRichText } from './chatRichViewModel.js'

/** 分支创建结果（装配层把 `forkSession` 的 `SessionResult` 映射成这个形状）。 */
export interface BranchCreationResult {
  readonly ok: boolean
  /** 成功时的新会话 id */
  readonly sessionId?: string
  /** 失败原因（人话；直接进弹层） */
  readonly reason?: string
}

export interface BranchFromHereDialogProps {
  readonly visible: boolean
  /** 源会话（分叉点由它 + `atMessageId` 决定） */
  readonly session: Session
  /** 分叉锚点（父会话里的原 messageId） */
  readonly atMessageId: string
  readonly createBranch: (input: {
    readonly sessionId: string
    readonly atMessageId: string
  }) => Promise<BranchCreationResult>
  /** 创建成功后跳转到新会话 */
  readonly onCreated: (sessionId: string) => void
  readonly onCancel: () => void
}

export function BranchFromHereDialog(props: BranchFromHereDialogProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const view = useMemo(
    () => branchConfirmView(props.session, props.atMessageId),
    [props.session, props.atMessageId]
  )

  const confirm = useCallback(async (): Promise<void> => {
    if (busy) {
      return
    }
    setBusy(true)
    setFailure(null)
    const result = await props.createBranch({
      sessionId: props.session.id,
      atMessageId: props.atMessageId,
    })
    setBusy(false)
    if (result.ok && result.sessionId !== undefined) {
      props.onCreated(result.sessionId)
      return
    }
    setFailure(chatRichText('chat.branch.failed', { reason: result.reason ?? '' }))
  }, [busy, props])

  return (
    <BranchFromHereSheet
      visible={props.visible}
      title={view.title}
      message={failure === null ? view.message : `${view.message}\n${failure}`}
      keptMessage={view.keptMessage}
      droppedMessage={view.droppedMessage}
      confirmLabel={view.confirmLabel}
      cancelLabel={view.cancelLabel}
      confirmable={view.confirmable}
      busy={busy}
      onConfirm={() => void confirm()}
      onCancel={props.onCancel}
    />
  )
}

export interface BranchFromHereEntryProps {
  readonly onPress: () => void
  readonly disabled?: boolean
}

/** 消息操作行里的「从这里分支」小入口。 */
export function BranchFromHereEntry(props: BranchFromHereEntryProps): ReactNode {
  return (
    <CopyChip
      testID={CHAT_TOOL_IDS.branchFromHere}
      label={chatRichText('chat.branch.fromHere')}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  )
}
