/**
 * 聊天输入区的文档解析器装配：把 W13-04 的 `createParserRegistry`（docx / pdf / txt）接到「选中的文件」上。
 *
 * 字节怎么读：`picked.uri` 是 `expo-document-picker` 在 `copyToCacheDirectory: true` 下给的 `file://`
 * 缓存路径，用 RN 的 `fetch(uri).arrayBuffer()` 读（不新增依赖）。解析失败抛 `AttachmentParseError`
 * （由注册表 / 解析器抛出，托盘据此分类展示），本文件不吞、不改写。
 */
import { createParserRegistry } from '../../../../../src/infrastructure/attachments/parsers/index.js'
import { fallbackSha256Hex } from './productionAssembly.js'

export type PickedFileInput = {
  readonly uri: string
  readonly name: string
  readonly mimeType: string
}

export type ParsedPickedFile = {
  readonly text: string
  readonly sha256: string
}

export const createPickedFileParser = (): ((picked: PickedFileInput) => Promise<ParsedPickedFile>) => {
  // 同一个注册表实例：缓存键 = sha256 + 解析器版本，同一份原件在本进程内只解析一次
  const registry = createParserRegistry({ hash: (bytes) => fallbackSha256Hex(bytes) })
  return async (picked) => {
    const response = await fetch(picked.uri)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const { document } = await registry.parse({ bytes, name: picked.name, mimeType: picked.mimeType })
    return { text: document.text, sha256: document.sha256 }
  }
}
