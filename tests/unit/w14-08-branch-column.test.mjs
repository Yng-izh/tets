// [layer: unit | 依赖: fake-indexeddb / idb（仓库已装） | 耗时: <25s]
// W14-08：`sessions` 加分支来源两列（W13-05 / W13-01 共同报告的缺口 1）——
// 幂等加列、四代源库投影、索引、父删子留、三分账。
//
// 场地说明（照实写）：
//   · 目标侧是 `sqlite/memoryDriver` + `schema.applySqliteSchema` 的**真 DDL / 真约束**
//     （主键/UNIQUE/CHECK/外键/事务在 `sql/engine.ts` 里实判，索引随写维护）。它**不是**真 SQLite：
//     真机驱动（expo-sqlite）与磁盘/掉电/加密这些故障面仍是 NOT_RUN，见 W14-08 报告「未覆盖」。
//   · **内存替身不支持 `ALTER TABLE`、也不支持 `PRAGMA table_info`**（driver 文件头写明了）。
//     所以幂等 ALTER 这条路径在本文件里用两段证据钉住：
//       (1) 纯规划函数 `planSessionBranchColumnMigration`（给列清单 → 该下发哪几条 ALTER）；
//       (2) 一个**本文件内的假驱动**（实现 `PRAGMA table_info(sessions)` 回读 + 记录 ALTER），
//           连跑两次迁移，断言第二次 0 条语句、总 ALTER 恰好 2 条。
//     真实 SQLite 上的 ALTER 行为 = NOT_RUN（L0）。
//   · 旧库侧是真 IndexedDB（`fake-indexeddb` 的 IDBFactory）：store/索引/版本升级都是真语义。
//     v12/v13/v14/v15 四代 fixture 各自带一条 `branchOf` 会话 + 一条无分支会话：
//     `branchOf` 是**数据**（v15 才给它建索引），所以四代都可能有值 —— 这正是「向前兼容」要测的形状。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { makeSession } from '../helpers/repository-contract.mjs'

installTsResolve()
const bridge = await loadTsModule('src/infrastructure/storage/bridgeMigration/index.ts')
const sqliteSchema = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const sqliteRepository = await loadTsModule('src/infrastructure/storage/sqlite/repository.ts')
const memoryDriver = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')

const { openDB } = await import('idb')
await import('fake-indexeddb/auto')
const { IDBFactory } = await import('fake-indexeddb')

const {
  SESSION_BRANCH_COLUMNS,
  SESSION_BRANCH_INDEX,
  SQLITE_SCHEMA_STATEMENTS,
  applySqliteSchema,
  migrateSessionBranchColumns,
  planSessionBranchColumnMigration,
} = sqliteSchema
const { createSqliteSessionRepository, readSessionBranches } = sqliteRepository
const { createMemorySqliteDriver } = memoryDriver

const DB_NAME = 'chat-demo'
const FIXED_NOW = 1_700_000_000_000
const SESSION_COL = SESSION_BRANCH_COLUMNS.sessionId
const MESSAGE_COL = SESSION_BRANCH_COLUMNS.messageId

// ───────────────────────── 端口替身（照 w13-01 的最小形状） ─────────────────────────

const checksum = {
  sha256: async (bytes) => {
    const { createHash } = await import('node:crypto')
    return createHash('sha256').update(Buffer.from(bytes)).digest('hex')
  },
}

const memoryStaging = () => {
  const tables = new Map()
  const originals = new Map()
  const meta = new Map()
  return {
    tables,
    rowsOf: (table) => tables.get(table) ?? [],
    port: {
      async transaction(work) {
        return work({
          async putRows(table, rows) {
            const current = tables.get(table) ?? []
            const byKey = new Map(current.map((row) => [row.id ?? row.key, row]))
            for (const row of rows) {
              byKey.set(row.id ?? row.key, row)
            }
            tables.set(table, [...byKey.values()])
          },
          async putOriginal(fileId, bytes) {
            originals.set(fileId, Uint8Array.from(bytes))
          },
          async putMeta(key, value) {
            meta.set(key, value)
          },
        })
      },
      async count(table) {
        return (tables.get(table) ?? []).length
      },
      async readAll(table) {
        return tables.get(table) ?? []
      },
      async readOriginal(fileId) {
        return originals.get(fileId)
      },
      async readMeta(key) {
        return meta.get(key)
      },
      async close() {},
    },
  }
}

