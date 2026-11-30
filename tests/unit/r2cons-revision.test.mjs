// [layer: unit | 依赖: 内存 SQLite 替身 + 内存 FilePort + 真 AES-256-GCM 端口（不碰 IDB / RN / Expo） | 耗时: <20s]
//
// P0-05 复审（r2-consistency）：两条修复各自的可证伪断言。
//
//   一、快照一致性判据换成**所有核心写入共用的单调 revision**
//       （`packages/infrastructure/src/storage/revision.ts`）。旧判据
//       `PRAGMA data_version` + 各表最新时间戳漏掉三类写入：同连接写入（不改 data_version）、
//       删非最新行 / 原地更新（不改最新时间戳）、以及没在点位里的附件相关表。这一组用例
//       直接对着这三个漏洞打：
//         1. 新增 / 更新 / 删除（含删「非最新」那行）/ 附件表写入都让 revision 递增；
//         2. 只读操作不让 revision 递增（否则判据会把「只是读了一下」当成写入，重采到死）；
//         3. 采集期间插入一次写入 ⇒ 重采（`revisionRetries >= 1`），每轮都写 ⇒ stale 失败关闭；
//         4. revision 落库：换一个 store 实例（= 重启）不归零。
//
//   二、恢复激活前先结清（`settlePendingImport`）
//         5. 停在 `applying` 的 journal 被结清：半截写入按撤销记录撤回、标 `rolled-back`；
//         6. 结清失败 ⇒ 抛错（拒绝进入正常模式），且**不**标 `rolled-back`（不静默放行）；
//         7. 重复结清幂等（第二次是 no-op，不抛错、不改数据）；
//         8. 装配层顺序断言：结清闸门在交出端口之前调用（源码位置比对）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/r2cons-revision.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')
const { createMemorySqliteDriver } = await loadTsModule(
  'src/infrastructure/storage/sqlite/memoryDriver.ts',
)
const { applySqliteSchema } = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const { createMobileSessionStore } = await loadTsModule(
  'apps/mobile/src/shell/adapters/sessionStore.ts',
)
const { createMobileDataProtectionDeps, createStagingJournal, SnapshotCaptureError } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)
const { settlePendingImport } = await loadTsModule('apps/mobile/src/shell/adapters/historyDeps.ts')
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')

const repoRoot = new URL('../../', import.meta.url)

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const textOf = (bytes) => new TextDecoder().decode(bytes)

const NOW = 1_700_000_000_000

// ───────────────────────────────────────────────────────── 内存端口

