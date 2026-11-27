import {
  createWebClipboardAudioPort,
  type ClipboardAudioPort,
} from '../infrastructure/platform/index.js'

/**
 * 复制文本。
 *
 * W9-05 之后**不再自己写剪贴板**：实现走 `ClipboardAudioPort`（`clipboardAudioPort.ts`），
 * 这里只剩一个兼容壳。
 *
 * 两条口径必须钉住：
 *   1. **失败抛错，绝不返回 false**。端口合同是「拒绝必须抛 `ClipboardAudioError('denied')`」；
 *      旧实现的 `return false` 把「没写进去」和「写了但没法确认」混成同一个布尔值，而调用点
 *      一律写成 `if (!(await copyText(x))) showToast(...)` —— 真假两种失败长得一模一样。
 *      现在失败一定是个异常，调用点要么让它浮出来，要么自己 catch。
 *   2. **不再有 `document.execCommand('copy')` 兜底**。那条兼容路径（手机走局域网 HTTP 访问时）
 *      返回的 true/false 本身就是猜测：该 API 已被浏览器废弃，多数 WebView 返回 true 却什么都没写。
 *      端口把「不是安全上下文」如实报成 `insecure-context` 的能力阻断 —— 报错好过假成功。
 *
 * 返回值仍标注 `boolean` 只是为了不动调用方签名：成功恒为 `true`，失败必然抛。
 */
export const copyText = async (
  text: string,
  port: ClipboardAudioPort = createWebClipboardAudioPort()
): Promise<boolean> => {
  await port.writeText(text)
  return true
}

/** 剪贴板能稳定写入的上限：超过后浏览器/WebView 会静默截断或返回伪成功，改为提供「保存 TXT」出口。 */
export const COPY_LIMIT_BYTES = 512 * 1024

/**
 * UTF-8 字节数：中文 3 字节、emoji 4 字节，不能按字符数判断。
 * 不用 TextEncoder 是为了和 `services/diagnostics/export.ts`、`services/exportText.ts` 的计数口径一致
 * （老 WebView 上 TextEncoder 可能缺失，这几条路径都必须能走）。
 */
export const utf8ByteLength = (text: string): number => {
  let bytes = 0
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4
  }
  return bytes
}

export const exceedsCopyLimit = (text: string): boolean => utf8ByteLength(text) > COPY_LIMIT_BYTES

/** 提示里显示的 KiB 数（向上取整） */
export const kibibytes = (text: string): number => Math.ceil(utf8ByteLength(text) / 1024)
