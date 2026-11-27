/**
 * 06-evolution-assets.md §4.3.2 第 44 行「最小演进证明」的可执行实现（W7-2）。
 *
 * 原文要证明的东西（合成 fixture，不是生产 schema）：同一旧会话 S 含根消息 M1 与两个回复
 * M2a/M2b、附件 A1、用户自定义指令 P1；通过现有读取/迁移端口取得完整快照，把 S 包装到测试
 * 作品 W，关联两个未来分支的基点，模拟未来版本化内容块和来源关系；旧读取器对不认识的**关键**
 * 字段应拒绝不安全写入、对**非关键**扩展保持原样；再次导出/恢复后比较 S/M1/M2a/M2b/A1/P1 的
 * ID、正文、关系、归属和哈希。
 *
 * 本文件只做**纯逻辑**（无 IO、无时钟、无随机、无平台全局，ARCH-PURE-NONDET）：
 * 读取/迁移端口（db.ts / history/*）、ZIP 与加密（history/zipWriter.ts / encryptedArchive.ts）、
 * 恢复（protection/*）都在各自模块里，由 `tests/unit/w7-evolution-e01-e12.test.mjs` 驱动。
 * 时间与 id 一律由调用方给（`session.updatedAt` / 显式 `branchId`），本文件不产生任何不确定值。
 *
 * 四条不许越过的线（06 §4.3.2 / 07 §4.3.3）：
 *   [1] 作品 W **只引用、不复制正文**：W 里只有会话 id、基点、来源与授权语义。禁止把整库复制到
 *       第二套权威数据模型；正文的权威来源永远是 `Session.messages`。
 *   [2] 三种分支不许混同：消息分支（`message`）、作品内剧情/时间线（`story`）、跨用户 Fork
 *       （`fork`）用 `kind` 分开表达，不塞进同一个 branch 字段。
 *   [3] 未来版本化内容块（`revision` / `contentType`）与来源关系（`sourceWorkId` /
 *       `parentRevision` / 授权语义）**复用现有旁路槽**承载：本地是 `{ type: 'opaque', payload }`
 *       （W4-A 的未知块），归档上是会话对象的未知键（`archiveExtras`）。不另造一套。
 *   [4] 来源 ≠ 所有权 ≠ 授权：`lineage.authorId`（作者）与 `ownerId`（当前归属）分开存，
 *       `license` 单独表达；导出不等于发布，发布校验只能由未来的服务端做。
 */
import type { Message, ReplyBlock, Session } from '../types.js'

/**
 * 未知字段旁路槽：与 `contracts/chat.ts` 里那组 `archiveExtras` / `archiveFragmentExtras`
 * 同一个结构。那个别名没有具名导出（导出清单被 p2 门禁逐字钉住），所以这里按结构写一次，
 * 与 `history/types.ts` 的处理相同 —— 旁路槽只有一个语义：不认识的键原样搬运。
 */
export type ArchiveExtras = Record<string, unknown>

/** 归档旁路槽里承载作品包装的键名。旧读取器不认识它 → 按「未知会话字段」原样往返（W4-A / E10）。 */
export const WORK_ENVELOPE_KEY = 'evolutionWorkEnvelope'

/** 作品包装信封的格式版本；只在信封里加可选字段不升版本，语义变化才升。 */
export const WORK_ENVELOPE_VERSION = 1

/** 作品包装本身的逻辑版本（作者/归属/基点/许可这套语义的形状）。 */
export const WORK_SCHEMA_VERSION = 1

/** 作品许可语义。默认私有；`fork-allowed` 才允许衍生（07 §4.3.5）。 */
export type WorkLicense = 'private' | 'public-no-derivative' | 'fork-allowed'

export const WORK_LICENSES: readonly WorkLicense[] = ['private', 'public-no-derivative', 'fork-allowed']

export const DEFAULT_LICENSE: WorkLicense = 'private'

/** 三种分支（07 §4.3.3）：不许用一个字段同事表达三种概念。 */
export type BranchKind = 'message' | 'story' | 'fork'

export const BRANCH_KINDS: readonly BranchKind[] = ['message', 'story', 'fork']

/** 拒绝写入的原因码。用例按码断言，不靠文案。 */
export type EvolutionRefusalReason =
  | 'session-not-in-snapshot'
  | 'branch-kind-unknown'
  | 'branch-base-not-in-session'
  | 'branch-head-not-descendant-of-base'
  | 'branch-id-duplicated'
  | 'work-id-conflict'
  | 'session-already-in-another-work'
  | 'future-content-target-not-found'
  | 'revision-chain-broken'
  | 'envelope-format-invalid'

/** 结构化拒绝：不写任何东西，只说明为什么（旧读取器「拒绝不安全写入」走这条）。 */
export type EvolutionRefusal = Error & {
  name: 'EvolutionRefusal'
  reason: EvolutionRefusalReason
  detail: string
}

// 显式标成 never 返回：TS 才会把「if (x === undefined) refuse(...)」当成收窄（否则下一行还要 ! 断言）。
const refuse: (reason: EvolutionRefusalReason, detail: string) => never = (reason, detail) => {
  const error = new Error(`${reason}: ${detail}`) as EvolutionRefusal
  error.name = 'EvolutionRefusal'
  error.reason = reason
  error.detail = detail
  throw error
}

/** 可能被拒绝的结果（编辑路径用它，而不是抛错）。 */
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string; field: string }

/** 哈希能力由调用方注入（Web 端 WebCrypto、测试 node:crypto）；纯层不碰 crypto。 */
export type HashPort = { sha256Hex(text: string): string }

// ───────────────────────── 快照：读取/迁移端口交出来的完整数据 ─────────────────────────

/**
 * 附件记录（A1）。原件字节不进纯函数，只带可比较的元数据与归属；
 * `byteLength` 由端口补（能读到原件时），用来证明原件本身也走完了往返。
 */
