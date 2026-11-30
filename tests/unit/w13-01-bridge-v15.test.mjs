// [layer: unit | 依赖: fake-indexeddb / idb（仓库已装） | 耗时: <20s]
// W13-01：v13–v15 旧库的搬运、二进制的确定性摘要、outbox 增量追加、DB_VERSION 12 → 15。
//
// 场地说明（照实写）：
//   · 旧库是真的 IndexedDB（`fake-indexeddb` 的 IDBFactory）—— 事务、keyPath、索引、版本升级都是真语义；
//     「真设备上的 WebView 渲染页面去读 IDB」那一段仍然 NOT_RUN（本包没有 react-native-webview，
//     WP-BRIEF 也禁止装包），见 W11-02 报告与 W13-01 报告的「未覆盖」。
//   · 目标侧是 `sqlite/memoryDriver` + `schema.applySqliteSchema` 的**真 DDL / 真约束**（主键、外键、
//     CHECK 都在 `sql/engine.ts` 里实判）。它不是真 SQLite（真机驱动归 W8-16/W8-17），所以
//     「磁盘满 / 掉电 / 加密」这些故障面仍是 NOT_RUN。
//   · 表映射只用 `types.ts` 的 `LEGACY_STORE_TARGET_TABLES`：本用例反向断言它的每个值都在
//     `TABLE_SCHEMAS` 里 —— 这就是「不新增表」的机器可查证据。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const bridge = await loadTsModule('src/infrastructure/storage/bridgeMigration/index.ts')
const bridgeTypes = await loadTsModule('src/infrastructure/storage/bridgeMigration/types.ts')
const canonical = await loadTsModule('src/services/chat/protection/canonical.ts')
const outbox = await loadTsModule('src/infrastructure/storage/outboxJournal.ts')
const sqliteSchema = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const memoryDriver = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const chatDb = await loadTsModule('src/services/chat/db.ts')

const { openDB } = await import('idb')
// `idb` 的 `openDB` 走全局 `indexedDB` / `IDBRequest`，所以 auto 这份把整套 IDB 全局装好；
// 其余用例仍然各自 `new IDBFactory()`（库按 factory 隔离），互不干扰。
await import('fake-indexeddb/auto')
const { IDBFactory, indexedDB: fakeIndexedDB } = await import('fake-indexeddb')
const { readFile } = await import('node:fs/promises')

const chatDbSource = await readFile(new URL('../../packages/infrastructure/src/storage/idb/idbSessionRepository.ts', import.meta.url), 'utf8')

const DB_NAME = 'chat-demo'
const FIXED_NOW = 1_700_000_000_000

// ───────────────────────── 端口替身 ─────────────────────────

