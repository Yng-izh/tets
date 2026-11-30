// [layer: unit | 依赖: 内存 SQLite 替身 + 内存 FilePort / DurableFilePort（不碰 RN / Expo / 网络 / 真时钟） | 耗时: <20s]
//
// 装配接线（本轮）：把**四个已写好但生产没调用**的模块真正接进装配，并逐条钉住接线口径。
//
//   ① S05 `runFileObjectsMigration`：`applySqliteSchema` 之后、任何 session repository 读路径之前跑；
//      保护点先于读 BLOB；`remaining > 0` 才跑下一轮；**同一次启动不清 BLOB**。
//   ② S07-L3 `createBackupScheduler` + `createBackupSchedulerExecutor`：有已确认落盘的新写入才触发；
//      失败不推进 `coveredWriteSeq`；错过窗口必须上报（不静默）。
//   ③ S07-L2 `operationLogJournal.appendWithMainWrite`：日志与主记录**同事务**（回滚一起消失）。
//   ④ L1 `readConsistent`：快照采集跑在同一个读事务里，不再靠事务外前后 revision 比对。
//   ⑤ 缺 store / driver / schema / 墓碑读口（`readTombstones`）时**装配失败关闭**并给真实原因（不静默跳过）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/wire-assembly-*.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const assembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { createMemorySqliteDriver } = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const { createOperationLog } = await loadTsModule(
  'packages/infrastructure/src/storage/outbox/operationLogJournal.ts',
)
const { createContentAddressedStore } = await loadTsModule(
  'packages/infrastructure/src/filesystem/content-store.ts',
)
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const { FilePortError } = await loadTsModule('packages/contracts/src/files.ts')