export type AttachmentRecord = {
  id: string
  sessionId: string
  messageId: string
  name: string
  size: number
  mimeType: string
  isImage: boolean
  /** 原件字节数（端口读得到原件时才有）。 */
  byteLength?: number
  /** 归档附件条目上当前版本不认识的字段（E10 原样往返）。 */
  archiveExtras?: ArchiveExtras
}

/**
 * 用户自定义指令（P1）。本期按现有范围保留（06 §4.3.2「Context / Memory」）：
 * 作品包装只**引用**它的 id，正文仍在这里这一份，不会被复制进作品。
 */
export type InstructionRecord = {
  id: string
  scope: 'session' | 'global'
  sessionId: string | null
  ownerId: string
  text: string
  createdAt: number
  archiveExtras?: ArchiveExtras
}

/** 一次完整快照：会话本体 + 附件 + 用户设定 + 来源端口。 */
export type SessionSnapshot = {
  session: Session
  attachments: AttachmentRecord[]
  instructions: InstructionRecord[]
  /** 快照来源：哪个端口、什么版本、什么时候取的（时间由端口给，纯函数不读时钟）。 */
  reader: { port: string; version: number; takenAt: number }
}

// ───────────────────────── 作品包装（S → W） ─────────────────────────

/** 来源与授权语义：来源不意味着所有权，也不意味着授权（06 §4.3.2）。 */
export type WorkLineage = {
  /** 衍生自哪个作品；null = 原创，**不伪造来源**（E09）。 */
  sourceWorkId: string | null
  /** 衍生自那个作品的哪个版本（`blockId@revision` 或作品级版本号）；原创为 null。 */
  parentRevision: string | null
  /** 作者身份（谁写的）。 */
  authorId: string
  /** 当前归属（谁拥有这份数据）。与作者分开，允许不同（E09）。 */
  ownerId: string
  license: WorkLicense
}

/** 关联一个未来分支基点：从哪条消息分叉、分叉头是哪条、属于哪类分支。 */
export type BranchPointInput = {
  kind: BranchKind
  baseMessageId: string
  headMessageId: string
  /** 分支自己的稳定 id；缺省由 (workId, kind, headMessageId) 派生 —— 不读随机数。 */
  branchId?: string
}

export type WorkBranchPoint = {
  branchId: string
  workId: string
  kind: BranchKind
  baseMessageId: string
  headMessageId: string
  /** 该分支自己的增量消息（分叉头 + 它下面的子树）。切换分支时不删别的分支。 */
  memberMessageIds: string[]
}

/** 会话 → 作品的挂载关系。**只有 id**，没有正文副本。 */
export type WorkMember = { sessionId: string; role: 'primary' | 'attached' }

export type Work = {
  id: string
  schemaVersion: number
  /** 包装记录的时间；缺省取会话既有 `updatedAt`（不读时钟）。 */
  createdAt: number
  members: WorkMember[]
  branchPoints: WorkBranchPoint[]
  lineage: WorkLineage
  archiveExtras?: ArchiveExtras
}

export type WrappedWork = {
  work: Work
  /** 会话原样带回：id / 消息树 / 正文 / 附件引用一个都没改（E01）。 */
  session: Session
  attachments: AttachmentRecord[]
  instructions: InstructionRecord[]
  /** true = 同一份快照重复迁移，复用了已有作品（映射稳定、幂等，E02）。 */
  reused: boolean
}

export type WrapOptions = {
  workId: string
  branchPoints: readonly BranchPointInput[]
  lineage: WorkLineage
  createdAt?: number
  /** 已经存在的作品：用来做「重复迁移幂等 / 冲突显式拒绝」（E02）。 */
  existing?: readonly Work[]
  archiveExtras?: ArchiveExtras
}

const messageById = (session: Session, id: string): Message | undefined =>
  session.messages.find((item) => item.id === id)

const childrenOf = (session: Session, parentId: string): Message[] =>
  session.messages.filter((item) => (item.parentId ?? null) === parentId)

/** base 是否是 head 的祖先（含自身）；带 visited 防坏数据成环。 */
const isDescendantOrSelf = (session: Session, ancestorId: string, candidateId: string): boolean => {
  const seen = new Set<string>()
  let cursor: string | null = candidateId
  while (cursor !== null && !seen.has(cursor)) {
    if (cursor === ancestorId) {
      return true
    }
    seen.add(cursor)
    const message = messageById(session, cursor)
    cursor = message === undefined ? null : message.parentId ?? null
  }
  return false
}

/** 某条消息下面的整棵子树（按消息数组顺序，稳定）。 */
const descendantsOf = (session: Session, rootId: string): string[] => {
  const out: string[] = []
  const visited = new Set<string>([rootId])
  const queue: string[] = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) {
      break
    }
    for (const child of childrenOf(session, current)) {
      if (visited.has(child.id)) {
        continue
      }
      visited.add(child.id)
      out.push(child.id)
      queue.push(child.id)
    }
  }
  return out
}

const resolveBranchPoint = (
  session: Session,
  workId: string,
  input: BranchPointInput
): WorkBranchPoint => {
  if (!BRANCH_KINDS.includes(input.kind)) {
    refuse('branch-kind-unknown', String(input.kind))
  }
  if (messageById(session, input.baseMessageId) === undefined) {
    refuse('branch-base-not-in-session', input.baseMessageId)
  }
  if (messageById(session, input.headMessageId) === undefined) {
    refuse('branch-head-not-descendant-of-base', `${input.headMessageId} 不在会话 ${session.id} 里`)
  }
  if (input.headMessageId === input.baseMessageId) {
    refuse('branch-head-not-descendant-of-base', '基点是已确定的位置，分叉头必须是它下面新长出来的消息')
  }
  if (!isDescendantOrSelf(session, input.baseMessageId, input.headMessageId)) {
    refuse(
      'branch-head-not-descendant-of-base',
      `${input.headMessageId} 不是 ${input.baseMessageId} 的后代`
    )
  }
  return {
    branchId: input.branchId ?? `${workId}:${input.kind}:${input.headMessageId}`,
    workId,
    kind: input.kind,
    baseMessageId: input.baseMessageId,
    headMessageId: input.headMessageId,
    memberMessageIds: [input.headMessageId, ...descendantsOf(session, input.headMessageId)],
  }
}

