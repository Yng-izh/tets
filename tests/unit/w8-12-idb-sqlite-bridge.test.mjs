// [layer: unit | 依赖: fake-indexeddb（缺失时本文件直接失败，不 skip） | 耗时: <10s]
// W8-12：Capacitor IDB → SQLite 原地升级桥的全量对账用例（08 §5.2 / A12 / B09 / B10 / C01）。
//
// 场地说明（照实写，不含「大概」）：
//   · 旧库是 fake-indexeddb 建的真 IDB（真事务、真 keyPath、真版本升级），v12 与 v15 各跑一遍；
//   · staging 是**内存替身**，它实现 SQLite 侧的合同（按主键 upsert / 整批回滚 / 附件目录 / meta），
//     但**不是真 SQLite**：真机 SQLite 适配器不在本包 write scope 内（见报告「跨 WP 依赖」）。
//     所以本文件的结论是「桥接逻辑与对账口径在真 IDB 上成立」，不是「真机升级已验证」。
//   · 「进程被杀」= 让 staging 在第 N 个事务抛错 + 让 journal 写不进去（同 p3-b 的 EMU 级模拟）。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-12-idb-sqlite-bridge.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const bridge = await loadTsModule('src/infrastructure/storage/bridgeMigration/index.ts')

const DB_NAME = 'chat-demo'
const KIB = 1024

// ───────────────────────── 端口替身 ─────────────────────────

/** 校验和：Node 侧 sha256（src 里只有 Checksum 端口合同，没有实现）。 */
const checksum = {
  sha256: async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

/** 时钟：每次读前进固定步长，起止时间可断言且严格递增。 */
const stepClock = (start = 1_700_000_000_000, step = 1_000) => {
  let current = start - step
  return { now: () => { current += step; return current } }
}

/** 尝试 id：确定性序列。 */
const seqIds = (prefix = 'bridge-attempt') => {
  let n = 0
  return { next: () => { n += 1; return `${prefix}-${n}` } }
}

/**
 * journal 替身。`freeze(n)` = 再允许 n 次写入，之后全部抛错 —— 模拟「进程在被杀之前，
 * 后面的补记根本没落盘」。这条是本文件验证「半迁移不得标完成」的关键装置。
 */
const memoryJournal = () => {
  const map = new Map()
  let writesLeft = Number.POSITIVE_INFINITY
  return {
    read: async (key) => map.get(key),
    write: async (key, text) => {
      if (writesLeft <= 0) {
        throw new Error('JOURNAL-FROZEN：写入被拒（模拟进程已死）')
      }
      writesLeft -= 1
      map.set(key, text)
    },
    freeze: (after = 0) => { writesLeft = after },
    thaw: () => { writesLeft = Number.POSITIVE_INFINITY },
  }
}

/**
 * staging 替身（SQLite 侧合同的内存实现）。
 *
 * 三条与真 SQLite 对齐的语义：一个事务内的写入要么全生效要么全不生效；写入按主键 upsert；
 * 附件原件单独存（读回来的是字节，不是路径）。
 * `killAfterTx = n`：第 n+1 个事务开始前抛错（模拟进程被杀，前面的批已提交）。
 */
const memoryStaging = ({ killAfterTx = null } = {}) => {
  const tables = new Map()
  const originals = new Map()
  const meta = new Map()
  let txCount = 0
  let killAt = killAfterTx

  const keyOf = (table) => (table === 'appAssets' || table === 'settings' ? 'key' : 'id')
  const rowsOf = (table) => {
    if (!tables.has(table)) {
      tables.set(table, new Map())
    }
    return tables.get(table)
  }

  return {
    async transaction(work) {
      txCount += 1
      if (killAt !== null && txCount > killAt) {
        throw new Error('STAGING-KILLED：模拟进程在第 ' + String(txCount) + ' 个事务被杀')
      }
      // 缓冲：只有回调正常返回才落到「磁盘」上。
      const pendingRows = []
      const pendingOriginals = []
      const pendingMeta = []
      const tx = {
        putRows: async (table, rows) => { pendingRows.push([table, rows]) },
        putOriginal: async (fileId, bytes) => { pendingOriginals.push([fileId, new Uint8Array(bytes)]) },
        putMeta: async (key, value) => { pendingMeta.push([key, String(value)]) },
      }
      const result = await work(tx)
      for (const [table, rows] of pendingRows) {
        const store = rowsOf(table)
        for (const row of rows) {
          store.set(String(row[keyOf(table)]), row)
        }
      }
      for (const [fileId, bytes] of pendingOriginals) {
        originals.set(fileId, bytes)
      }
      for (const [key, value] of pendingMeta) {
        meta.set(key, value)
      }
      return result
    },
    count: async (table) => rowsOf(table).size,
    readAll: async (table) => [...rowsOf(table).values()],
    readOriginal: async (fileId) => originals.get(fileId),
    readMeta: async (key) => meta.get(key),
    close: async () => {},
    // 以下只给用例用（不是端口合同）
    heal: () => { killAt = null },
    txCount: () => txCount,
    tables: () => [...tables.entries()].filter(([, rows]) => rows.size > 0).map(([name]) => name).sort(),
    getRow: (table, key) => rowsOf(table).get(key),
    removeRow: (table, key) => rowsOf(table).delete(key),
    patchRow: (table, key, patch) => {
      const store = rowsOf(table)
      const current = store.get(key)
      assert.ok(current, `patchRow: ${table}/${key} 不存在`)
      store.set(key, { ...current, ...patch })
    },
    setOriginal: (fileId, bytes) => originals.set(fileId, new Uint8Array(bytes)),
    metaKeys: () => [...meta.keys()].sort(),
  }
}

const diskOf = (freeBytes) => ({ freeBytes: async () => freeBytes })

const settingsOf = (entries) => ({ readAll: async () => entries })

const depsOf = ({ source, staging, journal, settings, freeBytes = 512 * KIB * KIB, clock = stepClock(), ids = seqIds() }) => ({
  clock,
  ids,
  checksum,
  source,
  settings,
  staging,
  disk: diskOf(freeBytes),
  journalStore: journal,
})

// ───────────────────────── 旧库夹具 ─────────────────────────

/** 每个用例新建 factory：fake-indexeddb 的库是按 factory 隔离的。 */
const freshFactory = async () => {
  const { IDBFactory } = await import('fake-indexeddb')
  return new IDBFactory()
}

/**
 * v12 / v15 的 store 清单（与 src/services/chat/db.ts 的建库语句逐字对应）。
 * v15 多出的 `meta` 是上一代迁移的见证人：登记为「只读不搬」，搬它会继承旧 committed_at。
 */
const STORES_V12 = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]
const STORES_V15 = [...STORES_V12, { name: 'meta', keyPath: 'key' }]

