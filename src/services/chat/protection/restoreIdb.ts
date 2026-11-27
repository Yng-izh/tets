/**
 * P3-f：恢复用 IDB 端口（快照目录 / 现场写入目标 / 感知保护点与配额的快照存储）。
 *   - 快照库 `chat-demo-protection` v1，结构与 DP-2 相同（generations / objects）；记录上新增可选字段 operation / protected。
 *   - 现场库 `chat-demo`：不带 upgrade 逻辑地只读打开（库不存在则中止版本变更事务，绝不创建空库，F6）；
 *     不改 DB_VERSION，写入只经 sessionsStaging/filesStaging，再在一个事务里原子替换。
 * 注意：生产 guard（guard.ts）仍用 DP-2 的 openIdbSnapshotStore（固定「最近 N 代」剪枝，不认保护点）；
 * 切换到 openRetentionGuardBackends 是 P3-i 的接线工作。
 *
 * W6-A 接线（B13）：本文件的对象读回（`openIdbSnapshotCatalog.readObject`）与 manifest 读（`readManifest`
 * / `listGenerations`）全部过 `openSnapshotBlob` / `openSnapshotManifest`；对象写入不经本文件 ——
 * `commitWithRetention` 只换 commit，对象仍由同一个（已密封的）store 句柄的 `putObject` 落盘，
 * 所以两条提交路径写出来的字节口径一致。密钥端口由调用方注入（`RetentionBackendOptions.crypto`），
 * 不传就完全不启用（既有 dp* / p3f-* 用例行为不变）。
 */
import { openDB, type IDBPDatabase } from 'idb'

import { webCryptoSha256 } from './canonical.js'
import { createIdbSnapshotPort, readLiveCountsFrom, referencedFileIds } from './idbAdapter.js'
import { openIdbLiveSource, openIdbSnapshotStore, KEEP_COMMITTED_GENERATIONS, LIVE_DB_NAME, PROTECTION_DB_NAME } from './idbBackends.js'
import { snapshotEncryptionDeclaration } from './snapshotKeyManager.js'
import { planRetention } from './restoreRetention.js'
import type { GenerationInfo, RestoreTarget, SnapshotCatalog } from './restoreTypes.js'
import {
  createSnapshotCryptoWiring,
  createSnapshotKekCache,
  openSnapshotBlob,
  openSnapshotManifest,
  SNAPSHOT_SEALED_FROM_STORE_KEY,
  snapshotCryptoDeps,
  SnapshotCryptoError,
  type SnapshotCryptoDeps,
  type SnapshotCryptoOptions,
} from './snapshotCrypto.js'
import type { SnapshotManifest, SnapshotRequest } from './types.js'

export type CatalogHandle = SnapshotCatalog & { close(): void; raw: IDBPDatabase }

/**
 * 代记录 + W6-A 的密封 manifest 副本。`GenerationInfo` 在 restoreTypes.ts（本批不动），
 * 所以这里用交叉类型就地扩展，不改对外类型。
 */
type SealedGenerationInfo = GenerationInfo & { manifestSealed?: Uint8Array }

const keyOf = (backupId: string, objectId: string): string => `${backupId}|${objectId}`

const openProtectionRaw = (): Promise<IDBPDatabase> => {
  if (typeof indexedDB === 'undefined') {throw new Error('indexedDB is not available')}
  return openDB(PROTECTION_DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore('generations', { keyPath: 'backupId' })
      db.createObjectStore('objects')
    },
  })
}