const branchSignature = (points: readonly WorkBranchPoint[]): string =>
  points
    .map((point) => `${point.kind}|${point.baseMessageId}|${point.headMessageId}`)
    .slice()
    .sort()
    .join(';')

/**
 * 重复迁移的处置（E02）：映射稳定就复用，冲突就显式拒绝 —— 不按标题合并，不重新编号。
 */
const resolveExistingWork = (
  existing: readonly Work[] | undefined,
  sessionId: string,
  workId: string,
  branchPoints: readonly WorkBranchPoint[]
): Work | undefined => {
  if (existing === undefined) {
    return undefined
  }
  let reusable: Work | undefined
  for (const work of existing) {
    const ownsSession = work.members.some((member) => member.sessionId === sessionId)
    if (ownsSession && work.id !== workId) {
      refuse('session-already-in-another-work', `会话 ${sessionId} 已经挂在作品 ${work.id} 下`)
    }
    if (work.id !== workId) {
      continue
    }
    const primary = work.members.some(
      (member) => member.sessionId === sessionId && member.role === 'primary'
    )
    if (!primary) {
      refuse('work-id-conflict', `作品 ${workId} 已存在且主会话不是 ${sessionId}`)
    }
    if (branchSignature(work.branchPoints) !== branchSignature(branchPoints)) {
      refuse('work-id-conflict', `作品 ${workId} 已存在，但分支基点不一致`)
    }
    reusable = work
  }
  return reusable
}

/**
 * 把旧会话 S 包装成测试作品 W（06 §4.3.2 第 44 行的第一步）。
 *
 * - W 只引用会话：`members` 里只有 id，正文权威仍是 `session.messages`；
 * - 两个未来分支基点（M2a / M2b）各自拿到稳定 `branchId` 与自己的增量消息；
 * - 同一份快照重复调用返回**同一个作品**（`reused: true`），换了会话/基点则显式拒绝。
 */
export const wrapSessionAsWork = (snapshot: SessionSnapshot, options: WrapOptions): WrappedWork => {
  const session = snapshot.session
  if (session.id === '') {
    refuse('session-not-in-snapshot', '会话没有稳定 id，不能包装成作品')
  }
  if (session.messages.length === 0) {
    refuse('session-not-in-snapshot', `${session.id} 没有消息`)
  }
  if (options.workId === '') {
    refuse('work-id-conflict', '作品 id 不能为空')
  }
  if (!WORK_LICENSES.includes(options.lineage.license)) {
    refuse('envelope-format-invalid', `未知许可语义 ${String(options.lineage.license)}`)
  }
  const branchPoints = options.branchPoints.map((point) =>
    resolveBranchPoint(session, options.workId, point)
  )
  const seenBranchIds = new Set<string>()
  for (const point of branchPoints) {
    if (seenBranchIds.has(point.branchId)) {
      refuse('branch-id-duplicated', point.branchId)
    }
    seenBranchIds.add(point.branchId)
  }
  const reusable = resolveExistingWork(options.existing, session.id, options.workId, branchPoints)
  const work: Work =
    reusable ?? {
      id: options.workId,
      schemaVersion: WORK_SCHEMA_VERSION,
      createdAt: options.createdAt ?? session.updatedAt,
      members: [{ sessionId: session.id, role: 'primary' }],
      branchPoints,
      lineage: { ...options.lineage },
      ...(options.archiveExtras === undefined ? {} : { archiveExtras: options.archiveExtras }),
    }
  return {
    work,
    session,
    attachments: snapshot.attachments,
    instructions: snapshot.instructions,
    reused: reusable !== undefined,
  }
}

// ───────────────────────── 分支：切换 / 定位 / 上下文范围 ─────────────────────────

const messageText = (message: Message): string => {
  if (message.role === 'user') {
    return message.content
  }
  let out = ''
  for (const block of message.blocks) {
    if (block.type === 'text') {
      out += block.text
    }
  }
  return out
}

/**
 * 切换消息分支：只改 `selectedChildId`，**另一条分支的消息一条都不删**（07 §4.3.3）。
 * 现有会话树语义不变，不新增 branchOf 字段。
 */
export const selectBranch = (session: Session, parentId: string, childId: string): Session => {
  if (messageById(session, parentId) === undefined) {
    refuse('branch-base-not-in-session', parentId)
  }
  if (!childrenOf(session, parentId).some((item) => item.id === childId)) {
    refuse('branch-head-not-descendant-of-base', `${childId} 不是 ${parentId} 的子消息`)
  }
  return {
    ...session,
    messages: session.messages.map((item): Message =>
      item.id === parentId ? { ...item, selectedChildId: childId } : item
    ),
  }
}

export type BranchContextMessage = { id: string; role: 'user' | 'assistant'; text: string }

export type BranchContext = {
  branchId: string
  sessionId: string
  kind: BranchKind
  baseMessageId: string
  headMessageId: string
  /** 只含这条分支路径上的正文：另一条分支的正文不进来（E05）。 */
  messages: BranchContextMessage[]
  /** 明确共享的设定：会话级用户指令（P1）。共享 ≠ 复制。 */
  sharedInstructionIds: string[]
}

/** 从分叉头沿 `parentId` 回到根，再正序 —— 这就是该分支的选定路径。 */
const pathToMessage = (session: Session, headId: string): Message[] => {
  const reversed: Message[] = []
  const seen = new Set<string>()
  let cursor: string | null = headId
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor)
    const message = messageById(session, cursor)
    if (message === undefined) {
      break
    }
    reversed.push(message)
    cursor = message.parentId ?? null
  }
  return reversed.reverse()
}

