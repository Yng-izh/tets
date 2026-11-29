/**
 * 结构化存储的跨端契约（Phase 1）：二进制载体、原件引用、事务与 L2 outbox 边界。
 *
 * 为什么单独一份而不复用 `src/services/chat/storage/sessionRepository.ts`：
 *   那份契约把 `Blob` 写进了类型（`StoredFile = { id, blob: Blob }` / `loadFile(): Promise<Blob>`）。
 *   `Blob` 是浏览器对象，RN/Node 侧要么 polyfill 要么伪造，而且天然要求「整份原件在内存里」，
 *   与 §4.2「staging + 流式写入 + 哈希后提交引用」直接冲突。本文件用 `Uint8Array` + 逻辑路径
 *   表达同一件事，Web 适配器在自己的边缘做 `Blob <-> Uint8Array` 转换 —— 转换只能发生在
 *   adapter 里，不能污染契约。
 *
 * 本文件不定义业务实体（Session/Message）：那些类型属于各业务包，契约只描述
 * 「存储侧必须提供什么能力、以什么顺序提交」。
 */

/** 跨端二进制载体。禁止在这里出现 DOM `Blob` / `File` / `Buffer`。 */
export type BinarySource = Uint8Array

/** 小写十六进制 SHA-256（64 位）。整仓只有一种摘要表示，避免 hex/base64 混用。 */
export type ContentHash = string

/**
 * 原件引用：主库只存「原件在内容寻址仓里的位置 + 摘要 + 长度」，
 * **不存字节本身**（100MB 附件塞进 SQLite BLOB 会在真机上直接 OOM，见方案 §1.2 病灶 3）。
 */
export type StoredFileObjectRef = {
  /** 附件本地 id（跨消息、跨分支共享同一份原件时共用此 id）。 */
  readonly attachmentId: string
  readonly sha256: ContentHash
  readonly byteLength: number
  readonly mimeType: string
  /** 内容寻址仓内的逻辑路径，由 ContentAddressedStorePort 负责解释。 */
  readonly storagePath: string
}

/** 落盘收据：拿到它才能认为「原件已 durable」，之后才允许提交引用（§4.1 L1）。 */
export type DurableRefReceipt = {
  readonly refs: readonly StoredFileObjectRef[]
  /** 本次新写入（未去重）的对象数；0 表示全部命中已有对象。 */
  readonly writtenObjects: number
}

/** L2 outbox / journal 记录：与主记录**同一事务**写入，用于崩溃后的有序重放。 */
export type OutboxRecord = {
  readonly messageId: string
  /** 单调序号，重放按它排序；同一 (messageId, seq) 重复写入必须幂等。 */
  readonly seq: number
  /** 流式正文检查点原文（A 类数据，不得含 S 类凭证）。 */
  readonly payload: unknown
  /** payload 的稳定序列化摘要，重放时校验。 */
  readonly checksum: ContentHash
}

/** 事务内的 outbox 写入端口。 */
export interface OutboxAppendPort {
  append(record: OutboxRecord): Promise<void>
}

/**
 * 事务上下文：只暴露本次事务内允许做的事。
 * 不提供裸 SQL、不提供「拿到连接自己跑」的入口 —— 那会让业务用例绕过事务边界。
 */
export interface TransactionContext {
  readonly outbox: OutboxAppendPort
  /** 本次事务读到的数据版本；用于写冲突检查（旧 revision 必须被拒，不能后写覆盖）。 */
  readonly revision: number
}

/**
 * 工作单元（UnitOfWork）：跨表写入 + 文件引用提交的唯一原子边界。
 *
 * 强制调用顺序（§4.2，写在契约里而不是文档里）：
 *   1. 事务外：`ContentAddressedStorePort.putObject()` 先把原件 durable 落盘并校验哈希；
 *   2. 事务内：本接口写 sessions / attachment_meta / message_attachments / file_objects(仅 path+sha256) / outbox；
 *   3. 事务失败：第 1 步产生的未引用对象由下次 `sweepUnreferenced` 回收，主库不产生悬空引用；
 *      事务成功：原件必已落盘（不可能出现「引用了不存在的文件」）。
 */
export interface UnitOfWork {
  runInTransaction<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T>
}

/** 后端能力声明（合同套件据此决定哪些用例适用；字段集合由测试侧 CAP_KEYS 锁定）。 */
export type StorageCapabilities = {
  /** 单次保存（记录 + 引用）是否原子：失败时不留半记录。 */
  readonly transactions: boolean
  /** 是否支持 revision 乐观并发。 */
  readonly revision: boolean
  readonly writeConflict: 'last-write-wins' | 'revision-check'
  /** 摘要列表顺序保证。 */
  readonly summaryOrder: 'id-asc' | 'unspecified'
}
