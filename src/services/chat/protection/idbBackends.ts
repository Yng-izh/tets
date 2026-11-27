/**
 * DP-2：生产用 IDB 后端。
 *   - 现场读取：只读打开 `chat-demo`（不带版本号、不带 upgrade，绝不触发升级；缺 sessions/files 存储即失败关闭）。
 *   - 快照存储：独立数据库 `chat-demo-protection`（v1），不动 chat-demo 的 DB_VERSION。
 * 本文件与 db.ts 无代码依赖（避免 store ↔ db ↔ protection 环）；库名由测试静态钉住。
 *
 * W6-A 接线（B13）：`bytes` 落盘/读盘的位置（`putObject` / `getObject` / `putManifest` / `getManifest`）
 * 全部过 `sealSnapshotBlob` / `openSnapshotBlob`。
 *   - 密钥端口由调用方注入（`SnapshotCryptoOptions`：SecureStorePort + CryptoPort），本文件不读 localStorage；
 *   - **不传就完全不启用**：`openIdbSnapshotStore()` 的行为与接线前逐字节相同（`dp*` / `p3f-*` 用例不受影响）；
 *   - 同一代共用一个盐 + 一个 KEK 缓存（`createSnapshotCryptoWiring`），N 个对象只派生 1 次 KEK；
 *   - manifest 除明文副本外再落一份密封副本 `manifestSealed`，读回一律以密封副本为准（见 `authenticatedManifest`）。
 */

import { openDB, type IDBPDatabase } from 'idb'

import { referencedFileIds, type LiveSource, type SnapshotStore } from './idbAdapter.js'
import {
  createSnapshotCryptoWiring,
  createSnapshotKekCache,
  openSnapshotBlob,
  openSnapshotManifest,
  sealSnapshotManifest,
  SNAPSHOT_SEALED_FROM_STORE_KEY,
  snapshotCryptoDeps,
  SnapshotCryptoError,
  type SnapshotCryptoDeps,
  type SnapshotCryptoOptions,
  type SnapshotSealSession,
} from './snapshotCrypto.js'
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
  /** W6-A：manifest 的认证密封副本（启用密钥后才有）。读回一律以它为准，明文副本只当账本。 */
  manifestSealed?: Uint8Array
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