export const branchContext = (wrapped: WrappedWork, branchId: string): BranchContext => {
  const point = wrapped.work.branchPoints.find((item) => item.branchId === branchId)
  if (point === undefined) {
    refuse('branch-base-not-in-session', `作品 ${wrapped.work.id} 没有分支 ${branchId}`)
  }
  const sharedInstructionIds = wrapped.instructions
    .filter((item) => item.scope === 'session' && item.sessionId === wrapped.session.id)
    .map((item) => item.id)
    .slice()
    .sort()
  return {
    branchId: point.branchId,
    sessionId: wrapped.session.id,
    kind: point.kind,
    baseMessageId: point.baseMessageId,
    headMessageId: point.headMessageId,
    messages: pathToMessage(wrapped.session, point.headMessageId).map((message) => ({
      id: message.id,
      role: message.role,
      text: messageText(message),
    })),
    sharedInstructionIds,
  }
}

// ───────────────────────── 未来版本化内容块与来源关系（只模拟，不发布） ─────────────────────────

/** 跨作品来源关系：衍生自哪个作品的哪个版本，以及那份来源给出的授权语义。 */
export type SourceRelation = {
  sourceWorkId: string | null
  parentRevision: string | null
  license: WorkLicense
}

/**
 * 未来版本化内容块：同一条内容可以有多个 `revision`，`contentType` 是开放集合
 * （新增图片/音频/视频只加类型标记，不改内核，也不提前实现播放器）。
 */
export type VersionedBlock = {
  type: 'versioned'
  /** 稳定块 id：同一内容的多个版本共享，**不按下标定位**。 */
  blockId: string
  revision: number
  contentType: string
  content: string
  /** 同一条内容上一版的指针（`blockId@revision`）；首版为 null。 */
  parentRevision: string | null
  /** 跨作品来源；原创不写（不伪造来源）。 */
  source?: SourceRelation
  /** 二进制内容只留引用，与原件分离（06 §4.3.2「Asset / Attachment」）。 */
  assetId?: string
  archiveExtras?: ArchiveExtras
}

export type FutureContentPlan = { messageId: string; blocks: readonly VersionedBlock[] }

/** 版本指针：`B1@2`。跨域引用一律用显式版本/基点，不用数组下标。 */
export const revisionPointer = (blockId: string, revision: number): string =>
  `${blockId}@${revision}`

const VERSIONED_KNOWN_KEYS = [
  'type',
  'blockId',
  'revision',
  'contentType',
  'content',
  'parentRevision',
  'assetId',
  'source',
]

const unknownKeys = (raw: Record<string, unknown>, known: readonly string[]): ArchiveExtras => {
  const out: ArchiveExtras = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!known.includes(key)) {
      out[key] = value
    }
  }
  return out
}

const versionedBlockToPayload = (block: VersionedBlock): Record<string, unknown> => ({
  type: 'versioned',
  blockId: block.blockId,
  revision: block.revision,
  contentType: block.contentType,
  content: block.content,
  parentRevision: block.parentRevision,
  ...(block.assetId === undefined ? {} : { assetId: block.assetId }),
  ...(block.source === undefined ? {} : { source: { ...block.source } }),
  // 未知扩展键摊在片段对象上，与归档里的写法一致（键集与已知键互斥）。
  ...(block.archiveExtras ?? {}),
})

const decodeSourceRelation = (value: unknown): SourceRelation | undefined => {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const record = value as Record<string, unknown>
  const sourceWorkId = typeof record.sourceWorkId === 'string' ? record.sourceWorkId : null
  const parentRevision = typeof record.parentRevision === 'string' ? record.parentRevision : null
  const license = WORK_LICENSES.includes(record.license as WorkLicense)
    ? (record.license as WorkLicense)
    : 'private'
  return { sourceWorkId, parentRevision, license }
}

/** 把归档/旁路槽里的片段对象解回未来版本化块；不是这个形状就返回 null（原样留着）。 */
export const decodeVersionedBlock = (
  payload: Record<string, unknown>
): VersionedBlock | null => {
  if (payload.type !== 'versioned') {
    return null
  }
  const blockId = payload.blockId
  const revision = payload.revision
  const contentType = payload.contentType
  const content = payload.content
  if (typeof blockId !== 'string' || blockId === '') {
    return null
  }
  if (typeof revision !== 'number' || !Number.isFinite(revision) || revision < 1) {
    return null
  }
  if (typeof contentType !== 'string' || contentType === '') {
    return null
  }
  if (typeof content !== 'string') {
    return null
  }
  const parentRevision = typeof payload.parentRevision === 'string' ? payload.parentRevision : null
  const assetId = typeof payload.assetId === 'string' ? payload.assetId : undefined
  const source = decodeSourceRelation(payload.source)
  const extras = unknownKeys(payload, VERSIONED_KNOWN_KEYS)
  return {
    type: 'versioned',
    blockId,
    revision,
    contentType,
    content,
    parentRevision,
    ...(assetId === undefined ? {} : { assetId }),
    ...(source === undefined ? {} : { source }),
    ...(Object.keys(extras).length === 0 ? {} : { archiveExtras: extras }),
  }
}

/**
 * 把未来版本化块挂到消息上。当前模型不认识 `versioned`，所以落成 `{ type: 'opaque', payload }`
 * —— 这正是 W4-A 的未知块机制：位置留住、原样往返、不因为「不支持呈现」而丢失（E10）。
 */