const memoryJournalStore = () => {
  const entries = new Map()
  return {
    port: {
      async read(key) {
        return entries.get(key)
      },
      async write(key, text) {
        entries.set(key, text)
      },
    },
  }
}

// ───────────────────────── 四代旧库 fixture ─────────────────────────

const STORES_V12 = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id', indexes: [{ name: 'fileIds', keyPath: 'fileIds', multiEntry: true }] },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]
const STORES_V13 = [
  {
    name: 'attachments',
    keyPath: 'id',
    indexes: [
      { name: 'sha256', keyPath: 'sha256' },
      { name: 'parsedTextPath', keyPath: 'parsedTextPath' },
    ],
  },
  { name: 'attachmentTexts', keyPath: 'key', indexes: [{ name: 'sha256', keyPath: 'sha256' }] },
]
const STORES_V14 = [{ name: 'sessionMemory', keyPath: 'id', indexes: [{ name: 'sessionId', keyPath: 'sessionId' }] }]

const storesFor = (version) => {
  if (version === 12) {
    return STORES_V12
  }
  if (version === 13) {
    return [...STORES_V12, ...STORES_V13]
  }
  return [...STORES_V12, ...STORES_V13, ...STORES_V14]
}

/** 一条有分支的会话 + 一条无分支的会话（四代都灌同样的两条，只有 v15 有 branchOf 索引）。 */
const legacyData = () => ({
  sessions: [
    {
      id: 'sess-child',
      title: '支线',
      createdAt: 100,
      updatedAt: 300,
      rootMessageId: 'c1',
      messages: [{ id: 'c1', role: 'user', content: '分支后的开场', createdAt: 110, files: [] }],
    },
    { id: 'sess-plain', title: '无分支', createdAt: 120, updatedAt: 320, messages: [] },
  ],
  sessionSummaries: [
    {
      id: 'sess-child',
      title: '支线',
      createdAt: 100,
      updatedAt: 300,
      branchOf: { sessionId: 'sess-parent', messageId: 'p7' },
    },
    { id: 'sess-plain', title: '无分支', createdAt: 120, updatedAt: 320 },
  ],
})