const checksum = {
  sha256: async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

const sha256Hex = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

/** staging 内存替身：按表收行（upsert 语义），原件按键存字节。 */
const memoryStaging = () => {
  const tables = new Map()
  const originals = new Map()
  const meta = new Map()
  return {
    tables,
    originals,
    meta,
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

const memoryJournal = () => {
  const entries = new Map()
  return {
    entries,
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

/** 一个「旧库 + 全套端口替身」的场地。 */
const arena = ({ version, data, extraStores = [], settings = {} }) => {
  const factory = new IDBFactory()
  return { factory, version, data, extraStores, settings }
}

const depsOf = ({ factory, settings = {} }) => {
  const staging = memoryStaging()
  const journal = memoryJournal()
  const source = bridge.createIdbLegacySource({ factory, dbName: DB_NAME })
  return {
    staging,
    journal,
    source,
    deps: {
      clock: { now: () => FIXED_NOW },
      ids: { next: () => 'attempt-1' },
      checksum,
      source,
      settings: { readAll: async () => settings },
      staging: staging.port,
      disk: { freeBytes: async () => 64 * 1024 * 1024 },
      journalStore: journal.port,
    },
  }
}

// ───────────────────────── 真库夹具 ─────────────────────────

/** v12 就有的 6 个 store（与 `db.ts` 的 v12 建库语句逐字对应）。 */
const STORES_V12 = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id', indexes: [{ name: 'fileIds', keyPath: 'fileIds', multiEntry: true }] },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]

/** v13 新增、v14 新增、v15 只加索引 —— 与线上 2.0.2 的 `upgradeChatDB` 逐条对应。 */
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
const INDEXES_V15 = [{ store: 'sessionSummaries', name: 'branchOf', keyPath: 'branchOf.sessionId' }]

const storesFor = (version) => {
  if (version === 12) {
    return STORES_V12
  }
  if (version === 13) {
    return [...STORES_V12, ...STORES_V13]
  }
  if (version === 14) {
    return [...STORES_V12, ...STORES_V13, ...STORES_V14]
  }
  return [...STORES_V12, ...STORES_V13, ...STORES_V14]
}

const TEXT_A = 'attachment-one'
const TEXT_B = 'attachment-two'
const SHA_A = sha256Hex(TEXT_A)
const SHA_B = sha256Hex(TEXT_B)

/**
 * 合成旧数据。刻意包含这些要命形状：
 *   1. `attachments` 两条（`sha256` + `parsedTextPath` 都有值，索引才真的被用上）；
 *   2. `attachmentTexts` 两条，key 是 `${sha256}:${parserVersion}`；
 *   3. `sessionMemory` 两条，key 是 `${sessionId}:${key}` 形状的 `id` + `sessionId` 字段；
 *   4. `sessionSummaries` 带 `branchOf`（v15 的会话级分支，不能丢）；
 *   5. `appAssets` 带**真的 Blob**（聊天背景图）：以前这里必炸 `record-corrupt`（W13-01 B）。
 */
const legacyData = ({ withBranch = false } = {}) => ({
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
          attachments: [{ id: 'att-1', filename: 'a.txt' }],
        },
      ],
    },
  ],
  sessionSummaries: [
    {
      id: 'sess-a',
      title: '第一章',
      createdAt: 100,
      updatedAt: 300,
      fileIds: ['file-1'],
      ...(withBranch ? { branchOf: { sessionId: 'sess-root', messageId: 'r1' } } : {}),
    },
  ],
  files: [{ id: 'file-1', blob: new Blob([TEXT_A]), name: 'note.txt' }],
  appAssets: [
    { key: 'chat-background', value: 'asset-1', updatedAt: 500, blob: new Blob([TEXT_B], { type: 'image/png' }) },
  ],
  sessionsStaging: [{ id: 'staging-session', title: '上次没做完的导入' }],
  filesStaging: [{ id: 'staging-file', blob: new Blob(['half-written']) }],
  attachments: [
    {
      id: 'att-1',
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: TEXT_A.length,
      sha256: SHA_A,
      localPath: 'file-1',
      parsedTextPath: `${SHA_A}:1`,
      status: 'success',
      characterCount: TEXT_A.length,
      parserVersion: '1',
      createdAt: 10,
    },
    {
      id: 'att-2',
      filename: 'b.csv',
      mimeType: 'text/csv',
      size: TEXT_B.length,
      sha256: SHA_B,
      localPath: 'file-1',
      parsedTextPath: `${SHA_B}:1`,
      status: 'success',
      characterCount: TEXT_B.length,
      parserVersion: '1',
      createdAt: 11,
    },
  ],
  attachmentTexts: [
    { key: `${SHA_A}:1`, sha256: SHA_A, parserVersion: '1', text: TEXT_A, characterCount: TEXT_A.length, status: 'success', createdAt: 10 },
    { key: `${SHA_B}:1`, sha256: SHA_B, parserVersion: '1', text: TEXT_B, characterCount: TEXT_B.length, status: 'success', createdAt: 11 },
  ],
  sessionMemory: [
    { id: 'sess-a:m-1', sessionId: 'sess-a', key: 'm-1', text: '记忆一', createdAt: 20, updatedAt: 21 },
    { id: 'sess-a:m-2', sessionId: 'sess-a', key: 'm-2', text: '记忆二', createdAt: 22, updatedAt: 23 },
  ],
})

/**
 * 建库并灌数据。`storesFor(version)` 决定结构，`extraStores` 用来造「本仓库不认识的 store」。
 * 已在 `storesFor` 里但没有对应数据的表保持为空（v13 以前的旧库就是这样）。
 */
const seedLegacyDb = async ({ factory, version, data, extraStores = [] }) => {
  const stores = [...storesFor(version), ...extraStores]
  const indexes = version >= 15 ? INDEXES_V15 : []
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
      for (const index of indexes) {
        const handle = request.transaction.objectStore(index.store)
        if (!handle.indexNames.contains(index.name)) {
          handle.createIndex(index.name, index.keyPath)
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

/** 一个已经灌好数据的旧库 + 端口替身。 */
const seededArena = async ({ version, extraStores = [], data } = {}) => {
  const factory = new IDBFactory()
  await seedLegacyDb({ factory, version, data: data ?? legacyData({ withBranch: version >= 15 }), extraStores })
  return { factory, ...depsOf({ factory }) }
}

// ───────────────────────── 1. v15：三张新表「有则必搬」 ─────────────────────────

test('v15 旧库：attachments / attachmentTexts / sessionMemory 逐条搬运，七类对账全过', async () => {
  const { deps, staging, source } = await seededArena({ version: 15 })
  try {
    const snapshot = await bridge.exportLegacySnapshot(deps)
    assert.equal(snapshot.sourceVersion, 15)
    assert.deepEqual(
      snapshot.stores.map((store) => [store.name, store.count]),
      [
        ['sessions', 1],
        ['sessionSummaries', 1],
        ['files', 1],
        ['appAssets', 1],
        ['attachments', 2],
        ['attachmentTexts', 2],
        ['sessionMemory', 2],
      ],
      'v13+ 的三张表必须出现在快照里，且条数与旧库一致（少一条就是静默丢失）',
    )

    const idsOf = (name) => snapshot.stores.find((store) => store.name === name).ids
    assert.deepEqual([...idsOf('attachments')].sort(), ['att-1', 'att-2'], 'attachments 主键是 id')
    assert.deepEqual(
      [...idsOf('attachmentTexts')].sort(),
      [`${SHA_A}:1`, `${SHA_B}:1`].sort(),
      'attachmentTexts 主键是 key（sha256:parserVersion），不是 id',
    )
    assert.deepEqual([...idsOf('sessionMemory')].sort(), ['sess-a:m-1', 'sess-a:m-2'])

    const summaries = snapshot.stores.find((store) => store.name === 'sessionSummaries').records
    assert.deepEqual(
      summaries.map((row) => row.branchOf),
      [{ sessionId: 'sess-root', messageId: 'r1' }],
      'v15 的会话级 branchOf 必须原样进快照',
    )

    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.action, 'migrated')
    assert.equal(result.reconcile.ok, true)
    for (const check of result.reconcile.checks) {
      assert.equal(check.ok, true, `对账项 ${check.id} 未通过：${check.detail}`)
    }

    // 「有则必搬」的证据：staging 里三张新表各自的行数与旧库逐条相等。
    assert.equal(staging.rowsOf('legacy_attachments').length, 2)
    assert.equal(staging.rowsOf('legacy_attachment_texts').length, 2)
    assert.equal(staging.rowsOf('legacy_session_memory').length, 2)
    assert.equal(
      sessionMemoryRow(staging).sessionId,
      'sess-a',
      'sessionMemory 的 sessionId 索引字段必须保留（按会话取记忆全靠它）',
    )
    // 旧的 `attachments` 账（桥自己的附件目录）不该被这张新表覆盖。
    assert.equal(staging.rowsOf('attachments').length, 1, '附件账（原件目录）与旧 store 的 attachments 是两张表')

    const verify = await bridge.verifyBridgeMigration(deps)
    assert.equal(verify.ok, true, '复核必须通过')
    assert.equal(verify.journal.migrated, true)
  } finally {
    await source.close()
  }
})

const sessionMemoryRow = (staging) => staging.rowsOf('legacy_session_memory')[0]

// ───────────────────────── 2. SQLite 侧：真 DDL 上逐字段对账 ─────────────────────────

test('branchOf：SQLite 侧已有专用列 → 迁移真正投影，原文仍随 payload 保真往返', async () => {
  const { deps, staging, source } = await seededArena({ version: 15 })
  const driver = memoryDriver.createMemorySqliteDriver()
  try {
    await sqliteSchema.applySqliteSchema(driver, { now: () => FIXED_NOW })
    // 机器证据：`sessions` 的**真建表语句**里已有分支来源列（W14-08 加的，这里在代码里核对一遍）。
    // 有列 ⇒ branchOf 必须真的投影进去（不再是「数出来记账」）；同时仍要核对 staging 里的值
    // 一个字节都没变 —— 投影的前提是搬运过程无损，不是「投影了就能顺手改值」。
    const sessionsDdl = sqliteSchema.SQLITE_SCHEMA_STATEMENTS.find((statement) =>
      /CREATE TABLE IF NOT EXISTS\s+sessions\s*\(/.test(statement),
    )
    assert.ok(sessionsDdl, 'sessions 的建表语句必须在 schema 里')
    assert.match(sessionsDdl, /root_message_id/, 'sessions 里与分支相关的既有列仍是 root_message_id')
    for (const column of ['branch_of_session_id', 'branch_of_message_id']) {
      assert.match(sessionsDdl, new RegExp(column), `sessions 必须有 ${column} 列（W14-08 加的，缺了分支就查不了）`)
    }

    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.reconcile.ok, true)
    const check = result.reconcile.checks.find((item) => item.id === 'branch-projection')
    assert.ok(check, '必须有 branch-projection 这一项对账（少了就是静默丢）')
    assert.equal(check.ok, true)
    assert.match(check.detail, /分支来源 1 条/, 'v15 里 1 条 sessionSummaries 带 branchOf，必须数出来')
    assert.match(check.detail, /已投影/, 'W14-08 之后 branchOf 有列可落，对账必须是「已投影」而不是「未投影」')
    assert.match(check.detail, /payload/)

    // 「未投影 ≠ 丢失」：branchOf 在 staging 的行里原样还在，SQLite 侧的落点是 sessions.payload。
    const summaryRow = staging.rowsOf('sessionSummaries').find((row) => row.id === 'sess-a')
    assert.deepEqual(summaryRow.branchOf, { sessionId: 'sess-root', messageId: 'r1' })
    await insert(
      driver,
      'INSERT INTO sessions (id, title, created_at, updated_at, pinned_at, root_message_id, message_count, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['sess-a', summaryRow.title, summaryRow.createdAt, summaryRow.updatedAt, null, 'a1', 1, 1, JSON.stringify(summaryRow)],
    )
    const stored = (await driver.prepare('SELECT payload FROM sessions').then((statement) => statement.all()))[0]
    assert.deepEqual(JSON.parse(stored.payload).branchOf, { sessionId: 'sess-root', messageId: 'r1' }, 'payload 保真往返')
  } finally {
    await source.close()
    await driver.close()
  }
})

test('目标 SQLite：三张表真的收得下（真 DDL / 真外键），行数与字段逐项对账一致', async () => {
  const { deps, staging, source } = await seededArena({ version: 15 })
  const driver = memoryDriver.createMemorySqliteDriver()
  try {
    await sqliteSchema.applySqliteSchema(driver, { now: () => FIXED_NOW })
    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.reconcile.ok, true)

    // 「不新增表」：映射里的每张目标表都必须是 schema 已登记的表。
    const registered = new Set(sqliteSchema.TABLE_SCHEMAS.map((entry) => entry.table))
    for (const [store, table] of Object.entries(bridgeTypes.LEGACY_STORE_TARGET_TABLES)) {
      assert.ok(registered.has(table), `${store} 映射到的 ${table} 不在 TABLE_SCHEMAS 里（等于偷偷加表）`)
    }

    const rows = {
      attachments: staging.rowsOf('legacy_attachments'),
      texts: staging.rowsOf('legacy_attachment_texts'),
      memory: staging.rowsOf('legacy_session_memory'),
      sessions: staging.rowsOf('sessions'),
    }

    // ① sessions 先落（session_memory 的外键指向它）
    for (const row of rows.sessions) {
      await insert(driver, 'INSERT INTO sessions (id, title, created_at, updated_at, pinned_at, root_message_id, message_count, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        row.id,
        row.title,
        row.createdAt,
        row.updatedAt,
        null,
        row.rootMessageId ?? null,
        (row.messages ?? []).length,
        1,
        JSON.stringify(row),
      ])
    }

    // ② attachment_meta（旧 store `attachments` → 这张表）
    for (const row of rows.attachments) {
      await insert(
        driver,
        'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          row.id,
          row.filename,
          row.size,
          String(row.mimeType ?? '').startsWith('image/') ? 1 : 0,
          row.mimeType ?? '',
          row.serverId ?? null,
          1,
          JSON.stringify(row),
        ],
      )
    }

    // ③ attachment_texts（旧 store `attachmentTexts` → 这张表；attachment_id 由 parsedTextPath 反查）
    const byParsedTextPath = new Map(rows.attachments.map((row) => [row.parsedTextPath, row.id]))
    for (const row of rows.texts) {
      await insert(
        driver,
        'INSERT INTO attachment_texts (attachment_id, parser_version, status, char_count, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          byParsedTextPath.get(row.key),
          row.parserVersion,
          row.status === 'success' || row.status === 'partial' ? 'ok' : 'failed',
          row.characterCount,
          row.text,
          row.createdAt,
          1,
        ],
      )
    }

    // ④ session_memory（旧 store `sessionMemory` → 这张表）
    for (const row of rows.memory) {
      await insert(
        driver,
        'INSERT INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [row.sessionId, row.key, row.text, null, null, row.updatedAt, 1],
      )
    }

    // 读回来逐字段比（不是「插进去了就算」）
    const meta = await driver
      .prepare('SELECT id, name, size, is_image, mime_type, payload FROM attachment_meta')
      .then((statement) => statement.all())
    assert.equal(meta.length, 2, 'attachment_meta 行数 = 旧库 attachments 条数')
    const metaById = new Map(meta.map((row) => [row.id, row]))
    for (const source of rows.attachments) {
      const stored = metaById.get(source.id)
      assert.ok(stored, `attachment_meta 缺 ${source.id}`)
      assert.equal(stored.name, source.filename, '文件名不许在搬运中变形')
      assert.equal(stored.size, source.size, '字节数逐条相等')
      assert.equal(stored.mime_type, source.mimeType)
      assert.equal(JSON.parse(stored.payload).sha256, source.sha256, 'payload 里的 sha256 必须仍是旧库那份')
    }

    const texts = await driver
      .prepare('SELECT attachment_id, parser_version, status, char_count, content FROM attachment_texts')
      .then((statement) => statement.all())
    assert.equal(texts.length, 2, 'attachment_texts 行数 = 旧库 attachmentTexts 条数')
    for (const row of texts) {
      const legacy = rows.texts.find(
        (candidate) => candidate.key === `${byParsedTextId(rows.attachments, row.attachment_id).sha256}:${row.parser_version}`,
      )
      assert.ok(legacy, `attachment_texts 里 ${row.attachment_id} 找不到对应的旧行`)
      assert.equal(row.char_count, legacy.characterCount, '字符数逐条相等')
      assert.equal(row.content, legacy.text, '解析全文一字不差')
      assert.equal(row.status, 'ok')
    }

    const memoryRows = await driver
      .prepare('SELECT session_id, memory_key, content, updated_at FROM session_memory')
      .then((statement) => statement.all())
    assert.equal(memoryRows.length, 2, 'session_memory 行数 = 旧库 sessionMemory 条数')
    for (const row of memoryRows) {
      const legacy = rows.memory.find(
        (candidate) => candidate.sessionId === row.session_id && candidate.key === row.memory_key,
      )
      assert.ok(legacy, `session_memory 里 ${row.session_id}/${row.memory_key} 找不到旧行`)
      assert.equal(row.content, legacy.text, '记忆正文逐条相等')
      assert.equal(row.updated_at, legacy.updatedAt)
    }
  } finally {
    await source.close()
    await driver.close()
  }
})

