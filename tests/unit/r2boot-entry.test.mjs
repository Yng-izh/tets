// [layer: unit | 依赖: 无（内存 SQLite 驱动 + 内存宿主端口，不碰真网络 / 真 RN / 真 Expo） | 耗时: <3s]
//
// R2 boot entry（第二轮审查 P0-01 / P0-02 / P0-03）：`app/_layout.tsx` 的启动入口必须把
// **已经实现的三件安全能力**真的传进装配，并且顺序是「先探测旧库 → 只有允许才初始化」。
//
// 钉住的六条（与审查原文逐条对应）：
//   1. 三个端口（durableFiles / readTombstones / legacyProbe）都进装配入参，且 legacyProbe
//      真的改变了启动结论（注入前 blocked、注入后 ready）；
//   2. 缺 durableFiles 时装配**不**宣称启用内容寻址：不把普通 `FilePort` 硬凑成 `DurableFilePort`，
//      入参里根本没有这个键 ⇒ 原件仍进兼容窗口内的 `file_objects.bytes`（写入路径可观测）；
//   3. 缺 readTombstones 时保护操作（恢复）拒绝，并给出真实原因（点名 readTombstones），不折成空集；
//   4. 探测发生在 schema 初始化**之前**（调用序列断言）；
//   5. `capability-blocked`（没有探测桥）时一次都不打开数据库、更不建空库；
//   6. 只有 `not-found` / `ok` 允许碰新库，其余结论（unreadable / version-unknown / probe-failed）一律拒绝。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()
// 墓碑后端（`chat-demo-deletion`）是 IDB：用例用 fake-indexeddb 顶这个宿主能力，
// 而不是把墓碑端口换成「永远空集」的替身。
await import('fake-indexeddb/auto')

const bootPorts = await loadTsModule('apps/mobile/src/shell/adapters/bootPorts.ts')
const adapters = await loadTsModule('apps/mobile/src/shell/adapters/index.ts')
const { composeRoot } = await loadTsModule('apps/mobile/src/shell/composeRoot.ts')
const { runStartupSequence, mayRenderMainUi } = await loadTsModule('apps/mobile/src/bootstrap/index.ts')
const { createMemorySqliteDriver } = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')

const sha256Hex = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

// ───────────────────────────── 内存宿主端口（与 w15-02 同一份口径） ─────────────────────────────

const createMemoryFilePort = () => {
  const files = new Map()
  return {
    /** 记录被碰过的逻辑路径：用来观测「原件到底走了内容寻址仓还是老 bytes 列」。 */
    paths: () => [...files.keys()].sort(),
    readBytes: async (rawPath) => {
      const p = normalizeLogicalPath(rawPath)
      const bytes = files.get(p)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `file not found: ${p}`)
      }
      return bytes.slice()
    },
    writeBytes: async (rawPath, bytes) => {
      const p = normalizeLogicalPath(rawPath)
      files.set(p, bytes.slice())
    },
    exists: async (rawPath) => files.has(normalizeLogicalPath(rawPath)),
    remove: async (rawPath) => {
      files.delete(normalizeLogicalPath(rawPath))
    },
    list: async (prefix = '') => {
      const norm = prefix === '' ? '' : normalizeLogicalPath(prefix)
      return [...files.keys()]
        .filter((k) => norm === '' || k === norm || k.startsWith(`${norm}/`))
        .sort()
    },
  }
}

