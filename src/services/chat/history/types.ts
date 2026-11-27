import type { ChatMessage, Fragment, SessionFile } from './format.js'

/**
 * 归档对象上当前版本不认识的键，原样搬运（06 卷 4.3.2 / E10）。
 * 与 `contracts/chat.ts` 里那些旁路槽是同一个结构（`Record<string, unknown>`），
 * 定义放在这里是为了不给 contracts 增加具名导出（导出清单被 p2 门禁逐字钉住）。
 */
export type ArchiveExtras = Record<string, unknown>

/**
 * 「按格式定义扫描一遍」之后的归档类型（W4-A）。
 *
 * `format.ts` 描述的是**当前版本认识的**归档：未知键、未知片段类型在那里没有位置。
 * 导入链路要做的不是「把它们筛掉」，而是「认识的照常结构化、不认识的整份留给下一次导出」
 * —— 所以这里在格式类型之上加了一层旁路槽：
 *
 * - `extras`：对象上除已知字段外的键，原样保存（`schema.ts` 收，`toArchive.ts` 写回）；
 * - `UnknownFragment`：整个片段类型不认识，整段原样保存，导入后成为 `OpaqueBlock` 占位；
 * - `model`：v3 之后追加的可选字段，用来把本地记录过的模型名带过往返（缺省 = 未知）。
 *
 * 这些槽位**只在真的有未知内容时出现**：干净的 v3 归档扫出来与 `format.ts` 的类型完全一致，
 * 导出字节因此不变。
 */

/** 归档里当前版本不认识的片段：`type` 用判别值 `unknown`，原始对象整份放在 `raw`。 */
export type UnknownFragment = {
  type: 'unknown'
  raw: Record<string, unknown>
}

/** 认识的片段 + 该片段对象上未被识别的键。 */
export type ScannedFragment = Fragment & { extras?: ArchiveExtras }

/** 一次扫描之后的消息片段：认识的带 `extras`，不认识的整段留着。 */
export type ArchiveFragment = ScannedFragment | UnknownFragment

export type ArchiveChatMessage = Omit<ChatMessage, 'fragments'> & {
  fragments: ArchiveFragment[]
  /** 消息对象上除已知字段外的键。 */
  extras?: ArchiveExtras
  /** 归档里记录了模型名时原样带出；缺省 = 归档没写，本地按 null 处理。 */
  model?: string
}

export type ArchiveSessionFile = Omit<SessionFile, 'messages'> & {
  messages: ArchiveChatMessage[]
  /** 会话对象上除已知字段外的键。 */
  extras?: ArchiveExtras
}