/**
 * 合成旧数据。刻意包含五种要命形状：
 *   1. 同父多分支（a2/a3 都是 a1 的子消息，a1.selectedChildId = a3）；
 *   2. 引用了一个**没有原件**的附件（file-2）：旧产品既有降级状态，必须如实登记而不是算丢失；
 *   3. 会话级 `branchOf`（只有 v15 夹具里有）：分支来源不能丢；
 *   4. 导入暂存区的残渣（sessionsStaging / filesStaging）：不得进正式数据；
 *   5. 设置里的脏值（thinking-display=purple）：生效语义是「缺省」，原值也要保留。
 */
const legacyFixture = ({ withBranchSession = false } = {}) => ({
  sessions: [
    {
      id: 'sess-a',
      title: '第一章',
      createdAt: 100,
      updatedAt: 300,
      rootMessageId: 'a1',
      messages: [
        {
          id: 'a1',
          role: 'user',
          content: '开场',
          createdAt: 110,
          files: [{ id: 'file-1', name: 'note.txt' }],
          selectedChildId: 'a3',
        },
        { id: 'a2', role: 'assistant', content: '分支甲', createdAt: 120, parentId: 'a1' },
        { id: 'a3', role: 'assistant', content: '分支乙', createdAt: 130, parentId: 'a1' },
      ],
    },
    {
      id: 'sess-b',
      title: '第二章',
      createdAt: 200,
      updatedAt: 210,
      messages: [{ id: 'b1', role: 'user', content: '继续', createdAt: 205, files: [{ id: 'file-2', name: 'lost.bin' }] }],
    },
    ...(withBranchSession
      ? [
          {
            id: 'sess-c',
            title: '从第一章分出来的分支',
            createdAt: 400,
            updatedAt: 420,
            branchOf: { sessionId: 'sess-a', messageId: 'a3' },
            messages: [{ id: 'c1', role: 'user', content: '另起一支', createdAt: 410 }],
          },
        ]
      : []),
  ],
  sessionSummaries: [
    { id: 'sess-a', title: '第一章', createdAt: 100, updatedAt: 300, fileIds: ['file-1'] },
    { id: 'sess-b', title: '第二章', createdAt: 200, updatedAt: 210, fileIds: ['file-2'] },
  ],
  files: [{ id: 'file-1', blob: new Blob(['attachment-one']) }],
  appAssets: [{ key: 'chat-background', value: 'asset-1', updatedAt: 500 }],
  sessionsStaging: [{ id: 'staging-session', title: '上次没做完的导入' }],
  filesStaging: [{ id: 'staging-file', blob: new Blob(['half-written']) }],
  meta: [{ key: 'committed_at', value: '1699999999999' }],
})