const NOW = 1_760_000_000_000
const DAY = 24 * 60 * 60 * 1000
const SCOPE = 'device-global'
const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const sha256Text = async (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

// ───────────────────────────── 内存宿主端口

/**
 * 普通 `FilePort`（备份目录 / 暂存区）。`writeAtomic` / `stat` / `renameAtomic` 都有 ——
 * 因为真实装配里同一个端口既当 FilePort 又当 DurableFilePort（内容寻址仓要原子发布）。
 */
const createMemoryFilePort = () => {
  const map = new Map()
  const put = (path, bytes) => {
    map.set(path, new Uint8Array(bytes))
    return path
  }
  return {
    map,
    paths: () => [...map.keys()].sort(),
    async readBytes(path) {
      const bytes = map.get(path)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${path}`)
      }
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      put(path, bytes)
    },
    async exists(path) {
      return map.has(path)
    },
    async remove(path) {
      map.delete(path)
    },
    async list(prefix = '') {
      return [...map.keys()].filter((key) => prefix === '' || key.startsWith(prefix)).sort()
    },
    async writeAtomic(targetPath, bytes) {
      return { path: put(targetPath, bytes), byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
    async renameAtomic(fromPath, toPath) {
      const bytes = map.get(fromPath)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${fromPath}`)
      }
      map.delete(fromPath)
      put(toPath, bytes)
    },
    async stat(path) {
      const bytes = map.get(path)
      return bytes === undefined ? null : { byteLength: bytes.length, mtimeMs: NOW }
    },
    async copyStream(fromPath, toPath, onProgress) {
      const bytes = map.get(fromPath)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${fromPath}`)
      }
      put(toPath, bytes)
      onProgress?.({ writtenBytes: bytes.length, totalBytes: bytes.length })
      return { byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
  }
}

const createMemoryNetworkPort = () => ({
  fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
  fetchStream: async () => {
    throw new Error('wire-assembly：本用例不发流式请求')
  },
})

const createMemorySecureStore = () => {
  const map = new Map()
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

const createMemoryPlatformAdapters = () => {
  const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: {
      capability,
      snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: NOW }),
      subscribe: () => () => {},
    },
    clipboardAudio: {
      capability: () => ({ clipboard: capability(), audio: capability() }),
      writeText: async () => {},
      readText: async () => '',
      playCue: async () => {},
    },
    checkout: {
      capability,
      openPayPage: async () => ({ status: 'opened' }),
      verifyPayment: async () => ({ status: 'verified' }),
    },
    deviceIdentity: {
      capability,
      read: async () => ({ deviceId: 'dev-wire', createdAt: NOW }),
      rotate: async () => ({ deviceId: 'dev-wire-2', createdAt: NOW + 1 }),
    },
    appUpdate: {
      capability,
      installed: async () => ({ version: '1.0.0', versionCode: 1 }),
      check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }),
      apply: async () => ({ installed: true, versionCode: 2 }),
    },
  }
}

/**
 * 旧墓碑读口（P0-03 / S06）：装配的**必填能力**，真机由宿主注入。
 * 「这台机一条都没删过」也要**显式**声明成空集 —— 不许让「没注入」顺带等于「没删过」；
 * 真缺了必须失败关闭并点名它（见 ① S05「缺 readTombstones ⇒ 拒绝装配」那条负向用例）。
 */
const noTombstones = async () => []

/** 造一份「已 applySqliteSchema 的宿主环境」—— 与真机启动时装配拿到的入参同形。 */
const createHost = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  const files = createMemoryFilePort()
  return {
    driver,
    files,
    base: {
      platform: 'ios',
      driver,
      durableFiles: files,
      network: createMemoryNetworkPort(),
      secureStore: createMemorySecureStore(),
      files,
      adapters: createMemoryPlatformAdapters(),
      baseUrl: 'https://consume.example.com',
      // 宿主注入的墓碑读口（必填能力，不是可选装饰）
      readTombstones: noTombstones,
    },
  }
}

/** 往老库里塞一行「还没迁出的原件」（`storage_path IS NULL` + 真 BLOB）。 */
const seedLegacyFileObject = async (driver, id, bytes) => {
  await (
    await driver.prepare(
      'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
  ).run([id, `${id}.txt`, bytes.length, 0, 'text/plain', null, 1, '{}'])
  await (
    await driver.prepare(
      'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    )
  ).run([id, await sha256Hex(bytes), bytes.length, 'text/plain', bytes, NOW])
}

const countRows = async (driver, sql, params = []) => {
  const rows = await (await driver.prepare(sql)).all(params)
  return rows.length
}

// ═════════════════════════ ① S05：迁移接在哪、顺序、不清 BLOB

test('① S05 迁移：保护点先于读 BLOB，阶段顺序单调，remaining=0 收口（调用计数 > 0）', async () => {
  const { driver, files } = await createHost()
  await seedLegacyFileObject(driver, 'att-1', utf8('老用户的原件字节'))
  const store = createContentAddressedStore({ files, now: () => NOW, hash: sha256Hex })

  const stages = []
  let createCalls = 0
  let verifyCalls = 0
  const protection = {
    async create() {
      createCalls += 1
      return { checkpointId: 'cp-1' }
    },
    async verify(checkpointId) {
      verifyCalls += 1
      return checkpointId === 'cp-1'
    },
  }

  const result = await assembly.wireBootFileObjectsMigration({
    driver,
    store,
    files,
    protection,
    scopeId: SCOPE,
    now: () => NOW,
    onStage: (stage) => stages.push(stage),
  })

  assert.ok(createCalls > 0, '操作前保护点必须被真实创建（计数 > 0）')
  assert.ok(verifyCalls > 0, '保护点必须被独立校验')
  assert.deepEqual(
    stages.slice(0, 3),
    ['detect-pending', 'protection-checkpoint', 'read-legacy-bytes'],
    '顺序硬约束：先数待迁行 → 建并经校验保护点 → 才读旧 BLOB',
  )
  assert.equal(result.pendingBefore, 1)
  assert.equal(result.migrated, 1)
  assert.equal(result.remaining, 0, 'remaining=0 ⇒ 不再下一轮')
  assert.equal(result.rounds, 1)
  assert.equal(result.legacyBytesCleared, 0, '迁移本身绝不清 BLOB')
})

test('① S05 迁移：同一次启动不清 BLOB（旧 bytes 一个字节没动、storage_path 已写）', async () => {
  const { driver, files } = await createHost()
  const original = utf8('兼容窗口内的唯一副本')
  await seedLegacyFileObject(driver, 'att-keep', original)
  const store = createContentAddressedStore({ files, now: () => NOW, hash: sha256Hex })

  const result = await assembly.wireBootFileObjectsMigration({
    driver,
    store,
    files,
    protection: { create: async () => ({ checkpointId: 'cp-2' }), verify: async () => true },
    scopeId: SCOPE,
    now: () => NOW,
  })
  assert.equal(result.legacyBytesCleared, 0)

  const row = await (
    await driver.prepare('SELECT bytes, storage_path FROM file_objects WHERE attachment_id = ?')
  ).get(['att-keep'])
  assert.ok(row.storage_path !== null && row.storage_path !== undefined, '迁出后必须写上 storage_path')
  assert.ok(row.bytes instanceof Uint8Array, '旧 BLOB 列必须还在（兼容窗口内不许删）')
  assert.deepEqual(Buffer.from(row.bytes), Buffer.from(original), '旧 BLOB 必须逐字节不变')
})

test('① S05 顺序守卫：schema 之前调用 ⇒ 装配失败关闭（schema-not-applied）', async () => {
  const driver = createMemorySqliteDriver() // 故意不 applySqliteSchema
  const files = createMemoryFilePort()
  const store = createContentAddressedStore({ files, now: () => NOW, hash: sha256Hex })

  await assert.rejects(
    () =>
      assembly.wireBootFileObjectsMigration({
        driver,
        store,
        files,
        protection: { create: async () => ({ checkpointId: 'cp' }), verify: async () => true },
        scopeId: SCOPE,
      }),
    (error) => {
      assert.equal(error.name, 'WireAssemblyError')
      assert.equal(error.reason, 'schema-not-applied', '必须报「schema 还没跑」，不是含糊的启动失败')
      return true
    },
  )
})

test('① S05 失败关闭：有旧 BLOB 待迁但缺 store ⇒ 拒绝启动并给真实原因', async () => {
  const { driver, files } = await createHost()
  await seedLegacyFileObject(driver, 'att-nostore', utf8('没人接的内容寻址仓'))

  await assert.rejects(
    () =>
      assembly.wireBootFileObjectsMigration({
        driver,
        store: undefined,
        files,
        protection: { create: async () => ({ checkpointId: 'cp' }), verify: async () => true },
        scopeId: SCOPE,
      }),
    (error) => {
      assert.equal(error.reason, 'assembly-unavailable')
      assert.match(error.message, /内容寻址仓/)
      assert.match(error.message, /1 行/)
      return true
    },
  )

  // 装配入口同样失败关闭：同一份库里还有待迁行、却没注入 durableFiles。
  const host = await createHost()
  await seedLegacyFileObject(host.driver, 'att-nostore-2', utf8('同上'))
  await assert.rejects(
    () => assembly.assembleFullMobileEnvironment({ ...host.base, durableFiles: undefined }),
    /内容寻址仓|durableFiles/,
  )
})

test('① S05 装配顺序：迁移排在所有 session repository 读路径之前（真装配 · 真 SQL 序）', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  const sqlLog = []
  /** 记录每一条 prepare 的 SQL，用来证明「谁先跑」不是靠注释相信。 */
  const instrumented = {
    exec: async (sql) => {
      sqlLog.push(sql)
      return await driver.exec(sql)
    },
    prepare: async (sql) => {
      sqlLog.push(sql)
      return await driver.prepare(sql)
    },
    transaction: (work) => driver.transaction(work),
    close: () => driver.close(),
  }
  const files = createMemoryFilePort()
  await seedLegacyFileObject(driver, 'att-boot', utf8('启动时就该被迁出的原件'))

  const events = []
  const env = await assembly.assembleFullMobileEnvironment({
    platform: 'ios',
    driver: instrumented,
    durableFiles: files,
    network: createMemoryNetworkPort(),
    secureStore: createMemorySecureStore(),
    files,
    adapters: createMemoryPlatformAdapters(),
    baseUrl: 'https://consume.example.com',
    // 墓碑读口是装配的必填能力：不传就不是「本机没删过什么」，而是「读不出来」（失败关闭）
    readTombstones: noTombstones,
    onWireEvent: (event) => events.push(event),
  })
  assert.ok(env.ports !== undefined)

  const firstFileObjects = sqlLog.findIndex((sql) => /file_objects/i.test(sql))
  const firstSessions = sqlLog.findIndex((sql) => /\bsessions\b/i.test(sql))
  assert.ok(firstFileObjects >= 0, '迁移必须真的访问 file_objects')
  assert.ok(firstSessions >= 0, '装配里总会有读 sessions 的路径')
  assert.ok(
    firstFileObjects < firstSessions,
    `迁移（file_objects）必须排在读 sessions 之前：file_objects@${firstFileObjects} / sessions@${firstSessions}`,
  )
  assert.ok(events.includes('migration:pending'), '迁移的探测阶段必须被上报')
  assert.ok(events.includes('scheduler:started'), '调度器必须在装配期启动')

  // 真的迁出去了：启动一次之后旧行有 storage_path。
  const row = await (
    await driver.prepare('SELECT storage_path FROM file_objects WHERE attachment_id = ?')
  ).get(['att-boot'])
  assert.ok(row.storage_path !== null && row.storage_path !== undefined, '装配期必须真的跑完迁移')
})

test('① S05 装配失败关闭：没注入墓碑读口（readTombstones）⇒ 拒绝装配并点名它', async () => {
  // 负向对照（本用例就是负向的那一半）：
  //   「没注入读口」曾被当成「本机一条都没删过」—— 于是恢复判定照空集继续跑，
  //   删除过的记录被迁回来、用户以为删掉的东西复活。正确的做法是**拒绝启动**：
  //   没有墓碑读口就没有「谁被删过」的事实来源，失败关闭比猜一个空集安全。
  const { base } = await createHost()
  // 主库里有待迁旧 BLOB ⇒ 装配期一定会走「操作前保护点」（保护点要覆盖墓碑快照）。
  await seedLegacyFileObject(base.driver, 'att-no-tombstones', utf8('有旧数据就必须过保护点'))

  let thrown
  await assert.rejects(
    () =>
      assembly.assembleFullMobileEnvironment({
        platform: base.platform,
        driver: base.driver,
        durableFiles: base.durableFiles,
        network: base.network,
        secureStore: base.secureStore,
        files: base.files,
        adapters: base.adapters,
        baseUrl: base.baseUrl,
        // 故意不传 readTombstones
      }),
    (error) => {
      thrown = error
      return true
    },
    '缺墓碑读口时装配必须失败关闭，不许装配出一套「读不到删除记录」的运行环境',
  )

  // ① 失败档位要有分类码，不是一句含糊的「启动失败」
  assert.equal(thrown.code, 'protection-unavailable', `必须是保护点不可得，实际：${thrown.code}`)
  // ② 原因必须**点名**缺的那件能力（grep readTombstones 就能定位到注入点）
  assert.match(thrown.message, /readTombstones/, '原因必须点名 readTombstones')
  assert.match(thrown.message, /旧墓碑/, '原因必须说清是墓碑读不出来，而不是「没有删除」')
})

// ═════════════════════════ ② S07-L3：调度器 + 执行器

const manifestOf = (id, generation = 1) => ({
  formatVersion: 1,
  schemaVersion: 1,
  backupId: id,
  parentBackupId: null,
  generation,
  scopeId: SCOPE,
  snapshotRevision: 1,
  lastDurableSequence: 2,
  recordCounts: { documents: 1, attachments: 0, bytes: 12 },
  objects: [{ id: 'doc-1', sha256: 'a'.repeat(64), dependsOn: [] }],
  dependencies: [],
  counts: { documents: 1, attachments: 0 },
  encrypted: true,
  encryption: { keyVersion: 1 },
  id,
})

const createFakeBackupAdapter = ({ failCreate = false } = {}) => {
  const state = { createCalls: 0, listCalls: 0, created: [] }
  return {
    state,
    adapter: {
      async createBackupSet(input) {
        state.createCalls += 1
        if (failCreate) {
          return { ok: false, reason: 'write-failed', detail: '磁盘满（用例造的失败）' }
        }
        const id = `bk-${state.createCalls}`
        const manifest = manifestOf(id, state.createCalls)
        state.created.push({ id, manifest, documents: input.documents.length })
        return {
          ok: true,
          id,
          manifest,
          encrypted: true,
          paths: { main: '', attachments: null, manifest: '', status: '' },
        }
      },
      async listBackupSets() {
        state.listCalls += 1
        return {
          ok: true,
          sets: state.created.map((created) => ({
            id: created.id,
            createdAt: NOW,
            manifestPath: `backups/${created.id}/manifest.json`,
            encrypted: true,
            documents: 1,
            attachments: 0,
            bytes: 12,
            complete: true,
            problems: [],
          })),
          rejected: [],
        }
      },
      async pruneByRetention() {
        return { ok: true, removed: [] }
      },
    },
  }
}

const createSchedulerHarness = ({ failCreate = false } = {}) => {
  const { adapter, state } = createFakeBackupAdapter({ failCreate })
  const facts = { durableSeq: 0, revision: 1 }
  const memory = { state: null }
  const ticks = []
  const events = []
  const active = new Set()
  const wired = assembly.createProductionBackupScheduler({
    adapter,
    readScopeId: () => SCOPE,
    readRevision: async () => facts.revision,
    journalFor: () => ({
      scopeId: SCOPE,
      durableResumePoint: async () =>
        facts.durableSeq === 0
          ? null
          : { seq: facts.durableSeq, revision: 1, opId: 'op-1', objectId: 'session:s-1', at: NOW },
      appendWithMainWrite: async () => {
        throw new Error('调度用例不写 L2 日志')
      },
      append: async () => {
        throw new Error('调度用例不写 L2 日志')
      },
      replay: async () => [],
    }),
    buildInput: async () => ({ documents: [{ id: 'doc-1', body: '{"sessions":[]}' }] }),
    lifecycle: {
      onActive: (run) => {
        active.add(run)
        run() // 真实端口订阅时会立刻回调一次当前快照
        return () => active.delete(run)
      },
      onInactive: () => () => {},
    },
    timer: {
      every: (ms, run) => {
        ticks.push({ ms, run })
        return () => {}
      },
    },
    readState: async () => memory.state,
    writeState: async (next) => {
      memory.state = next
    },
    now: () => NOW,
    onEvent: (event, fields) => events.push({ event, fields }),
  })
  return { wired, adapterState: state, facts, memory, ticks, events }
}

test('② S07-L3：有已确认落盘的新写入才触发；写一次只备一次（调度器 + 执行器都被真调用）', async () => {
  const realWarn = console.warn
  console.warn = () => {}
  try {
    const harness = createSchedulerHarness()
    await harness.wired.scheduler.start() // 第一次 tick：durableSeq=0 ⇒ 不触发
    assert.equal(harness.adapterState.createCalls, 0, '没有已确认落盘的写入时不许备份（不备空数据）')
    assert.equal(harness.memory.state, null, '没跑就不该写成功状态')

    harness.facts.durableSeq = 3
    const first = await harness.wired.scheduler.tick()
    assert.equal(first.decision.reason, 'first-backup')
    assert.equal(first.ran, true)
    assert.equal(harness.adapterState.createCalls, 1, '执行器必须真的落下一次备份')
    assert.equal(harness.memory.state.coveredWriteSeq, 3, '成功才推进 coveredWriteSeq')

    const second = await harness.wired.scheduler.tick()
    assert.equal(second.ran, false, '没有新写入就不再备第二份')
    assert.equal(second.decision.reason, 'no-new-writes')
    assert.equal(harness.adapterState.createCalls, 1)
    assert.equal(harness.ticks.length, 1, '定时器端口被注册一次（前端活跃期靠它 tick）')
  } finally {
    console.warn = realWarn
  }
})

test('② S07-L3：备份失败不推进 coveredWriteSeq（只记 lastFailure）', async () => {
  const realWarn = console.warn
  console.warn = () => {}
  try {
    const harness = createSchedulerHarness({ failCreate: true })
    await harness.wired.scheduler.start()
    harness.facts.durableSeq = 2
    const result = await harness.wired.scheduler.tick()
    assert.equal(result.ran, true)
    assert.equal(result.run.ok, false)
    assert.equal(harness.memory.state.coveredWriteSeq, null, '失败绝不许推进「覆盖到哪」')
    assert.equal(harness.memory.state.lastSuccessAt, null)
    assert.match(String(harness.memory.state.lastFailure?.reason), /create-write-failed/)
    assert.ok(
      harness.events.some((entry) => entry.event === 'backup-scheduler-run-failed'),
      '失败必须上报（事件出口）',
    )
  } finally {
    console.warn = realWarn
  }
})

test('② S07-L3：错过窗口必须上报（不静默）', async () => {
  const realWarn = console.warn
  const warned = []
  console.warn = (...args) => warned.push(args)
  try {
    const harness = createSchedulerHarness()
    harness.memory.state = {
      lastSuccessAt: NOW - 3 * DAY, // 三天没成功过 —— 进程被杀后定时器不会补跑
      coveredWriteSeq: 1,
      lastAttemptAt: NOW - 3 * DAY,
      lastFailure: null,
    }
    await harness.wired.scheduler.start()
    const missed = harness.events.filter((entry) => entry.event === 'backup-scheduler-missed-window')
    assert.equal(missed.length, 1, '错过窗口必须在启动时被识别并上报')
    assert.ok(missed[0].fields.windows >= 1, '要报「错过几个窗口」，不是一句「已开启」')
    assert.ok(
      warned.some((args) => String(args[0]).includes('missed-window')),
      '同时要留一条可 grep 的日志',
    )
  } finally {
    console.warn = realWarn
  }
})

// ═════════════════════════ ③ S07-L2：日志与主记录同事务

test('③ S07-L2：saveSession 走 appendWithMainWrite —— 日志写不进去时主记录一起回滚', async () => {
  const { driver } = await createHost()
  // 与生产同一份口径：会话仓储与日志事务都走 **revision 包装驱动**（同连接、可重入事务）。
  const revision = createRevisionStore({ driver })
  await revision.ensure()
  const db = revision.driver
  const baseStore = createMobileSessionStore(db, { now: () => NOW })
  const realLogStore = assembly.createSqlOperationLogStore(db, () => NOW)
  let failWrite = false
  let opSeq = 0
  const logStore = {
    read: (key) => realLogStore.read(key),
    write: async (key, value) => {
      if (failWrite) {
        throw new Error('日志写失败（用例）')
      }
      await realLogStore.write(key, value)
    },
  }
  const log = createOperationLog(SCOPE, {
    store: logStore,
    checksum: sha256Text,
    transaction: async (run) => await db.transaction(async () => await run()),
  })
  const journaled = assembly.createJournaledSessionStore({
    store: baseStore,
    journalFor: () => log,
    readScopeId: () => SCOPE,
    readRevision: async () => 1,
    newOpId: () => (opSeq += 1) && `op-${opSeq}`,
    now: () => NOW,
  })

  // ① 日志写失败 ⇒ 主记录必须一起回滚（同事务，不是「先写主记录再补日志」）。
  failWrite = true
  await assert.rejects(
    () => journaled.saveSession({ id: 's-1', title: 't', createdAt: 1, updatedAt: 2, messages: [] }),
    /日志写失败/,
  )
  assert.equal(await countRows(db, 'SELECT id FROM sessions WHERE id = ?', ['s-1']), 0, '主记录必须回滚')
  assert.deepEqual(await log.replay(), [], '日志里不许留下任何已提交条目')

  // ② 日志写得进去 ⇒ 两者一起可见，且能从日志恢复到「最近确认持久化的位置」。
  failWrite = false
  await journaled.saveSession({ id: 's-1', title: 't', createdAt: 1, updatedAt: 2, messages: [] })
  assert.equal(await countRows(db, 'SELECT id FROM sessions WHERE id = ?', ['s-1']), 1)
  const replayed = await log.replay()
  assert.equal(replayed.length, 1, '一次核心写入 = 一条 L2 条目')
  assert.equal(replayed[0].objectId, 'session:s-1')
  assert.equal(replayed[0].seq, 1)
  const resume = await log.durableResumePoint()
  assert.equal(resume.seq, 1, 'durableResumePoint 就是备份的 lastDurableSequence 来源')

  // ③ deleteSession 同一条路（不是只有 save 走日志）。
  await journaled.deleteSession('s-1')
  assert.equal(await countRows(db, 'SELECT id FROM sessions WHERE id = ?', ['s-1']), 0)
  assert.equal((await log.replay()).length, 2)
})

// ═════════════════════════ ④ L1：一致性读

test('④ L1：快照采集走 readConsistent（同一个读事务），不再在事务外读 revision', async () => {
  const { driver } = await createHost()
  const revision = createRevisionStore({ driver })
  await revision.ensure()
  let consistentCalls = 0
  let plainReadCalls = 0
  const spyRevision = {
    ...revision,
    readConsistent: async (work) => {
      consistentCalls += 1
      return await revision.readConsistent(work)
    },
    read: async () => {
      plainReadCalls += 1
      return await revision.read()
    },
  }

  let guardRanInsideTransaction = false
  const snapshot = assembly.createConsistentSnapshotPort({
    revision: spyRevision,
    guard: async (run) => {
      // 采集动作必须发生在**读事务里**（驱动自己知道「当前在事务中」）。
      assert.equal(revision.inTransaction(), true, '采集必须跑在 readConsistent 的读事务里')
      guardRanInsideTransaction = true
      await run()
    },
    listPoints: async () => [{ id: 'pt-1' }],
    now: () => NOW,
  })

  const captured = await snapshot.capture('before-restore')
  assert.equal(consistentCalls, 1, '采集必须走 readConsistent')
  assert.equal(guardRanInsideTransaction, true)
  assert.equal(plainReadCalls, 0, '装配层不再在事务外单独读一次 revision 当判据')
  assert.equal(captured.snapshotId, 'pt-1')
})