const byParsedTextId = (attachments, id) => attachments.find((row) => row.id === id) ?? {}

const insert = async (driver, sql, params) => {
  const statement = await driver.prepare(sql)
  await statement.run(params)
}

// ───────────────────────── 3. v12 / v13 / v14：分层不能把低级库判死 ─────────────────────────

test('v12 旧库：没有三张新表也不报错，快照仍是 4 个 store，目标三表 0 行', async () => {
  const factory = new IDBFactory()
  const data = legacyData()
  // v12 库根本没有 attachments / attachmentTexts / sessionMemory 这三张表。
  await seedLegacyDb({
    factory,
    version: 12,
    data: {
      sessions: data.sessions,
      sessionSummaries: [{ id: 'sess-a', title: '第一章', createdAt: 100, updatedAt: 300, fileIds: ['file-1'] }],
      files: data.files,
      appAssets: data.appAssets,
      sessionsStaging: data.sessionsStaging,
      filesStaging: data.filesStaging,
    },
  })
  const { deps, staging, source } = depsOf({ factory })
  try {
    const snapshot = await bridge.exportLegacySnapshot(deps)
    assert.equal(snapshot.sourceVersion, 12)
    assert.deepEqual(
      snapshot.stores.map((store) => store.name),
      ['sessions', 'sessionSummaries', 'files', 'appAssets'],
      'v12 的快照形状必须与 W8-12 时代逐字一致（分层不能把 0 条登记塞进来）',
    )
    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.action, 'migrated')
    assert.equal(result.reconcile.ok, true)
    assert.equal(staging.rowsOf('legacy_attachments').length, 0)
    assert.equal(staging.rowsOf('legacy_attachment_texts').length, 0)
    assert.equal(staging.rowsOf('legacy_session_memory').length, 0)
  } finally {
    await source.close()
  }
})