/** 真的具备原子发布能力的端口（形状照 `@jingluo/contracts/files` 的 `DurableFilePort`）。 */
const createDurableFilePort = () => {
  const files = new Map()
  const writes = []
  const put = (rawPath, bytes) => {
    const p = normalizeLogicalPath(rawPath)
    files.set(p, bytes.slice())
    return p
  }
  return {
    writes,
    readBytes: async (rawPath) => {
      const p = normalizeLogicalPath(rawPath)
      const bytes = files.get(p)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `file not found: ${p}`)
      }
      return bytes.slice()
    },
    writeBytes: async (rawPath, bytes) => {
      put(rawPath, bytes)
    },
    exists: async (rawPath) => files.has(normalizeLogicalPath(rawPath)),
    remove: async (rawPath) => {
      files.delete(normalizeLogicalPath(rawPath))
    },
    list: async (prefix = '') => {
      const norm = prefix === '' ? '' : normalizeLogicalPath(prefix)
      return [...files.keys()]
        .filter((k) => norm === '' || k === norm || k.startsWith(`${norm}/`))
        .sort()
    },
    writeAtomic: async (targetPath, bytes) => {
      const p = put(targetPath, bytes)
      writes.push(p)
      return { path: p, byteLength: bytes.length, sha256: sha256Hex(bytes) }
    },
    renameAtomic: async (fromPath, toPath) => {
      const from = normalizeLogicalPath(fromPath)
      const to = normalizeLogicalPath(toPath)
      const bytes = files.get(from)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `file not found: ${from}`)
      }
      files.delete(from)
      files.set(to, bytes)
    },
    copyStream: async (fromPath, toPath) => {
      const from = normalizeLogicalPath(fromPath)
      const bytes = files.get(from)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `file not found: ${from}`)
      }
      const p = put(toPath, bytes)
      return { byteLength: bytes.length, sha256: sha256Hex(bytes), path: p }
    },
    stat: async (rawPath) => {
      const p = normalizeLogicalPath(rawPath)
      const bytes = files.get(p)
      return bytes === undefined ? null : { byteLength: bytes.length, mtimeMs: 1_700_000_000_000 }
    },
    availableDiskBytes: async () => null,
  }
}

const createMemoryNetworkPort = () => ({
  fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
  fetchStream: async () => {
    throw new Error('r2boot-entry：本用例不发流式请求')
  },
})

const createMemorySecureStore = () => {
  const map = new Map()
  return {
    get: async (key) => (map.has(key) ? map.get(key) : null),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
    keys: async () => [...map.keys()],
  }
}

const createMemoryPlatformAdapters = () => {
  const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: {
      capability,
      snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: 1_700_000_000_000 }),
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
      read: async () => ({ deviceId: 'dev-0001', createdAt: 1_700_000_000_000 }),
      rotate: async () => ({ deviceId: 'dev-0002', createdAt: 1_700_000_001_000 }),
    },
    appUpdate: {
      capability,
      installed: async () => ({ version: '1.0.0', versionCode: 1 }),
      check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }),
      apply: async () => ({ installed: true, versionCode: 2 }),
    },
  }
}

/** 造一份「已建表的宿主环境」—— 与真机启动时装配拿到的入参同形。 */
const createHost = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => Date.now() })
  const files = createMemoryFilePort()
  return {
    driver,
    files,
    base: {
      platform: 'ios',
      driver,
      network: createMemoryNetworkPort(),
      secureStore: createMemorySecureStore(),
      files,
      adapters: createMemoryPlatformAdapters(),
      baseUrl: 'https://consume.example.com',
    },
  }
}

/** 宿主探测桥替身（桥是「运行环境能力」，不是被测对象本身）。 */
const probeChannel = (result) => ({ request: async () => result })

// ───────────────────────────── ① 三个端口都进装配 ─────────────────────────────