const createMemoryFiles = () => {
  const map = new Map()
  return {
    map,
    async readBytes(path) {
      const key = normalizeLogicalPath(path)
      const bytes = map.get(key)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${key}`)
      }
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      map.set(normalizeLogicalPath(path), new Uint8Array(bytes))
    },
    async exists(path) {
      return map.has(normalizeLogicalPath(path))
    },
    async remove(path) {
      map.delete(normalizeLogicalPath(path))
    },
    async list(prefix = '') {
      const head = prefix === '' ? '' : `${normalizeLogicalPath(prefix)}/`
      return [...map.keys()].filter((path) => head === '' || path.startsWith(head)).sort()
    },
  }
}

/** 内存改名端口（journal 先用 .tmp 再 rename，与生产同一条口径）。 */
const renameOverFiles = (files) => ({
  async rename(from, to) {
    const bytes = await files.readBytes(from)
    await files.writeBytes(to, bytes)
    await files.remove(from)
  },
})

const createMemoryAttachments = () => {
  const metas = new Map()
  const originals = new Map()
  return {
    metas,
    async readMeta(id) {
      return metas.get(id)
    },
    async readOriginal(id) {
      const bytes = originals.get(id)
      return bytes === undefined ? undefined : bytes.slice()
    },
    async writeMeta(meta) {
      metas.set(meta.id, { ...meta })
    },
    async writeOriginal(id, bytes) {
      originals.set(id, new Uint8Array(bytes))
    },
  }
}

const sessionOf = (id, { updatedAt = 1000, text = '你好' } = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: 900,
  updatedAt,
  rootMessageId: `${id}-m1`,
  messages: [
    {
      id: `${id}-m1`,
      role: 'user',
      content: text,
      createdAt: 901,
      parentId: null,
      files: [],
    },
    {
      id: `${id}-m2`,
      role: 'assistant',
      createdAt: 902,
      parentId: `${id}-m1`,
      model: null,
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: '回答' }],
    },
  ],
})

// ───────────────────────────────────────────────────────── 库 + revision

/** 真 schema + 内存替身：`revision` 表由 `createRevisionStore().ensure()` 建（不在 schema.ts 里）。 */
const openDb = async () => {
  const raw = createMemorySqliteDriver()
  await applySqliteSchema(raw)
  const revision = createRevisionStore({ driver: raw })
  await revision.ensure()
  const sessionStore = createMobileSessionStore(revision.driver, {
    now: () => NOW,
    hasher: sha256Hex,
  })
  return { raw, revision, driver: revision.driver, sessionStore }
}

const runSql = async (driver, sql, params = []) => {
  const statement = await driver.prepare(sql)
  return statement.run(params)
}

const revisionValue = async (revision) => Number((await revision.read()).split('|')[0])

const insertSetting = (driver, key, updatedAt) =>
  runSql(
    driver,
    'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
    [key, `v-${key}`, 0, updatedAt, 1],
  )

// ───────────────────────────────────────────────────────── 一、单调 revision

test('P0-05 复审 1：任意核心写入都让 revision 递增（新增 / 原地更新 / 删非最新行 / 附件表）', async () => {
  const db = await openDb()
  const baseline = await revisionValue(db.revision)
  assert.equal(baseline, 0, '空库起点必须是 0（不编一个初始值顶上）')

  // ① 新增（会话仓储的真实写入路径：不只是「随便写张表」）
  await db.sessionStore.saveSession(sessionOf('s-1'))
  const afterInsert = await revisionValue(db.revision)
  assert.equal(afterInsert > baseline, true, '新增会话必须让 revision 递增')

  // ② 原地更新：只改标题，不动任何时间戳列
  await db.sessionStore.renameSession('s-1', '改过的标题')
  const afterUpdate = await revisionValue(db.revision)
  assert.equal(afterUpdate > afterInsert, true, '原地更新（不改时间戳）必须让 revision 递增')

  // ③ 删「非最新」那行：settings 里 a(100) 比 b(200) 旧，删 a 之后「最新时间戳」仍是 200
  await insertSetting(db.driver, 'a', 100)
  await insertSetting(db.driver, 'b', 200)
  const afterSeedSettings = await revisionValue(db.revision)
  await runSql(db.driver, 'DELETE FROM settings WHERE key = ?', ['a'])
  const afterDeleteOldRow = await revisionValue(db.revision)
  assert.equal(
    afterDeleteOldRow > afterSeedSettings,
    true,
    '删非最新行也必须让 revision 递增（旧判据比的是「最新时间戳」，这里恰好没变）',
  )
  const survivor = await (await db.driver.prepare('SELECT key FROM settings ORDER BY updated_at DESC LIMIT 1')).all([])
  assert.equal(survivor[0]?.key, 'b', '对照：被删的确实不是最新那行（最新仍是 b）')

  // ④ 附件相关表（旧判据的点位里没有 attachment_meta）
  await runSql(
    db.driver,
    'INSERT OR REPLACE INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['att-1', '原件.bin', 5, 0, 'application/octet-stream', null, 1, '{}'],
  )
  const afterAttachment = await revisionValue(db.revision)
  assert.equal(afterAttachment > afterDeleteOldRow, true, '附件元数据写入必须让 revision 递增')

  await runSql(db.driver, 'DELETE FROM attachment_meta WHERE id = ?', ['att-1'])
  const afterAttachmentDelete = await revisionValue(db.revision)
  assert.equal(afterAttachmentDelete > afterAttachment, true, '附件元数据删除必须让 revision 递增')
})

test('P0-05 复审 1：只读操作不让 revision 递增', async () => {
  const db = await openDb()
  await db.sessionStore.saveSession(sessionOf('s-1'))
  const before = await revisionValue(db.revision)

  // 采集期间真实发生的那些读：revision 读两次、会话列表、会话详情、裸 SELECT（含 revision 表本身）
  await db.revision.read()
  await db.sessionStore.loadSessionSummaries()
  await db.sessionStore.loadSession('s-1')
  await (await db.driver.prepare('SELECT key FROM settings')).all([])
  await (await db.driver.prepare(`SELECT value FROM revision WHERE id = ?`)).all([1])

  const after = await revisionValue(db.revision)
  assert.equal(after, before, '只读不许推进 revision（否则采集会一直重采到 stale）')
})

test('P0-05 复审 1：revision 落库 —— 换一个实例（= 重启）不归零，仍然单调', async () => {
  const db = await openDb()
  await db.sessionStore.saveSession(sessionOf('s-1'))
  const before = await revisionValue(db.revision)

  const reopened = createRevisionStore({ driver: db.raw })
  await reopened.ensure()
  const afterReopen = await revisionValue(reopened)
  assert.equal(afterReopen >= before, true, '重启后必须接着上次的值，而不是从 0 数')

  const store = createMobileSessionStore(reopened.driver, { now: () => NOW, hasher: sha256Hex })
  await store.saveSession(sessionOf('s-2'))
  assert.equal((await revisionValue(reopened)) > afterReopen, true, '重启后的写入继续递增')
})

// ───────────────────────────────────────────────────────── 二、采集期判据

const cryptoPort = createBackupCrypto({ iterations: 100_000 })
const keyRef = { keyVersion: 1, passphrase: 'r2cons 测试口令', salt: new Uint8Array(16).fill(9) }

/**
 * 造一套「真 revision + 真 SQLite 替身」的快照装配。
 * `onReadDrafts(round)` 是注入点：采集每轮都会读草稿，这里可以塞一次主库写入，
 * 用来制造「采集期间发生了写入」。
 */
const captureWiring = async ({ onReadDrafts } = {}) => {
  const db = await openDb()
  const files = createMemoryFiles()
  await db.sessionStore.saveSession(sessionOf('s-1'))
  let rounds = 0
  const wiring = createMobileDataProtectionDeps({
    files,
    sessionStore: db.sessionStore,
    sha256Hex,
    crypto: cryptoPort,
    keyRef,
    scopeId: 'scope-A',
    tombstones: { listDeletedSessionIds: async () => new Set() },
    revision: { read: () => db.revision.read() },
    snapshot: {
      attachments: createMemoryAttachments(),
      readDrafts: async () => {
        rounds += 1
        if (onReadDrafts !== undefined) {
          await onReadDrafts(rounds, db.driver)
        }
        return []
      },
      readSettings: async () => ({ rows: [] }),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
    restoreSections: {
      writeDrafts: async () => {},
      writeSettings: async () => {},
      writeAppAssets: async () => {},
      writeMemories: async () => {},
    },
    now: () => NOW,
  })
  return { db, files, wiring, rounds: () => rounds }
}

const latestMeta = async (wiring) => {
  const rows = await wiring.catalog.list()
  const read = await wiring.adapter.restoreFromSet(rows[rows.length - 1].id)
  assert.equal(read.ok, true, `备份集应能读回来：${read.ok ? '' : read.detail}`)
  const doc = read.documents.find((item) => item.id === '__jl_snapshot_meta')
  return JSON.parse(doc.body)
}

test('P0-05 复审 1：采集期间发生一次写入 ⇒ 判为不稳定并重采（重采次数进清单）', async () => {
  let injected = false
  const world = await captureWiring({
    onReadDrafts: async (_round, driver) => {
      if (injected) {
        return
      }
      injected = true
      // 真实的核心写入：草稿落库（旧判据里这就是「最新时间戳变没变」那一档，且不一定变）
      await insertSetting(driver, 'during-capture', 150)
    },
  })
  await world.wiring.guard(async () => {})

  assert.equal(injected, true, '注入的写入必须真的发生过（否则这条用例什么都没验证）')
  assert.equal(world.rounds() >= 2, true, '判据必须让采集重采一轮以上')
  const meta = await latestMeta(world.wiring)
  assert.equal(meta.revisionRetries >= 1, true, '重采次数必须如实写进清单')
  assert.equal(meta.revisionBefore, meta.revisionAfter, '最终落盘的快照必须是在稳定 revision 上采的')
})

test('P0-05 复审 1：每轮都发生写入 ⇒ stale 失败关闭（不静默接受撕裂快照）', async () => {
  let tick = 0
  const world = await captureWiring({
    onReadDrafts: async (_round, driver) => {
      tick += 1
      await insertSetting(driver, `during-capture-${tick}`, 150 + tick)
    },
  })
  const outcome = await world.wiring.guard(async () => {}).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '一直不稳就必须失败，绝不静默接受')
  assert.equal(outcome.error instanceof SnapshotCaptureError, true)
  assert.equal(outcome.error.kind, 'stale')
  assert.equal((await world.wiring.catalog.list()).length, 0, 'stale 之后不许留下任何恢复点')
})

// ───────────────────────────────────────────────────────── 三、恢复激活前先结清

const UNDO_TX = 'i-crashed-1'
const OLD_TITLE = '崩溃前的老标题'
const HALF_TITLE = '半截导入写进去的标题'

/**
 * 造一份「上次导入停在 applying」的现场：
 *   · 主库里 s-1 已经被改成半截标题，s-new 是上次导入新建的（撤销记录里 existed=false）；
 *   · 撤销记录里有 s-1 的前像（老标题）。
 * 这正是「激活写到一半进程被杀」留下的形状。
 */
const craftCrashedImport = async ({ sessionStoreFails = false } = {}) => {
  const db = await openDb()
  const files = createMemoryFiles()
  const scopeId = 'scope-A'
  const journal = createStagingJournal({
    files,
    rename: renameOverFiles(files),
    root: 'import-staging',
    scopeId,
    name: 'import',
  })

  const pre = sessionOf('s-1')
  pre.title = OLD_TITLE
  await db.sessionStore.saveSession(pre)
  const half = sessionOf('s-1')
  half.title = HALF_TITLE
  await db.sessionStore.saveSession(half)
  await db.sessionStore.saveSession(sessionOf('s-new'))

  await files.writeBytes(
    journal.pathOf(`undo/${UNDO_TX}.json`),
    utf8(
      JSON.stringify({
        schema: 1,
        txId: UNDO_TX,
        sessions: [
          { id: 's-1', existed: true, session: pre },
          { id: 's-new', existed: false, session: null },
        ],
        attachments: [],
      }),
    ),
  )
  await journal.write({
    schema: 1,
    operation: 'import',
    scopeId,
    txId: UNDO_TX,
    targetId: UNDO_TX,
    state: 'applying',
    startedAt: NOW,
    updatedAt: NOW,
    objectCount: 2,
    planDigest: 'digest-1',
    note: '撤销记录已落盘，开始写主库',
  })

  /** 只坏「撤销写入」这一件事的会话仓库：`deleteSession` 抛错（模拟补偿半路失败）。 */
  const sessionStore = sessionStoreFails
    ? {
        loadSessionSummaries: (id) => db.sessionStore.loadSessionSummaries(id),
        loadSession: (id) => db.sessionStore.loadSession(id),
        saveSession: (session) => db.sessionStore.saveSession(session),
        renameSession: (id, title) => db.sessionStore.renameSession(id, title),
        deleteSession: async () => {
          throw new Error('模拟结清失败：删除半截写入失败')
        },
      }
    : db.sessionStore

  return { db, files, journal, sessionStore, scopeId }
}

test('P0-05 复审 2：停在 applying 的 journal 在开放写入前被结清（按撤销记录真撤回）', async () => {
  const world = await craftCrashedImport()
  const before = await world.sessionStore.loadSession('s-1')
  assert.equal(before.title, HALF_TITLE, '前提：主库此刻确实是半截状态')

  const settlement = await settlePendingImport({
    sessionStore: world.sessionStore,
    files: world.files,
    scopeId: world.scopeId,
    now: () => NOW,
  })
  assert.equal(settlement.state, 'rolled-back')

  const restored = await world.sessionStore.loadSession('s-1')
  assert.equal(restored.title, OLD_TITLE, '前像必须被写回（不是「标记已回滚」但数据还半截）')
  assert.equal(await world.sessionStore.loadSession('s-new'), undefined, '上次导入新建的会话必须删掉')
  assert.equal((await world.journal.read()).state, 'rolled-back', 'journal 必须如实标 rolled-back')
  assert.equal(await world.files.exists(world.journal.pathOf(`undo/${UNDO_TX}.json`)), false, '撤销记录结清后删掉')
})

test('P0-05 复审 2：结清失败 ⇒ 拒绝（抛错 + journal 留在 applying，下次仍拒）', async () => {
  const world = await craftCrashedImport({ sessionStoreFails: true })
  const outcome = await settlePendingImport({
    sessionStore: world.sessionStore,
    files: world.files,
    scopeId: world.scopeId,
    now: () => NOW,
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '结清不清必须抛错 —— 调用方据此拒绝进入正常模式')
  assert.equal(/结清有残留/.test(outcome.error.message), true, `错误要说明残留：${outcome.error.message}`)

  const record = await world.journal.read()
  assert.equal(
    record.state,
    'applying',
    '补偿失败**不许**标 rolled-back：标了下次启动就会读到「已回滚」并静默放行半截数据',
  )

  // 幂等但不静默：再结清一次仍然失败（不会因为「试过一次」就变成功）
  const again = await settlePendingImport({
    sessionStore: world.sessionStore,
    files: world.files,
    scopeId: world.scopeId,
    now: () => NOW,
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(again.ok, false, '第二次结清仍必须拒绝')
})

test('P0-05 复审 2：重复结清幂等（第二次是 no-op，不改数据、不抛错）', async () => {
  const world = await craftCrashedImport()
  const input = {
    sessionStore: world.sessionStore,
    files: world.files,
    scopeId: world.scopeId,
    now: () => NOW,
  }
  const first = await settlePendingImport(input)
  assert.equal(first.state, 'rolled-back')
  const afterFirst = await revisionValue(world.db.revision)
  const snapshotAfterFirst = JSON.stringify(await world.sessionStore.loadSession('s-1'))

  const second = await settlePendingImport(input)
  assert.equal(second.state, 'rolled-back', '第二次必须读到「已回滚」而不是再撤一遍')
  assert.equal(await revisionValue(world.db.revision), afterFirst, '重复结清不许再往主库写')
  assert.equal(
    JSON.stringify(await world.sessionStore.loadSession('s-1')),
    snapshotAfterFirst,
    '重复结清不许改变主库内容',
  )
})

test('P0-05 复审 2：装配层在交出端口之前调结清闸门（源码顺序断言）', () => {
  const source = fs.readFileSync(
    new URL('apps/mobile/src/shell/adapters/productionAssembly.ts', repoRoot),
    'utf8',
  )
  const settleAt = source.indexOf('await built.settlePendingImport()')
  const handOverAt = source.indexOf('await assembleMobilePorts(registry, seed)')
  assert.equal(settleAt > 0, true, '装配层必须调结清闸门（不能只留一个没人调的 API）')
  assert.equal(handOverAt > 0, true, '找不到端口交接点：断言失效')
  assert.equal(settleAt < handOverAt, true, '结清必须早于「把端口交给启动流程」')
})