test('v13 / v14 旧库：各自已有的新表一视同仁搬走，没到的表不影响判定', async () => {
  for (const version of [13, 14]) {
    const { deps, staging, source } = await seededArena({ version })
    try {
      const snapshot = await bridge.exportLegacySnapshot(deps)
      assert.equal(snapshot.sourceVersion, version)
      const names = snapshot.stores.map((store) => store.name)
      assert.ok(names.includes('attachments'), `v${version} 有 attachments，必须搬`)
      assert.ok(names.includes('attachmentTexts'), `v${version} 有 attachmentTexts，必须搬`)
      assert.equal(
        names.includes('sessionMemory'),
        version >= 14,
        version >= 14 ? 'v14 起有 sessionMemory' : 'v13 还没有 sessionMemory，不许伪造',
      )
      const result = await bridge.runBridgeMigration(deps)
      assert.equal(result.reconcile.ok, true, `v${version} 对账应通过`)
      assert.equal(staging.rowsOf('legacy_attachments').length, 2)
      assert.equal(staging.rowsOf('legacy_session_memory').length, version >= 14 ? 2 : 0)
    } finally {
      await source.close()
    }
  }
})

test('v16 旧库：不在白名单的版本直接 unsupported-version，不许猜着读', async () => {
  const factory = new IDBFactory()
  await seedLegacyDb({ factory, version: 16, data: legacyData({ withBranch: true }) })
  const { deps, source } = depsOf({ factory })
  try {
    await assert.rejects(
      () => bridge.exportLegacySnapshot(deps),
      (error) => {
        assert.equal(error.code, 'unsupported-version')
        assert.match(error.message, /v16/)
        return true
      },
    )
  } finally {
    await source.close()
  }
})