test('R2-boot ①：durableFiles / readTombstones / legacyProbe 三件都进装配，且 legacyProbe 真的改变启动结论', async () => {
  const { base } = await createHost()
  const durable = createDurableFilePort()
  const tombstoneRows = [{ kind: 'object', objectId: 'sess-deleted-1' }]
  const ports = bootPorts.createBootPorts({
    files: durable,
    legacyProbeChannel: probeChannel({ status: 'not-found' }),
    readTombstones: async () => tombstoneRows,
  })

  // 三件一条都不许省（BOOT_PORT_KINDS 就是装配契约要的三件）
  assert.deepEqual(
    ports.decisions.map((decision) => decision.port).sort(),
    ['durableFiles', 'legacyProbe', 'readTombstones'],
  )
  assert.equal(ports.decisions.every((decision) => decision.reason.length > 0), true, '每条决策都必须给原因')

  const inputs = ports.hostInputs
  assert.equal(typeof inputs.legacyProbe.probe, 'function', 'legacyProbe 必须注入')
  assert.equal(inputs.durableFiles, durable, 'durableFiles 必须是同一个宿主端口实例（不包一层）')
  assert.equal(typeof inputs.readTombstones, 'function', 'readTombstones 必须注入')
  // 墓碑形状投影：只取 kind / objectId 两列，不过滤
  assert.deepEqual(await inputs.readTombstones(), [{ kind: 'object', objectId: 'sess-deleted-1' }])

  // 装配真的吃下这三件（入参不合法会当场抛 PortAssemblyError）
  const env = await adapters.assembleFullMobileEnvironment({ ...base, ...inputs })
  assert.notEqual(composeRoot(env), null)

  // legacyProbe 注入后：not-found ⇒ 确认全新 ⇒ ready
  const withProbe = await runStartupSequence({
    load: () => adapters.assembleFullMobileEnvironment({ ...base, ...inputs }),
    readPersistence: async () => ({ kind: 'ok' }),
  })
  assert.equal(withProbe.state.kind, 'ready')
  assert.equal(mayRenderMainUi(withProbe.state), true)

  // 注入前（同一份宿主、只少探测口）：unknown ⇒ 安全模式，绝不 ready
  const withoutProbe = await runStartupSequence({
    load: () =>
      adapters.assembleFullMobileEnvironment({
        ...base,
        readTombstones: inputs.readTombstones,
      }),
    readPersistence: async () => ({ kind: 'ok' }),
  })
  assert.notEqual(withoutProbe.state.kind, 'ready', '没有探测口时不许 ready（会建空库顶掉旧数据）')
  assert.equal(mayRenderMainUi(withoutProbe.state), false)
})

// ──────────────────────── ② 缺 durableFiles 不宣称启用内容寻址 ────────────────────────

test('R2-boot ②：缺 durableFiles 时装配不宣称启用内容寻址（不伪造 DurableFilePort，原件走老 bytes 列）', async () => {
  const { base, files } = await createHost()

  // 判据：`createNativeFilePort()` 那一族只有整份读写，原子发布方法一个都没有 ⇒ 明确 blocked
  const blocked = bootPorts.resolveBootDurableFiles(files)
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.port, null, '拿不到就不许交出端口')
  assert.equal(blocked.missing.includes('writeAtomic'), true, '缺什么必须逐条点名')
  assert.equal(blocked.missing.includes('stat'), true)
  assert.match(blocked.reason, /writeAtomic/)

  const withoutDurable = bootPorts.createBootPorts({
    files,
    legacyProbeChannel: probeChannel({ status: 'not-found' }),
  })
  assert.equal(
    Object.prototype.hasOwnProperty.call(withoutDurable.hostInputs, 'durableFiles'),
    false,
    'blocked 时入参里根本没有 durableFiles ⇒ 装配层的 createMobileObjectBinding 返回 undefined',
  )

  // 行为面：没有 durableFiles 时，写一份原件不会在文件系统里留下 objects/ 或 staging/ 路径
  const bytes = new TextEncoder().encode('原件正文：R2-boot')
  const sha = sha256Hex(bytes)
  const envNoDurable = await adapters.assembleFullMobileEnvironment({
    ...base,
    ...withoutDurable.hostInputs,
  })
  const containerNoDurable = composeRoot(envNoDurable)
  const attachmentPort = containerNoDurable.ports.features.attachments.port
  await attachmentPort.writeMeta({
    id: `att:${sha}`,
    name: 'r2boot.txt',
    mimeType: 'text/plain',
    size: bytes.length,
    sha256: sha,
  })
  await attachmentPort.writeOriginal(`att:${sha}`, bytes)
  assert.deepEqual(
    files.paths().filter((p) => p.startsWith('objects/') || p.startsWith('staging/')),
    [],
    '缺 durableFiles 时不许出现内容寻址仓路径（否则就是「假装启用了」）',
  )

  // 反向对照：真 DurableFilePort 交出去之后，内容寻址仓才真的生效（writeAtomic 落到 staging/ → objects/）
  const durable = createDurableFilePort()
  const host2 = await createHost()
  const withDurable = bootPorts.createBootPorts({
    files: durable,
    legacyProbeChannel: probeChannel({ status: 'not-found' }),
  })
  assert.equal(withDurable.hostInputs.durableFiles, durable)
  const envDurable = await adapters.assembleFullMobileEnvironment({
    ...host2.base,
    files: durable,
    ...withDurable.hostInputs,
  })
  const containerDurable = composeRoot(envDurable)
  const durableAttachmentPort = containerDurable.ports.features.attachments.port
  const durableId = `att:${sha}:durable`
  await durableAttachmentPort.writeMeta({
    id: durableId,
    name: 'r2boot.txt',
    mimeType: 'text/plain',
    size: bytes.length,
    sha256: sha,
  })
  await durableAttachmentPort.writeOriginal(durableId, bytes)
  assert.equal(durable.writes.length > 0, true, '注入 durableFiles 后必须真的走 writeAtomic')
  assert.equal(
    durable.writes.every((path) => path.startsWith('staging/') || path.startsWith('objects/')),
    true,
    `原子发布只许落在 staging/ 或 objects/，实际：${durable.writes.join(', ')}`,
  )
})

