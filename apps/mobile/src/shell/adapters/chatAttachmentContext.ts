/**
 * 附件正文的「请求时注入」（提问落盘只存用户文字，附件正文不进消息内容）。
 *
 * 旧版口径（只读对照）：`UserMessage.content` 只有用户输入，附件靠 `files` 带，
 * 请求要用到正文时按附件 id 取（`src/services/chat/drafts.ts` 的 `serverId` / 本地原件）。
 * 移动端没有上传通道，改成：发送前把解析出的正文存进附件库（`attachment_texts`，
 * 经 `AttachmentPorts.saveParseProgress`，`done: true`），组装请求时按 `files[].id` 取回再拼进去。
 *
 * 注入格式不变（`【附件：名称】\n正文\n\n用户文字`），所以模型看到的与此前一致。
 *
 * 取不到正文（附件记录丢了 / 没解析完）不抛错：该附件跳过，只发文字，并经 `onMissing` 留一条 warn。
 */
import {
  buildContextPlan,
  renderContextText,
  type ContextAttachment,
  type ContextBudget,
} from '../../../../../src/features/attachments/contextBuilder.js'
import type { AttachmentPorts } from '../../../../../src/features/attachments/index.js'

/** 默认注入预算（token 估算口径），与发送时算「已截断」提示的预算同一个数。 */
export const DEFAULT_ATTACHMENT_TOKEN_BUDGET = 4096

/** 旧数据：正文已经被拼进 `content` 的提问，以此开头；不再注入第二遍。 */
export const LEGACY_ATTACHMENT_PREFIX = '【附件：'

/** 附件 id 的口径是 `att:<sha256>`；反推摘要只用于去重，反推不出来就空串。 */
const shaOfAttachmentId = (id: string): string => (id.startsWith('att:') ? id.slice(4) : '')

export type AttachmentTextReader = Pick<AttachmentPorts, 'readParseProgress'>

export type AttachmentTextWriter = Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'saveParseProgress'>

export type PersistableAttachment = {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly sha256: string
  readonly text: string
}

/**
 * 发送前把解析正文存进附件库。元数据行先查后写：`writeMeta` 是 `INSERT OR REPLACE`，
 * 对已被别的消息引用的行会撞外键（`message_attachments` RESTRICT），所以已存在就绝不再写。
 */
export const persistAttachmentTexts = async (
  port: AttachmentTextWriter,
  items: readonly PersistableAttachment[]
): Promise<void> => {
  for (const item of items) {
    if ((await port.readMeta(item.id)) === undefined) {
      await port.writeMeta({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        sha256: item.sha256,
      })
    }
    await port.saveParseProgress({
      attachmentId: item.id,
      cursor: item.size,
      text: item.text,
      carryHex: '',
      done: true,
    })
  }
}

export type ComposeInput = {
  readonly content: string
  readonly files: readonly { readonly id: string; readonly name: string }[] | null | undefined
  readonly reader: AttachmentTextReader | undefined
  readonly budget?: ContextBudget
  /** 某个附件取不到正文时回调（调用方负责打 warn；这里不抛） */
  readonly onMissing?: (detail: { readonly attachmentId: string; readonly name: string; readonly reason: string }) => void
}

/**
 * 一条提问发给模型的文本：用户文字 + 按 `files` 取回的附件正文（格式与此前一致）。
 * 没有附件 / 旧格式（content 已拼好）/ 一份正文都取不到 → 原样返回 `content`。
 */
export const composeUserTextWithAttachments = async (input: ComposeInput): Promise<string> => {
  const files = input.files ?? []
  if (files.length === 0 || input.content.startsWith(LEGACY_ATTACHMENT_PREFIX)) {
    return input.content
  }
  const attachments: ContextAttachment[] = []
  for (const file of files) {
    let text: string | undefined
    let reason = 'no-reader'
    if (input.reader !== undefined) {
      try {
        const progress = await input.reader.readParseProgress(file.id)
        if (progress === undefined) {
          reason = 'record-missing'
        } else if (!progress.done) {
          reason = 'not-finished'
        } else {
          text = progress.text
        }
      } catch (error) {
        reason = `read-failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    if (text === undefined) {
      input.onMissing?.({ attachmentId: file.id, name: file.name, reason })
      continue
    }
    attachments.push({
      attachmentId: file.id,
      name: file.name,
      status: 'parsed',
      text,
      sha256: shaOfAttachmentId(file.id),
    })
  }
  if (attachments.length === 0) {
    return input.content
  }
  const plan = buildContextPlan({
    attachments,
    budget: input.budget ?? { availableTokens: DEFAULT_ATTACHMENT_TOKEN_BUDGET },
  })
  const contextText = renderContextText(plan)
  if (contextText === '') {
    return input.content
  }
  return input.content.trim() === '' ? contextText : `${contextText}\n\n${input.content}`
}