test('未知 store：拒绝迁移，且报错把「不认识」与「本机没有」分开写', async () => {
  const factory = new IDBFactory()
  await seedLegacyDb({
    factory,
    version: 15,
    data: legacyData({ withBranch: true }),
    extraStores: [{ name: 'brandNewThing', keyPath: 'id' }],
  })
  const { deps, source } = depsOf({ factory })
  try {
    await assert.rejects(
      () => bridge.exportLegacySnapshot(deps),
      (error) => {
        assert.equal(error.code, 'unknown-object-store')
        assert.match(error.message, /brandNewThing/)
        assert.match(error.message, /本机没有的已知 store/, '必须点明「本机没有」不是「不认识」')
        assert.match(error.message, /「本机没有」与「不认识」不是一回事/)
        return true
      },
    )
  } finally {
    await source.close()
  }
})

// ───────────────────────── 4. 子项 B：二进制的确定性摘要 + 真实字节照搬 ─────────────────────────

test('appAssets.blob：摘要确定性（同一字节同一描述），真实字节仍走原件通道搬家', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 250, 251, 252])
  const first = await canonical.withBinaryDescriptors(new Blob([bytes], { type: 'image/png' }), checksum.sha256)
  const second = await canonical.withBinaryDescriptors(new Blob([bytes], { type: 'image/png' }), checksum.sha256)
  assert.deepEqual(first, second, '同一份字节每次必须得到完全相同的描述（否则对账/指纹会漂）')
  assert.deepEqual(first, {
    __blob: true,
    size: bytes.byteLength,
    type: 'image/png',
    sha256: createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
  })
  const other = await canonical.withBinaryDescriptors(new Blob([new Uint8Array([9, 9])], { type: 'image/png' }), checksum.sha256)
  assert.notEqual(other.sha256, first.sha256, '不同字节必须得到不同摘要')

  const { deps, staging, source } = await seededArena({ version: 15 })
  try {
    const snapshot = await bridge.exportLegacySnapshot(deps)
    const asset = snapshot.stores.find((store) => store.name === 'appAssets').records[0]
    assert.equal(asset.blob.__blob, true, '背景图在规范化行里是描述，不是 Blob')
    assert.equal(asset.blob.type, 'image/png')
    assert.equal(asset.blob.size, Buffer.byteLength(TEXT_B))
    assert.ok(snapshot.binaries.length >= 1, '真实字节必须登记在二进制清单里')
    const binary = snapshot.binaries.find((entry) => entry.store === 'appAssets')
    assert.equal(binary.ref, 'asset:appAssets:chat-background:blob')
    assert.equal(binary.sha256, createHash('sha256').update(Buffer.from(TEXT_B)).digest('hex'))

    const result = await bridge.runBridgeMigration(deps)
    assert.equal(result.reconcile.ok, true, '带背景图的旧库必须能迁移（W13-01 之前这里必炸 record-corrupt）')
    const carried = staging.originals.get(binary.ref)
    assert.ok(carried, '字节必须真的落到 staging 的原件区')
    assert.equal(Buffer.from(carried).toString('utf8'), TEXT_B, '搬过去的必须是原来那份字节')

    // 源在迁移过程中变了 → 不是「悄悄少搬」，而是 source-changed。
    const snapshotAgain = await bridge.exportLegacySnapshot(deps)
    const broken = {
      ...snapshotAgain,
      binaries: [{ ...snapshotAgain.binaries[0], sha256: 'deadbeef' }],
    }
    await assert.rejects(
      () => bridge.stageSnapshot(deps, broken),
      (error) => {
        assert.equal(error.code, 'source-changed')
        return true
      },
    )
  } finally {
    await source.close()
  }
})