export const openIdbSnapshotCatalog = async (cryptoPorts?: SnapshotCryptoOptions): Promise<CatalogHandle> => {
  const db = await openProtectionRaw()
  const cryptoOptions =
    cryptoPorts === undefined
      ? undefined
      : { ...cryptoPorts, kekCache: cryptoPorts.kekCache ?? createSnapshotKekCache({ maxEntries: cryptoPorts.kekCacheEntries }) }
  const wiring = createSnapshotCryptoWiring(cryptoOptions)
  const cryptoDeps: SnapshotCryptoDeps | undefined = cryptoOptions === undefined ? undefined : snapshotCryptoDeps(cryptoOptions)
  /** W7-1：密钥首次可用时间（一个连接读一次）；缺省 = 不做迁移期兼容（W6-A 口径）。 */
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
  /** 开机之前写下的明文代次：没有密封副本且早于密钥首次可用时间（口径见 `idbBackends.isLegacyPlaintext`）。 */
  const isLegacyPlaintext = async (rec: SealedGenerationInfo): Promise<boolean> => {
    if (rec.manifestSealed !== undefined) {
      return false
    }
    const epoch = await sealedFrom()
    return epoch !== null && rec.createdAt < epoch
  }
  const patch = async (backupId: string, fn: (rec: GenerationInfo) => GenerationInfo): Promise<void> => {
    const tx = db.transaction('generations', 'readwrite')
    const rec = (await tx.store.get(backupId)) as GenerationInfo | undefined
    if (!rec) {
      tx.abort()
      throw new Error(`generation ${backupId} not found`)
    }
    await tx.store.put(fn(rec))
    await tx.done
  }
  /**
   * 认证 manifest：有密封副本就**只认它**（并把明文副本当"期望值"逐字节比对）；
   * 该密封而没密封 = 认证字段被剥掉，整代不可读。W7-1 的例外只有一种：**开机之前**写下的明文代次
   * （早于 `snapshot.sealedFrom`）本来就该是明文，照旧返回，老用户升级后才不会丢掉历史快照。
   *
   * 认证失败只让**这一代**变成 `manifest-unreadable`（返回 undefined，不抛）——
   * 抛的话一代坏了整个恢复列表都打不开。但**端口故障照旧上抛**（不吞成"没有密钥"）。
   */
  const authenticatedManifest = async (rec: SealedGenerationInfo): Promise<SnapshotManifest | undefined> => {
    if (!wiring.enabled) {
      return rec.manifest
    }
    if (rec.manifestSealed === undefined) {
      if (await isLegacyPlaintext(rec)) {
        return rec.manifest
      }
      const session = await wiring.session(rec.backupId, rec.generation)
      return session.requireSealed ? undefined : rec.manifest
    }
    try {
      return await openSnapshotManifest(rec.manifestSealed, await wiring.session(rec.backupId, rec.generation), rec.manifest)
    } catch (err) {
      if (err instanceof SnapshotCryptoError) {
        return undefined
      }
      throw err
    }
  }
  return {
    raw: db,
    close: () => db.close(),
    listGenerations: async () => {
      const records = (await db.getAll('generations')) as SealedGenerationInfo[]
      const out: GenerationInfo[] = []
      for (const rec of records) {
        // 认证过的 manifest 才是事实来源；认证不过就把 manifest 摘掉（列表里显示 manifest-unreadable）
        const manifest = await authenticatedManifest(rec)
        const next: GenerationInfo = { ...rec }
        delete (next as SealedGenerationInfo).manifestSealed
        if (manifest === undefined) {
          delete next.manifest
        } else {
          next.manifest = manifest
        }
        out.push(next)
      }
      return out
    },
    readManifest: async (id) => {
      const rec = (await db.get('generations', id)) as SealedGenerationInfo | undefined
      if (rec === undefined) {
        return undefined
      }
      return authenticatedManifest(rec)
    },
    readObject: async (id, objectId) => {
      const v: unknown = await db.get('objects', keyOf(id, objectId))
      if (v === undefined || !wiring.enabled) {
        return v === undefined ? undefined : (v as Uint8Array)
      }
      const rec = (await db.get('generations', id)) as SealedGenerationInfo | undefined
      if (rec === undefined) {
        throw new Error(`generation ${id} not found`)
      }
      // 迁移期明文代次：不是信封就原样返回（`requireSealed:false` 的既有语义），也不派生 KEK。
      if (await isLegacyPlaintext(rec)) {
        if (cryptoDeps === undefined) {
          return v as Uint8Array
        }
        return openSnapshotBlob(v as Uint8Array, objectId, { expectedGeneration: rec.generation, requireSealed: false }, cryptoDeps)
      }
      return (await wiring.session(id, rec.generation)).open(v as Uint8Array, objectId)
    },
    setProtected: (id, value) =>
      patch(id, (rec) => {
        const next: GenerationInfo = { ...rec }
        if (value) {next.protected = true} else {delete next.protected}
        return next
      }),
    setOperation: (id, operation) => patch(id, (rec) => ({ ...rec, operation })),
  }
}

const NEED_STORES = ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries'] as const