// ──────────────────── ③ 缺 readTombstones 时保护操作拒绝且给真实原因 ────────────────────

test('R2-boot ③：缺 readTombstones 时恢复被拒绝，原因点名 readTombstones（不折成空集）', async () => {
  const { base } = await createHost()
  const ports = bootPorts.createBootPorts({
    files: createMemoryFilePort(),
    legacyProbeChannel: probeChannel({ status: 'not-found' }),
    // 故意不给 readTombstones
  })
  const decision = ports.decisions.find((entry) => entry.port === 'readTombstones')
  assert.equal(decision.status, 'blocked')
  assert.equal(decision.injected, false)
  assert.equal(Object.prototype.hasOwnProperty.call(ports.hostInputs, 'readTombstones'), false)

  const env = await adapters.assembleFullMobileEnvironment({ ...base, ...ports.hostInputs })
  const container = composeRoot(env)
  // `restore` 这个端口本身是 `RestorePort`（`{ restore(id) }`），不是函数。
  const restorePort = container.ports.features.dataProtection.restore
  const result = await restorePort.restore('snap-does-not-exist')
  const text = JSON.stringify(result)
  assert.equal(result.ok, false, '缺墓碑读口时恢复必须失败关闭')
  assert.match(text, /readTombstones/, `原因必须点名 readTombstones，实际：${text}`)
  assert.match(text, /墓碑/, `原因必须是「读不出来」，不是「没删过」，实际：${text}`)
})

// ───────────────────────── ④ 探测在 schema 初始化之前 ─────────────────────────

test('R2-boot ④：探测发生在打开数据库 / schema 初始化之前（调用序列断言）', async () => {
  const order = []
  const ports = bootPorts.createBootPorts({
    files: createMemoryFilePort(),
    legacyProbeChannel: {
      request: async (request) => {
        order.push(`probe:${request.op}`)
        return { status: 'ok', version: 15, recordCount: 3 }
      },
    },
  })

  const outcome = await bootPorts.openDatabaseAfterLegacyProbe(ports.legacyProbe, {
    open: async () => {
      order.push('open-sqlite')
      return { name: 'driver' }
    },
    initSchema: async () => {
      order.push('init-schema')
    },
  })

  assert.equal(outcome.kind, 'opened')
  assert.deepEqual(order, ['probe:probe-legacy-idb', 'open-sqlite', 'init-schema'], '探测必须排在 open / init 之前')
  assert.deepEqual([...outcome.trace], ['probe-legacy-store', 'open-sqlite', 'init-schema'])
  assert.equal(outcome.preflight.mustMigrate, true, 'ok 的旧库必须迁移')
  assert.equal(outcome.preflight.mayOpenDatabase, true)
})

