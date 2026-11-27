/**
 * DP-2：生产用 IDB 后端。
 *   - 现场读取：只读打开 `chat-demo`（不带版本号、不带 upgrade，绝不触发升级；缺 sessions/files 存储即失败关闭）。
 *   - 快照存储：独立数据库 `chat-demo-protection`（v1），不动 chat-demo 的 DB_VERSION。
 * 本文件与 db.ts 无代码依赖（避免 store ↔ db ↔ protection 环）；库名由测试静态钉住。
 */

import { openDB, type IDBPDatabase } from 'idb'

import type { LiveSource, SnapshotStore } from './idbAdapter.js'
import type { SnapshotManifest } from './types.js'

export const LIVE_DB_NAME = 'chat-demo'
export const PROTECTION_DB_NAME = 'chat-demo-protection'
/** 保留最近 N 个已提交代（含刚提交的）；更旧的在 commit 同一事务里剪枝，限制附件副本占用。 */
export const KEEP_COMMITTED_GENERATIONS = 2

export type LiveSourceHandle = LiveSource & { close(): void }

export const openIdbLiveSource = async (): Promise<LiveSourceHandle> => {
  if (typeof indexedDB === 'undefined') {throw new Error('indexedDB is not available')}
  const db = await openDB(LIVE_DB_NAME)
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
      for (const old of committed.slice(KEEP_COMMITTED_GENERATIONS)) {await dropGeneration(tx, old.backupId)}
      await tx.done
    },
  }
}