// ───────────────────────── 5. 子项 D：v12 真库升到 v15 ─────────────────────────

test('db.ts：DB_VERSION = 15，v12 真库升到 15 后三个新 store / branchOf 索引都在，旧数据一条不动', async () => {
  const version = /const DB_VERSION = (\d+)/.exec(chatDbSource)[1]
  assert.equal(Number(version), 15, 'db.ts 的 DB_VERSION 必须是 15（与线上 2.0.2 对齐）')

  // idb 的 `openDB` 直接取全局 `indexedDB`（不给注入 factory 的入口），所以这里用 fake-indexeddb 的
  // 全局单例（与 `fake-indexeddb/auto` 装的那份是同一个对象）。
  globalThis.indexedDB = fakeIndexedDB
  try {
    await seedLegacyDb({ factory: fakeIndexedDB, version: 12, data: legacyData() })
    const upgraded = await openDB(DB_NAME, 15, { upgrade: chatDb.upgradeChatDB })
    const storeNames = [...upgraded.objectStoreNames].sort()
    for (const name of ['attachments', 'attachmentTexts', 'sessionMemory']) {
      assert.ok(storeNames.includes(name), `升级后必须出现 ${name}`)
    }
    assert.deepEqual(
      [...upgraded.transaction('sessionSummaries', 'readonly').store.indexNames].sort(),
      ['branchOf', 'fileIds'],
      'v15 必须补上 branchOf 索引（原来只有 fileIds）',
    )
    assert.deepEqual(
      [...upgraded.transaction('attachments', 'readonly').store.indexNames].sort(),
      ['parsedTextPath', 'sha256'],
    )
    assert.deepEqual([...upgraded.transaction('attachmentTexts', 'readonly').store.indexNames], ['sha256'])
    assert.deepEqual([...upgraded.transaction('sessionMemory', 'readonly').store.indexNames], ['sessionId'])
    const sessions = await upgraded.getAll('sessions')
    assert.deepEqual(sessions.map((row) => row.id), ['sess-a'], '升级不许动老数据')
    upgraded.close()

    // 可重复执行：同一个库再开一次（versionchange 走同一份回调）不抛错。
    const again = await openDB(DB_NAME, 15, { upgrade: chatDb.upgradeChatDB })
    again.close()
  } finally {
    globalThis.indexedDB = fakeIndexedDB
  }
})

