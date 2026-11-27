// [layer: unit | 依赖: fake-indexeddb（devDependencies；缺失即失败，不 skip）+ 内存宿主存储 + node:crypto 端口 | 耗时: <20s]
// W10-04：把**真实账号 scope** 与**落盘的删除墓碑**接进生产恢复链路（10 §5.6 / DS06 / DS07 / B12 / B14）。
//
// 这个文件回答四个问题，每条都配负向对照（注入违规必须红、还原必须绿）：
//   1. 墓碑是不是真的落盘了（关掉连接再打开仍在，IDB 里能直接翻到记录）—— 不是调用方手里的数组；
//   2. 已删会话经 **`backup.ts` 的生产恢复入口**会不会复活；把入口换回旧形态（`restoreSnapshot`
//      不传 `protection`）之后**必须**复活 —— 否则「不复活」的断言没有分辨力（空实现也能全绿）；
//   3. 归档属于别的账号时恢复被拒、现场逐字节不变；
//   4. 拿不到账号 scope 时退化成 `device-global`，而且这次退化**在诊断里有记录**（不静默降级）；
//      再补一条：墓碑读不出来时拒绝恢复，不许把「判不了」折成「本机没删过东西」。
//
// 证据等级 **L0**：fake-indexeddb 不是真机 IDB（强杀 / 断电 / 磁盘满 / 多 WebView 并发全部 NOT_RUN）；
// 快照密钥是内存 fake SecureStore，不是 Keystore / Keychain。这里证明的是**接线**，不是真机安全。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w10-04-backup-scope-tombstone.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { fixtureUrl, installTsResolve, resolveTypescript } from '../helpers/dom-env.mjs'
import { installBuildDefines } from '../fixtures/domain05/hooks.mjs'

installTsResolve({
  onResolve: (specifier, context) => {
    // history/errors.ts 用了 TS 参数属性（裸 Node 的 type-stripping 跑不了），换成语义等价的替身；
    // `backup.ts` 会 re-export 它，所以按「解析后的真实目标」判定，不按说明符字符串拼。
    const target = resolveTypescript(specifier, context.parentURL)
    if (target !== null && target.endsWith('/chat/history/errors.ts')) {
      return fixtureUrl('import-archive-stubs/errors.mjs')
    }
    return undefined
  },
})
await installBuildDefines()

/** 宿主存储替身：生产默认密钥端口写 `localStorage`；本文件显式注入密钥端口，这里只为采集层不炸。 */
const hostValues = new Map()
globalThis.localStorage = {
  getItem: (key) => (hostValues.has(key) ? hostValues.get(key) : null),
  setItem: (key, value) => {
    hostValues.set(key, String(value))
  },
  removeItem: (key) => {
    hostValues.delete(key)
  },
  clear: () => hostValues.clear(),
  key: (index) => [...hostValues.keys()][index] ?? null,
  get length() {
    return hostValues.size
  },
}

await import('fake-indexeddb/auto') // 缺依赖 → 抛错 → 本文件失败（不静默 skip）

const { openDB } = await import('idb')
const backends = await import('../../src/services/chat/protection/idbBackends.ts')
const idbAdapter = await import('../../src/services/chat/protection/idbAdapter.ts')
const activeScope = await import('../../src/services/chat/protection/activeScope.ts')
const tombstoneStore = await import('../../src/services/chat/protection/tombstoneStore.ts')
const keyManager = await import('../../src/services/chat/protection/snapshotKeyManager.ts')
const canonical = await import('../../src/services/chat/protection/canonical.ts')
const restoreIdb = await import('../../src/services/chat/protection/restoreIdb.ts')
const restoreSnapshotModule = await import('../../src/services/chat/protection/restoreSnapshot.ts')
const { objectTombstone, planReferenceClosureReclaim, scopeTombstone } = await import(
  '../../src/services/chat/protection/deletionContract.ts'
)
const { createHistoryCommitGuard } = await import('../../src/services/chat/protection/guard.ts')
const collector = await import('../../src/services/diagnostics/collector.ts')
const cryptoFixtureModule = await import('../helpers/snapshot-crypto-fixture.mjs')
const backup = await import('../../src/services/chat/backup.ts')

const hash = canonical.webCryptoSha256
/** 事件 100k 迭代（与 w6a / p3f / w7 同口径）：这是下限，真机用生产默认。 */
const fixture = await cryptoFixtureModule.createSnapshotCryptoFixture()
/** 生产同款密钥端口（密钥环已预置 v1），既给 capture 密封、也给恢复判定读密钥版本。 */
const cryptoOptions = await keyManager.openSnapshotCryptoOptions(fixture.options)

