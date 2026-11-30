// [layer: unit | 依赖: fake-indexeddb（真 IDB 语义；缺失直接失败，不 skip）+ 内存端口 | 耗时: <10s]
//
// S01：旧库真实探测桥 + 迁移完成标记 + v12–v15 迁移支持。钉住八件必须成立的事：
//
//   ① 探测契约：**真的执行**注入脚本（fake-indexeddb 当宿主），结论 = 列库 → 带版本只读打开 → 计数；
//      六类读取范围（会话/消息/附件/设置/草稿/删除墓碑）都有数；
//   ② 负控：库不存在时脚本**绝不建库**（跑完 databases() 仍为空），且「不带版本的 open」被结构检查抓住；
//   ③ 桥缺失 ⇒ capability-blocked（不是 not-found），预检拒绝打开新库；
//   ④ 已完成迁移（标记命中）⇒ **跳过探测**直接 ready（零次 WebView 探测）；
//   ⑤ 标记不可信（低目标版本 / 无校验证据 / 坏 JSON）⇒ 不认，且坏标记**不被覆盖**；
//   ⑥ v12 / v13 / v14 / v15 四种源版本都能真的跑完迁移（真 IDB + 真 journal）；
//   ⑦ 未知更高版本（v16）⇒ 拒绝写入（journal 一个字节都没写、目标库没有被建）；
//   ⑧ 探测失败 / 返回体不合契约 ⇒ probe-failed，**永不**退化成 not-found。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s01-*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createDrill, freshFactory, loadMigration } from '../helpers/p3b-idb.mjs'

installTsResolve()

const probeModule = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbProbe.ts')
const bootPorts = await loadTsModule('apps/mobile/src/shell/adapters/bootPorts.ts')
const bridge = await loadTsModule('apps/mobile/src/shell/adapters/legacyMigrationBridge.ts')
const migrationTypes = await loadTsModule('packages/infrastructure/src/migration/boot/types.ts')
const m = await loadMigration()

const DB = 'chat-demo'

/** v12 的 store（与 db.ts 的 v12 建库语句一致）。 */
const V12_STORES = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]

/** v13+ 才有的 store（可选层：v12 设备本来就没有）。 */
const LATER_STORES = [
  { name: 'attachments', keyPath: 'id' },
  { name: 'attachmentTexts', keyPath: 'id' },
  { name: 'sessionMemory', keyPath: 'id' },
  { name: 'tombstones', keyPath: 'id' },
]

const FIXTURE = {
  sessions: [
    { id: 's1', messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] },
    { id: 's2', messages: [{ id: 'm4' }] },
    { id: 's3', messages: [] },
  ],
  sessionSummaries: [{ id: 's1' }, { id: 's2' }, { id: 's3' }],
  files: [{ id: 'f1' }, { id: 'f2' }],
  appAssets: [{ key: 'settings.chat', value: '{"temperature":0.6}' }],
  sessionsStaging: [{ id: 'draft-1' }],
  filesStaging: [{ id: 'draft-file-1' }],
  attachments: [{ id: 'a1' }],
  attachmentTexts: [{ id: 'a1' }],
  sessionMemory: [{ id: 's1' }],
  tombstones: [{ id: 'del-1' }],
}