// ─────────────────── ⑤ capability-blocked：不建空库、不碰 SQLite ───────────────────

test('R2-boot ⑤：没有探测桥（capability-blocked）时一次都不打开数据库，也就不会建空库', async () => {
  const order = []
  const ports = bootPorts.createBootPorts({
    // 关键：不传 legacyProbeChannel —— Expo 侧现在就是这个状态
    files: createMemoryFilePort(),
  })
  assert.equal(ports.decisions.find((entry) => entry.port === 'legacyProbe').status, 'blocked')

  // 端口自己必须先说实话：capability-blocked，不是 not-found、不是空库
  const probeResult = await ports.legacyProbe.probe()
  assert.equal(probeResult.status, 'capability-blocked')

  const outcome = await bootPorts.openDatabaseAfterLegacyProbe(ports.legacyProbe, {
    open: async () => {
      order.push('open-sqlite')
      return { name: 'driver' }
    },
    initSchema: async () => {
      order.push('init-schema')
    },
  })

  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.code, 'legacy-store-capability-blocked')
  assert.deepEqual(order, [], 'capability-blocked 时 open / initSchema 一次都不许调（否则会建出空库）')
  assert.deepEqual([...outcome.trace], ['probe-legacy-store'], 'trace 里只允许有探测这一步')
  assert.equal(outcome.preflight.mayOpenDatabase, false)
  assert.match(outcome.reason, /capability-blocked/)
  assert.match(outcome.reason, /先探测后初始化/)

  // 抛给启动序列的那份错误必须带得出「哪一步」：blocked.code 不能退化成 unknown
  const error = new bootPorts.BootDatabaseRefusedError(outcome)
  assert.equal(error.code, 'legacy-store-capability-blocked')
  assert.equal(error.name, 'BootDatabaseRefusedError')
  assert.match(error.message, /空库会覆盖判定依据/)
})

// ───────────────── ⑥ 只有 not-found / ok 才允许碰新库 ─────────────────

test('R2-boot ⑥：只有 not-found / ok 允许碰新库；其余结论（含 probe-failed）一律拒绝', async () => {
  const cases = [
    { result: { status: 'not-found' }, expected: 'opened', mustMigrate: false },
    { result: { status: 'ok', version: 15, recordCount: 0 }, expected: 'opened', mustMigrate: true },
    { result: { status: 'unreadable', reason: 'open-failed' }, expected: 'refused', code: 'legacy-store-unreadable' },
    { result: { status: 'version-unknown' }, expected: 'refused', code: 'legacy-store-version-unknown' },
    { result: { status: 'probe-failed', reason: 'timeout' }, expected: 'refused', code: 'legacy-store-probe-failed' },
  ]
  for (const entry of cases) {
    const ports = bootPorts.createBootPorts({
      files: createMemoryFilePort(),
      legacyProbeChannel: probeChannel(entry.result),
    })
    let opened = 0
    const outcome = await bootPorts.openDatabaseAfterLegacyProbe(ports.legacyProbe, {
      open: async () => {
        opened += 1
        return { name: 'driver' }
      },
      initSchema: async () => {},
    })
    assert.equal(outcome.kind, entry.expected, `${entry.result.status} 的准入结论错了`)
    if (entry.expected === 'opened') {
      assert.equal(opened, 1)
      assert.equal(outcome.preflight.mustMigrate, entry.mustMigrate)
    } else {
      assert.equal(opened, 0, `${entry.result.status} 不许打开数据库`)
      assert.equal(outcome.code, entry.code)
    }
  }
})