// ───────────────────────────────────────────────────────── 现场 / 快照装配

const wipe = (name) =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = resolve
    request.onerror = resolve
    request.onblocked = resolve
  })

/** 三个库一起清：现场 / 快照 / 墓碑（墓碑库是 W10-04 新增的，清不干净会串味）。 */
const fresh = async () => {
  activeScope.configureActiveScopePort(null)
  await wipe(backends.LIVE_DB_NAME)
  await wipe(backends.PROTECTION_DB_NAME)
  await wipe(tombstoneStore.TOMBSTONE_DB_NAME)
}

const userMessage = (id, text, fileIds) => ({
  id,
  role: 'user',
  content: text,
  files: fileIds.map((f) => ({ id: f, name: `${f}.bin`, mimeType: 'image/png' })),
})

const sessionOf = (id, text, fileIds = []) => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
  messages: fileIds.length === 0 ? [] : [userMessage(`${id}-m`, text, fileIds)],
})

/** 现场库按 db.ts 的 v12 形状建好五个存储：sessions/files + 恢复用的 staging/summaries。 */
const seedLive = async ({ sessions, files }) => {
  const db = await openDB(backends.LIVE_DB_NAME, 12, {
    upgrade(d) {
      d.createObjectStore('sessions', { keyPath: 'id' })
      d.createObjectStore('files', { keyPath: 'id' })
      d.createObjectStore('sessionsStaging', { keyPath: 'id' })
      d.createObjectStore('filesStaging', { keyPath: 'id' })
      d.createObjectStore('sessionSummaries', { keyPath: 'id' })
    },
  })
  for (const s of sessions) {
    await db.put('sessions', s)
  }
  for (const f of files) {
    await db.put('files', f)
  }
  db.close()
}

const defaultSeed = () =>
  seedLive({
    sessions: [sessionOf('s1', '被永久删除的会话', ['f2']), sessionOf('s2', '留下的会话', ['f1']), sessionOf('s3', '空会话')],
    files: [
      { id: 'f1', blob: new Blob(['file-one-bytes']) },
      { id: 'f2', blob: new Blob(['file-two-bytes']) },
    ],
  })

/** 现场全量转储（会话 / 附件的 canonical 字节）：用来证明「拒绝时一字节都没动」。 */
const dumpLive = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  const out = { sessions: {}, files: {} }
  for (const s of await db.getAll('sessions')) {
    out.sessions[s.id] = Buffer.from(canonical.canonicalBytes(s)).toString('hex')
  }
  for (const f of await db.getAll('files')) {
    out.files[f.id] = Buffer.from(await f.blob.arrayBuffer()).toString('hex')
  }
  db.close()
  return out
}

const liveIds = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  const ids = (await db.getAllKeys('sessions')).map(String).sort()
  db.close()
  return ids
}

/** 破坏现场：留一条垃圾会话（证明恢复真的写回了东西，而不是「本来就在」）。 */
const corruptLive = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  for (const n of ['sessions', 'sessionSummaries', 'files']) {
    await db.clear(n)
  }
  await db.put('sessions', { id: 'junk', title: 'junk', createdAt: 1, updatedAt: 1, messages: [] })
  await db.put('sessionSummaries', { id: 'junk', title: 'junk', createdAt: 1, updatedAt: 1, fileIds: [] })
  db.close()
}

/**
 * 造一代**密封**快照（与生产同款密钥端口）。
 * 用 DP-2 的 store + `createIdbSnapshotPort` 而不是 guard：本文件要**注入 scope 端口**观察
 * `manifest.scopeId` 到底写了什么，而 guard 那一层不暴露这个注入口。
 */
const captureWith = async (scopePort) => {
  const live = await backends.openIdbLiveSource()
  const store = await backends.openIdbSnapshotStore(cryptoOptions)
  try {
    const port = idbAdapter.createIdbSnapshotPort({
      live,
      store,
      hash,
      encryption: keyManager.snapshotEncryptionDeclaration(cryptoOptions),
      ...(scopePort === undefined ? {} : { scope: scopePort }),
    })
    const manifest = await port.capture({ operation: 'clear-history' })
    await port.commit(manifest.backupId)
    return manifest
  } finally {
    live.close()
    store.close()
  }
}

