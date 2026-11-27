/**
 * DP-2：生产用 IDB 后端。
 *   - 现场读取：只读打开 `chat-demo`（不带版本号、不带 upgrade，绝不触发升级；缺 sessions/files 存储即失败关闭）。
 *   - 快照存储：独立数据库 `chat-demo-protection`（v1），不动 chat-demo 的 DB_VERSION。
 * 本文件与 db.ts 无代码依赖（避免 store ↔ db ↔ protection 环）；库名由测试静态钉住。
 */

import { openDB, type IDBPDatabase } from 'idb'

import { referencedFileIds, type LiveSource, type SnapshotStore } from './idbAdapter.js'
import type { SnapshotManifest } from './types.js'

export const LIVE_DB_NAME = 'chat-demo'
export const PROTECTION_DB_NAME = 'chat-demo-protection'
/**
 * 保留最近 N 个已提交代（含刚提交的）；更旧的在 commit 同一事务里剪枝，限制附件副本占用。
 * D6/F2：另外**至少保留最近一代非空有效快照**——空库快照（清空后再清空）不能把唯一有数据的点挤掉。
 * 上限：最近 N 代 + 至多 1 个受保护的非空点，即最多 N+1 = 3 代（仅当最近 N 代全是空快照时才会多出那 1 代）。
 */
export const KEEP_COMMITTED_GENERATIONS = 2

export type LiveSourceHandle = LiveSource & { close(): void }

/** 带 Aborted 标记的哨兵：升级事务一开始（oldVersion=0 = 库不存在）就中止，openDB 随之 reject，且不会留下空库。 */
const NOT_EXISTS = 'live database does not exist'

/**
 * D6 低②：只读打开现场库。不带版本号直接 open 会在库不存在时真的创建空 chat-demo@1；
 * 这里在 upgrade 里遇到 oldVersion=0 就中止版本变更事务（库不会被创建），再按「现场库不存在」失败关闭。
 */
const openExistingLiveDb = async (): Promise<IDBPDatabase> => {
  let missing = false
  try {
    return await openDB(LIVE_DB_NAME, undefined, {
      upgrade(_db, oldVersion, _newVersion, tx) {
        if (oldVersion === 0) {
          missing = true
          tx.done.catch(() => {}) // abort 会让 done reject；已按「库不存在」处理，别留下 unhandledRejection
          tx.abort()
        }
      },
    })
  } catch (err) {
    if (missing) {throw new Error(NOT_EXISTS)}
    throw err
  }
}

export const openIdbLiveSource = async (): Promise<LiveSourceHandle> => {
  if (typeof indexedDB === 'undefined') {throw new Error('indexedDB is not available')}
  const db = await openExistingLiveDb()
  if (!db.objectStoreNames.contains('sessions') || !db.objectStoreNames.contains('files')) {
    db.close()
    throw new Error('live database is missing sessions/files stores')
  }
  const ids = async (store: 'sessions' | 'files'): Promise<string[]> =>
    (await db.getAllKeys(store)).map((key) => String(key))
  return {
    listSessionIds: () => ids('sessions'),
    listFileIds: () => ids('files'),
    readSession: async (id) => (await db.get('sessions', id)) as unknown,
    readFile: async (id) => {
      const blob = ((await db.get('files', id)) as { blob?: Blob } | undefined)?.blob
      return blob === undefined ? undefined : new Uint8Array(await blob.arrayBuffer())
    },
    close: () => db.close(),
  }
}

type GenerationRecord = {
  backupId: string
  generation: number
  state: 'staging' | 'committed'
  createdAt: number
  manifest?: SnapshotManifest
}

type DropTx = { objectStore(name: 'generations' | 'objects'): { delete(key: string | IDBKeyRange): Promise<void> } }

export type SnapshotStoreHandle = SnapshotStore & { close(): void }

const objectKey = (backupId: string, objectId: string) => `${backupId}|${objectId}`
const rangeOf = (backupId: string) => IDBKeyRange.bound(`${backupId}|`, `${backupId}|\uffff`)

const openProtectionDb = (): Promise<IDBPDatabase> => {
  if (typeof indexedDB === 'undefined') {throw new Error('indexedDB is not available')}
  return openDB(PROTECTION_DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore('generations', { keyPath: 'backupId' })
      db.createObjectStore('objects')
    },
  })
}