// ───────────────────────── 6. 子项 C：outbox 增量追加 ─────────────────────────

const journalArena = () => {
  const files = new Map()
  const store = {
    files,
    read: async (key) => files.get(key),
    write: async (key, text) => {
      files.set(key, text)
    },
  }
  const journal = outbox.createOutboxJournal('msg-1', {
    store,
    checksum: async (text) => `sha256:${sha256Hex(text)}`,
    transaction: async (run) => run(),
  })
  return { files, store, journal }
}

test('outbox：追加是增量的（只多一行），重放 / 幂等 / 缺口 / 冲突口径不变', async () => {
  const { files, journal } = journalArena()
  const texts = ['甲', '甲乙', '甲乙丙']
  for (const [index, text] of texts.entries()) {
    const outcome = await journal.append(index + 1, { text, at: 1000 + index })
    assert.equal(outcome.kind, 'appended')
  }
  const key = outbox.outboxKey('msg-1')
  const lines = files.get(key).split('\n').filter((line) => line.length > 0)
  assert.equal(lines.length, texts.length + 1, '文件 = 1 行头 + 每检查点 1 行')

  // 每次追加只多一行（老行不重写）：把前两行截下来，追加第三行后前缀必须一字不差。
  const prefix = files.get(key)
  await journal.append(4, { text: '甲乙丙丁', at: 1003 })
  assert.ok(files.get(key).startsWith(prefix), '增量追加不许重写历史行')

  const replayed = await journal.replay()
  assert.deepEqual(replayed.map((entry) => entry.text), [...texts, '甲乙丙丁'])
  assert.equal((await journal.replay(3)).length, 2, 'fromSeq 仍然生效')

  const duplicate = await journal.append(4, { text: '甲乙丙丁', at: 1003 })
  assert.equal(duplicate.kind, 'duplicate')
  assert.equal(duplicate.entry.seq, 4)

  await assert.rejects(() => journal.append(4, { text: '不一样', at: 1003 }), /seq-conflict:4/)
  await assert.rejects(() => journal.append(6, { text: '跳号', at: 1006 }), /seq-gap:6/)
  // 回头写一个**已存在**的序号：报的是「同号不同内容」（seq-conflict），不是覆盖。
  // 连续性本身由 seq-gap 覆盖（连续 journal 里不会出现「空号且更小」的组合）。
  await assert.rejects(() => journal.append(2, { text: '回头', at: 1002 }), /seq-conflict:2/)

  const truncated = await journal.truncateCommitted()
  assert.equal(truncated.removed, 4)
  assert.deepEqual(await journal.replay(), [])
  assert.equal(files.get(key).split('\n').filter((line) => line.length > 0).length, 1, '只留文件头')
  assert.equal((await journal.append(1, { text: '新的', at: 2000 })).kind, 'appended', '清空后从 1 续写')
})

