/**
 * DP-2：IDB 快照端口适配器（纯逻辑：现场读取与快照存储都由调用方注入，本文件不碰 indexedDB / db.js）。
 *
 * 契约（对应 09 §5.3 L5、§5.5 “快照不得读到不存在的文件；被引用对象缺失时报告损坏”）：
 *   - capture：枚举现场 → 逐对象 canonical 序列化 / 取字节 → 写入暂存代 → 返回 manifest。
 *     任何枚举 / 读取 / 写入失败都抛错并丢弃暂存代，绝不返回空 manifest。
 *   - 被会话引用但现场不存在的文件（导入时「缺图只显示文件名」的合法状态）写进 dependsOn，并在 manifest.missingObjects
 *     显式登记（D6/F1）；未登记的悬空引用仍由 verifySnapshot 报 dangling-reference。
 *   - readObject 从存储读回（与 capture 写入路径独立）；commit / discard 转交存储。
 *   - 范围：sessions + files（历史覆盖导入 / 清空历史会替换的两个存储）；appAssets 不被这些操作触碰，不纳入。
 *
 * W10-04：`manifest.scopeId` 不再写死。capture 通过注入的 `scope` 端口问"现在是谁"，把**实际用到的**
 * scope 写进 manifest；没有账号体系时退化到 `DEVICE_SCOPE_ID`（退化决定由 `activeScope.resolveActiveScope`
 * 记进诊断，不静默）。恢复侧读同一个字段判归属（`restoreFromIdb` → `evaluateRestoreAdmission`）。
 */

import { DEVICE_SCOPE_ID, resolveActiveScope, type ActiveScopePort } from './activeScope.js'
import { canonicalBytes } from './canonical.js'
import type {
  HashFn,
  RecordCounts,
  SnapshotManifest,
  SnapshotMissingEntry,
  SnapshotObjectEntry,
  SnapshotPort,
} from './types.js'
import { SNAPSHOT_FORMAT_VERSION } from './types.js'

/** 现场只读视图。所有方法失败必须 reject；list 必须返回数组。 */
export interface LiveSource {
  listSessionIds(): Promise<string[]>
  readSession(id: string): Promise<unknown | undefined>
  listFileIds(): Promise<string[]>
  readFile(id: string): Promise<Uint8Array | undefined>
}

/** 快照存储。begin 开一个暂存代；commit 前的代不得被当作可用快照。 */
export interface SnapshotStore {
  begin(backupId: string): Promise<{ generation: number; parentBackupId: string | null }>
  putObject(backupId: string, objectId: string, bytes: Uint8Array): Promise<void>
  putManifest(backupId: string, manifest: SnapshotManifest): Promise<void>
  /** D6/F5：读回落盘的 manifest（commit 前再校验）。 */
  getManifest(backupId: string): Promise<SnapshotManifest | undefined>
  getObject(backupId: string, objectId: string): Promise<Uint8Array | undefined>
  commit(backupId: string): Promise<void>
  discard(backupId: string): Promise<void>
}

export type IdbSnapshotPortDeps = {
  live: LiveSource
  store: SnapshotStore
  hash: HashFn
  schemaVersion?: number
  appVersion?: string
  now?: () => number
  newId?: () => string
  /**
   * W7-1：这一代 manifest 的加密声明（**据实**写，不是装饰）。
   *
   * 缺省 = `{ algorithm: 'none', keyVersion: null }`，即"接线前"的明文口径（`w6a` 用例 2 钉着它）;
   * 接上密钥环后由 `snapshotKeyManager.snapshotEncryptionDeclaration` 惰性提供
   * `{ algorithm: 'AES-256-GCM', keyVersion }`。取的是承诺，因为这个值要在 capture 里 await；
   * 取不到（端口故障）就照原样上抛 —— 那一代 capture 失败并被丢弃，不会写下一份说谎的 manifest。
   */
  encryption?: SnapshotManifest['encryption'] | (() => Promise<SnapshotManifest['encryption']>)
  /**
   * W10-04：活动账号 scope 的来源端口（账号层落地后由调用方注入）。
   *
   * 不传 = 走 `activeScope.resolveActiveScope()`：没有账号体系 ⇒ `DEVICE_SCOPE_ID`，并把这次退化
   * 写进诊断（`reason` 字段说明是"没有端口"还是"端口给了未知值 / 抛错"）。capture 把实际用到的
   * scope 写进 `manifest.scopeId` —— 恢复判定与墓碑都按这个字段判归属，所以它必须是**据实**的。
   */
  scope?: ActiveScopePort | null
}

export const IDB_SCHEMA_VERSION = 12
/**
 * 旧客户端没有账号概念，数据按设备全局。常量本体在 `activeScope.ts`（本文件与恢复入口共用；
 * 放这里会与 `activeScope` 形成 import 环），这里 re-export 保持既有 import 点不变。
 */
export { DEVICE_SCOPE_ID }

const asIdList = (value: unknown, what: string): string[] => {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || id === '')) {
    throw new TypeError(`${what} did not return a list of non-empty ids`)
  }
  return value as string[]
}

type SessionLike = { messages?: unknown }

/** 与 db.ts 的 referencedFileIds 同口径：只有 user 消息的 files[].id。 */
export const referencedFileIds = (session: SessionLike): string[] => {
  const messages = Array.isArray(session.messages) ? (session.messages as unknown[]) : []
  const ids = new Set<string>()
  for (const raw of messages) {
    const m = raw as { role?: unknown; files?: unknown } | null
    if (m?.role !== 'user' || !Array.isArray(m.files)) {continue}
    for (const f of m.files as Array<{ id?: unknown }>) {
      if (typeof f?.id === 'string') {ids.add(f.id)}
    }
  }
  return [...ids]
}

