/**
 * 「从链接导入」的链接检查（纯函数，无依赖）。
 *
 * 只接受 `https://`：Android 默认禁止明文 http，旧版放行 http 之后得到的是一句含糊的「下载没有成功」。
 * 现在在发请求之前就拒绝，并给一句人话（`COPY.linkInvalid`）。
 */
export type ImportLinkCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: 'empty' | 'not-https' }

export const checkImportLink = (input: unknown): ImportLinkCheck => {
  const trimmed = typeof input === 'string' ? input.trim() : ''
  if (trimmed === '') {
    return { ok: false, reason: 'empty' }
  }
  // 只认 https://（大小写不敏感），且后面必须还有主机部分
  if (!/^https:\/\/[^\s/]/i.test(trimmed)) {
    return { ok: false, reason: 'not-https' }
  }
  return { ok: true, url: trimmed }
}