export const applyFutureContent = (
  session: Session,
  plans: readonly FutureContentPlan[]
): Session => {
  for (const plan of plans) {
    const target = messageById(session, plan.messageId)
    if (target === undefined) {
      refuse('future-content-target-not-found', plan.messageId)
    }
    if (target.role !== 'assistant') {
      refuse('future-content-target-not-found', `${plan.messageId} 不是回答消息，没有内容块`)
    }
  }
  return {
    ...session,
    messages: session.messages.map((message): Message => {
      const plan = plans.find((item) => item.messageId === message.id)
      if (plan === undefined) {
        return message
      }
      if (message.role !== 'assistant') {
        return message
      }
      const future: ReplyBlock[] = plan.blocks.map((block) => ({
        type: 'opaque',
        payload: versionedBlockToPayload(block),
      }))
      return { ...message, blocks: [...message.blocks, ...future] }
    }),
  }
}

export type VersionedBlockRef = { messageId: string; block: VersionedBlock }

/** 未来读取器：把 opaque 占位重新认成版本化块（只认得出 `type: 'versioned'` 的那些）。 */
export const readVersionedBlocks = (session: Session): VersionedBlockRef[] => {
  const out: VersionedBlockRef[] = []
  for (const message of session.messages) {
    if (message.role !== 'assistant') {
      continue
    }
    for (const block of message.blocks) {
      if (block.type !== 'opaque') {
        continue
      }
      const decoded = decodeVersionedBlock(block.payload)
      if (decoded !== null) {
        out.push({ messageId: message.id, block: decoded })
      }
    }
  }
  return out
}

/** 定位某个块的具体版本：未来局部编辑靠它定点，不靠显示顺序（E04）。 */
export const locateRevision = (
  blocks: readonly VersionedBlock[],
  blockId: string,
  revision: number
): VersionedBlock | undefined =>
  blocks.find((block) => block.blockId === blockId && block.revision === revision)

/**
 * 追加一版新 revision：旧版**不删**，新版 `parentRevision` 必须指向上一版，
 * 版本号必须紧接上一版（链不许断，也不许跳）。
 */
export const addRevision = (
  blocks: readonly VersionedBlock[],
  next: VersionedBlock
): VersionedBlock[] => {
  const same = blocks.filter((block) => block.blockId === next.blockId)
  if (same.length === 0) {
    refuse('revision-chain-broken', `没有 ${next.blockId} 的既有版本`)
  }
  const latest = same.reduce((left, right) => (right.revision > left.revision ? right : left))
  if (next.revision !== latest.revision + 1) {
    refuse('revision-chain-broken', `新版本号必须紧接 ${latest.revision}`)
  }
  if (next.parentRevision !== revisionPointer(latest.blockId, latest.revision)) {
    refuse('revision-chain-broken', 'parentRevision 必须指向上一个版本')
  }
  return [...blocks, next]
}

// ───────────────────────── 旧读取器：原样保持 / 拒绝不安全写入（两种行为） ─────────────────────────

/** 当前本地模型认识的块类型（contracts/chat.ts 的 ReplyBlock 判别值）。 */
export const KNOWN_BLOCK_TYPES: readonly string[] = ['text', 'thinking', 'opaque']

/**
 * 编辑路径上不认识的**关键**字段：它们的语义会改写正文（版本、内容类型、上一版、来源），
 * 悄悄丢掉再写回等于把修订关系和来源抹平（06 §4.3.4「未知关键类型拒绝不安全编辑」）。
 */
export const EDIT_CRITICAL_FIELDS: readonly string[] = [
  'revision',
  'contentType',
  'parentRevision',
  'source',
  'sourceWorkId',
  'blockId',
]

const TEXT_KEYS = ['type', 'text', 'isTemplate']
const THINKING_KEYS = ['type', 'thinking', 'signature', 'startedAt', 'endedAt', 'elapsedSeconds']

const withExtras = <T extends object>(value: T, extras: ArchiveExtras): T =>
  Object.keys(extras).length === 0 ? value : { ...value, archiveExtras: extras }

export type LegacyRead =
  /** 认识这个块：已知字段照常解析，不认识的**非关键**键进 `carried`（导出时原样摊回）。 */
  | { status: 'known'; block: ReplyBlock; carried: ArchiveExtras }
  /** 不认识这个块：整份留在 `opaque.payload`，位置留住、一个字节不丢。 */
  | { status: 'opaque'; block: ReplyBlock; carried: ArchiveExtras }

/**
 * 旧读取器**读**一个片段（不改写正文）。
 * 非关键扩展 → 原样保住；不认识的类型 → 降级成 opaque 占位（不崩、不静默丢弃）。
 */
export const legacyReadBlock = (raw: Record<string, unknown>): LegacyRead => {
  if (raw.type === 'text' && typeof raw.text === 'string') {
    const carried = unknownKeys(raw, TEXT_KEYS)
    const block: ReplyBlock = {
      type: 'text',
      text: raw.text,
      ...(raw.isTemplate === true ? { isTemplate: true } : {}),
    }
    return { status: 'known', block: withExtras(block, carried), carried }
  }
  if (raw.type === 'thinking' && typeof raw.thinking === 'string') {
    const carried = unknownKeys(raw, THINKING_KEYS)
    const block: ReplyBlock = { type: 'thinking', thinking: raw.thinking }
    return { status: 'known', block: withExtras(block, carried), carried }
  }
  return { status: 'opaque', block: { type: 'opaque', payload: { ...raw } }, carried: {} }
}

/**
 * 旧读取器**改**一个片段（会写回正文）。
 * 只要碰到不认识的关键字段就拒绝：返回 `ok: false`，调用方什么都不能写（E10 的另一半）。
 */
export const legacyEditBlock = (
  raw: Record<string, unknown>,
  patch: { text: string }
): Outcome<ReplyBlock> => {
  for (const field of EDIT_CRITICAL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(raw, field)) {
      return { ok: false, reason: 'unknown-critical-field', field }
    }
  }
  const type = typeof raw.type === 'string' ? raw.type : ''
  if (!KNOWN_BLOCK_TYPES.includes(type) || (type === 'text' && typeof raw.text !== 'string')) {
    return { ok: false, reason: 'unknown-block-type', field: 'type' }
  }
  const carried = unknownKeys(raw, TEXT_KEYS)
  return { ok: true, value: withExtras({ type: 'text', text: patch.text }, carried) }
}