/** 把「会话引用了、但不在 present 里」的附件整理成显式 missing 条目（按 id 升序，referencedBy 升序）。 */
const collectMissing = (refs: Map<string, Set<string>>, present: ReadonlySet<string>): SnapshotMissingEntry[] =>
  [...refs]
    .filter(([fileObjectId]) => !present.has(fileObjectId))
    .map(([id, by]) => ({ id, referencedBy: [...by].sort() }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))

const addRefs = (refs: Map<string, Set<string>>, sessionObjectId: string, session: SessionLike): void => {
  for (const f of referencedFileIds(session)) {
    const key = `file:${f}`
    const by = refs.get(key) ?? new Set<string>()
    by.add(sessionObjectId)
    refs.set(key, by)
  }
}

/**
 * 现场计数（与 capture 同一套枚举与同一 missing 口径）；枚举 / 读取失败抛错，不回 0。assets 不在本切片范围，恒为 0。
 * missingFiles = 会话引用但不在 files 存储里的附件个数（D6/F1，与 manifest.recordCounts.missingFiles 对账）。
 */
export const readLiveCountsFrom = async (
  live: LiveSource
): Promise<{ sessions: number; files: number; assets: number; missingFiles: number }> => {
  const sessions = asIdList(await live.listSessionIds(), 'listSessionIds')
  const files = asIdList(await live.listFileIds(), 'listFileIds')
  const refs = new Map<string, Set<string>>()
  for (const id of sessions) {
    const session = await live.readSession(id)
    if (session === undefined || session === null) {
      throw new Error(`session "${id}" listed but not readable (changed during live count?)`)
    }
    addRefs(refs, `session:${id}`, session as SessionLike)
  }
  const missing = collectMissing(refs, new Set(files.map((f) => `file:${f}`)))
  return { sessions: sessions.length, files: files.length, assets: 0, missingFiles: missing.length }
}

const defaultNewId = (): string => {
  const rnd = globalThis.crypto?.randomUUID?.() ?? `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
  return `bk-${rnd}`
}

export const createIdbSnapshotPort = (deps: IdbSnapshotPortDeps): SnapshotPort => {
  const { live, store, hash } = deps
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? defaultNewId
  const resolveEncryption = async (): Promise<SnapshotManifest['encryption']> => {
    if (typeof deps.encryption === 'function') {
      return await deps.encryption()
    }
    return deps.encryption ?? { algorithm: 'none', keyVersion: null }
  }

  const capture: SnapshotPort['capture'] = async () => {
    // 先枚举再开代：枚举失败时没有任何暂存可清理。
    const sessionIds = asIdList(await live.listSessionIds(), 'listSessionIds')
    const fileIds = asIdList(await live.listFileIds(), 'listFileIds')
    const backupId = newId()
    const { generation, parentBackupId } = await store.begin(backupId)
    try {
      const objects: SnapshotObjectEntry[] = []
      let messages = 0
      const refs = new Map<string, Set<string>>()
      const put = async (id: string, kind: SnapshotObjectEntry['kind'], bytes: Uint8Array, dependsOn: string[]) => {
        await store.putObject(backupId, id, bytes)
        objects.push({ id, kind, byteLength: bytes.byteLength, sha256: await hash(bytes), dependsOn })
      }
      for (const id of sessionIds) {
        const session = await live.readSession(id)
        if (session === undefined || session === null) {
          throw new Error(`session "${id}" listed but not readable (changed during capture?)`)
        }
        const sl = session as SessionLike
        if (Array.isArray(sl.messages)) {messages += sl.messages.length}
        addRefs(refs, `session:${id}`, sl)
        await put(`session:${id}`, 'session', canonicalBytes(session), referencedFileIds(sl).map((f) => `file:${f}`))
      }
      for (const id of fileIds) {
        const bytes = await live.readFile(id)
        if (!(bytes instanceof Uint8Array)) {
          throw new Error(`file "${id}" listed but not readable (changed during capture?)`)
        }
        await put(`file:${id}`, 'file', bytes, [])
      }
      const missingObjects = collectMissing(refs, new Set(fileIds.map((f) => `file:${f}`)))
      const recordCounts: RecordCounts = {
        sessions: sessionIds.length,
        messages,
        files: fileIds.length,
        assets: 0,
        missingFiles: missingObjects.length,
      }
      const encryption = await resolveEncryption()
      // W10-04：归属也要**在开代之后、写 manifest 之前**确定（取不到就退化并留诊断）。
      const scope = await resolveActiveScope(deps.scope, 'snapshot-capture')
      const unsealed: SnapshotManifest = {
        formatVersion: SNAPSHOT_FORMAT_VERSION,
        schemaVersion: deps.schemaVersion ?? IDB_SCHEMA_VERSION,
        backupId,
        parentBackupId,
        generation,
        scopeId: scope.scopeId,
        sourceAppVersion: deps.appVersion ?? 'unknown',
        createdAt: now(),
        snapshotRevision: generation,
        lastDurableSequence: null,
        recordCounts,
        objects,
        missingObjects,
        encryption,
        verification: { state: 'unverified' },
        manifestSha256: '',
      }
      const manifest = { ...unsealed, manifestSha256: await hash(canonicalBytes(unsealed)) }
      await store.putManifest(backupId, manifest)
      return manifest
    } catch (err) {
      await store.discard(backupId).catch(() => {})
      throw err
    }
  }

  return {
    capture,
    readManifest: (backupId) => store.getManifest(backupId),
    readObject: (backupId, objectId) => store.getObject(backupId, objectId),
    commit: (backupId) => store.commit(backupId),
    discard: (backupId) => store.discard(backupId),
  }
}