export const openIdbSnapshotStore = async (cryptoPorts?: SnapshotCryptoOptions): Promise<SnapshotStoreHandle> => {
  const db = await openProtectionDb()
  /**
   * 不注入密钥端口 = 不启用加密（与接线前完全一致）。
   * 注入时把 KEK 缓存做成**一个实例**给两处用：wiring（封/解会话）与 `cryptoDeps`（迁移期明文代次的读回），
   * 否则同一代会派生两次 KEK。
   */
  const cryptoOptions =
    cryptoPorts === undefined
      ? undefined
      : { ...cryptoPorts, kekCache: cryptoPorts.kekCache ?? createSnapshotKekCache({ maxEntries: cryptoPorts.kekCacheEntries }) }
  const wiring = createSnapshotCryptoWiring(cryptoOptions)
  const cryptoDeps: SnapshotCryptoDeps | undefined = cryptoOptions === undefined ? undefined : snapshotCryptoDeps(cryptoOptions)
  /** backupId → 代数。只缓存元数据，不缓存对象内容；putObject 只有 backupId，必须靠它算 AAD 里的代数。 */
  const generations = new Map<string, number>()
  const generationOf = async (backupId: string): Promise<number> => {
    const known = generations.get(backupId)
    if (known !== undefined) {
      return known
    }
    const rec = (await db.get('generations', backupId)) as GenerationRecord | undefined
    if (rec === undefined) {
      throw new Error(`unknown generation ${backupId}`)
    }
    generations.set(backupId, rec.generation)
    return rec.generation
  }
  /**
   * W7-1：密钥"首次可用"的时间点（毫秒），一个连接读一次。
   * 缺省（没写标记）= 不做迁移期兼容，口径回到"凡是没有密封副本就是被剥掉"（W6-A 的既有行为）。
   */
  let sealEpoch: number | null | undefined
  const sealedFrom = async (): Promise<number | null> => {
    if (sealEpoch !== undefined) {
      return sealEpoch
    }
    if (cryptoOptions === undefined) {
      sealEpoch = null
      return null
    }
    const raw = await cryptoOptions.store.get(SNAPSHOT_SEALED_FROM_STORE_KEY)
    const value = raw === null || raw === '' ? Number.NaN : Number(raw)
    sealEpoch = Number.isFinite(value) && value > 0 ? value : null
    return sealEpoch
  }
  const recordOf = async (backupId: string): Promise<GenerationRecord | undefined> =>
    (await db.get('generations', backupId)) as GenerationRecord | undefined
  /**
   * 这一代是不是"开机之前写下的明文代次"：没有密封副本 **且** 早于密钥首次可用时间。
   *
   * 少了这条，开机后所有历史明文快照都会变成 `manifest-unreadable`（老用户升级即丢快照）；
   * 放宽成"没有密封副本就按明文读"，则"删掉 manifestSealed"又能把读取降级成 sha256-only。
   * 时间戳是能同时满足两者的唯一判据（记录里的 `createdAt` 在密封副本被删后仍然在）。
   */
  const isLegacyPlaintext = async (backupId: string): Promise<boolean> => {
    const rec = await recordOf(backupId)
    if (rec === undefined || rec.manifestSealed !== undefined) {
      return false
    }
    const epoch = await sealedFrom()
    return epoch !== null && rec.createdAt < epoch
  }
  const sessionFor = async (backupId: string): Promise<SnapshotSealSession> =>
    wiring.session(backupId, await generationOf(backupId))
  /**
   * manifest 的认证读取（W6-A + W7-1）：
   *   - 有密封副本 ⇒ 以它为准，并要求与明文副本逐字节一致（明文被改过 = 整代不可信）；
   *   - 没有密封副本但是"开机前的明文代次"（早于 `snapshot.sealedFrom`）⇒ 按明文读，兼容历史快照；
   *   - 没有密封副本但这一代本该密封（密钥环有当前版本）⇒ 有人把认证字段剥掉了，失败关闭，
   *     否则"删掉 manifestSealed"就能把读取打回 sha256-only 路径（与"删魔数降级"同一类攻击）。
   */
  const authenticatedManifest = async (rec: GenerationRecord): Promise<SnapshotManifest | undefined> => {
    if (rec.manifestSealed === undefined) {
      if (await isLegacyPlaintext(rec.backupId)) {
        return rec.manifest
      }
      const session = await sessionFor(rec.backupId)
      if (session.requireSealed) {
        throw new SnapshotCryptoError('wrong-key-or-corrupt')
      }
      return rec.manifest
    }
    return openSnapshotManifest(rec.manifestSealed, await sessionFor(rec.backupId), rec.manifest)
  }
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
      generations.set(backupId, generation)
      wiring.forget(backupId) // 同一 backupId 换了代数：旧会话（旧盐）作废
      return { generation, parentBackupId: last?.backupId ?? null }
    },
    putObject: async (backupId, objectId, bytes) => {
      if (!wiring.enabled) {
        await db.put('objects', bytes, objectKey(backupId, objectId))
        return
      }
      // 密封在事务之外完成（事务里 await 非 IDB 的 Promise 会让事务自动提交）
      const sealed = await (await sessionFor(backupId)).seal(bytes, objectId)
      await db.put('objects', sealed, objectKey(backupId, objectId))
    },
    getManifest: async (backupId) => {
      const rec = (await db.get('generations', backupId)) as GenerationRecord | undefined
      if (rec === undefined || !wiring.enabled) {
        return rec?.manifest
      }
      return authenticatedManifest(rec)
    },
    putManifest: async (backupId, manifest) => {
      // 先密封再开事务：事务里 await 密码学会让 readwrite 事务自动提交（TransactionInactiveError）。
      const session = wiring.enabled ? await sessionFor(backupId) : undefined
      const sealed = session !== undefined && session.requireSealed ? await sealSnapshotManifest(manifest, session) : undefined
      const tx = db.transaction('generations', 'readwrite')
      const rec = (await tx.store.get(backupId)) as GenerationRecord | undefined
      if (!rec || rec.state !== 'staging') {throw new Error(`no staging generation ${backupId}`)}
      await tx.store.put(sealed === undefined ? { ...rec, manifest } : { ...rec, manifest, manifestSealed: sealed })
      await tx.done
    },
    getObject: async (backupId, objectId) => {
      const value: unknown = await db.get('objects', objectKey(backupId, objectId))
      if (value === undefined || !wiring.enabled) {
        return value === undefined ? undefined : (value as Uint8Array)
      }
      // 迁移期的明文代次：字节不是信封，`requireSealed:false` 下原样返回（这是模块既有语义）。
      // 这一代不派生 KEK，也不进会话缓存。
      if (await isLegacyPlaintext(backupId)) {
        if (cryptoDeps === undefined) {
          return value as Uint8Array
        }
        return openSnapshotBlob(
          value as Uint8Array,
          objectId,
          { expectedGeneration: await generationOf(backupId), requireSealed: false },
          cryptoDeps
        )
      }
      return (await sessionFor(backupId)).open(value as Uint8Array, objectId)
    },
    discard: async (backupId) => {
      const tx = db.transaction(['generations', 'objects'], 'readwrite')
      await dropGeneration(tx, backupId)
      await tx.done
      generations.delete(backupId)
      wiring.forget(backupId)
    },
    commit: async (backupId) => {
      const tx = db.transaction(['generations', 'objects'], 'readwrite')
      const gens = tx.objectStore('generations')
      const rec = (await gens.get(backupId)) as GenerationRecord | undefined
      if (!rec || rec.state !== 'staging' || !rec.manifest) {
        throw new Error(`generation ${backupId} is unknown, not staging, or has no manifest`)
      }
      // 对象数对账用 manifest 的**计数**（明文账本字段；内容不参与本判定），加密与否同一口径。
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
      wiring.forget(backupId)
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