/** 只读打开已存在的现场库：库不存在时在升级事务里中止，不会留下空库（F6）。 */
const openExistingLive = async (): Promise<IDBPDatabase> => {
  if (typeof indexedDB === 'undefined') {throw new Error('indexedDB is not available')}
  let missing = false
  try {
    return await openDB(LIVE_DB_NAME, undefined, {
      upgrade(_db, oldVersion, _newVersion, tx) {
        if (oldVersion === 0) {
          missing = true
          tx.done.catch(() => {})
          tx.abort()
        }
      },
    })
  } catch (err) {
    throw missing ? new Error('live database does not exist') : err
  }
}

type StoredFileRow = { id: string; blob: Blob }
type SessionRow = { id: string; title?: string; createdAt?: number; updatedAt?: number; pinnedAt?: number; messages?: unknown }

/** 与 db.ts storedSummary 同口径：只带列表元数据 + fileIds（只统计 user 消息的附件）。 */
const summaryOf = (s: SessionRow) => ({
  id: s.id,
  title: s.title,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
  ...(s.pinnedAt === undefined ? {} : { pinnedAt: s.pinnedAt }),
  fileIds: referencedFileIds(s),
})

const abortQuietly = (tx: { abort(): void }): void => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败而中止
  }
}

export type TargetHandle = RestoreTarget & { close(): void }

export const openIdbRestoreTarget = async (): Promise<TargetHandle> => {
  const db = await openExistingLive()
  const lacking = NEED_STORES.filter((name) => !db.objectStoreNames.contains(name))
  if (lacking.length > 0) {
    db.close()
    throw new Error(`live database is missing stores: ${lacking.join(',')}`)
  }
  const ids = async (store: 'sessionsStaging' | 'filesStaging'): Promise<string[]> =>
    (await db.getAllKeys(store)).map(String)
  return {
    close: () => db.close(),
    clearStaging: async () => {
      const tx = db.transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
      await Promise.all([tx.objectStore('sessionsStaging').clear(), tx.objectStore('filesStaging').clear(), tx.done])
    },
    discardStaging: async () => {
      const tx = db.transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
      await Promise.all([tx.objectStore('sessionsStaging').clear(), tx.objectStore('filesStaging').clear(), tx.done])
    },
    stageSession: async (_id, session) => {
      await db.put('sessionsStaging', session)
    },
    stageFile: async (id, bytes, mimeType) => {
      const row: StoredFileRow = { id, blob: new Blob([bytes as BlobPart], { type: mimeType }) }
      await db.put('filesStaging', row)
    },
    listStagedSessionIds: () => ids('sessionsStaging'),
    listStagedFileIds: () => ids('filesStaging'),
    readStagedSession: async (id) => (await db.get('sessionsStaging', id)) as unknown,
    readStagedFile: async (id) => {
      const row = (await db.get('filesStaging', id)) as StoredFileRow | undefined
      return row === undefined ? undefined : new Uint8Array(await row.blob.arrayBuffer())
    },
    commitStaged: async () => {
      const tx = db.transaction([...NEED_STORES], 'readwrite')
      const counts = { sessions: 0, files: 0 }
      const run = async (): Promise<void> => {
        const summaries = tx.objectStore('sessionSummaries')
        await Promise.all([tx.objectStore('sessions').clear(), summaries.clear(), tx.objectStore('files').clear()])
        for (let c = await tx.objectStore('sessionsStaging').openCursor(); c; c = await c.continue()) {
          await tx.objectStore('sessions').put(c.value)
          await summaries.put(summaryOf(c.value as SessionRow))
          counts.sessions += 1
        }
        for (let c = await tx.objectStore('filesStaging').openCursor(); c; c = await c.continue()) {
          await tx.objectStore('files').put(c.value)
          counts.files += 1
        }
        await Promise.all([tx.objectStore('sessionsStaging').clear(), tx.objectStore('filesStaging').clear()])
      }
      try {
        await Promise.all([run(), tx.done])
      } catch (err) {
        abortQuietly(tx) // 同步抛错不会让事务自动回滚；显式中止，正式数据保持原样
        throw err
      }
      return counts
    },
  }
}

const rangeOf = (backupId: string): IDBKeyRange => IDBKeyRange.bound(`${backupId}|`, `${backupId}|\uffff`)

export class SnapshotQuotaError extends Error {
  constructor(detail: string) {
    super(`snapshot quota exceeded: ${detail}`)
    this.name = 'QuotaExceededError'
  }
}