const restoredScopeOf = async (backupId) => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const rec = await db.get('generations', backupId)
  db.close()
  return rec?.manifest?.scopeId
}

/**
 * 删除层的**合同产出**直接拿来用：`planReferenceClosureReclaim`（DS06 引用闭包回收）会给出
 * 会话墓碑 + 被回收附件的墓碑。别手搓墓碑 —— 手搓出来的形状和真实删除路径不一样，
 * 用例就会在"合同改了口径"时仍然绿。
 */
const deleteS1 = () =>
  planReferenceClosureReclaim({
    sessions: [{ id: 's1', files: ['f2'] }, { id: 's2', files: ['f1'] }, { id: 's3' }],
    fileIds: ['f1', 'f2'],
    assetIds: [],
    deleteSessionIds: ['s1'],
    scopeId: activeScope.DEVICE_SCOPE_ID,
    deletedAt: 333,
  }).tombstones

/** 采集层里「退化到设备全局」的诊断条数（`undefined` = 一条都没写）。 */
const degradationLogs = () =>
  collector.getSnapshot().logs.filter((entry) => entry.msg.includes('degrading to device-global'))

// ───────────────────────────────────────────────────────── 1) 墓碑落盘

test('1) 墓碑落盘：写入后**关掉连接再打开**仍在，且 IDB 里能直接翻到记录（不是内存变量）', async () => {
  await fresh()

  const written = await tombstoneStore.recordTombstones([
    objectTombstone({
      objectId: 'session:s1',
      reason: 'session-delete',
      deletedAt: 111,
      scopeId: activeScope.DEVICE_SCOPE_ID,
      collected: ['file:f2'],
    }),
    scopeTombstone({ deletedAt: 222, scopeId: 'acct-Z', collected: ['session:s9'] }),
  ])
  assert.equal(written.length, 2, '两条墓碑都应写入')

  // 直接翻盘：记录真的在 IDB 的对象仓库里（内存变量不会有这一行）。
  const raw = await openDB(tombstoneStore.TOMBSTONE_DB_NAME)
  const rows = await raw.getAll('tombstones')
  raw.close()
  assert.equal(rows.length, 2, 'IDB 里必须有两条墓碑记录')
  assert.deepEqual(
    rows.map((r) => r.key).sort(),
    ['object|device-global|session:s1', 'scope|acct-Z'],
    'key 必须表达 (scope, object) 归属'
  )

  // 关掉连接后重新打开（= 关页面再打开恢复页）：内容必须逐条还在。
  const reopened = await tombstoneStore.openTombstoneStore()
  let read
  try {
    read = await reopened.readAll()
  } finally {
    reopened.close()
  }
  assert.deepEqual(
    read.map((t) => [t.kind, t.scopeId, t.objectId ?? null, [...t.collected].sort()]).sort(),
    [
      ['object', 'device-global', 'session:s1', ['file:f2']],
      ['scope', 'acct-Z', null, ['session:s9']],
    ]
  )
  assert.equal((await tombstoneStore.readPersistedTombstones()).length, 2, '恢复路径用的便捷读入口必须读到同两条')

  // 负向对照：清库之后必须读不到（证明上面那条断言不是"永远为真"）。
  await wipe(tombstoneStore.TOMBSTONE_DB_NAME)
  assert.deepEqual(await tombstoneStore.readPersistedTombstones(), [], '清库后必须没有墓碑')
})

// ───────────────────────────────────────────────────────── 2) 已删会话不复活 + 负向对照

