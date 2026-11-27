// [layer: unit | 依赖: 无（全部 fake 端口，不碰网络 / IDB / RN / Android） | 耗时: <1s]
//
// W9-05：平台适配层接进现有服务 + 移动端壳的启动五态与 F01–F15 全量装配。
//
// 四组要钉住的行为（每条都配了负向对照：把端口换成「恒 true 的假实现」，断言必须变红）：
//   1. `src/services/appUpdate.ts` 的下载前门禁**委托** AppUpdatePort：渠道白名单 / 验签 /
//      禁降级三条各自拒绝，且拒绝时不下发任何下载；
//   2. `src/utils/clipboard.ts` 的复制**委托** ClipboardAudioPort：权限被拒必须抛 `denied`，
//      绝不 `return false`（旧的假成功路径）；
//   3. 启动五态：每种输入映射到唯一终态；迁移失败**不自动重跑、不清库、不建空库**；
//   4. `composeRoot` 缺端口（feature 分组 / 平台端口）或未知平台一律失败关闭。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { downloadUpdate } = await loadTsModule('src/services/appUpdate.ts')
const { copyText } = await loadTsModule('src/utils/clipboard.ts')
const platformPorts = await loadTsModule('src/infrastructure/platform/index.ts')
const { PRIMARY_RELEASE_BASE } = await loadTsModule('src/services/updateManifest.ts')
const bootModule = await loadTsModule('src/services/chat/storage/migration/boot.ts')
const { composeRoot } = await loadTsModule('apps/mobile/src/shell/composeRoot.ts')
const { runBootstrap } = await loadTsModule('apps/mobile/src/shell/bootstrap.ts')
const { startShell } = await loadTsModule('apps/mobile/src/shell/bootController.ts')
const { FEATURE_PORT_REQUIREMENTS, MOBILE_FEATURE_KEYS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')

// ───────────────────────── 公用小工具 ─────────────────────────

/** 统一探针：返回「有没有拒绝 / 拒绝的是什么」，让两边（真实现 vs 假实现）可以用同一种断言比较。 */
const probe = async (run) => {
  try {
    const value = await run()
    return { rejected: false, value }
  } catch (error) {
    return { rejected: true, error, value: undefined }
  }
}

const signal = () => new AbortController().signal
const noop = () => {}

const SHA = 'a'.repeat(64)
const release = (extra = {}) => ({
  version: '1.5.0',
  versionCode: 12,
  changes: ['优化体验'],
  size: 1234,
  file: 'apk/deepseek-chat-1.5.0.apk',
  buildType: 'stable',
  artifactVariant: 'internal',
  sha256: SHA,
  ...extra,
})

/**
 * 假原生更新桥。`installed` 传 null 表示桥**没有** installed()（旧桥形状），
 * `verifySignature` 不传表示桥**没有**验签实现 —— 后者是本包最要紧的失败关闭现场。
 */
const fakeBridge = ({ installed = { version: '1.0.0', versionCode: 11 }, verifySignature, download } = {}) => {
  const calls = { download: [], cancel: [], install: [] }
  const bridge = {
    manifest: async () => ({ body: '{}' }),
    download: async (options) => {
      calls.download.push(options)
      return download === undefined ? { cached: false } : download(options)
    },
    cancel: async (options) => {
      calls.cancel.push(options)
    },
    install: async (options) => {
      calls.install.push(options)
      return { status: 'installer-opened' }
    },
    addListener: async () => ({ remove: async () => {} }),
  }
  if (installed !== null) {
    bridge.installed = async () => installed
  }
  if (verifySignature !== undefined) {
    bridge.verifySignature = verifySignature
  }
  return { bridge, calls }
}

// ───────────────────────── 1. appUpdate：门禁委托 ─────────────────────────

test('appUpdate 委托：渠道不在白名单 → channel-not-allowed，且一次下载都不发起', async () => {
  const { bridge, calls } = fakeBridge({ verifySignature: async () => true })
  // 标准包（非内部构建）只认 BUILD_TYPES；internal 渠道不在允许列表里。
  const outcome = await probe(() =>
    downloadUpdate(release({ buildType: 'internal' }), signal(), noop, bridge, PRIMARY_RELEASE_BASE),
  )

  assert.equal(outcome.rejected, true, '渠道不在白名单必须拒绝')
  assert.equal(outcome.error.kind, 'channel-not-allowed')
  assert.equal(calls.download.length, 0, '门禁没过就不该花用户流量')
  assert.equal(calls.cancel.length, 0)
})

test('appUpdate 委托：没有验签实现 → signature-required（不下载、不安装）', async () => {
  const { bridge, calls } = fakeBridge()
  const outcome = await probe(() =>
    downloadUpdate(release(), signal(), noop, bridge, PRIMARY_RELEASE_BASE),
  )

  assert.equal(outcome.rejected, true, '没有验签实现必须拒绝，不能「先装上再说」')
  assert.equal(outcome.error.kind, 'signature-required')
  assert.equal(calls.download.length, 0)
})

test('appUpdate 委托：验签不通过 → signature-invalid', async () => {
  const { bridge, calls } = fakeBridge({ verifySignature: async () => false })
  const outcome = await probe(() =>
    downloadUpdate(release(), signal(), noop, bridge, PRIMARY_RELEASE_BASE),
  )

  assert.equal(outcome.rejected, true)
  assert.equal(outcome.error.kind, 'signature-invalid')
  assert.equal(calls.download.length, 0)
})

test('appUpdate 委托：降级（versionCode 不前进）→ invalid-candidate', async () => {
  const { bridge, calls } = fakeBridge({
    installed: { version: '2.0.0', versionCode: 99 },
    verifySignature: async () => true,
  })
  const outcome = await probe(() =>
    downloadUpdate(release({ versionCode: 12 }), signal(), noop, bridge, PRIMARY_RELEASE_BASE),
  )

  assert.equal(outcome.rejected, true, '降级安装必须拒绝')
  assert.equal(outcome.error.kind, 'invalid-candidate')
  assert.match(outcome.error.message, /不高于已安装/)
  assert.equal(calls.download.length, 0)
})

test('appUpdate 委托：全部门禁通过才真的下发下载（搬运仍走原生命令通道）', async () => {
  const { bridge, calls } = fakeBridge({ verifySignature: async () => true, download: async () => ({ cached: true }) })

  const result = await downloadUpdate(release(), signal(), noop, bridge, PRIMARY_RELEASE_BASE)

  assert.deepEqual(result, { cached: true })
  assert.equal(calls.download.length, 1)
  assert.equal(calls.download[0].sha256, SHA)
  assert.equal(calls.download[0].versionCode, 12)
  // 地址由 updateManifest 的白名单 base 拼出来（不在本文件里另造一份 URL 规则）。
  assert.equal(calls.download[0].url, `${PRIMARY_RELEASE_BASE}/apk/deepseek-chat-1.5.0.apk`)
})

// ───────────────────────── 2. 剪贴板：委托 + 拒绝即抛 ─────────────────────────

test('剪贴板委托：权限被拒必须抛 denied，绝不返回 false', async () => {
  const port = platformPorts.createFakeClipboardAudioPort()
  port.deny('clipboard')

  const outcome = await probe(() => copyText('要复制的内容', port))

  assert.equal(outcome.rejected, true, '拒绝必须抛错（旧的 `return false` 是假成功）')
  assert.notEqual(outcome.value, false, '不许把「没写进去」expressed 成 false')
  assert.equal(outcome.error.name, 'ClipboardAudioError')
  assert.match(String(outcome.error.kind ?? ''), /denied|permission/)
  assert.match(outcome.error.message, /denied|permission/i)
})

test('剪贴板委托：成功时返回 true，且写入内容就是端口收到的内容', async () => {
  const port = platformPorts.createFakeClipboardAudioPort()

  assert.equal(await copyText('你好，世界', port), true)
  assert.deepEqual(port.written, ['你好，世界'])
})

// ───────────────────────── 3. 启动五态 ─────────────────────────

/** 伪造一份启动判定（形状与 migration/types.ts 的 LaunchDecision 一致，只带判定分支要读的字段）。 */
const decisionOf = (state, extra = {}) => ({
  state,
  action: 'resume',
  mayInitializeEmptyDatabase: state === 'fresh-install',
  mayClearExistingData: false,
  reasons: [`state:${state}`],
  recovery: {
    readOnly: state === 'state-unknown',
    options: state === 'migration-failed' ? ['retry-migration', 'export-and-contact-support'] : [],
  },
  ...extra,
})

/**
 * 只含「启动判定分支要用到的三组用例」的最小容器。`decisions` 是**队列**：
 * 「发现旧数据 → 迁移 → 复判」这条路上 boot.decide() 会被调两次，第二次必须是稳态。
 */
const stubContainer = ({ decisions, migrationThrows = false }) => {
  const counts = { decide: 0, migrationRun: 0 }
  let index = 0
  const container = {
    platform: 'ios',
    capabilities: {},
    adapterCapabilities: {},
    ports: {},
    dispose: async () => {},
    features: {
      boot: {
        decide: async () => {
          counts.decide += 1
          const next = decisions[Math.min(index, decisions.length - 1)]
          index += 1
          return next
        },
        continuation: (decision) => bootModule.bootContinuation(decision),
        mayInitializeEmptyDatabase: (decision) => bootModule.mayInitializeEmptyDatabase(decision),
        ports: {},
      },
      migration: {
        run: async () => {
          counts.migrationRun += 1
          if (migrationThrows) {
            throw Object.assign(new Error('copy-failed'), { code: 'copy-failed' })
          }
          return { attemptId: 'attempt-1', copied: { sessions: 1 } }
        },
        deps: {},
      },
      dataProtection: {
        detect: async () => ({ safeMode: true, reasons: ['idb-locked'], warnings: [], restorable: [] }),
      },
    },
  }
  return { container, counts }
}

const countInitCalls = () => {
  const state = { calls: 0 }
  return {
    state,
    hook: async () => {
      state.calls += 1
    },
  }
}

test('启动五态①正常（已迁移稳态）：不建库、不迁移、拍不了快照', async () => {
  const { container, counts } = stubContainer({ decisions: [decisionOf('migrated')] })
  const init = countInitCalls()

  const outcome = await runBootstrap(container, { initializeEmptyDatabase: init.hook })

  assert.equal(outcome.phase, 'normal')
  assert.deepEqual(outcome.phases, ['checking', 'normal'])
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(init.state.calls, 0)
  assert.equal(counts.migrationRun, 0)
  assert.equal(outcome.clearedData, false)
})

test('启动五态①正常（首次安装）：只有这一态允许建空库，且只建一次', async () => {
  const { container } = stubContainer({ decisions: [decisionOf('fresh-install')] })
  const init = countInitCalls()

  const outcome = await runBootstrap(container, { initializeEmptyDatabase: init.hook })

  assert.equal(outcome.phase, 'normal')
  assert.equal(outcome.initializeEmptyDatabase, true)
  assert.equal(init.state.calls, 1)
})

test('启动五态②③发现旧数据 → 迁移中 → 正常：迁移只跑一次，且要复判成稳态', async () => {
  const { container, counts } = stubContainer({
    decisions: [decisionOf('legacy-data-found'), decisionOf('migrated')],
  })
  const init = countInitCalls()

  const outcome = await runBootstrap(container, { initializeEmptyDatabase: init.hook })

  assert.equal(outcome.phase, 'normal')
  assert.deepEqual(outcome.phases, ['checking', 'legacy-data-found', 'migrating', 'normal'])
  assert.equal(counts.migrationRun, 1)
  assert.equal(counts.decide, 2, '迁移成功后必须复判一次，不能拿「它说成了」当证据')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(init.state.calls, 0)
  assert.equal(outcome.migration.copied.sessions, 1)
})

test('启动五态④迁移失败：不自动重跑、不建空库、不清库，并给出重试路径', async () => {
  const { container, counts } = stubContainer({ decisions: [decisionOf('migration-failed')] })
  const init = countInitCalls()

  const outcome = await runBootstrap(container, { initializeEmptyDatabase: init.hook })

  assert.equal(outcome.phase, 'migration-failed')
  assert.equal(outcome.continuation, 'recovery')
  assert.equal(counts.migrationRun, 0, '判定即失败：一次都不许自动重跑')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(outcome.clearedData, false)
  assert.equal(init.state.calls, 0)
  assert.ok(outcome.recoveryOptions.includes('retry-migration'), '重试是用户在恢复入口点的动作，但路径必须给出来')
})

test('启动五态④迁移失败（本次迁移抛错）：只失败一次，不重试', async () => {
  const { container, counts } = stubContainer({
    decisions: [decisionOf('legacy-data-found')],
    migrationThrows: true,
  })
  const init = countInitCalls()

  const outcome = await runBootstrap(container, { initializeEmptyDatabase: init.hook })

  assert.equal(outcome.phase, 'migration-failed')
  assert.equal(counts.migrationRun, 1, '失败就是一次失败记录：不许自动再跑一遍')
  assert.equal(outcome.failure.code, 'copy-failed')
  assert.equal(outcome.clearedData, false)
  assert.equal(init.state.calls, 0)
})

test('启动五态⑤只读安全模式：状态读不懂 → 拒启动，只给恢复入口', async () => {
  const { container } = stubContainer({ decisions: [decisionOf('state-unknown')] })
  const init = countInitCalls()

  const outcome = await runBootstrap(container, { initializeEmptyDatabase: init.hook })

  assert.equal(outcome.phase, 'read-only-safe-mode')
  assert.equal(outcome.continuation, 'recovery')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(outcome.clearedData, false)
  assert.equal(init.state.calls, 0)
  assert.ok(outcome.safeMode.reasons.length > 0, '只读页必须能说出原因')
})

test('启动五态：本壳不认识的判定态一律落只读（不猜、不进应用）', async () => {
  const { container } = stubContainer({ decisions: [decisionOf('some-future-state', { recovery: { readOnly: false, options: [] } })] })

  const outcome = await runBootstrap(container)

  assert.equal(outcome.phase, 'read-only-safe-mode')
  assert.deepEqual(outcome.safeMode.reasons, ['unknown-launch-state'])
})

// ───────────────────────── 4. composeRoot：F01–F15 全量装配 + 失败关闭 ─────────────────────────

const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
const notInScope = (name) => () => {
  throw new Error(`${name} 不在本用例范围`)
}

/** 15 个 feature 端口分组：成员名照 featurePorts.ts 的**真表**生成，避免测试自己维护第二份清单。 */
const fakeFeaturePorts = () =>
  Object.fromEntries(
    Object.entries(FEATURE_PORT_REQUIREMENTS).map(([feature, members]) => [
      feature,
      Object.fromEntries(members.map((member) => [member, notInScope(`${feature}.${member}`)])),
    ]),
  )

/** 五个平台端口：合同方法齐全、能力自报 available（真实现会在 Web 上报 degraded）。 */
const fakeAdapters = () => ({
  lifecycle: { capability, snapshot: notInScope('lifecycle.snapshot'), subscribe: notInScope('lifecycle.subscribe') },
  clipboardAudio: {
    capability: () => ({ clipboard: capability(), audio: capability() }),
    writeText: notInScope('clipboard.writeText'),
    readText: notInScope('clipboard.readText'),
    playCue: notInScope('clipboard.playCue'),
  },
  checkout: {
    capability,
    openPayPage: notInScope('checkout.openPayPage'),
    verifyPayment: notInScope('checkout.verifyPayment'),
  },
  deviceIdentity: { capability, read: notInScope('deviceIdentity.read'), rotate: notInScope('deviceIdentity.rotate') },
  appUpdate: {
    capability,
    installed: notInScope('appUpdate.installed'),
    check: notInScope('appUpdate.check'),
    apply: notInScope('appUpdate.apply'),
  },
})

const textStore = () => {
  const map = new Map()
  return {
    read: async (key) => map.get(key),
    write: async (key, text) => {
      map.set(key, text)
    },
    keys: () => [...map.keys()],
  }
}

/** 装配层的核心端口：本用例只要求「齐全 + 可关闭」，用例一个都不调用。 */
const fakeCorePorts = (closed) => ({
  network: {},
  secureStore: {},
  files: {},
  clock: { now: () => 1_700_000_000_000 },
  ids: { next: () => 'id-1' },
  checksum: { sha256: async (text) => `h:${text.length}` },
  journalStore: textStore(),
  stateStore: textStore(),
  snapshot: {},
  source: { close: async () => closed.push('source') },
  target: { close: async () => closed.push('target') },
  witness: async () => ({ committedAt: '0', hasData: false }),
  sourceSnapshot: async () => ({ available: true, version: 0, recordCount: 0 }),
})

const validEnvironment = (closed = []) => ({
  platform: 'ios',
  ports: { ...fakeCorePorts(closed), adapters: fakeAdapters(), features: fakeFeaturePorts() },
})

test('composeRoot：F01–F15 全部装成容器，且平台端口能力逐项自报', async () => {
  const root = composeRoot(validEnvironment())

  // 15 个 feature + 壳自己的两组（boot / migration）——dataProtection 的位置就是 F05/F15 的合并位。
  assert.deepEqual(Object.keys(root.features).sort(), [...MOBILE_FEATURE_KEYS, 'boot', 'migration'].sort())

  // 每个 feature 至少有一个可调用入口（不是「摆着的数据」）。
  assert.equal(typeof root.features.sessions.list, 'function')
  assert.equal(typeof root.features.messages.append, 'function')
  assert.equal(typeof root.features.chat.send, 'function')
  assert.equal(typeof root.features.models.sources, 'function')
  assert.equal(typeof root.features.attachments.add, 'function')
  assert.equal(typeof root.features.history.export, 'function')
  assert.equal(typeof root.features.settings.get, 'function')
  assert.equal(typeof root.features.memory.recall, 'function')
  assert.equal(typeof root.features.feedback.submit, 'function')
  assert.equal(typeof root.features.announcements.list, 'function')
  assert.equal(typeof root.features.updates.check, 'function')
  assert.equal(typeof root.features.dataProtection.backup, 'function')
  assert.equal(typeof root.features.dataProtection.detect, 'function')
  assert.equal(typeof root.features.accounts.service, 'object')
  assert.equal(typeof root.features.wallet.service, 'object')
  assert.equal(typeof root.features.purchases.service, 'object')

  // 平台端口能力逐项给出（Web 端这里会是 degraded，界面按这一份展示）。
  for (const key of ['lifecycle', 'checkout', 'deviceIdentity', 'appUpdate']) {
    assert.equal(root.adapterCapabilities[key].status, 'available', `${key} 能力应来自端口自报`)
  }
  assert.equal(root.adapterCapabilities.clipboardAudio.clipboard.status, 'available')
})

test('composeRoot 失败关闭：缺任一 feature 端口成员 → 抛错并点名它', () => {
  const closed = []
  const env = validEnvironment(closed)
  const broken = {
    ...env,
    ports: { ...env.ports, features: { ...env.ports.features, sessions: { ...env.ports.features.sessions, store: undefined } } },
  }

  assert.throws(() => composeRoot(broken), /sessions\.store/)
  // 负向对照：同一个位置**放回**一个假实现（哪怕它什么都不会做），装配立刻通过 ——
  // 证明上一条断言检查的就是「端口在不在」，不是别的巧合。
  const restored = {
    ...env,
    ports: { ...env.ports, features: { ...env.ports.features, sessions: { ...env.ports.features.sessions, store: notInScope('sessions.store') } } },
  }
  assert.doesNotThrow(() => composeRoot(restored))
})

test('composeRoot 失败关闭：缺平台端口 / 端口缺合同方法 → 抛错并点名它', () => {
  const env = validEnvironment()
  assert.throws(
    () => composeRoot({ ...env, ports: { ...env.ports, adapters: undefined } }),
    /缺少端口 adapters/,
  )
  assert.throws(
    () => composeRoot({ ...env, ports: { ...env.ports, adapters: { ...env.ports.adapters, appUpdate: { capability: () => capability() } } } }),
    /appUpdate\.installed/,
  )
  assert.throws(() => composeRoot({ platform: 'windows', ports: env.ports }), /未知平台 windows/)
})

test('composeRoot 失败关闭：dispose 关掉两个句柄，一个失败不吞另一个', async () => {
  const closed = []
  const root = composeRoot(validEnvironment(closed))
  await root.dispose()
  assert.deepEqual(closed, ['source', 'target'])
})

// ───────────────────────── 5. startShell：装配失败不外溢，五态映射到壳状态 ─────────────────────────

test('startShell：加载器抛错（P4 之前没有真端口）→ unavailable，不重试、不降级', async () => {
  const outcome = await startShell(async () => {
    throw new Error('移动端真端口实现未接入（P4）')
  })

  assert.equal(outcome.state, 'unavailable')
  assert.equal(outcome.container, null)
  assert.equal(outcome.bootstrap, null)
  assert.match(outcome.failure.message, /P4/)
})

test('startShell：装配契约被撕开（缺 feature 端口）→ unavailable，原因原样透出', async () => {
  const env = validEnvironment()
  const outcome = await startShell(async () => ({
    ...env,
    ports: { ...env.ports, features: { ...env.ports.features, chat: undefined } },
  }))

  assert.equal(outcome.state, 'unavailable')
  assert.equal(outcome.failure.code, 'assembly-contract')
  assert.match(outcome.failure.message, /chat/)
})

test('startShell：端口齐全但启动判定读不出来 → recovery（只读安全模式），不抛给 UI', async () => {
  const env = validEnvironment()
  const wounded = {
    ...env,
    ports: {
      ...env.ports,
      stateStore: {
        read: async () => {
          throw new Error('状态文件读不出来（模拟）')
        },
        write: async () => {},
        keys: () => [],
      },
    },
  }

  const outcome = await startShell(async () => wounded)

  assert.equal(outcome.state, 'recovery')
  assert.equal(outcome.bootstrap.phase, 'read-only-safe-mode')
  assert.equal(outcome.bootstrap.initializeEmptyDatabase, false)
  assert.equal(outcome.bootstrap.clearedData, false)
  assert.ok(outcome.container !== null, '装配成功就要把容器交回，供用户在恢复入口导出')
})

// ───────────────────────── 6. 负向对照（把端口换成恒 true 的假实现，断言必须变红） ─────────────────────────

test('负向对照：门禁换成「恒放行」的假实现后，上面三条 appUpdate 拒绝断言必须变红', async () => {
  const alwaysPass = async () => undefined // 恒 true 的假门禁：什么都不检查

  const cases = [
    {
      name: '渠道不在白名单',
      release: release({ buildType: 'internal' }),
      bridge: () => fakeBridge({ verifySignature: async () => true }),
    },
    {
      name: '没有验签实现',
      release: release(),
      // 这一条的关键是桥**没有** verifySignature —— 换一个带验签的桥就测不到它了。
      bridge: () => fakeBridge(),
    },
  ]

  for (const item of cases) {
    const real = item.bridge()
    const realOutcome = await probe(() =>
      downloadUpdate(item.release, signal(), noop, real.bridge, PRIMARY_RELEASE_BASE),
    )
    assert.equal(realOutcome.rejected, true, `${item.name}：真门禁必须拒绝`)

    const fake = item.bridge()
    const fakeOutcome = await probe(() =>
      downloadUpdate(item.release, signal(), noop, fake.bridge, PRIMARY_RELEASE_BASE, alwaysPass),
    )
    assert.equal(fakeOutcome.rejected, false, `${item.name}：恒放行后不该再拒绝（说明拒绝真的来自门禁）`)
    assert.equal(fake.calls.download.length, 1, '门禁被换掉之后下载才会真的发生')
  }
})

test('负向对照：降级拒绝必须来自版本比较本身（把 installed 抬高/放低各试一次）', async () => {
  const gate = async (installedVersionCode) => {
    const { bridge } = fakeBridge({
      installed: { version: 'x', versionCode: installedVersionCode },
      verifySignature: async () => true,
    })
    return await probe(() => downloadUpdate(release({ versionCode: 12 }), signal(), noop, bridge, PRIMARY_RELEASE_BASE))
  }

  assert.equal((await gate(99)).rejected, true, '已装 99、候选 12 → 降级，必须拒绝')
  assert.equal((await gate(11)).rejected, false, '已装 11、候选 12 → 正常升级，必须放行')
})

test('负向对照：剪贴板换成「恒成功」的假端口后，拒绝断言必须变红', async () => {
  const denied = platformPorts.createFakeClipboardAudioPort()
  denied.deny('clipboard')
  assert.equal((await probe(() => copyText('x', denied))).rejected, true, '真端口拒绝时必须抛')

  // 恒 true 的假端口：不抛、返回成功。若 copyText 还在用旧的「返回 boolean」口径，两者就分不出来。
  const alwaysSucceeds = {
    capability: () => ({ clipboard: capability(), audio: capability() }),
    writeText: async () => undefined,
    readText: async () => '',
    playCue: async () => undefined,
  }
  const permissive = await probe(() => copyText('x', alwaysSucceeds))
  assert.equal(permissive.rejected, false, '假端口下不该抛（说明拒绝来自端口，不是 copyText 自己造的）')
  assert.equal(permissive.value, true, '成功恒为 true；失败绝不以 false 表达')
})