/**
 * B07 提交：与 DP-2 同一事务语义（对象数对账 → 标记 committed），剪枝改由 planRetention 决定：
 * 受保护点与最后一个有效非空点永不淘汰；超配额时先淘汰最旧的可淘汰点，仍超限则**整体中止**（新代不提交、旧点不删）。
 * 每个快照都是自包含的完整副本（无增量依赖链），所以 dependsOn 恒为空。
 */
const commitWithRetention = async (db: IDBPDatabase, backupId: string, quotaBytes?: number): Promise<void> => {
  const tx = db.transaction(['generations', 'objects'], 'readwrite')
  const run = async (): Promise<void> => {
    const gens = tx.objectStore('generations')
    const rec = (await gens.get(backupId)) as GenerationInfo | undefined
    if (!rec || rec.state !== 'staging' || !rec.manifest) {throw new Error(`generation ${backupId} is unknown, not staging, or has no manifest`)}
    const stored = await tx.objectStore('objects').count(rangeOf(backupId))
    if (stored !== rec.manifest.objects.length) {throw new Error(`object count mismatch: stored ${stored}, manifest ${rec.manifest.objects.length}`)}
    await gens.put({ ...rec, state: 'committed' })
    const committed = ((await gens.getAll()) as GenerationInfo[]).filter((g) => g.state === 'committed')
    const plan = planRetention(
      committed.map((g) => ({
        backupId: g.backupId,
        generation: g.generation,
        valid: g.manifest !== undefined,
        nonEmpty: (g.manifest?.objects.length ?? 0) > 0,
        protected: g.protected === true,
        bytes: g.manifest?.objects.reduce((sum, o) => sum + o.byteLength, 0) ?? 0,
      })),
      { keepRecent: KEEP_COMMITTED_GENERATIONS, quotaBytes }
    )
    if (plan.overQuota) {throw new SnapshotQuotaError(`limit ${quotaBytes}`)}
    for (const id of plan.drop) {
      await gens.delete(id)
      await tx.objectStore('objects').delete(rangeOf(id))
    }
  }
  try {
    await Promise.all([run(), tx.done])
  } catch (err) {
    abortQuietly(tx)
    throw err
  }
}

export type RetentionBackendOptions = {
  quotaBytes?: number
  /**
   * W6-A：注入密钥端口启用快照认证加密（SecureStorePort + CryptoPort）。
   * 不传 = 明文（与接线前一致）；启用后对象与 manifest 都过信封，见 `openIdbSnapshotStore`。
   */
  crypto?: SnapshotCryptoOptions
}

/** guard.ts 的 GuardBackends 形状：快照存储换成「认保护点 + 配额」的提交，并把操作名落到代记录上。 */
export const openRetentionGuardBackends = async (opts: RetentionBackendOptions = {}) => {
  const live = await openIdbLiveSource()
  let store: Awaited<ReturnType<typeof openIdbSnapshotStore>>
  let catalog: CatalogHandle
  try {
    // 两个后端各自建 wiring（各自一个盐 + 一个 KEK 缓存）：写走 store 的会话，读按 blob 头里的盐取。
    store = await openIdbSnapshotStore(opts.crypto)
    catalog = await openIdbSnapshotCatalog(opts.crypto)
  } catch (err) {
    live.close()
    throw err
  }
  const retention = { ...store, commit: (id: string) => commitWithRetention(catalog.raw, id, opts.quotaBytes) }
  const base = createIdbSnapshotPort({
    live,
    store: retention,
    hash: webCryptoSha256,
    // W7-1：manifest 的 `encryption` **据实**写 —— 有密钥就是 AES-256-GCM + 当前版本号，没密钥才是 none。
    // 惰性取值：capture 里 await，端口故障（读不出密钥环）就整代失败，绝不写一份说谎的 manifest。
    ...(opts.crypto === undefined ? {} : { encryption: snapshotEncryptionDeclaration(opts.crypto) }),
  })
  return {
    port: {
      ...base,
      capture: async (request: SnapshotRequest) => {
        const manifest = await base.capture(request)
        await catalog.setOperation(manifest.backupId, request.operation)
        return manifest
      },
    },
    readLiveCounts: () => readLiveCountsFrom(live),
    close: () => {
      live.close()
      store.close()
      catalog.close()
    },
  }
}
