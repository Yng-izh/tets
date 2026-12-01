/**
 * 「聊天记录与备份」页的提示归属（纯函数，Node 可测）。
 *
 * 一条提示属于哪一行（`origin`）→ 页面把它画在哪一行下面（`slot`）。
 * 链接导入的三种提示（`https://` 校验失败 / 下载失败 / 导入成功 + 「去查看」）一律 `origin: 'link'`，
 * 页面把 `link` 提示画在**链接输入框正下方、提交行之上**（同一张卡片里），
 * 不再画在卡片外面、说明小字的下面：软键盘弹出时那个位置会被键盘盖住，用户点了提交却什么也看不到。
 */
import { checkImportLink } from './linkImport.js'
import { COPY } from './userMessages.js'

export type NoticeOrigin = 'export' | 'import' | 'link'

/** 页面上能挂提示的位置（与 origin 一一对应）。 */
export type NoticeSlot = NoticeOrigin

export interface PlacedNotice {
  readonly tone: 'ok' | 'error'
  readonly text: string
  readonly hint: string | null
  readonly origin: NoticeOrigin
  readonly viewChats: boolean
}

/** 唯一的提示构造点：origin 由调用方传入（hook 里取「最近一次动作」所在行）。 */
export const buildNotice = (
  origin: NoticeOrigin,
  tone: 'ok' | 'error',
  text: string,
  viewChats = false,
): PlacedNotice => ({ tone, text, hint: null, origin, viewChats })

/** origin → 挂载位置。目前一一对应；单独成表，页面与测试共用同一份。 */
export const NOTICE_SLOT_OF: Readonly<Record<NoticeOrigin, NoticeSlot>> = {
  export: 'export',
  import: 'import',
  link: 'link',
}

/** 这个位置现在要不要显示这条提示（页面每个位置各问一次）。 */
export const noticeShownAt = (notice: PlacedNotice | null, slot: NoticeSlot): PlacedNotice | null =>
  notice !== null && NOTICE_SLOT_OF[notice.origin] === slot ? notice : null

/** 点「下载并导入」的第一步：只看链接本身。无效（含空）→ 立刻给提示，不发请求。 */
export type LinkSubmitDecision =
  | { readonly kind: 'invalid'; readonly notice: PlacedNotice }
  | { readonly kind: 'download'; readonly url: string }

export const decideLinkSubmit = (input: unknown): LinkSubmitDecision => {
  const checked = checkImportLink(input)
  return checked.ok
    ? { kind: 'download', url: checked.url }
    : { kind: 'invalid', notice: buildNotice('link', 'error', COPY.linkInvalid) }
}

/** 链接下载失败（网络错误 / 非 2xx）的提示。 */
export const linkDownloadFailedNotice = (): PlacedNotice => buildNotice('link', 'error', COPY.linkDownloadFailed)