// ───────────────────────── 指纹：ID / 正文 / 关系 / 归属 / sha256 ─────────────────────────

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 稳定序列化：键排序、`undefined` 丢掉。同样的数据永远得到同一串字节。 */
export const canonicalJson = (value: unknown): string => {
  if (typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (value === null || value === undefined) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (isPlainObject(value)) {
    const parts = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]): [string, unknown] => [key, item])
      .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    return `{${parts.join(',')}}`
  }
  return 'null'
}

export type FingerprintSubject = 'session' | 'message' | 'attachment' | 'instruction' | 'work'

export type Fingerprint = {
  subject: FingerprintSubject
  id: string
  /** 正文：消息与指令的文本；会话/作品为空串（正文只在消息上）。 */
  text: string
  /** 关系：父消息、选中子消息、附件引用、分支基点、来源。稳定序列化后的字符串。 */
  relation: string
  /** 归属：会话 / 作品 / 作者 / 所有者 / 许可。 */
  ownership: string
  /** 规范化整份对象的 sha256（正文 + 关系 + 归属 + 未知内容全在内）。 */
  sha256: string
}

const opaquePayloads = (message: Message): unknown[] => {
  if (message.role !== 'assistant') {
    return []
  }
  const out: unknown[] = []
  for (const block of message.blocks) {
    if (block.type === 'opaque') {
      out.push(block.payload)
    }
  }
  return out
}

/**
 * 指纹只描述**被包装的数据本身**，所以把作品包装信封那一键排掉：
 * 否则「信封里存着会话指纹、会话指纹又含信封」会自指，永远对不上。
 * 其余未知键照旧进指纹（E09/E10 要证明的就是它们原样往返）。
 */
const contentExtras = (extras: ArchiveExtras | undefined): ArchiveExtras => {
  const out: ArchiveExtras = {}
  if (extras === undefined) {
    return out
  }
  for (const [key, value] of Object.entries(extras)) {
    if (key !== WORK_ENVELOPE_KEY) {
      out[key] = value
    }
  }
  return out
}

const fingerprintOf = (
  subject: FingerprintSubject,
  id: string,
  text: string,
  relation: Record<string, unknown>,
  ownership: Record<string, unknown>,
  payload: unknown,
  port: HashPort
): Fingerprint => {
  const relationText = canonicalJson(relation)
  const ownershipText = canonicalJson(ownership)
  return {
    subject,
    id,
    text,
    relation: relationText,
    ownership: ownershipText,
    sha256: port.sha256Hex(
      canonicalJson({ subject, id, text, relation: relationText, ownership: ownershipText, payload })
    ),
  }
}

/**
 * 给包装后的作品算一套可比较的指纹：S、每条消息（M1/M2a/M2b）、每个附件（A1）、
 * 每条用户设定（P1）、作品 W。往返前后逐项比对，就能说清「哪一项变了」。
 *
 * 哈希口径 = 身份 + 正文 + 关系 + 归属 + 未知内容（opaque 载荷 / archiveExtras）；
 * 展示态字段（`prefix` / `status` / `model` 这类不进归档的）不在口径里，
 * 它们的往返由 history 与 P3-h 的用例各自覆盖。
 */
export const fingerprintWrappedWork = (wrapped: WrappedWork, port: HashPort): Fingerprint[] => {
  const work = wrapped.work
  const session = wrapped.session
  const out: Fingerprint[] = [
    fingerprintOf(
      'session',
      session.id,
      '',
      {
        rootMessageId: session.rootMessageId ?? null,
        messageIds: session.messages.map((item) => item.id),
        selection: session.messages.map((item) => ({
          id: item.id,
          parentId: item.parentId ?? null,
          selectedChildId: item.selectedChildId ?? null,
        })),
      },
      { workId: work.id, authorId: work.lineage.authorId, ownerId: work.lineage.ownerId },
      {
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        archiveExtras: contentExtras(session.archiveExtras),
      },
      port
    ),
  ]
  for (const message of session.messages) {
    out.push(
      fingerprintOf(
        'message',
        message.id,
        messageText(message),
        {
          parentId: message.parentId ?? null,
          selectedChildId: message.selectedChildId ?? null,
          sessionId: session.id,
          attachments: message.role === 'user' ? message.files.map((file) => file.id) : [],
        },
        { workId: work.id, sessionId: session.id },
        {
          id: message.id,
          role: message.role,
          createdAt: message.createdAt,
          opaque: opaquePayloads(message),
          archiveExtras: message.archiveExtras ?? {},
        },
        port
      )
    )
  }
  for (const attachment of wrapped.attachments) {
    out.push(
      fingerprintOf(
        'attachment',
        attachment.id,
        attachment.name,
        { sessionId: attachment.sessionId, messageId: attachment.messageId, isImage: attachment.isImage },
        { workId: work.id, sessionId: attachment.sessionId },
        {
          id: attachment.id,
          name: attachment.name,
          size: attachment.size,
          isImage: attachment.isImage,
          // 归档的 FILE 片段没有 MIME 字段：图片由原件字节补回，非图片导入侧置空（见 ADR-011「已知边界」）。
          mimeType: attachment.mimeType,
          byteLength: attachment.byteLength ?? null,
          archiveExtras: attachment.archiveExtras ?? {},
        },
        port
      )
    )
  }
  for (const instruction of wrapped.instructions) {
    out.push(
      fingerprintOf(
        'instruction',
        instruction.id,
        instruction.text,
        { scope: instruction.scope, sessionId: instruction.sessionId },
        { ownerId: instruction.ownerId },
        {
          id: instruction.id,
          text: instruction.text,
          createdAt: instruction.createdAt,
          archiveExtras: instruction.archiveExtras ?? {},
        },
        port
      )
    )
  }
  out.push(
    fingerprintOf(
      'work',
      work.id,
      '',
      {
        members: work.members,
        branchPoints: work.branchPoints.map((point) => ({
          branchId: point.branchId,
          kind: point.kind,
          baseMessageId: point.baseMessageId,
          headMessageId: point.headMessageId,
          memberMessageIds: point.memberMessageIds,
        })),
        sourceWorkId: work.lineage.sourceWorkId,
        parentRevision: work.lineage.parentRevision,
      },
      { authorId: work.lineage.authorId, ownerId: work.lineage.ownerId, license: work.lineage.license },
      { schemaVersion: work.schemaVersion, createdAt: work.createdAt, archiveExtras: work.archiveExtras ?? {} },
      port
    )
  )
  return out
}