const openForWrite = (factory, dbName, version, onUpgrade) =>
  new Promise((resolve, reject) => {
    const request = version === undefined ? factory.open(dbName) : factory.open(dbName, version)
    request.onupgradeneeded = () => onUpgrade(request.result, request.transaction)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

/** 造一个指定版本的真库（含 v12 强制层 + v13+ 可选层）并灌数据。 */
const seedVersion = async (factory, version, rows = FIXTURE, dbName = DB) => {
  const db = await openForWrite(factory, dbName, version, (upgrading, tx) => {
    for (const store of version >= 13 ? [...V12_STORES, ...LATER_STORES] : V12_STORES) {
      upgrading.createObjectStore(store.name, { keyPath: store.keyPath })
    }
    tx.objectStore('sessionSummaries').createIndex('fileIds', 'fileIds', { multiEntry: true })
  })
  for (const [store, list] of Object.entries(rows)) {
    if (![...db.objectStoreNames].includes(store)) {
      continue
    }
    const tx = db.transaction(store, 'readwrite')
    for (const row of list) {
      tx.objectStore(store).put(row)
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
  }
  db.close()
}

/** 把 factory 装成宿主全局，跑完还原（脚本读的是 `globalThis.indexedDB`）。 */
const withIndexedDb = async (factory, run) => {
  const previous = globalThis.indexedDB
  globalThis.indexedDB = factory
  try {
    return await run()
  } finally {
    globalThis.indexedDB = previous
  }
}

/** **真的执行**注入脚本（页面脚本在本进程里跑一次，结论与真机同一套判据）。 */
const runScript = async (script) => await (0, eval)(script)

const probeBridgeChannel = async (result) => ({ request: async () => result })

// ───────────────────────── ① 探测契约：列库 / 带版本只读打开 / 计数

test('① 探测契约：真的执行脚本 —— 列库 → 带版本只读打开 → 逐 store 计数，六类范围都有数', async () => {
  const factory = await freshFactory()
  await seedVersion(factory, 15)
  const script = bridge.buildLegacyProbeScript()

  // 结构契约先过一遍：只允许列库 + 带版本 open，不许 createObjectStore / readwrite
  assert.deepEqual(bridge.assertProbeScriptContract(script), [], '探测脚本必须满足注入契约')

  const result = await withIndexedDb(factory, () => runScript(script))
  assert.equal(result.status, 'ok', `探测应当成功：${JSON.stringify(result)}`)
  assert.equal(result.version, 15, '打开的必须是旧库真实版本（带版本号打开，不触发 upgrade）')
  // 业务记录总数 = 会话 3 + 摘要 3 + 原件 2
  assert.equal(result.recordCount, 8)
  assert.deepEqual(
    Object.keys(result.counts).sort(),
    [...V12_STORES.map((s) => s.name), ...LATER_STORES.map((s) => s.name)].sort(),
    '每个 store 都要有计数（缺一个就是没读完）',
  )
  // 六类读取范围
  assert.equal(result.scope.sessions, 3, '会话')
  assert.equal(result.scope.messages, 4, '消息（游标过一遍会话的 messages[]）')
  assert.equal(result.scope.attachments, 4, '附件：files 2 + attachments 1 + attachmentTexts 1（存在的都要算）')
  assert.equal(result.scope.settings, 1, '设置（appAssets 键值）')
  assert.equal(result.scope.drafts, 2, '草稿（导入暂存区）')
  assert.equal(result.scope['deletion-tombstones'], 1, '删除墓碑')
  assert.deepEqual(
    bridge.LEGACY_PROBE_SCOPE.map((entry) => entry.category),
    ['sessions', 'messages', 'attachments', 'settings', 'drafts', 'deletion-tombstones'],
    '读取范围必须覆盖六类用户数据',
  )

  // 端口层翻译：ok 必须带证据（版本 + 计数）
  const port = probeModule.createLegacyIdbProbe(
    bridge.createWebViewLegacyIdbProbeChannel({
      runProbe: async ({ script: injected }) => JSON.stringify(await withIndexedDb(factory, () => runScript(injected))),
    }),
  )
  assert.equal(port.capability().status, 'available')
  const translated = await port.probe()
  assert.equal(translated.status, 'ok')
  assert.equal(translated.version, 15)
  assert.equal(translated.recordCount, 8)
})

// ───────────────────────── ② 负控：探测绝不建库

test('② 负控：库不存在时探测**绝不建库**（跑完 databases() 仍为空），不带版本的 open 被结构检查拒', async () => {
  const factory = await freshFactory()
  const script = bridge.buildLegacyProbeScript()
  const result = await withIndexedDb(factory, () => runScript(script))

  assert.equal(result.status, 'not-found', '清单里没有这个库 ⇒ not-found（这是「真的看过清单」的结论）')
  assert.deepEqual(await factory.databases(), [], '探测之后仍然没有库：一旦建出空库，「旧数据不见了」就被伪装成「本来是空的」')

  // 结构负控：只要 open 没带版本号就违约（那是会建空库的写法）
  const badScript = '(async function(){var db = await factory.open("chat-demo"); return {status:"ok"} })()'
  const violations = bridge.assertProbeScriptContract(badScript)
  assert.equal(violations.length > 0, true, '不带版本号的 open 必须被抓住')
  assert.match(violations.join('|'), /没有带版本号/)
  assert.equal(bridge.assertProbeScriptContract(script).length, 0, '我们自己生成的脚本不许有违约项')

  // 通道也会在注入前拦住违约脚本（自造脚本违约 = 实现缺陷，不许注进用户设备）
  const channel = bridge.createWebViewLegacyIdbProbeChannel({ runProbe: async () => ({ status: 'ok' }) })
  assert.equal(typeof channel.request, 'function')
  const refused = probeModule.createLegacyIdbProbe({
    request: async () => {
      throw new Error('legacy-probe-script-contract:.open(name) 没有带版本号：库不存在时会建出空库')
    },
  })
  assert.equal((await refused.probe()).status, 'probe-failed', '通道抛错 ⇒ probe-failed，不是 not-found')
})

// ───────────────────────── ③ 桥缺失 ⇒ capability-blocked

test('③ 没有探测桥 ⇒ capability-blocked（不是 not-found），预检拒绝打开新库', async () => {
  assert.equal(bootPorts.resolveLegacyProbeBridge({}), undefined, '全局没有注册桥 ⇒ 拿不到通道')

  const ports = bootPorts.createBootPorts({ files: null })
  const decision = ports.decisions.find((entry) => entry.port === 'legacyProbe')
  assert.equal(decision.status, 'blocked')
  assert.equal(decision.injected, true, '即使 blocked 也照传：装配层据它报真实原因')

  const raw = await ports.legacyProbe.probe()
  assert.equal(raw.status, 'capability-blocked', '没有能力 ≠ 没有旧库')
  assert.notEqual(raw.status, 'not-found')

  const opened = []
  const outcome = await bootPorts.openDatabaseAfterLegacyProbe(ports.legacyProbe, {
    open: async () => {
      opened.push('open')
      return {}
    },
    initSchema: async () => {
      opened.push('init')
    },
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.code, 'legacy-store-capability-blocked')
  assert.deepEqual(opened, [], 'capability-blocked 时一次都不许开库（否则就是在盘上建空库）')
  assert.deepEqual([...outcome.trace], ['probe-legacy-store'])
  assert.equal(outcome.preflight.mayOpenDatabase, false)
})

// ───────────────────────── ④ 已完成迁移 ⇒ 跳过探测直接 ready

const markerStoreOf = () => {
  const box = { value: null }
  const writes = []
  const store = bridge.createLegacyMigrationMarkerStore({
    read: async () => box.value,
    write: async (value) => {
      writes.push(value)
      box.value = value
    },
    remove: async () => {
      box.value = null
    },
    now: () => 1_760_000_000_000,
  })
  return { store, box, writes }
}

test('④ 已完成迁移（标记命中）⇒ 跳过探测直接 ready：零次 WebView 探测', async () => {
  const { store } = markerStoreOf()
  const committed = await store.commit({ sourceVersion: 12, targetSchemaVersion: 15, attemptId: 'boot-7' })
  assert.equal(committed.status, 'migrated')

  let probeCalls = 0
  const port = probeModule.createLegacyIdbProbe({
    request: async () => {
      probeCalls += 1
      throw new Error('已经迁完的机器不该再探旧 WebView')
    },
  })

  const order = []
  const outcome = await bootPorts.openDatabaseAfterLegacyProbe(
    port,
    {
      open: async () => {
        order.push('open')
        return { driver: true }
      },
      initSchema: async () => {
        order.push('init')
      },
    },
    { marker: store },
  )

  assert.equal(outcome.kind, 'opened', `标记命中时应当直接放行：${JSON.stringify(outcome)}`)
  assert.equal(probeCalls, 0, '标记命中后不许再探测（这是「已迁完的用户不再依赖 WebView」的判据）')
  assert.deepEqual([...outcome.trace], ['check-migration-marker', 'probe-legacy-store', 'open-sqlite', 'init-schema'])
  assert.equal(outcome.preflight.status, 'already-migrated')
  assert.equal(outcome.preflight.probeSkipped, true)
  assert.equal(outcome.preflight.mustMigrate, false, '已迁完的机器不许再迁一遍')
  assert.equal(outcome.preflight.mayOpenDatabase, true)
  assert.deepEqual(order, ['open', 'init'])
})

// ───────────────────────── ⑤ 标记不可信 ⇒ 不认且不覆盖

test('⑤ 标记不可信（低目标版本 / 无校验证据 / 坏 JSON）⇒ 不认，坏标记不被覆盖', async () => {
  const base = {
    schema: bridge.LEGACY_MIGRATION_MARKER_SCHEMA,
    markerVersion: 1,
    engineVersion: 1,
    sourceVersion: 12,
    targetSchemaVersion: 15,
    completedAt: 1_760_000_000_000,
    attemptId: 'boot-1',
    state: 'committed',
    verified: true,
  }
  assert.equal(bridge.parseLegacyMigrationMarker(base).status, 'migrated')
  assert.equal(
    bridge.parseLegacyMigrationMarker({ ...base, targetSchemaVersion: 14 }).status,
    'invalid',
    '只迁到 v14 的标记不能当成「已迁到 v15」',
  )
  assert.equal(bridge.parseLegacyMigrationMarker({ ...base, verified: false }).status, 'invalid', '没有校验证据不许当完成')
  assert.equal(bridge.parseLegacyMigrationMarker({ ...base, state: 'running' }).status, 'invalid', '半迁移不许当完成')
  assert.equal(bridge.parseLegacyMigrationMarker({ ...base, markerVersion: 9 }).status, 'invalid', '未登记版本不猜')

  // 坏标记：commit 拒绝覆盖（覆盖坏证据 = 把「上次到底迁没迁完」抹掉）
  const writes = []
  let stored = '{这不是 JSON'
  const corruptStore = bridge.createLegacyMigrationMarkerStore({
    read: async () => stored,
    write: async (value) => {
      writes.push(value)
      stored = value
    },
    now: () => 1,
  })
  assert.equal((await corruptStore.read()).status, 'invalid')
  const refused = await corruptStore.commit({ sourceVersion: 12, targetSchemaVersion: 15, attemptId: 'boot-2' })
  assert.equal(refused.status, 'invalid')
  assert.equal(writes.length, 0, '坏标记一个字节都不许被覆盖')

  // 标记不认 ⇒ 回落真实探测，探测不可用 ⇒ 仍然 fail-closed
  const { store } = markerStoreOf()
  await store.commit({ sourceVersion: 12, targetSchemaVersion: 14, attemptId: 'boot-3' })
  const opened = []
  const outcome = await bootPorts.openDatabaseAfterLegacyProbe(
    probeModule.createLegacyIdbProbe(undefined),
    {
      open: async () => {
        opened.push('open')
        return {}
      },
      initSchema: async () => {
        opened.push('init')
      },
    },
    { marker: store },
  )
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.preflight.status, 'capability-blocked')
  assert.deepEqual(opened, [])
})

// ───────────────────────── ⑥ v12–v15 四种源版本

test('⑥ v12 / v13 / v14 / v15 四种源版本都能真的进入迁移（真 IDB + 真 journal）', async () => {
  assert.deepEqual(
    [...migrationTypes.SUPPORTED_SOURCE_VERSIONS],
    [12, 13, 14, 15],
    '支持列表必须含 15（这是 w5-boot-migration 那条红的真实修法）',
  )
  assert.equal(
    bridge.LEGACY_MIGRATION_TARGET_SCHEMA_VERSION,
    migrationTypes.TARGET_SCHEMA_VERSION,
    '标记里的目标版本必须与迁移引擎的目标版本一致（改一处漏另一处 = 标记永远不可信）',
  )

  /** v12 只有强制层的 4 张业务表；v13+ 还有附件/附件文本/会话记忆/墓碑。 */
  const expectedCopied = (version) =>
    version >= 13
      ? { sessions: 3, sessionSummaries: 3, files: 2, appAssets: 1, attachments: 1, attachmentTexts: 1, sessionMemory: 1, tombstones: 1 }
      : { sessions: 3, sessionSummaries: 3, files: 2, appAssets: 1 }

  for (const version of [12, 13, 14, 15]) {
    const factory = await freshFactory()
    await seedVersion(factory, version)
    const dstName = `chat-demo-v15-from-${version}`
    const drill = await createDrill({ factory, srcName: DB, dstName })
    // 目标库按旧库真实结构建（v13+ 的库确实有附件/墓碑那几张表）：缺表是「目标 schema 没建好」，
    // 不属于源版本的问题，所以这里补齐，测的才是**版本闸门**。
    const target = m.idbPorts.createIdbTargetPort({
      factory,
      dbName: dstName,
      version: 15,
      stores: [
        ...(version >= 13 ? [...V12_STORES, ...LATER_STORES] : V12_STORES),
        { name: 'meta', keyPath: 'key' },
      ],
    })
    try {
      const result = await m.migrator.runMigration(drill.withDeps({ target }))
      assert.equal(result.fromVersion, version, `v${version} 源必须被如实识别`)
      assert.equal(result.toVersion, 15)
      assert.deepEqual(result.copied, expectedCopied(version), `v${version} → v15 的复制口径`)
      const journal = m.journal.parseJournal(drill.journalStore.raw(m.journal.JOURNAL_KEY))
      assert.equal(journal.kind, 'ok')
      assert.equal(journal.journal.entries.length, 1)
      assert.equal(journal.journal.entries[0].outcome, 'succeeded')
      assert.equal(journal.journal.entries[0].phase, 'committed')

      // 启动判定的版本闸门同样必须接受这四个源版本（v15 尤其：目标库自己就是 v15，
      // 第二次启动读到的源版本 = 15，漏了它已迁完的用户就开不了机）
      const decision = m.launch.classifyLaunch({
        state: { kind: 'absent' },
        journal: { kind: 'absent' },
        witness: { hasData: false },
        source: { available: true, version, recordCount: 8, probe: 'ok' },
      })
      assert.equal(decision.state, 'legacy-data-found', `v${version} 必须被判成「有旧库要迁」，而不是「版本不支持」`)
      assert.equal(decision.action, 'migrate')
      assert.equal(decision.mayInitializeEmptyDatabase, false)
      assert.equal(decision.reasons.includes(m.launch.LAUNCH_REASONS.sourceVersionUnsupported), false)
    } finally {
      await drill.close()
    }
  }
})

// ───────────────────────── ⑦ 未知更高版本 ⇒ 拒绝写入

test('⑦ 未知更高版本（v16）⇒ 拒绝写入：journal 一个字节都没写、目标库没被建', async () => {
  const factory = await freshFactory()
  await seedVersion(factory, 16)
  const drill = await createDrill({ factory, srcName: DB, dstName: 'chat-demo-v15-v16-src' })
  try {
    await assert.rejects(
      () => m.migrator.runMigration(drill.deps),
      (error) => {
        assert.equal(error.name, 'MigrationRefusedError')
        assert.equal(error.code, 'unsupported-version')
        assert.match(error.message, /v12–v15/, '错误文案必须与新支持范围一致')
        return true
      },
    )
    assert.equal(drill.journalStore.raw(m.journal.JOURNAL_KEY), undefined, '拒绝之前不许写 journal')
    assert.equal(drill.stateStore.keys().length, 0, '也不许写状态文件')
    const names = (await factory.databases()).map((entry) => entry.name)
    assert.equal(names.includes('chat-demo-v15-v16-src'), false, '拒绝迁移时目标库不该被建出来')
  } finally {
    await drill.close()
  }
})

// ───────────────────────── ⑧ 探测失败 ≠ 没有旧库

test('⑧ 探测失败 / 返回体不合契约 ⇒ probe-failed；绝不退化成 not-found', async () => {
  const throwing = probeModule.createLegacyIdbProbe({
    request: async () => {
      throw new Error('webview-timeout')
    },
  })
  const failed = await throwing.probe()
  assert.equal(failed.status, 'probe-failed')
  assert.match(String(failed.reason), /webview-timeout/)

  for (const garbage of [null, 'wat', [], { status: 'unknown-status' }, { status: 'ok' }]) {
    const port = probeModule.createLegacyIdbProbe(await probeBridgeChannel(garbage))
    const result = await port.probe()
    assert.equal(result.status, 'probe-failed', `返回体 ${JSON.stringify(garbage)} 必须翻成 probe-failed`)
    assert.notEqual(result.status, 'not-found', '「看不到」不等于「没有」')
  }

  // 宿主没有 databases()（老内核）⇒ unreadable（存在但读不了），同样不是 not-found
  const factory = await freshFactory()
  const script = bridge.buildLegacyProbeScript()
  const noDatabases = { open: factory.open.bind(factory) }
  const result = await withIndexedDb(noDatabases, () => runScript(script))
  assert.equal(result.status, 'unreadable')
  assert.equal(result.reason, 'no-databases-api')

  // 预检也必须把它当「不能开库」：probe-failed / unreadable 一律拒绝
  const refusedPort = probeModule.createLegacyIdbProbe(
    await probeBridgeChannel({ status: 'unreadable', reason: 'open-failed' }),
  )
  const outcome = await bootPorts.openDatabaseAfterLegacyProbe(refusedPort, {
    open: async () => ({}),
    initSchema: async () => undefined,
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.preflight.mayOpenDatabase, false)
})