test('outbox：索引被改坏 / 历史正文被改 → 回落全量核验并失败关闭，不许静默续写', async () => {
  const { files, journal } = journalArena()
  await journal.append(1, { text: '第一段', at: 1 })
  await journal.append(2, { text: '第一段第二段', at: 2 })

  // ① 索引文件被删：下一次 append 仍然正确（回落全量核验 + 重建索引）。
  const indexKey = outbox.outboxIndexKey('msg-1')
  const savedIndex = files.get(indexKey)
  assert.ok(savedIndex, '索引必须真的写下来')
  files.delete(indexKey)
  assert.equal((await journal.append(3, { text: '三', at: 3 })).kind, 'appended')
  assert.ok(files.get(indexKey), '缺索引时追加完要重建索引')

  // ② 历史行被改（等价于磁盘位翻转）：摘要对不上 → 抛 checksum-mismatch，绝不续写。
  const key = outbox.outboxKey('msg-1')
  const tampered = files.get(key).replace('第一段第二段', '第一段第三段')
  assert.notEqual(tampered, files.get(key))
  files.set(key, tampered)
  await assert.rejects(() => journal.append(4, { text: '四', at: 4 }), /checksum-mismatch:2/)
  await assert.rejects(() => journal.replay(), /checksum-mismatch:2/)

  // ③ 索引被伪造（摘要写成别的值）也不许放过：落回全量核验后照样报损坏。
  files.set(indexKey, JSON.stringify({ kind: 'stream-outbox-index', schemaVersion: 1, messageId: 'msg-1', fileSha256: savedIndex && JSON.parse(savedIndex).fileSha256, fileBytes: 0, count: 0, lastSeq: 0, frames: [] }))
  await assert.rejects(() => journal.append(5, { text: '五', at: 5 }), /checksum-mismatch:2/)
})

test('outbox：commitWith 先写主记录再清检查点（顺序反了会丢唯一副本）', async () => {
  const { journal } = journalArena()
  await journal.append(1, { text: '待提交', at: 1 })
  const order = []
  const result = await journal.commitWith(async () => {
    order.push('main-record')
  })
  order.push('truncated')
  assert.deepEqual(order, ['main-record', 'truncated'])
  assert.equal(result.removed, 1)

  await journal.append(1, { text: '又一段', at: 2 })
  await assert.rejects(
    () =>
      journal.commitWith(async () => {
        throw new Error('主记录写失败')
      }),
    /主记录写失败/,
  )
  assert.equal((await journal.replay()).length, 1, '主记录失败时检查点必须原样保留')
})

test('outbox：10 万字单次追加口径正确（耗时由 scripts/perf/w12-long-session.mjs 量）', async () => {
  const { journal } = journalArena()
  const long = '甲'.repeat(100_000)
  await journal.append(1, { text: long.slice(0, 50_000), at: 1 })
  const outcome = await journal.append(2, { text: long, at: 2 })
  assert.equal(outcome.kind, 'appended')
  const replayed = await journal.replay()
  assert.equal(replayed.length, 2)
  assert.equal(replayed[1].text.length, 100_000)
  assert.equal(
    replayed[1].checksum,
    `sha256:${sha256Hex(JSON.stringify({ seq: 2, messageId: 'msg-1', text: long, at: 2 }))}`,
    '校验和口径必须与旧格式逐字一致（文件格式没变，只是不再重算历史行）',
  )
})