export type DigestLike = { subject: FingerprintSubject; id: string; sha256: string }

export type FingerprintDiff = {
  subject: FingerprintSubject
  id: string
  /** 空数组 = 这一项一致；否则列出变了的字段（missing-before / missing-after / sha256 / text / relation / ownership）。 */
  fields: string[]
}

const fingerprintKey = (item: DigestLike): string => `${item.subject}:${item.id}`

/** 逐项比对两套指纹，返回**只包含变动项**的清单。 */
export const compareFingerprints = (
  before: readonly (DigestLike & Partial<Fingerprint>)[],
  after: readonly (DigestLike & Partial<Fingerprint>)[]
): FingerprintDiff[] => {
  const right = new Map<string, DigestLike & Partial<Fingerprint>>()
  for (const item of after) {
    right.set(fingerprintKey(item), item)
  }
  const diffs: FingerprintDiff[] = []
  const matched = new Set<string>()
  for (const item of before) {
    const key = fingerprintKey(item)
    const other = right.get(key)
    if (other === undefined) {
      diffs.push({ subject: item.subject, id: item.id, fields: ['missing-after'] })
      continue
    }
    matched.add(key)
    const fields: string[] = []
    if (item.sha256 !== other.sha256) {
      fields.push('sha256')
    }
    for (const field of ['text', 'relation', 'ownership'] as const) {
      const left = item[field]
      const candidate = other[field]
      if (left !== undefined && candidate !== undefined && left !== candidate) {
        fields.push(field)
      }
    }
    if (fields.length > 0) {
      diffs.push({ subject: item.subject, id: item.id, fields })
    }
  }
  for (const item of after) {
    if (!matched.has(fingerprintKey(item))) {
      diffs.push({ subject: item.subject, id: item.id, fields: ['missing-before'] })
    }
  }
  return diffs
}

// ───────────────────────── 信封：作品包装怎么搭现有归档走 ─────────────────────────

export type WorkEnvelopeDigest = { subject: FingerprintSubject; id: string; sha256: string }

/**
 * 作品包装信封。这是本期的**未来增量接入点**：归档格式还没有作品/指令字段，
 * 所以信封整体塞进会话对象的 `archiveExtras`（未知键）——旧读取器原样往返，新读取器认得它。
 *
 * 信封里**没有正文副本**：`digests` 只有 id + sha256，附件只有引用。作品 W 因此不是第二套
 * 权威数据模型，正文的唯一权威仍是 `Session.messages`。
 */
export type WorkEnvelope = {
  formatVersion: number
  work: Work
  /** 还没有正式归档字段的用户设定（P1）：整份原样带着走。 */
  instructions: InstructionRecord[]
  /** 附件只留引用。 */
  attachmentRefs: { id: string; sessionId: string; messageId: string }[]
  /** 六个核心对象的 id + sha256（不含正文）。 */
  digests: WorkEnvelopeDigest[]
}

export const createWorkEnvelope = (wrapped: WrappedWork, port: HashPort): WorkEnvelope => {
  const fingerprints = fingerprintWrappedWork(wrapped, port)
  return {
    formatVersion: WORK_ENVELOPE_VERSION,
    work: wrapped.work,
    instructions: wrapped.instructions.map((item) => ({ ...item })),
    attachmentRefs: wrapped.attachments.map((item) => ({
      id: item.id,
      sessionId: item.sessionId,
      messageId: item.messageId,
    })),
    digests: fingerprints.map((item) => ({ subject: item.subject, id: item.id, sha256: item.sha256 })),
  }
}

/** 把信封挂到会话的未知键旁路槽上：已有的其它未知键一个不动（W4-A 行为）。 */
export const attachWorkEnvelope = (session: Session, envelope: WorkEnvelope): Session => {
  const existing = session.archiveExtras ?? {}
  const next: ArchiveExtras = {}
  for (const [key, value] of Object.entries(existing)) {
    next[key] = value
  }
  next[WORK_ENVELOPE_KEY] = envelope
  return { ...session, archiveExtras: next }
}

const pickKey = (source: ArchiveExtras, key: string): unknown => {
  for (const [name, value] of Object.entries(source)) {
    if (name === key) {
      return value
    }
  }
  return undefined
}

const asWorkEnvelope = (value: unknown): WorkEnvelope => {
  if (!isPlainObject(value)) {
    refuse('envelope-format-invalid', '信封不是对象')
  }
  const record = value as Record<string, unknown>
  if (record.formatVersion !== WORK_ENVELOPE_VERSION) {
    refuse('envelope-format-invalid', `未知信封版本 ${String(record.formatVersion)}`)
  }
  if (!isPlainObject(record.work) || typeof (record.work as Record<string, unknown>).id !== 'string') {
    refuse('envelope-format-invalid', '信封里没有作品')
  }
  const digests = Array.isArray(record.digests) ? (record.digests as WorkEnvelopeDigest[]) : []
  const instructions = Array.isArray(record.instructions)
    ? (record.instructions as InstructionRecord[])
    : []
  const attachmentRefs = Array.isArray(record.attachmentRefs)
    ? (record.attachmentRefs as WorkEnvelope['attachmentRefs'])
    : []
  return {
    formatVersion: WORK_ENVELOPE_VERSION,
    work: record.work as unknown as Work,
    instructions: instructions.map((item) => ({ ...item })),
    attachmentRefs,
    digests,
  }
}