const LEGACY_SETTINGS = {
  'chat-demo:theme-preference': 'dark',
  'chat-demo:chat-mode': 'expert',
  'chat-demo:thinking-display': 'purple',
  'not-a-setting-key': 'ignored',
}

/** 建库并灌数据。返回关闭后的 factory（库本身留在 factory 里）。 */
const seedLegacy = async ({ factory, version, data, extraStores = [] }) => {
  const stores = version >= 15 ? STORES_V15 : STORES_V12
  const db = await new Promise((resolve, reject) => {
    const req = factory.open(DB_NAME, version)
    req.onupgradeneeded = () => {
      for (const store of [...stores, ...extraStores]) {
        if (!req.result.objectStoreNames.contains(store.name)) {
          req.result.createObjectStore(store.name, { keyPath: store.keyPath })
        }
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  for (const store of stores) {
    const rows = data[store.name] ?? []
    if (rows.length === 0) {
      continue
    }
    await new Promise((resolve, reject) => {
      const tx = db.transaction(store.name, 'readwrite')
      for (const row of rows) {
        tx.objectStore(store.name).put(row)
      }
      tx.oncomplete = () => resolve(undefined)
      tx.onerror = () => reject(tx.error)
    })
  }
  db.close()
}

/** 一个「v12 旧库 + 全套端口替身」的场地。 */
const arena = async ({ version = 12, data, settings = LEGACY_SETTINGS, freeBytes, extraStores = [] } = {}) => {
  const factory = await freshFactory()
  await seedLegacy({ factory, version, data: data ?? legacyFixture({ withBranchSession: version >= 15 }), extraStores })
  const source = bridge.createIdbLegacySource({ factory, dbName: DB_NAME })
  const staging = memoryStaging()
  const journal = memoryJournal()
  return {
    factory,
    source,
    staging,
    journal,
    deps: depsOf({ source, staging, journal, settings: settingsOf(settings), ...(freeBytes === undefined ? {} : { freeBytes }) }),
  }
}

const checkById = (report) => new Map(report.checks.map((check) => [check.id, check]))

// ───────────────────────── 正向：v12 / v15 各一遍，对账 100% ─────────────────────────

test('v12 旧库：导出 → staging → 对账 100% → 提交，七类检查逐项通过', async () => {
  const { deps, staging, journal, source } = await arena({ version: 12 })
  try {
    const snapshot = await bridge.exportLegacySnapshot(deps)
    assert.equal(snapshot.sourceVersion, 12)
    assert.equal(snapshot.targetVersion, 15)
    assert.deepEqual(
      snapshot.stores.map((store) => [store.name, store.count]),
      [['sessions', 2], ['sessionSummaries', 2], ['files', 1], ['appAssets', 1]],
      '导入暂存区不算用户数据，不得出现在快照里',
    )
    assert.match(snapshot.sourceFingerprint, /^[0-9a-f]{64}$/, '源指纹是 sha256')
    assert.deepEqual(snapshot.corruptAttachments, [], '原件齐全时没有损坏条目')
    assert.deepEqual(
      snapshot.attachments.map((attachment) => [attachment.fileId, attachment.origin, attachment.referencedBy]),
      [['file-1', 'original', ['a1']], ['file-2', 'absent', ['b1']]],
      'file-2 在旧库里本来就没有原件：登记为 absent，不是损坏也不是丢失',
    )

    const plan = await bridge.planBridgeMigration(deps)
    assert.equal(plan.action, 'migrate')
    assert.equal(plan.ok, true)
    assert.ok(plan.estimate.requiredBytes > plan.estimate.payloadBytes, '需要的空间必须含保留量')

    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.action, 'migrated')
    assert.deepEqual(result.staged, {
      sessions: 2,
      sessionSummaries: 2,
      files: 1,
      appAssets: 1,
      attachments: 2,
      // 设置表 = 已登记键全量（12 项）：显式 3 项 + 其余 9 项 explicit:false 的缺省行。
      // 写缺省行不是「凭空造设置」，而是把「没配过」这件事如实记下来（对账要比显式/缺省）。
      settings: 12,
    })
    assert.equal(result.reconcile.ok, true)
    const checks = checkById(result.reconcile)
    assert.deepEqual(
      [...checks.keys()].sort(),
      [...bridge.RECONCILE_CHECKS].sort(),
      '七类检查一项都不能少',
    )
    for (const check of result.reconcile.checks) {
      assert.equal(check.ok, true, `对账项 ${check.id} 未通过：${check.detail}`)
      assert.ok(check.detail.length > 0, '通过也要写清比了什么')
    }

    // 树形与分支在 staging 里逐字段一致（不是「大致一样」）
    const staged = staging.getRow('sessions', 'sess-a')
    assert.deepEqual(
      staged.messages.map((message) => [message.id, message.parentId ?? null, message.selectedChildId ?? null]),
      [['a1', null, 'a3'], ['a2', 'a1', null], ['a3', 'a1', null]],
      '同父多分支与 selectedChildId 原样保留',
    )
    assert.equal(staged.rootMessageId, 'a1')

    // 原件字节真的写进了 staging，且与旧库一致
    const original = await staging.readOriginal('file-1')
    assert.equal(new TextDecoder().decode(original), 'attachment-one')

    // 设置：只搬 chat-demo: 前缀（前缀外的键不进 staging）；脏值原样保留、语义按缺省
    const settingRows = await staging.readAll('settings')
    const explicitKeys = settingRows.filter((row) => row.explicit === true).map((row) => row.key).sort()
    assert.deepEqual(explicitKeys, ['chat-demo:chat-mode', 'chat-demo:theme-preference', 'chat-demo:thinking-display'])
    assert.equal(settingRows.some((row) => row.key === 'not-a-setting-key'), false, '前缀外的键不归桥接迁移管')
    assert.deepEqual(staging.getRow('settings', 'chat-demo:search'), {
      key: 'chat-demo:search',
      explicit: false,
      value: null,
      semantics: 'default',
    })
    const dirty = staging.getRow('settings', 'chat-demo:thinking-display')
    assert.equal(dirty.value, 'purple', '脏值不改正，原样保留')
    assert.equal(dirty.semantics, 'default', '脏值的生效语义是缺省')

    // 暂存区残渣没进 staging；见证人已写；journal 记一条成功
    assert.deepEqual(staging.tables(), ['appAssets', 'attachments', 'files', 'sessionSummaries', 'sessions', 'settings'])
    assert.equal(await staging.readMeta(bridge.STAGING_META_KEYS.committedAt), String(result.endedAt))
    const read = await bridge.readBridgeJournal(journal)
    assert.equal(read.kind, 'ok')
    assert.equal(read.journal.entries.length, 1)
    assert.equal(read.journal.entries[0].outcome, 'succeeded')
    assert.equal(read.journal.entries[0].phase, 'committed')

    const verify = await bridge.verifyBridgeMigration(deps)
    assert.equal(verify.ok, true, '复核必须通过')
    assert.equal(verify.journal.migrated, true)
    assert.equal(typeof verify.committedAt, 'string')
  } finally {
    await source.close()
  }
})

test('v15 旧库：meta 只登记不搬运，会话 branchOf 原样保留', async () => {
  const { deps, staging, source } = await arena({ version: 15 })
  try {
    const snapshot = await bridge.exportLegacySnapshot(deps)
    assert.equal(snapshot.sourceVersion, 15)
    assert.deepEqual(
      snapshot.stores.map((store) => store.name),
      ['sessions', 'sessionSummaries', 'files', 'appAssets'],
      'meta 不在迁移清单里',
    )

    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.action, 'migrated')
    assert.equal(result.reconcile.ok, true)
    assert.deepEqual(staging.getRow('sessions', 'sess-c').branchOf, { sessionId: 'sess-a', messageId: 'a3' }, 'branchOf 必须原样过去')
    assert.equal(await staging.readMeta(bridge.STAGING_META_KEYS.migratedFrom), '15')
    assert.equal(staging.tables().includes('meta'), false, '旧 meta 不得变成 staging 的表')
    assert.equal(await staging.readMeta(bridge.STAGING_META_KEYS.committedAt) !== undefined, true)

    const verify = await bridge.verifyBridgeMigration(deps)
    assert.equal(verify.ok, true)
  } finally {
    await source.close()
  }
})

// ───────────────────────── 负向对照 1：杀进程后重跑必须幂等 ─────────────────────────

test('杀进程（commit 前抛错 + journal 冻住）后重跑：幂等、无重复记录、半迁移从不标完成', async () => {
  const factory = await freshFactory()
  await seedLegacy({ factory, version: 12, data: legacyFixture() })
  const source = bridge.createIdbLegacySource({ factory, dbName: DB_NAME })
  const staging = memoryStaging({ killAfterTx: 3 })
  const journal = memoryJournal()
  // 允许 begin + advance 两次写入，之后 journal 写不进去 = 进程此刻死掉，补记根本没落盘
  journal.freeze(2)
  const deps = depsOf({ source, staging, journal, settings: settingsOf(LEGACY_SETTINGS) })

  try {
    await assert.rejects(
      () => bridge.runBridgeMigration(deps),
      (error) => {
        assert.equal(error.name, 'BridgeFailedError', '已经开始写 staging 的失败必须是 BridgeFailedError')
        assert.equal(error.code, 'staging-failed')
        assert.match(error.message, /journal 补记也失败/, 'journal 补记失败必须写进错误里，不许当成功')
        return true
      },
    )

    // 半迁移现场：journal 停在 running，staging 只有前 3 个事务的数据
    const half = await bridge.readBridgeJournal(journal)
    assert.equal(half.kind, 'ok')
    assert.equal(half.journal.entries.length, 1)
    assert.equal(half.journal.entries[0].outcome, 'running', '没写完结局就只能是 running')
    assert.equal(bridge.bridgeCompletionStatus(half.journal).migrated, false, '半迁移绝不标完成')
    assert.equal(await staging.readMeta('committed_at'), undefined, '没有提交见证')
    const halfCounts = { sessions: await staging.count('sessions'), settings: await staging.count('settings') }
    assert.deepEqual(halfCounts, { sessions: 2, settings: 0 }, '前 3 个事务写完了，后面的没写')

    const halfVerify = await bridge.verifyBridgeMigration(deps)
    assert.equal(halfVerify.ok, false, '复核不得把半迁移判成通过')
    assert.equal(halfVerify.journal.migrated, false)

    // 当事人重试：journal 解冻、staging 不再被杀
    journal.thaw()
    staging.heal()
    const plan = await bridge.planBridgeMigration(deps)
    assert.equal(plan.action, 'resume', '上次没写结局 = 重放，不是从头再来')
    const retried = await bridge.runBridgeMigration(deps)
    assert.equal(retried.action, 'resumed')
    assert.equal(retried.reconcile.ok, true)

    // 幂等：行数与源库完全一致（upsert 覆盖，不产生重复记录）
    assert.deepEqual(retried.staged, {
      sessions: 2,
      sessionSummaries: 2,
      files: 1,
      appAssets: 1,
      attachments: 2,
      // 设置表 = 已登记键全量（12 项）：显式 3 项 + 其余 9 项 explicit:false 的缺省行。
      // 写缺省行不是「凭空造设置」，而是把「没配过」这件事如实记下来（对账要比显式/缺省）。
      settings: 12,
    })
    assert.equal(await staging.count('sessions'), 2, '重放不得把会话写成 4 条')
    assert.equal(await staging.count('sessionSummaries'), 2)
    assert.equal(await staging.count('files'), 1)
    assert.equal((await staging.readAll('sessions')).length, 2)

    // journal：第一条如实补记成 interrupted，第二条成功
    const after = await bridge.readBridgeJournal(journal)
    assert.equal(after.kind, 'ok')
    assert.equal(after.journal.entries.length, 2)
    assert.equal(after.journal.entries[0].outcome, 'failed')
    assert.equal(after.journal.entries[0].failure.code, 'interrupted')
    assert.equal(after.journal.entries[1].outcome, 'succeeded')
    assert.equal(bridge.bridgeCompletionStatus(after.journal).migrated, true)

    const verify = await bridge.verifyBridgeMigration(deps)
    assert.equal(verify.ok, true)
  } finally {
    await source.close()
  }
})

// ───────────────────────── 负向对照 2：缺原件必须报损坏 ─────────────────────────

test('缺原件（files 行在但字节读不出来）：拒绝迁移，staging 一个字节都不写', async () => {
  const data = legacyFixture()
  data.files = [{ id: 'file-1' }] // 行在、blob 没了
  const { deps, staging, source } = await arena({ version: 12, data })
  try {
    const snapshot = await bridge.exportLegacySnapshot(deps)
    assert.deepEqual(snapshot.corruptAttachments, [{ fileId: 'file-1', reason: 'blob-missing' }])

    const plan = await bridge.planBridgeMigration(deps)
    assert.equal(plan.action, 'refuse')
    assert.equal(plan.ok, false)
    assert.equal(plan.failureCode, 'attachment-corrupt')

    await assert.rejects(
      () => bridge.runBridgeMigration(deps),
      (error) => {
        assert.equal(error.name, 'BridgeRefusedError')
        assert.equal(error.code, 'attachment-corrupt')
        return true
      },
    )
    assert.equal(staging.txCount(), 0, '拒绝发生在写之前：一个事务都不该开')
    assert.deepEqual(staging.tables(), [])
    assert.equal(await staging.readMeta('committed_at'), undefined)
  } finally {
    await source.close()
  }
})

// ───────────────────────── 负向对照 3：未知 schema 必须拒绝 ─────────────────────────

test('未知 v16 schema：拒绝，不猜也不硬迁', async () => {
  const factory = await freshFactory()
  await seedLegacy({ factory, version: 16, data: legacyFixture({ withBranchSession: true }) })
  const source = bridge.createIdbLegacySource({ factory, dbName: DB_NAME })
  const staging = memoryStaging()
  const deps = depsOf({ source, staging, journal: memoryJournal(), settings: settingsOf(LEGACY_SETTINGS) })
  try {
    const plan = await bridge.planBridgeMigration(deps)
    assert.equal(plan.action, 'refuse')
    assert.equal(plan.failureCode, 'unsupported-version')
    assert.match(plan.reason, /v16 不在支持列表/)

    await assert.rejects(
      () => bridge.runBridgeMigration(deps),
      (error) => {
        assert.equal(error.name, 'BridgeRefusedError')
        assert.equal(error.code, 'unsupported-version')
        return true
      },
    )
    assert.equal(staging.txCount(), 0)
  } finally {
    await source.close()
  }
})

test('旧库里有未登记的 object store：拒绝（搬不走就是静默丢失）', async () => {
  const { deps, source } = await arena({
    version: 12,
    extraStores: [{ name: 'unknownStore', keyPath: 'id' }],
  })
  try {
    await assert.rejects(
      () => bridge.runBridgeMigration(deps),
      (error) => {
        assert.equal(error.code, 'unknown-object-store')
        assert.match(error.message, /unknownStore/)
        return true
      },
    )
  } finally {
    await source.close()
  }
})

test('磁盘余量不足：写之前就中止', async () => {
  const { deps, staging, source } = await arena({ version: 12, freeBytes: 8 * KIB })
  try {
    const plan = await bridge.planBridgeMigration(deps)
    assert.equal(plan.action, 'refuse')
    assert.equal(plan.failureCode, 'insufficient-space')
    await assert.rejects(
      () => bridge.runBridgeMigration(deps),
      (error) => {
        assert.equal(error.code, 'insufficient-space')
        return true
      },
    )
    assert.equal(staging.txCount(), 0)
  } finally {
    await source.close()
  }
})

// ───────────────────────── 负向对照 4：任何一项不一致都必须报失败 ─────────────────────────

test('对账：改动 settings / 树形 / 原件字节 / 记录数中的任意一项都会让对应检查变红', async () => {
  const { deps, staging, source } = await arena({ version: 15 })
  try {
    const total = await bridge.runBridgeMigration(deps)
    assert.equal(total.reconcile.ok, true)
    const snapshot = await bridge.exportLegacySnapshot(deps)

    // 1) 设置项被删 → settings-semantics 红
    staging.removeRow('settings', 'chat-demo:theme-preference')
    let report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('settings-semantics').ok, false)
    assert.match(checkById(report).get('settings-semantics').detail, /缺设置项/)
    assert.equal(report.ok, false)
    const settingsRow = { key: 'chat-demo:theme-preference', explicit: true, value: 'dark', semantics: 'explicit:dark' }
    await staging.transaction(async (tx) => { await tx.putRows('settings', [settingsRow]) })
    assert.equal((await bridge.reconcileStaged(deps, snapshot)).ok, true, '补回去必须重新变绿')

    // 2) 消息 parentId 被改成不存在的 id → session-tree 红
    const sessionA = staging.getRow('sessions', 'sess-a')
    staging.patchRow('sessions', 'sess-a', {
      messages: sessionA.messages.map((message) => (message.id === 'a2' ? { ...message, parentId: 'ghost' } : message)),
    })
    report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('session-tree').ok, false)
    assert.match(checkById(report).get('session-tree').detail, /parentId=ghost/)
    await staging.transaction(async (tx) => { await tx.putRows('sessions', [sessionA]) })

    // 3) 原件字节被换掉（哈希对不上）→ attachment-sha256 红
    staging.setOriginal('file-1', new TextEncoder().encode('attachment-ONE'))
    report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('attachment-sha256').ok, false)
    assert.match(checkById(report).get('attachment-sha256').detail, /原件哈希不一致/)
    staging.setOriginal('file-1', new TextEncoder().encode('attachment-one'))

    // 4) 分支来源被抹掉 → session-branch 红
    const sessionC = staging.getRow('sessions', 'sess-c')
    staging.patchRow('sessions', 'sess-c', { branchOf: undefined })
    report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('session-branch').ok, false)
    await staging.transaction(async (tx) => { await tx.putRows('sessions', [sessionC]) })

    // 4b) 真实对象形状里只改分叉点 messageId（sessionId 不变）→ session-branch 也必须红。
    //     旧实现只认字符串 branchOf，对象形状两侧都折成 null，这类改写会被静默放过。
    staging.patchRow('sessions', 'sess-c', { branchOf: { sessionId: 'sess-a', messageId: 'a2' } })
    report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('session-branch').ok, false, '分叉点被改写必须被对账发现')
    await staging.transaction(async (tx) => { await tx.putRows('sessions', [sessionC]) })
    assert.equal((await bridge.reconcileStaged(deps, snapshot)).ok, true, '补回去必须重新变绿')

    // 5) 少一条记录 → record-counts 与 record-ids 同时红
    staging.removeRow('sessions', 'sess-b')
    report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('record-counts').ok, false)
    assert.equal(checkById(report).get('record-ids').ok, false)

    // 6) 源指纹被改 → source-fingerprint 红
    await staging.transaction(async (tx) => { await tx.putMeta(bridge.STAGING_META_KEYS.sourceFingerprint, 'deadbeef') })
    report = await bridge.reconcileStaged(deps, snapshot)
    assert.equal(checkById(report).get('source-fingerprint').ok, false)
    assert.equal(report.ok, false, '任何一项不一致即整体失败')
  } finally {
    await source.close()
  }
})

// ───────────────────────── 负向对照：非对象形状的 branchOf 失败关闭 ─────────────────────────

test('branchOf 不是对象（字符串旧形状）：branch-projection 失败关闭并点名会话，不提交', async () => {
  const data = legacyFixture({ withBranchSession: true })
  data.sessions = data.sessions.map((session) => (session.id === 'sess-c' ? { ...session, branchOf: 'sess-a' } : session))
  const { deps, source } = await arena({ version: 15, data })
  try {
    await assert.rejects(bridge.runBridgeMigration(deps), (error) => {
      assert.match(String(error.message), /branch-projection/)
      assert.match(String(error.message), /sess-c（sessions：branchOf 不是对象（string））/)
      return true
    })
  } finally {
    await source.close()
  }
})
