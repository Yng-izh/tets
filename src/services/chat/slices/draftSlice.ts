/**
 * 草稿域切片（W8-05）：输入框草稿 → 待发送消息的桥。
 *
 * 为什么单独一片：草稿状态在 `drafts.ts` 自己的 zustand 实例里（`useDrafts`），不属会话状态；
 * 而「把草稿变成一条待发送消息」要同时读附件上传任务表、写待保存原件（`pendingFiles`）、
 * 成功后清草稿——这三件事以前散在 `sendMessage` 里，请求生命周期的代码把草稿细节也一起卷了进来。
 *
 * 这里只做「取草稿并校验 → 登记待保存原件 → 释放草稿」；真正的请求由
 * `orchestrators/streamOrchestrator.ts` 发起，本切片不认识网络与流。
 */
import { useUploads } from '../../attachments.js'
import { clearSentDraft, getDraft, prepareDraftMessage } from '../drafts.js'
import type { FileAttachment } from '../types.js'
import type { ChatRuntime } from './runtime.js'

export type DraftSlicePorts = {
  runtime: ChatRuntime
}

/** 校验通过的待发送内容：正文已 trim，附件都拿到了 serverId 与本地原件 */
export type PreparedDraft = {
  text: string
  files: (FileAttachment & { serverId: string; blob: Blob })[]
}

export const createDraftSlice = (ports: DraftSlicePorts) => {
  const { runtime } = ports

  /**
   * 取并校验草稿：没有内容、或还有附件没上传成功时返回 null（调用方据此拒绝发送）。
   * 规则本身在 `drafts.ts`（发送按钮与实际提交共用同一份判断），这里只负责把两个状态源接起来。
   */
  const prepareDraft = (targetSessionId: string | null): PreparedDraft | null =>
    prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)

  /**
   * 登记本轮要落盘的附件原件：同一会话可能连着发多条带附件的消息，按 id 追加而不是覆盖。
   * 原件在保存成功后才释放（见 runtime.persist），保存失败重新进待保存集合。
   */
  const registerPendingFiles = (sessionId: string, files: readonly PreparedDraft['files'][number][]) => {
    if (files.length === 0) {
      return
    }
    runtime.pendingFiles.set(sessionId, [
      ...(runtime.pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }

  /** 同步接收成功才清空草稿，附件原件由会话接管 */
  const commitDraft = (targetSessionId: string | null) => {
    clearSentDraft(targetSessionId)
  }

  return { prepareDraft, registerPendingFiles, commitDraft }
}

export type DraftSlice = ReturnType<typeof createDraftSlice>