test('2) 已删会话经 `backup.ts` 恢复不复活；换回旧入口（不传 protection）**必须**复活', async () => {
  // ── A. 生产入口（W10-04 之后）：墓碑从盘上读，判定先行
  await fresh()
  await defaultSeed()
  const manifest = await captureWith(undefined)
  assert.equal(manifest.scopeId, activeScope.DEVICE_SCOPE_ID, '没有账号端口时，manifest 据实写退化值')

  // 删除层落盘墓碑（会话 + 闭包回收带走的附件）。scope = 当时的活动 scope（退化口径 = 设备全局）。
  const written = await tombstoneStore.recordTombstones(deleteS1())
  assert.deepEqual(
    written.map((t) => t.objectId).sort(),
    ['file:f2', 'session:s1'],
    '闭包回收必须同时给出会话墓碑与附件墓碑（只写会话墓碑挡不住附件字节）'
  )
  await corruptLive()

  const runtime = await backup.openRestoreRuntime({ crypto: fixture.options })
  try {
    const outcome = await runtime.restore(manifest.backupId)
    assert.equal(outcome.ok, true, `命中墓碑是「逐对象丢弃」，不是整次拒绝：${JSON.stringify(outcome)}`)
  } finally {
    runtime.close()
  }

  assert.deepEqual(await liveIds(), ['s2', 's3'], '已删会话 s1 不得复活（其余会话照常恢复）')
  const live = await dumpLive()
  assert.equal(live.files.f2, undefined, '被闭包回收的附件字节也不得复活')
  assert.ok(live.files.f1, '存活会话仍引用的附件必须恢复')

  // ── B. 负向对照：同一条墓碑在盘上，换回旧入口（`restoreSnapshot` 不传 protection ⇒ 默认
  //       device-global + 空墓碑集）之后，s1 **必须**被装回来。否则 A 的断言没有分辨力。
  await fresh()
  await defaultSeed()
  const manifest2 = await captureWith(undefined)
  await tombstoneStore.recordTombstones(deleteS1())
  assert.equal((await tombstoneStore.readPersistedTombstones()).length, 2, '负向对照的前提：墓碑确实在盘上')
  await corruptLive()

  const catalog = await restoreIdb.openIdbSnapshotCatalog(cryptoOptions)
  const target = await restoreIdb.openIdbRestoreTarget()
  const liveSource = await backends.openIdbLiveSource()
  try {
    await restoreSnapshotModule.restoreSnapshot(manifest2.backupId, {
      catalog,
      target,
      live: liveSource,
      hash,
      guard: createHistoryCommitGuard('pre-restore', {
        open: async () => restoreIdb.openRetentionGuardBackends({ crypto: cryptoOptions }),
      }),
    })
  } finally {
    target.close()
    liveSource.close()
    catalog.close()
  }
  assert.deepEqual(await liveIds(), ['s1', 's2', 's3'], '不传 protection 的旧入口必须忽略墓碑 ⇒ s1 复活（负向对照）')
})

// ───────────────────────────────────────────────────────── 3) scope 隔离

test('3) 归档属于别的账号 ⇒ 恢复被拒（`scope-mismatch`），现场逐字节不变', async () => {
  await fresh()
  await defaultSeed()
  // 造一份「别的账号」的归档：capture 注入真实账号 scope —— 这同时证明 idbAdapter 会写**真实** scopeId。
  const manifest = await captureWith({ currentScopeId: () => 'acct-B' })
  assert.equal(manifest.scopeId, 'acct-B', 'idbAdapter 必须把注入端口的 scope 写进 manifest')
  const storedScope = await restoredScopeOf(manifest.backupId)
  assert.equal(storedScope, 'acct-B', '落盘 manifest 的 scopeId 也必须是 acct-B（不是 device-global）')

  await corruptLive()
  const before = await dumpLive()

  const runtime = await backup.openRestoreRuntime({ crypto: fixture.options })
  try {
    const outcome = await runtime.restore(manifest.backupId)
    assert.equal(outcome.ok, false, '跨账号归档不得恢复')
    assert.equal(outcome.code, 'scope-mismatch', `拒绝理由应是 scope-mismatch，实际：${JSON.stringify(outcome)}`)
  } finally {
    runtime.close()
  }
  assert.deepEqual(await dumpLive(), before, '拒绝必须发生在写任何东西之前（现场原样）')
})

// ───────────────────────────────────────────────────────── 4) scope 来源缺失 → 显式退化