const seedLegacyDb = async ({ factory, version, data }) => {
  const stores = storesFor(version)
  const db = await new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, version)
    request.onupgradeneeded = () => {
      for (const store of stores) {
        const handle = request.result.objectStoreNames.contains(store.name)
          ? request.transaction.objectStore(store.name)
          : request.result.createObjectStore(store.name, { keyPath: store.keyPath })
        for (const index of store.indexes ?? []) {
          if (!handle.indexNames.contains(index.name)) {
            handle.createIndex(index.name, index.keyPath, index.multiEntry ? { multiEntry: true } : undefined)
          }
        }
      }
      // v15 的那条 `branchOf.sessionId` 索引：v15 才建，v12–v14 的库没有它。
      if (version >= 15) {
        const handle = request.transaction.objectStore('sessionSummaries')
        if (!handle.indexNames.contains('branchOf')) {
          handle.createIndex('branchOf', 'branchOf.sessionId')
        }
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  for (const store of stores) {
    const rows = (data ?? {})[store.name] ?? []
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

const legacyArena = async (version) => {
  const factory = new IDBFactory()
  await seedLegacyDb({ factory, version, data: legacyData() })
  const staging = memoryStaging()
  const journal = memoryJournalStore()
  const source = bridge.createIdbLegacySource({ factory, dbName: DB_NAME })
  return {
    staging,
    source,
    deps: {
      clock: { now: () => FIXED_NOW },
      ids: { next: () => 'attempt-1' },
      checksum,
      source,
      settings: { readAll: async () => ({}) },
      staging: staging.port,
      disk: { freeBytes: async () => 64 * 1024 * 1024 },
      journalStore: journal.port,
    },
  }
}

// ───────────────────────── 辅助 ─────────────────────────

/** 最小会话行（两列留给被测的投影写）：其余具名列按 schema 的 NOT NULL / CHECK 填。 */
const insertSessionRow = async (driver, id, branch = { sessionId: null, messageId: null }) => {
  const statement = await driver.prepare(
    `INSERT INTO sessions
      (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  await statement.run([id, `标题-${id}`, 100, 200, null, null, branch.sessionId, branch.messageId, 0, 1, '{}'])
}

const branchColumnsOf = async (driver, id) => {
  const row = await (
    await driver.prepare('SELECT branch_of_session_id, branch_of_message_id FROM sessions WHERE id = ?')
  ).get([id])
  return row === undefined ? undefined : { sessionId: row.branch_of_session_id, messageId: row.branch_of_message_id }
}

/** 从「旧 store 行」造账本输入（对账与投影用的是同一份记录形状）。 */
const branchRecordsOf = (snapshot, store) => {
  const found = snapshot.stores.find((item) => item.name === store)
  assert.ok(found, `快照里必须有 ${store}`)
  return found.records.map((record) => ({ store, sessionId: record.id, branchOf: record.branchOf }))
}

/** 只实现「列内省 + ALTER」的假驱动：内存替身做不到这两件事，但幂等性必须能被机器钉住。 */
const fakeIntrospectingDriver = () => {
  const columns = ['id', 'title', 'created_at', 'updated_at', 'pinned_at', 'root_message_id', 'message_count', 'schema_version', 'payload']
  const alters = []
  return {
    columns,
    alters,
    async prepare(sql) {
      if (sql === 'PRAGMA table_info(sessions)') {
        return {
          sql,
          async all() {
            return columns.map((name, index) => ({ cid: index, name, type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 }))
          },
          async get() {
            return undefined
          },
          async run() {
            throw new Error('PRAGMA 不能 run')
          },
        }
      }
      throw new Error(`假驱动只认 PRAGMA table_info(sessions)，收到：${sql}`)
    },
    async exec(sql) {
      const match = /^ALTER TABLE sessions ADD COLUMN (\w+) TEXT NULL$/.exec(sql)
      if (match === null) {
        throw new Error(`假驱动只认 ADD COLUMN，收到：${sql}`)
      }
      if (columns.includes(match[1])) {
        throw new Error(`duplicate column name: ${match[1]}（幂等性被破坏）`)
      }
      columns.push(match[1])
      alters.push(sql)
    },
    async transaction(work) {
      return work({ exec: this.exec, prepare: this.prepare })
    },
    async close() {},
  }
}

// ───────────────────────── 1. 幂等加列 ─────────────────────────

test('幂等 1/2：规划函数给「缺列」就下发 2 条 ALTER，给「已有列」就下发 0 条（大小写不敏感）', () => {
  const older = ['id', 'title', 'created_at', 'updated_at', 'pinned_at', 'root_message_id', 'message_count', 'schema_version', 'payload']
  const first = planSessionBranchColumnMigration(older)
  assert.deepEqual(first.missing, [SESSION_COL, MESSAGE_COL])
  assert.deepEqual(first.statements, [
    `ALTER TABLE sessions ADD COLUMN ${SESSION_COL} TEXT NULL`,
    `ALTER TABLE sessions ADD COLUMN ${MESSAGE_COL} TEXT NULL`,
  ])

  const upgraded = [...older, SESSION_COL.toUpperCase(), MESSAGE_COL]
  const second = planSessionBranchColumnMigration(upgraded)
  assert.deepEqual(second.missing, [], '两列（含大小写变体）都已存在 → 不该再补')
  assert.deepEqual(second.statements, [], '第二次执行必须不产生任何语句')
})

test('幂等 2/2：连跑两次迁移不报错，第二次下发 0 条 ALTER（假驱动上真跑，含表结构真的长出新列）', async () => {
  const driver = fakeIntrospectingDriver()
  const first = await migrateSessionBranchColumns(driver)
  assert.equal(first.introspected, true)
  assert.deepEqual(first.added, [SESSION_COL, MESSAGE_COL])
  assert.equal(first.statements.length, 2)
  assert.ok(driver.columns.includes(SESSION_COL) && driver.columns.includes(MESSAGE_COL), '列必须真的加进表里')

  const second = await migrateSessionBranchColumns(driver)
  assert.equal(second.introspected, true)
  assert.deepEqual(second.added, [], '第二次不该再加列（再加就是 duplicate column）')
  assert.deepEqual(second.statements, [])
  assert.match(second.note, /0 条 ALTER/)
  assert.equal(driver.alters.length, 2, '两次加起来恰好 2 条 ALTER —— 一条不多、一条不少')
})

test('幂等 3/3：内存替身上 `applySqliteSchema` 连跑两次都不报错，两列与索引都在（替身不支持 ALTER，如实记在 note 里）', async () => {
  const driver = createMemorySqliteDriver()
  const first = await applySqliteSchema(driver, { now: () => FIXED_NOW })
  const second = await applySqliteSchema(driver, { now: () => FIXED_NOW })
  // 替身不支持 `PRAGMA table_info` / `ALTER TABLE`：不该假装迁移过，也不该抛。
  assert.equal(first.introspected, false)
  assert.equal(second.introspected, false)
  assert.match(first.note, /无法内省|没有回读/)
  const columns = driver.engine.columnNames('sessions')
  assert.ok(columns.includes(SESSION_COL), `sessions 必须有 ${SESSION_COL}`)
  assert.ok(columns.includes(MESSAGE_COL), `sessions 必须有 ${MESSAGE_COL}`)
  assert.equal(columns.filter((column) => column === SESSION_COL).length, 1, '重复执行不能把列加两遍')
  driver.close()
})

// ───────────────────────── 2. 索引 ─────────────────────────

test('索引：`idx_sessions_branch_of_session_id` 在 DDL 里建、真被维护（有值就进索引），无分支不进', async () => {
  const createIndex = SQLITE_SCHEMA_STATEMENTS.find((statement) => statement.includes(SESSION_BRANCH_INDEX))
  assert.ok(createIndex, '索引语句必须在 schema 里（新建库与老库升级后都靠它）')
  assert.match(createIndex, new RegExp(`CREATE INDEX IF NOT EXISTS ${SESSION_BRANCH_INDEX} ON sessions\\(${SESSION_COL}\\)`))

  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => FIXED_NOW })
  // 负向对照先跑：不存在的索引名必须是 0，否则下面的 >0 不能证明「索引存在」。
  assert.equal(driver.engine.indexEntryCount('idx_sessions_no_such_index'), 0)
  assert.equal(driver.engine.indexEntryCount(SESSION_BRANCH_INDEX), 0, '空表时索引里没有条目')
  await insertSessionRow(driver, 'child', { sessionId: 'parent', messageId: 'm1' })
  await insertSessionRow(driver, 'plain')
  // 2 条 = 两行都进了索引：真 SQLite 的索引同样收录 NULL 键，所以「无分支」也有一条。
  // 这不是缺陷，是口径：索引要让 `WHERE branch_of_session_id = ?` 命中，而不是替 NULL 做过滤。
  assert.equal(driver.engine.indexEntryCount(SESSION_BRANCH_INDEX), 2, '两行都在索引里（含 NULL 键，与真 SQLite 同口径）')
  await (await driver.prepare('DELETE FROM sessions WHERE id = ?')).run(['plain'])
  assert.equal(driver.engine.indexEntryCount(SESSION_BRANCH_INDEX), 1, '删掉无分支那一行后只剩分支行')
  driver.close()
})

// ───────────────────────── 3. 四代源库迁移后投影 ─────────────────────────

test('四代源库（v12/v13/v14/v15）：迁移后两列与源 `branchOf` 逐字段一致，无分支会话两列为 NULL', async () => {
  const versions = [12, 13, 14, 15]
  const rows = []
  for (const version of versions) {
    const { deps, source, staging } = await legacyArena(version)
    const driver = createMemorySqliteDriver()
    try {
      await applySqliteSchema(driver, { now: () => FIXED_NOW })
      const result = await bridge.runBridgeMigration(deps)
      assert.equal(result.reconcile.ok, true, `v${version} 的全量对账必须通过`)

      // ① 源 → staging：`branchOf` 原样搬过来（投影的前提）。
      const sourceSummaries = await staging.port.readAll('sessionSummaries')
      const sourceChild = sourceSummaries.find((row) => row.id === 'sess-child')
      assert.deepEqual(sourceChild.branchOf, { sessionId: 'sess-parent', messageId: 'p7' }, `v${version} 的 branchOf 必须进 staging`)

      // ② staging → 列：投影真的写进两列。
      const snapshot = await bridge.exportLegacySnapshot(deps)
      const ledger = bridge.summarizeSessionBranchLedger(branchRecordsOf(snapshot, 'sessionSummaries'))
      assert.equal(ledger.anomalies.length, 0, `v${version} 不该有异常：${JSON.stringify(ledger.anomalies)}`)
      assert.equal(ledger.projected.length, 1, `v${version} 有 1 条分支会话`)
      assert.deepEqual(ledger.sourceWithoutBranch, ['sess-plain'])

      await insertSessionRow(driver, 'sess-child')
      await insertSessionRow(driver, 'sess-plain')
      const projection = await bridge.projectSessionBranches(driver, ledger)
      assert.equal(projection.updated, 1)
      assert.deepEqual(projection.missingSessionIds, [])

      const child = await branchColumnsOf(driver, 'sess-child')
      assert.equal(child.sessionId, sourceChild.branchOf.sessionId, `v${version}：${SESSION_COL} 必须等于源的 branchOf.sessionId`)
      assert.equal(child.messageId, sourceChild.branchOf.messageId, `v${version}：${MESSAGE_COL} 必须等于源的 branchOf.messageId`)
      const plain = await branchColumnsOf(driver, 'sess-plain')
      assert.deepEqual(plain, { sessionId: null, messageId: null }, `v${version}：无分支会话两列必须是 NULL（正常语义）`)

      rows.push({ version, branch: `${child.sessionId}/${child.messageId}`, plain: `${plain.sessionId}/${plain.messageId}` })
    } finally {
      await source.close()
      driver.close()
    }
  }
  assert.deepEqual(
    rows.map((row) => row.version),
    versions,
    '四代都必须真的跑过（少一代就是漏测）',
  )
  for (const row of rows) {
    assert.equal(row.branch, 'sess-parent/p7', `v${row.version} 的两列取值必须与源逐字段相同`)
    assert.equal(row.plain, 'null/null', `v${row.version} 的无分支会话不能凭空长出值`)
  }
})

test('向前兼容：`branchOf` 双写 —— payload 里仍有一份，列投影与 payload 指向同一个父会话', async () => {
  const { deps, source } = await legacyArena(15)
  const driver = createMemorySqliteDriver()
  try {
    await applySqliteSchema(driver, { now: () => FIXED_NOW })
    const snapshot = await bridge.exportLegacySnapshot(deps)
    const ledger = bridge.summarizeSessionBranchLedger(branchRecordsOf(snapshot, 'sessionSummaries'))
    const sourceBranchOf = snapshot.stores
      .find((store) => store.name === 'sessionSummaries')
      .records.find((record) => record.id === 'sess-child').branchOf

    // 走真仓储写入（不是手搓 INSERT）：payload 整份对象照旧落盘，两列由同一对象派生。
    const repo = createSqliteSessionRepository(driver, { now: () => FIXED_NOW })
    await repo.saveSession(makeSession('sess-child', { branchOf: sourceBranchOf }))
    const projection = await bridge.projectSessionBranches(driver, ledger)
    assert.equal(projection.updated, 1)

    const stored = await (
      await driver.prepare('SELECT branch_of_session_id, branch_of_message_id, payload FROM sessions WHERE id = ?')
    ).get(['sess-child'])
    assert.equal(stored.branch_of_session_id, 'sess-parent')
    assert.equal(stored.branch_of_message_id, 'p7')
    assert.deepEqual(
      JSON.parse(stored.payload).branchOf,
      { sessionId: 'sess-parent', messageId: 'p7' },
      'payload 必须原样保留 branchOf（老读路径不依赖新列）',
    )
    // 读到老 payload 的一方看到的来源与列一致，不会出现「两处说法不同」。
    assert.equal(JSON.parse(stored.payload).branchOf.sessionId, stored.branch_of_session_id)
  } finally {
    await source.close()
    driver.close()
  }
})

// ───────────────────────── 4. 父删子留 ─────────────────────────

test('父删子留：删掉父会话后，子会话仍活着且 `branch_of_session_id` 保留（悬空引用是可接受语义）', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => FIXED_NOW })
  await insertSessionRow(driver, 'parent')
  await insertSessionRow(driver, 'child', { sessionId: 'parent', messageId: 'p7' })

  const before = await readSessionBranches(driver, 'parent')
  assert.deepEqual(before, [{ sessionId: 'child', messageId: 'p7' }], '父在时能按索引查出它的分支')

  await (await driver.prepare('DELETE FROM sessions WHERE id = ?')).run(['parent'])

  const child = await branchColumnsOf(driver, 'child')
  assert.deepEqual(child, { sessionId: 'parent', messageId: 'p7' }, '父会话删了，子会话的来源不能被抹掉/级联删')
  const remaining = await (await driver.prepare('SELECT id FROM sessions ORDER BY id')).all()
  assert.deepEqual(remaining.map((row) => row.id), ['child'], '只该少掉父会话那一行')
  // 悬空引用是**故意保留**的：所以「这个父已经不存在」要能被查出来（而不是假装关系消失）。
  const parent = await (await driver.prepare('SELECT id FROM sessions WHERE id = ?')).get(['parent'])
  assert.equal(parent, undefined, '父行确实没了 —— 这是一个悬空引用，不是一次成功的级联')
  driver.close()
})

// ───────────────────────── 5. 三分账 ─────────────────────────

test('三分账自洽：已投影 + 源无分支 + 异常 = 总数，异常带 sessionId 且能定位', () => {
  const ledger = bridge.summarizeSessionBranchLedger([
    { store: 'sessionSummaries', sessionId: 's-branch', branchOf: { sessionId: 's-root', messageId: 'm1' } },
    { store: 'sessionSummaries', sessionId: 's-plain-a' },
    { store: 'sessionSummaries', sessionId: 's-plain-b', branchOf: null },
    { store: 'sessionSummaries', sessionId: 's-broken', branchOf: 's-root' },
  ])
  assert.equal(ledger.total, 4)
  assert.equal(ledger.projected.length, 1)
  assert.equal(ledger.sourceWithoutBranch.length, 2)
  assert.equal(ledger.anomalies.length, 1)
  assert.equal(
    ledger.projected.length + ledger.sourceWithoutBranch.length + ledger.anomalies.length,
    ledger.total,
    '三分账必须自洽：分类时不许把任何一条吃掉',
  )
  assert.equal(ledger.anomalies[0].sessionId, 's-broken', '异常必须点名到具体 sessionId')
  assert.match(ledger.anomalies[0].reason, /不是对象/)
  assert.match(ledger.detail, /分支来源 1 条已投影到/)
  assert.match(ledger.detail, /源无分支 2 条/)
  assert.match(ledger.detail, /异常 1 条/)
  assert.match(ledger.detail, /payload/)
  assert.match(ledger.detail, new RegExp(SESSION_COL))

  // 两个 store 说法不一致也是异常（不能按某个优先级挑一个，那会把矛盾洗成正常值）。
  const conflict = bridge.summarizeSessionBranchLedger([
    { store: 'sessionSummaries', sessionId: 's1', branchOf: { sessionId: 'root-a', messageId: 'm1' } },
    { store: 'sessions', sessionId: 's1', branchOf: { sessionId: 'root-b', messageId: 'm2' } },
  ])
  assert.equal(conflict.projected.length, 0)
  assert.equal(conflict.anomalies.length, 1)
  assert.equal(conflict.anomalies[0].sessionId, 's1')
  assert.match(conflict.anomalies[0].reason, /不一致/)

  // 同源重复（两个 store 说一样的话）只算一条，不许重复计数。
  const duplicate = bridge.summarizeSessionBranchLedger([
    { store: 'sessionSummaries', sessionId: 's1', branchOf: { sessionId: 'root-a', messageId: 'm1' } },
    { store: 'sessions', sessionId: 's1', branchOf: { sessionId: 'root-a', messageId: 'm1' } },
  ])
  assert.equal(duplicate.total, 1)
  assert.equal(duplicate.projected.length, 1)
})

test('对账项 `branch-projection`：v15 源库报「已投影 1 / 源无分支 1 / 异常 0」，不再是「未投影」', async () => {
  const { deps, source } = await legacyArena(15)
  try {
    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.reconcile.ok, true)
    const check = result.reconcile.checks.find((item) => item.id === 'branch-projection')
    assert.ok(check, 'branch-projection 这一项必须还在（少了就是没人对账分支）')
    assert.equal(check.ok, true)
    assert.match(check.detail, /分支来源 1 条已投影到 branch_of_session_id \/ branch_of_message_id/)
    assert.match(check.detail, /源无分支 1 条/)
    assert.match(check.detail, /异常 0 条/)
    assert.doesNotMatch(check.detail, /无专用列|无需投影/)
  } finally {
    await source.close()
  }
})

// ───────────────────────── 6. 首句约束 ─────────────────────────

test('`PRAGMA foreign_keys = ON` 仍是第一条语句（运行时 + 源码双证据）', async () => {
  assert.equal(SQLITE_SCHEMA_STATEMENTS[0], 'PRAGMA foreign_keys = ON', '运行时：建库语句数组的第一条')
  const sourceText = await readFile(new URL('../../src/infrastructure/storage/sqlite/schema.ts', import.meta.url), 'utf8')
  const afterDeclaration = sourceText.slice(sourceText.indexOf('export const SQLITE_SCHEMA_STATEMENTS'))
  const firstElement = /=\s*\[\s*\n\s*'([^']+)'/.exec(afterDeclaration)
  assert.ok(firstElement, '源码里必须能读出数组的第一个元素')
  assert.equal(firstElement[1], 'PRAGMA foreign_keys = ON', '源码：第一条语句就是它（加列不得把它挤下去）')
  const addColumnIndex = sourceText.indexOf('ADD COLUMN')
  assert.ok(addColumnIndex > sourceText.indexOf('export const SQLITE_SCHEMA_STATEMENTS'), '加列走独立迁移，不塞进建库语句数组')
})

test('外键仍然真的在拦人：删父会话时 messages 级联清掉（加列没有把 PRAGMA 弄坏）', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => FIXED_NOW })
  const repo = createSqliteSessionRepository(driver, { now: () => FIXED_NOW })
  await repo.saveSession(makeSession('sess-x', { messages: [{ id: 'u1', role: 'user', content: 'x', files: [], createdAt: 1 }] }))
  const before = await (await driver.prepare('SELECT session_id FROM messages')).all()
  assert.deepEqual(before.map((row) => row.session_id), ['sess-x'])
  await repo.deleteSession('sess-x')
  const after = await (await driver.prepare('SELECT session_id FROM messages')).all()
  assert.deepEqual(after, [], '外键级联必须仍然生效（PRAGMA 还在第一条）')
  driver.close()
})