/**
 * 读回信封。**旧归档没有信封时返回 null，绝不伪造作品或来源**（E09）。
 * 有信封但形状/版本不认识 → 拒绝（不猜）。
 */
export const readWorkEnvelope = (
  session: Session
): { envelope: WorkEnvelope | null; carried: ArchiveExtras } => {
  const carried = session.archiveExtras ?? {}
  const raw = pickKey(carried, WORK_ENVELOPE_KEY)
  if (raw === undefined) {
    return { envelope: null, carried }
  }
  return { envelope: asWorkEnvelope(raw), carried }
}

/** 往返后核对：用读回的六个对象重算指纹，和信封里存的 sha256 比。 */
export const verifyWorkEnvelope = (
  envelope: WorkEnvelope,
  wrapped: WrappedWork,
  port: HashPort
): FingerprintDiff[] => compareFingerprints(envelope.digests, fingerprintWrappedWork(wrapped, port))

// ───────────────────────── 边界：隐私 / 权限 / 派生数据 ─────────────────────────

/** 不允许进入任何作品投影的键（凭证、口令、诊断日志）。07 §4.3.5 的默认排除项。 */
const SENSITIVE_KEY = /api[-_]?key|secret|passphrase|password|credential|token|authorization|diagnostic|logcat/i

/** 递归找敏感键，返回路径清单（空数组 = 干净）。 */
export const findSensitiveKeys = (value: unknown, path = ''): string[] => {
  const out: string[] = []
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const here = `${path}[${index}]`
      for (const found of findSensitiveKeys(item, here)) {
        out.push(found)
      }
    })
    return out
  }
  if (!isPlainObject(value)) {
    return out
  }
  for (const [key, item] of Object.entries(value)) {
    const here = path === '' ? key : `${path}.${key}`
    if (SENSITIVE_KEY.test(key)) {
      out.push(here)
    }
    for (const found of findSensitiveKeys(item, here)) {
      out.push(found)
    }
  }
  return out
}

export type PublicationProjection = {
  license: WorkLicense
  publishable: boolean
  derivativeAllowed: boolean
  reasons: string[]
  /** 客户端只能给预览：真正发布/授权必须由未来的服务端核验（07 §4.3.5）。本期不实现。 */
  serverVerification: 'pending'
  sensitiveKeys: string[]
}

/**
 * 「能不能发布」的**客户端预览**：私有默认、导出不等于发布、来源不等于许可，
 * 含凭证/诊断字段一律不能进发布投影。真正的授权校验不在这里，也不由客户端自报。
 */
export const projectForPublication = (wrapped: WrappedWork): PublicationProjection => {
  const lineage = wrapped.work.lineage
  const sensitiveKeys = findSensitiveKeys(wrapped.work)
  const reasons: string[] = []
  if (lineage.license === 'private') {
    reasons.push('private-is-default')
  }
  if (sensitiveKeys.length > 0) {
    reasons.push('contains-credentials-or-diagnostics')
  }
  if (lineage.sourceWorkId !== null && lineage.license === 'private') {
    reasons.push('source-does-not-grant-license')
  }
  return {
    license: lineage.license,
    publishable: lineage.license !== 'private' && sensitiveKeys.length === 0,
    derivativeAllowed: lineage.license === 'fork-allowed',
    reasons,
    serverVerification: 'pending',
    sensitiveKeys,
  }
}

/**
 * 派生数据（摘要 / 记忆 / 角色设定提取）：带来源版本与范围，**永远不覆盖原文**。
 * 过期或换了分支就不能再用 —— 旧任务不得覆盖用户刚编辑的内容（E08）。
 */
export type DerivedMemory = {
  id: string
  workId: string
  branchId: string
  /** 派生时读了哪些消息的正文（来源版本由它们的指纹代表）。 */
  sourceMessageIds: string[]
  /** 派生时的来源指纹摘要（`memorySourceDigest` 算出来的那串）。 */
  sourceDigest: string
  text: string
  derivedAt: number
}

/** 派生数据自己的范围：作品 + 分支。不同分支同名角色/同名记忆靠它分开。 */
export const memoryScopeMatches = (
  memory: DerivedMemory,
  wrapped: WrappedWork,
  branchId: string
): boolean => memory.workId === wrapped.work.id && memory.branchId === branchId

/** 派生时记下来的来源摘要（用例/后台任务用它建记忆，往返后仍能复算）。 */
export const memorySourceDigest = (
  sourceMessageIds: readonly string[],
  wrapped: WrappedWork,
  port: HashPort
): string => {
  const fingerprints = fingerprintWrappedWork(wrapped, port)
  const parts: string[] = []
  for (const id of sourceMessageIds) {
    const found = fingerprints.find((item) => item.subject === 'message' && item.id === id)
    if (found === undefined) {
      refuse('future-content-target-not-found', id)
    }
    parts.push(found.sha256)
  }
  return port.sha256Hex(parts.join('|'))
}

/**
 * 这条派生数据还能不能进上下文：来源消息一个都不能少，且指纹与派生时一致。
 * 过期返回 false —— 调用方应当丢弃重算，而不是拿旧结果盖住用户刚改的正文。
 */
export const isMemoryFresh = (
  memory: DerivedMemory,
  wrapped: WrappedWork,
  port: HashPort
): boolean => {
  const fingerprints = fingerprintWrappedWork(wrapped, port)
  const parts: string[] = []
  for (const id of memory.sourceMessageIds) {
    const found = fingerprints.find((item) => item.subject === 'message' && item.id === id)
    if (found === undefined) {
      return false
    }
    parts.push(found.sha256)
  }
  if (parts.length === 0) {
    return false
  }
  return port.sha256Hex(parts.join('|')) === memory.sourceDigest
}
