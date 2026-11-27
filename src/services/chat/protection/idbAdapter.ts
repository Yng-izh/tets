/**
 * DP-2：IDB 快照端口适配器（纯逻辑：现场读取与快照存储都由调用方注入，本文件不碰 indexedDB / db.js）。
 *
 * 契约（对应 09 §5.3 L5、§5.5 “快照不得读到不存在的文件；被引用对象缺失时报告损坏”）：
 *   - capture：枚举现场 → 逐对象 canonical 序列化 / 取字节 → 写入暂存代 → 返回 manifest。
 *     任何枚举 / 读取 / 写入失败都抛错并丢弃暂存代，绝不返回空 manifest。
 *   - 被会话引用但现场不存在的文件仍写进 dependsOn，由 verifySnapshot 报 dangling-reference。
 *   - readObject 从存储读回（与 capture 写入路径独立）；commit / discard 转交存储。
 *   - 范围：sessions + files（历史覆盖导入 / 清空历史会替换的两个存储）；appAssets 不被这些操作触碰，不纳入。
 */

import { canonicalBytes } from './canonical.js'
import type { HashFn, RecordCounts, SnapshotManifest, SnapshotObjectEntry, SnapshotPort } from './types.js'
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
}

export const IDB_SCHEMA_VERSION = 12
/** 旧客户端没有账号概念，数据按设备全局。 */
export const DEVICE_SCOPE_ID = 'device-global'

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

/** 现场计数（与 capture 同一套枚举）；枚举失败抛错，不回 0。assets 不在本切片范围，恒为 0。 */
export const readLiveCountsFrom = async (
  live: LiveSource
): Promise<{ sessions: number; files: number; assets: number }> => {
  const sessions = asIdList(await live.listSessionIds(), 'listSessionIds')
  const files = asIdList(await live.listFileIds(), 'listFileIds')
  return { sessions: sessions.length, files: files.length, assets: 0 }
}

const defaultNewId = (): string => {
  const rnd = globalThis.crypto?.randomUUID?.() ?? `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
  return `bk-${rnd}`
}

export const createIdbSnapshotPort = (deps: IdbSnapshotPortDeps): SnapshotPort => {
  const { live, store, hash } = deps
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? defaultNewId

  const capture: SnapshotPort['capture'] = async () => {
    // 先枚举再开代：枚举失败时没有任何暂存可清理。
    const sessionIds = asIdList(await live.listSessionIds(), 'listSessionIds')
    const fileIds = asIdList(await live.listFileIds(), 'listFileIds')
    const backupId = newId()
    const { generation, parentBackupId } = await store.begin(backupId)
    try {
      const objects: SnapshotObjectEntry[] = []
      let messages = 0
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
        await put(`session:${id}`, 'session', canonicalBytes(session), referencedFileIds(sl).map((f) => `file:${f}`))
      }
      for (const id of fileIds) {
        const bytes = await live.readFile(id)
        if (!(bytes instanceof Uint8Array)) {
          throw new Error(`file "${id}" listed but not readable (changed during capture?)`)
        }
        await put(`file:${id}`, 'file', bytes, [])
      }
      const recordCounts: RecordCounts = { sessions: sessionIds.length, messages, files: fileIds.length, assets: 0 }
      const unsealed: SnapshotManifest = {
        formatVersion: SNAPSHOT_FORMAT_VERSION,
        schemaVersion: deps.schemaVersion ?? IDB_SCHEMA_VERSION,
        backupId,
        parentBackupId,
        generation,
        scopeId: DEVICE_SCOPE_ID,
        sourceAppVersion: deps.appVersion ?? 'unknown',
        createdAt: now(),
        snapshotRevision: generation,
        lastDurableSequence: null,
        recordCounts,
        objects,
        encryption: { algorithm: 'none', keyVersion: null },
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
    readObject: (backupId, objectId) => store.getObject(backupId, objectId),
    commit: (backupId) => store.commit(backupId),
    discard: (backupId) => store.discard(backupId),
  }
}