export const openIdbSnapshotStore = async (): Promise<SnapshotStoreHandle> => {
  const db = await openProtectionDb()
  const dropGeneration = async (tx: DropTx, backupId: string) => {
    await tx.objectStore('generations').delete(backupId)
    await tx.objectStore('objects').delete(rangeOf(backupId))
  }
  return {
    close: () => db.close(),
    begin: async (backupId) => {
      const tx = db.transaction(['generations', 'objects'], 'readwrite')
      const all = (await tx.objectStore('generations').getAll()) as GenerationRecord[]
      // 命令被 enqueueBackup + importingHistory 串行化：任何遗留的暂存代都是中断的残骸，先清掉。
      for (const g of all.filter((x) => x.state === 'staging')) {await dropGeneration(tx, g.backupId)}
      const last = all.filter((x) => x.state === 'committed').sort((a, b) => b.generation - a.generation)[0]
      const generation = (last?.generation ?? 0) + 1
      const record: GenerationRecord = { backupId, generation, state: 'staging', createdAt: Date.now() }
      await tx.objectStore('generations').put(record)
      await tx.done
      return { generation, parentBackupId: last?.backupId ?? null }
    },
    putObject: async (backupId, objectId, bytes) => {
      await db.put('objects', bytes, objectKey(backupId, objectId))
    },
    getManifest: async (backupId) => {
      const rec = (await db.get('generations', backupId)) as GenerationRecord | undefined
      return rec?.manifest
    },
    putManifest: async (backupId, manifest) => {
      const tx = db.transaction('generations', 'readwrite')
      const rec = (await tx.store.get(backupId)) as GenerationRecord | undefined
      if (!rec || rec.state !== 'staging') {throw new Error(`no staging generation ${backupId}`)}
      await tx.store.put({ ...rec, manifest })
      await tx.done
    },
    getObject: async (backupId, objectId) => {
      const value: unknown = await db.get('objects', objectKey(backupId, objectId))
      return value === undefined ? undefined : (value as Uint8Array)
    },
    discard: async (backupId) => {
      const tx = db.transaction(['generations', 'objects'], 'readwrite')
      await dropGeneration(tx, backupId)
      await tx.done
    },
    commit: async (backupId) => {
      const tx = db.transaction(['generations', 'objects'], 'readwrite')
      const gens = tx.objectStore('generations')
      const rec = (await gens.get(backupId)) as GenerationRecord | undefined
      if (!rec || rec.state !== 'staging' || !rec.manifest) {
        throw new Error(`generation ${backupId} is unknown, not staging, or has no manifest`)
      }
      const stored = await tx.objectStore('objects').count(rangeOf(backupId))
      if (stored !== rec.manifest.objects.length) {
        throw new Error(`object count mismatch: stored ${stored}, manifest ${rec.manifest.objects.length}`)
      }
      await gens.put({ ...rec, state: 'committed' })
      const committed = ((await gens.getAll()) as GenerationRecord[])
        .filter((g) => g.state === 'committed')
        .sort((a, b) => b.generation - a.generation)
      const keep = new Set(committed.slice(0, KEEP_COMMITTED_GENERATIONS).map((g) => g.backupId))
      const lastNonEmpty = committed.find((g) => (g.manifest?.objects.length ?? 0) > 0)
      if (lastNonEmpty) {keep.add(lastNonEmpty.backupId)}
      for (const old of committed.filter((g) => !keep.has(g.backupId))) {await dropGeneration(tx, old.backupId)}
      await tx.done
    },
  }
}

/** merge / skip 提交前的只读预判视图（D4）：读暂存会话摘要、本地同 id 更新时间与本地已有附件 id。 */
export type StagedRef = { id: string; title: string; updatedAt: number; files: string[] }

export interface MergePreviewSource {
  readStaged(): Promise<StagedRef[]>
  readLocalUpdatedAt(ids: readonly string[]): Promise<Map<string, number>>
  existingFileIds(ids: readonly string[]): Promise<Set<string>>
  close(): void
}

const EMPTY_PREVIEW: MergePreviewSource = {
  readStaged: async () => [],
  readLocalUpdatedAt: async () => new Map(),
  existingFileIds: async () => new Set(),
  close: () => {},
}

export const openIdbMergePreview = async (): Promise<MergePreviewSource> => {
  // 没有 IndexedDB 的环境（裸 Node 单测）本来就没有本地库可被覆盖，db.ts 自身也无法工作；
  // 有 IndexedDB 但打不开 / 缺存储一律抛错（失败关闭）。
  if (typeof indexedDB === 'undefined') {return EMPTY_PREVIEW}
  const db = await openExistingLiveDb()
  const need = ['sessions', 'files', 'sessionsStaging', 'filesStaging']
  if (need.some((name) => !db.objectStoreNames.contains(name))) {
    db.close()
    throw new Error('live database is missing stores required for merge preview')
  }
  return {
    readStaged: async () => {
      const out: StagedRef[] = []
      const tx = db.transaction('sessionsStaging')
      for (let c = await tx.store.openCursor(); c; c = await c.continue()) {
        const s = c.value as { id: string; title?: string; updatedAt: number; messages?: unknown }
        out.push({ id: s.id, title: String(s.title ?? ''), updatedAt: s.updatedAt, files: referencedFileIds(s) })
      }
      return out
    },
    readLocalUpdatedAt: async (ids) => {
      const map = new Map<string, number>()
      for (const id of ids) {
        const local = (await db.get('sessions', id)) as { updatedAt: number } | undefined
        if (local !== undefined) {map.set(id, local.updatedAt)}
      }
      return map
    },
    existingFileIds: async (ids) => {
      const found = new Set<string>()
      for (const id of ids) {
        if ((await db.getKey('files', id)) !== undefined) {found.add(id)}
      }
      return found
    },
    close: () => db.close(),
  }
}