test('4) 没有账号 scope 来源 ⇒ 退化为 device-global，且退化决定写进诊断（不静默）', async () => {
  await fresh()
  await collector.clearLogs()

  // 单元口径：三条"取不到"的路径都要退化，并各自带原因码（不猜、不弹异常给调用方）。
  const noPort = await activeScope.resolveActiveScope(undefined, 'unit')
  assert.deepEqual(
    { scopeId: noPort.scopeId, source: noPort.source, degraded: noPort.degraded },
    { scopeId: 'device-global', source: 'device-global-fallback', degraded: true }
  )
  const failed = await activeScope.resolveActiveScope(
    {
      currentScopeId: () => {
        throw new Error('account state unavailable')
      },
    },
    'unit'
  )
  const blank = await activeScope.resolveActiveScope({ currentScopeId: () => '   ' }, 'unit')
  assert.equal(failed.degraded, true)
  assert.equal(blank.degraded, true)
  assert.notEqual(failed.reason, blank.reason, '端口故障与"给了未知值"必须是可区分的原因码')

  const logs = degradationLogs()
  assert.ok(logs.length >= 3, `每次退化都必须留一条诊断，实际 ${logs.length} 条`)
  const first = logs[0]
  assert.equal(first.level, 'warn', '退化是警告级，不是 info')
  assert.equal(first.meta?.reason, noPort.reason, '诊断里的原因码必须与返回值一致')
  assert.equal(first.meta?.status, 'degraded')

  // 端到端：capture 与恢复两条链路都退化，且都能在诊断里找到对应上下文。
  await defaultSeed()
  await collector.clearLogs()
  const manifest = await captureWith(undefined)
  assert.equal(manifest.scopeId, 'device-global')
  assert.ok(
    collector.getSnapshot().logs.some((e) => e.msg.includes('(snapshot-capture)')),
    'capture 侧的退化必须有上下文标注'
  )

  await corruptLive()
  await collector.clearLogs()
  const runtime = await backup.openRestoreRuntime({ crypto: fixture.options })
  try {
    const outcome = await runtime.restore(manifest.backupId)
    assert.equal(outcome.ok, true, '退化不等于拒绝：单账号设备上必须还能恢复')
  } finally {
    runtime.close()
  }
  const restoreLogs = degradationLogs()
  const judged = restoreLogs.filter((entry) => entry.msg.includes('(restore)'))
  assert.equal(judged.length, 1, `恢复判定必须正好留一条退化诊断，实际 ${judged.length} 条`)
  // 恢复前的 `pre-restore` 回滚点也是一代快照：它照样要按"实际用到的 scope"写 manifest，所以同样记一条。
  assert.ok(
    restoreLogs.some((entry) => entry.msg.includes('(snapshot-capture)')),
    '回滚点快照的退化也要留痕'
  )
  assert.deepEqual(await liveIds(), ['s1', 's2', 's3'], '退化口径下恢复仍按旧归档的归属迁移走通')
})

test('4b) 账号端口可用 ⇒ 按真实 scope 写与判，且**没有**退化诊断（负向对照）', async () => {
  await fresh()
  await defaultSeed()
  const account = { currentScopeId: () => 'acct-A' }
  activeScope.configureActiveScopePort(account)
  await collector.clearLogs()
  try {
    const manifest = await captureWith(undefined)
    assert.equal(manifest.scopeId, 'acct-A', '注册了端口就必须按真实账号写 manifest')

    await corruptLive()
    const runtime = await backup.openRestoreRuntime({ crypto: fixture.options })
    try {
      const outcome = await runtime.restore(manifest.backupId)
      assert.equal(outcome.ok, true, `同账号归档必须能恢复：${JSON.stringify(outcome)}`)
    } finally {
      runtime.close()
    }
  } finally {
    activeScope.configureActiveScopePort(null)
  }
  assert.deepEqual(await liveIds(), ['s1', 's2', 's3'])
  assert.deepEqual(degradationLogs(), [], '有可信账号 scope 时不得写退化诊断')
})

// ───────────────────────────────────────────────────────── 5) 墓碑读不出来 → 拒绝恢复

test('5) 墓碑记录读不懂 ⇒ 拒绝恢复（不把「判不了」折成「本机没删过东西」）', async () => {
  await fresh()
  await defaultSeed()
  const manifest = await captureWith(undefined)
  await corruptLive()
  const before = await dumpLive()

  // 手改盘上字节：版本号未知的墓碑（模拟旧版本写入 / 被截断）。
  const db = await openDB(tombstoneStore.TOMBSTONE_DB_NAME, tombstoneStore.TOMBSTONE_DB_VERSION, {
    upgrade(d) {
      if (!d.objectStoreNames.contains('tombstones')) {
        d.createObjectStore('tombstones', { keyPath: 'key' })
      }
    },
  })
  await db.put('tombstones', { key: 'object|device-global|session:s1', tombstone: { version: 99, kind: 'object' } })
  db.close()

  const runtime = await backup.openRestoreRuntime({ crypto: fixture.options })
  try {
    const outcome = await runtime.restore(manifest.backupId)
    assert.equal(outcome.ok, false, '墓碑读不出来时不得恢复')
    assert.equal(outcome.code, 'tombstones-unavailable', `拒绝理由应是 tombstones-unavailable，实际：${JSON.stringify(outcome)}`)
  } finally {
    runtime.close()
  }
  assert.deepEqual(await dumpLive(), before, '判不了就必须什么都不做（现场原样）')
})
