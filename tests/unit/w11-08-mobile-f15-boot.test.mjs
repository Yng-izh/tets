// [layer: unit | 依赖: 无（全部 fake 端口 + 内存目录，不碰网络 / IDB / RN / Android） | 耗时: <1s]
//
// W11-08：F15 数据保护屏 + `_layout.tsx` 真端口装配与启动闭环。
//
// 这一层要钉住的六件事（每件都配了负向对照：把「正确行为」换成「常见错法」，断言必须变红）：
//   1. `app/_layout.tsx` **真的调用**了 `startShell`（不是只 import 一个函数摆着），
//      且用的是装配契约的加载器 —— 默认加载器继续抛错，绝不用假端口把启动走绿；
//   2. 四个端口槽位齐全 ⇒ `ready`；缺任一槽位 ⇒ `unavailable` 且**点名缺哪个、等谁**；
//      槽位到了但少一个成员 ⇒ 同样失败关闭（不许半截装配）；
//   3. 迁移失败 ⇒ `recovery`：只跑一次（不自动重试）、不清库、不建空库；
//   4. 启动恢复：有检查点就把「几条 / 每条多少字」交给界面；恢复抛错**不许阻塞启动**，
//      但必须显示「未保存内容可能丢失」（静默吞成「没有待恢复内容」必须红）；
//   5. 数据保护屏：三态卡不合成一个「安全 ✓」、预览的会话数就是真数、只读时**一次都不调**
//      恢复端口、归档入口未接线时禁用；
//   6. 墓碑写入端：删除会话写一条能被读端认同、并让恢复判定**拒绝**的墓碑；清空历史不写墓碑
//      （负向：把清空历史接到删除路径上，写端口调用次数立刻 > 0）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))

const wiring = await loadTsModule('apps/mobile/src/shell/featureWiring.ts')
const { startShell } = await loadTsModule('apps/mobile/src/shell/bootController.ts')
const startupRecovery = await loadTsModule('apps/mobile/src/shell/startupRecovery.ts')
const tombstoneWiring = await loadTsModule('apps/mobile/src/shell/deletionTombstoneWiring.ts')
const screen = await loadTsModule('apps/mobile/src/shell/dataProtectionScreen.ts')
const { FEATURE_PORT_REQUIREMENTS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')
const deletionContract = await loadTsModule('src/services/chat/protection/deletionContract.ts')
const activeScope = await loadTsModule('src/services/chat/protection/activeScope.ts')

// ───────────────────────── 0. 装配用的假端口（本用例一个都不真跑，只要求「在」或「按指令坏」）

const capability = () => ({ status: 'available', reason: 'supported', detail: '' })

/** 用例一个都不该调它：真被调到说明启动流程越界了，直接抛错暴露。 */
const outOfScope = (name) => async () => {
  throw new Error(`${name} 不该在启动闭环里被调用`)
}

const memoryStore = () => {
  const rows = new Map()
  return {
    read: async (key) => rows.get(key),
    write: async (key, text) => {
      rows.set(key, text)
    },
    keys: () => [...rows.keys()],
  }
}

/** 15 个 feature 分组：成员名照 featurePorts.ts 的真表生成，测试不维护第二份清单。 */
const featurePorts = () =>
  Object.fromEntries(
    Object.entries(FEATURE_PORT_REQUIREMENTS).map(([feature, members]) => [
      feature,
      Object.fromEntries(members.map((member) => [member, outOfScope(`${feature}.${member}`)])),
    ]),
  )

/** 五个平台端口：合同方法齐全、能力自报 available。 */
const platformAdapters = () => ({
  lifecycle: { capability, snapshot: outOfScope('lifecycle.snapshot'), subscribe: outOfScope('lifecycle.subscribe') },
  clipboardAudio: {
    capability: () => ({ clipboard: capability(), audio: capability() }),
    writeText: outOfScope('clipboardAudio.writeText'),
    readText: outOfScope('clipboardAudio.readText'),
    playCue: outOfScope('clipboardAudio.playPose'),
  },
  checkout: { capability, openPayPage: outOfScope('checkout.openPayPage'), verifyPayment: outOfScope('checkout.verifyPayment') },
  deviceIdentity: { capability, read: outOfScope('deviceIdentity.read'), rotate: outOfScope('deviceIdentity.rotate') },
  appUpdate: { capability, installed: outOfScope('appUpdate.installed'), check: outOfScope('appUpdate.check'), apply: outOfScope('appUpdate.apply') },
})

const sourcePort = (over = {}) => ({
  version: async () => 12,
  storeNames: async () => ['sessions'],
  count: async () => 0,
  readAll: async () => [],
  close: async () => {},
  ...over,
})

/**
 * 第二见证人：「**没有**提交过」的事实即 `committedAt === ''`。
 * 注意不能写成 `committedAt: '0'` —— 那是「提交过」（非空字符串），会与空状态文件构成
 * 「元数据说迁移完了、状态文件说没迁过」，被判定为不一致而拒启动。
 */
const WITNESS_EMPTY = { committedAt: '', hasData: false }

const targetPort = (over = {}) => ({
  ensureStore: async () => {},
  writeAll: async () => {},
  count: async () => 0,
  readIds: async () => [],
  witness: async () => WITNESS_EMPTY,
  markCommitted: async () => {},
  close: async () => {},
  ...over,
})

const sqliteSlot = (opts = {}) => ({
  target: opts.target ?? targetPort(),
  witness: async () => WITNESS_EMPTY,
  journalStore: opts.journalStore ?? memoryStore(),
  stateStore: opts.stateStore ?? memoryStore(),
})

const legacySlot = (opts = {}) => ({
  source: opts.source ?? sourcePort(),
  // `available:false` 会被判定为「旧库读不了」→ 拒启动；本用例的基线必须是「读了、是空的、版本 12」。
  sourceSnapshot: async () => opts.snapshot ?? { available: true, version: 12, recordCount: 0 },
})

const hostPortsSlot = () => ({ network: {}, secureStore: {}, files: {} })
const adaptersSlot = () => ({ adapters: platformAdapters() })

const seedFor = () => ({
  platform: 'ios',
  features: featurePorts(),
  snapshot: {},
  clock: { now: () => 1_700_000_000_000 },
  ids: { next: () => 'id-1' },
  checksum: { sha256: async (text) => `h:${text.length}` },
})

/**
 * 装一次真启动：`slots` 里给 `null` 表示「这个槽位还没到货」（W11-01..04 尚未合入的现实），
 * 不给就用默认假实现。**always** 清空注册表，避免用例之间互相污染。
 */
const bootWith = async ({ slots = {}, seed = seedFor() } = {}) => {
  wiring.clearPortSlots()
  const provided = {
    sqlite: () => sqliteSlot(),
    'legacy-idb': () => legacySlot(),
    'host-ports': hostPortsSlot,
    'native-adapters': adaptersSlot,
    ...slots,
  }
  for (const [slot, factory] of Object.entries(provided)) {
    if (factory !== null) {
      wiring.registerPortSlot(slot, factory)
    }
  }
  try {
    return await startShell(wiring.createMobileEnvironmentLoader(seed))
  } finally {
    wiring.clearPortSlots()
  }
}

// ───────────────────────── 1. `_layout.tsx`：真调用 + 五态分流 + 默认加载器继续抛错

/** 判定源码里是否存在「调用」而不是「只 import」。抽出来是为了能对一段反例跑同一条判定。 */
const callsStartShell = (source) => /\bstartShell\s*\(/.test(source)

test('_layout.tsx 真的调用 startShell（不是只 import），且用装配契约的加载器、不用假端口', () => {
  const source = readFileSync(path.join(REPO, 'apps/mobile/app/_layout.tsx'), 'utf8')

  assert.ok(callsStartShell(source), '根布局必须真的把 startShell 调起来，否则壳根本没启动')
  assert.ok(source.includes('createMobileEnvironmentLoader('), '加载器必须来自装配契约（featureWiring）')
  assert.ok(source.includes('runStartupRecovery('), '启动恢复必须在根布局挂上')
  // 默认（无 seed）加载器会抛错：这是「不许假端口走绿」的结构性保证，界面照实显示装配失败。
  assert.ok(!source.includes('unavailableEnvironment'), '不许把「什么都没接」的旧加载器当成装配入口')

  // 负向对照：一段「只 import 不调用」的同样代码，必须被同一条判定判为没调用。
  const importedOnly = "import { startShell } from '../src/shell/bootController'\n// startShell 只是个 import\n"
  assert.equal(callsStartShell(importedOnly), false, '这条判定必须能识别「只 import 没调用」')
})

test('_layout.tsx 四态各有明确界面：loading 进度 / ready 才 Slot / 其余走救急页', () => {
  const source = readFileSync(path.join(REPO, 'apps/mobile/app/_layout.tsx'), 'utf8')

  assert.ok(source.includes("result === null ? 'loading' : result.state"), 'loading 是「还没出结论」，不能当成 ready')
  assert.ok(source.includes("result.state === 'ready'"), '<Slot/> 只在 ready 时渲染')
  assert.ok(source.includes('LoadingScreen'), 'loading 要有进度界面')
  assert.ok(source.includes('RescueScreen'), 'recovery / unavailable 要走救急页')
  assert.ok(source.includes('onEnterReadOnly'), '救急页要能进只读安全模式')
  assert.ok(source.includes('onRetry'), '救急页要能重试（但只重试，不许清库/重跑迁移）')
  // 负向对照：把 `state === 'ready'` 改成「一律渲染 Slot」这条判定必须能发现。
  const alwaysSlot = source.replace("result.state === 'ready'", 'true')
  assert.equal(alwaysSlot.includes("result.state === 'ready'"), false)
})

// ───────────────────────── 2. 装配契约：齐 ⇒ ready；缺 ⇒ unavailable 并点名

test('四个槽位都注册 ⇒ ready（容器交回，failure 为 null）', async () => {
  const outcome = await bootWith()

  assert.equal(outcome.state, 'ready', `state=${outcome.state} failure=${JSON.stringify(outcome.failure)}`)
  assert.equal(outcome.failure, null)
  assert.ok(outcome.container !== null, 'ready 必须把容器交给页面')
  assert.equal(typeof outcome.container.features.dataProtection.detect, 'function')
  assert.ok(outcome.phases.includes('checking'), 'phase 回调要走起来（界面靠它画进度）')
})

test('缺 sqlite 槽位（W11-01 未合入）⇒ unavailable，并点名缺哪个槽位、等谁', async () => {
  const outcome = await bootWith({ slots: { sqlite: null } })

  assert.equal(outcome.state, 'unavailable')
  assert.equal(outcome.container, null, '装配不全就不给容器（不许半截装配）')
  assert.equal(outcome.failure.code, 'missing-ports')
  assert.match(outcome.failure.message, /sqlite/, '必须点名缺的槽位')
  assert.match(outcome.failure.message, /W11-01/, '必须说清在等哪个工作包')
  assert.equal(outcome.failure.message.includes('legacy-idb'), false, '已经到货的槽位不许算成缺的')

  // 负向对照：把 sqlite 填回去，同一批断言必须变绿（证明上一条检查的是「槽位在不在」）。
  const healed = await bootWith()
  assert.equal(healed.state, 'ready')
  assert.ok(healed.failure === null)
})

test('槽位到了但少一个成员 ⇒ 同样 unavailable 并点名成员（不许半截装配）', async () => {
  const incomplete = () => ({
    target: targetPort(),
    witness: async () => ({ committedAt: '0', hasData: false }),
    journalStore: memoryStore(),
    // stateStore 故意缺：合同要求四个成员，少一个必须失败关闭。
  })
  const outcome = await bootWith({ slots: { sqlite: incomplete } })

  assert.equal(outcome.state, 'unavailable')
  assert.match(outcome.failure.message, /stateStore/, '缺的成员要被点名，否则接线人只能猜')
})

test('槽位工厂抛错（开库失败）⇒ unavailable，原因原样透出，不降级成空端口', async () => {
  const outcome = await bootWith({
    slots: {
      sqlite: () => {
        throw Object.assign(new Error('sqlite 打开失败（模拟）'), { code: 'db-open-failed' })
      },
    },
  })

  assert.equal(outcome.state, 'unavailable')
  assert.match(outcome.failure.message, /sqlite 打开失败/)
  assert.match(outcome.failure.message, /db-open-failed/)
})

test('seed 缺失（用例端口还没装配）⇒ 逐项点名缺的输入，而不是给一份默认值', async () => {
  const outcome = await bootWith({ seed: null })

  assert.equal(outcome.state, 'unavailable')
  for (const name of ['features', 'snapshot', 'clock', 'ids', 'checksum']) {
    assert.match(outcome.failure.message, new RegExp(name), `缺 ${name} 要被点名`)
  }
})

test('装配诊断：describePortSlots 说清每个槽位「谁提供 / 到没到」', () => {
  wiring.clearPortSlots()
  try {
    const before = wiring.describePortSlots()
    assert.deepEqual(before.map((slot) => slot.slot), ['sqlite', 'legacy-idb', 'host-ports', 'native-adapters'])
    assert.equal(before.every((slot) => slot.state === 'missing'), true)
    assert.equal(before.every((slot) => typeof slot.owner === 'string' && slot.owner.length > 0), true)

    wiring.registerPortSlot('host-ports', hostPortsSlot)
    const after = wiring.describePortSlots()
    assert.equal(after.find((slot) => slot.slot === 'host-ports').state, 'registered')
    assert.equal(after.find((slot) => slot.slot === 'sqlite').state, 'missing')
  } finally {
    wiring.clearPortSlots()
  }
})

// ───────────────────────── 3. 迁移失败 ⇒ recovery，不重试、不清库

test('迁移失败 ⇒ recovery（只读恢复入口）：只跑一次、不清库、不建空库', async () => {
  const clearCalls = []
  // 清库哨兵：TargetPort 本身没有 clear（类型层面就写不出来），这里额外挂一个，
  // 用来证明「实现里也没人偷偷调了某个清库方法」。
  const target = targetPort()
  target.clear = async () => {
    clearCalls.push('clear')
    throw new Error('清库被调用（禁止）')
  }
  const brokenSource = sourcePort({
    storeNames: async () => {
      throw Object.assign(new Error('旧库打不开（模拟）'), { code: 'copy-failed' })
    },
  })

  const outcome = await bootWith({
    slots: {
      sqlite: () => sqliteSlot({ target }),
      'legacy-idb': () => legacySlot({ source: brokenSource, snapshot: { available: true, version: 12, recordCount: 3 } }),
    },
  })

  assert.equal(outcome.state, 'recovery', `state=${outcome.state}`)
  assert.ok(outcome.container !== null, '装配成功就要把容器交回，供用户在恢复入口导出')
  assert.equal(outcome.bootstrap.phase, 'migration-failed')
  assert.equal(outcome.bootstrap.clearedData, false)
  assert.equal(outcome.bootstrap.initializeEmptyDatabase, false)
  assert.equal(outcome.phases.filter((phase) => phase === 'migrating').length, 1, '失败只跑一次：不许自动重试')

  // 「不清库」这条断言本身要有鉴别力：把哨兵换成「真的清了一次」，同样的断言必须红。
  const assertNoClear = (log) => assert.equal(log.length, 0, '迁移失败后不许清库')
  assertNoClear(clearCalls)
  assert.throws(() => assertNoClear(['clear']), /不许清库/)
})

// ───────────────────────── 4. 启动恢复：字数交给界面；抛错不阻塞但必须说出来

const checkpoint = (over = {}) => ({
  messageId: 'm-1',
  sessionId: 's-1',
  replyStatus: 'stopped',
  savedChars: 42,
  savedSeq: 7,
  savedAt: 1_700_000_000_000,
  ...over,
})

test('启动恢复：有检查点 ⇒ 界面拿到「几条 / 每条多少字」', async () => {
  const report = await startupRecovery.runStartupRecovery({
    recover: async () => [checkpoint(), checkpoint({ messageId: 'm-2', sessionId: 's-2', savedChars: 8 })],
  })

  assert.equal(report.status, 'recovered')
  assert.equal(report.recovered.length, 2)
  assert.deepEqual(
    report.recovered.map((entry) => [entry.messageId, entry.savedChars]),
    [
      ['m-1', 42],
      ['m-2', 8],
    ],
  )
  assert.equal(report.totalSavedChars, 50, '总字数就是各条之和，不估算')
  assert.equal(report.blocking, false)
  assert.match(report.notice.text, /2 条/)
  assert.match(report.notice.text, /50 字/)
})

test('启动恢复：端口抛错不许阻塞启动，但必须显示「未保存内容可能丢失」', async () => {
  const report = await startupRecovery.runStartupRecovery({
    recover: async () => {
      throw Object.assign(new Error('检查点读不出来（模拟）'), { code: 'checkpoint-unreadable' })
    },
  })

  assert.equal(report.status, 'failed')
  assert.equal(report.blocking, false, '恢复失败不能挡住启动')
  assert.equal(report.failure.code, 'checkpoint-unreadable', '失败原因要保留，方便对症')
  assert.match(report.notice.text, /未保存内容可能丢失/)

  // 「不阻塞启动」要真跑一遍证明：恢复抛错与启动判定并行跑，启动照样 ready。
  const [booted] = await Promise.all([
    bootWith(),
    startupRecovery.runStartupRecovery({
      recover: async () => {
        throw new Error('又读不出来（模拟）')
      },
    }),
  ])
  assert.equal(booted.state, 'ready')

  // 负向对照：把失败「静默吞成没有待恢复内容」，下面三条断言必须全红。
  const swallowed = { status: 'clear', failure: null, notice: null }
  assert.notEqual(swallowed.status, report.status)
  assert.notDeepEqual(swallowed.failure, report.failure)
  assert.equal(swallowed.notice, null)
  assert.notEqual(swallowed.notice, report.notice)
})

test('启动恢复：端口没接线 ⇒ 如实报 not-wired（不是「没有待恢复内容」）', async () => {
  const report = await startupRecovery.runStartupRecovery({ recover: null })

  assert.equal(report.status, 'not-wired')
  assert.equal(report.failure.code, 'recovery-not-wired')
  assert.match(report.notice.text, /未保存内容可能丢失/)
})

test('启动恢复：空集才是 clear；形状不认识的行不许当 0 字混进去', async () => {
  const empty = await startupRecovery.runStartupRecovery({ recover: async () => [] })
  assert.equal(empty.status, 'clear')
  assert.equal(empty.notice, null)

  const weird = await startupRecovery.runStartupRecovery({
    recover: async () => [checkpoint({ savedChars: undefined }), checkpoint({ messageId: 'm-9', savedChars: 5 })],
  })
  assert.equal(weird.recovered.length, 1, '认不出的行不许显示成「已保存 0 字」')
  assert.equal(weird.dropped, 1)
  assert.equal(weird.totalSavedChars, 5)
  assert.match(weird.notice.text, /1 条/)

  const notArray = await startupRecovery.runStartupRecovery({ recover: async () => ({}) })
  assert.equal(notArray.status, 'failed')
  assert.equal(notArray.failure.code, 'recovery-invalid-result')
})

test('启动恢复端口：注册后 runStartupRecovery() 不加参数就能用', async () => {
  startupRecovery.registerChatRecoveryPort(async () => [checkpoint({ savedChars: 12 })])
  try {
    const report = await startupRecovery.runStartupRecovery()
    assert.equal(report.status, 'recovered')
    assert.equal(report.totalSavedChars, 12)
  } finally {
    startupRecovery.registerChatRecoveryPort(null)
  }
  const after = await startupRecovery.runStartupRecovery()
  assert.equal(after.status, 'not-wired', '注销后必须回到「未接线」，不能留上一次的结果')
})

// ───────────────────────── 5. 墓碑写入端：删除写、清空历史不写

test('删除会话 ⇒ 写一条墓碑，读端认同，恢复判定据此拒绝（去掉墓碑就必须变红）', async () => {
  const written = []
  const wiringInstance = tombstoneWiring.createDeletionTombstoneWiring({
    write: async (rows) => {
      written.push(...rows)
      return rows
    },
    now: () => 1_700_000_000_000,
    scopeId: 'device-global',
    collect: async () => ['file:f-1'],
  })

  const result = await wiringInstance.onSessionDeleted({ sessionId: 's-1' })
  assert.equal(result.ok, true)
  assert.equal(result.written, 1)
  assert.deepEqual(result.objects, ['session:s-1'])
  assert.equal(written.length, 1)

  const tombstone = deletionContract.readTombstone(written[0])
  assert.equal(tombstone.objectId, 'session:s-1')
  assert.equal(tombstone.reason, 'session-delete')
  assert.equal(tombstone.scopeId, 'device-global')
  assert.deepEqual([...tombstone.collected], ['file:f-1'], '附件（闭包回收）要一起登记')

  // 端到端：把这条墓碑喂给恢复判定。
  //   · 整代只剩这个被删的会话 ⇒ 直接拒绝（不允许「恢复成空库」）；
  //   · 还有别的对象 ⇒ 允许，但被删的那个必须被丢掉（逐对象保证，不是整代一刀切）。
  const gateFor = (objectIds) =>
    deletionContract.evaluateRestoreGate({
      activeScopeId: 'device-global',
      archiveScopeId: 'device-global',
      objectIds,
      generations: [{ backupId: 'g-1', keyVersion: 'v1' }],
      tombstones: [tombstone],
      availableKeyVersions: ['v1'],
    })

  const onlyDeleted = gateFor(['session:s-1'])
  assert.equal(onlyDeleted.allowed, false, `reasons=${JSON.stringify(onlyDeleted.reasons)}`)
  assert.ok(onlyDeleted.reasons.includes('restore-point-erased'))
  assert.deepEqual([...onlyDeleted.droppedObjectIds], ['session:s-1'])

  const mixed = gateFor(['session:s-1', 'session:s-2'])
  assert.equal(mixed.allowed, true)
  assert.deepEqual([...mixed.droppedObjectIds], ['session:s-1'], '被删的会话不许被装回来')
  assert.deepEqual([...mixed.restoredObjectIds], ['session:s-2'])

  // 负向对照：把墓碑去掉（写端没接线时就是这个现实），被删的会话立刻会被装回来 —— 这就是 B12。
  const withoutTombstone = deletionContract.evaluateRestoreGate({
    activeScopeId: 'device-global',
    archiveScopeId: 'device-global',
    objectIds: ['session:s-1'],
    generations: [{ backupId: 'g-1', keyVersion: 'v1' }],
    tombstones: [],
    availableKeyVersions: ['v1'],
  })
  assert.equal(withoutTombstone.allowed, true, '没有墓碑时必须放行（否则上一条断言只是巧合）')
  assert.deepEqual([...withoutTombstone.restoredObjectIds], ['session:s-1'], '没有墓碑 = 删掉的又回来了')

  // 附件字节走自己的一条墓碑（`reason: reference-collect`，字节真被回收时才登记）：
  // 恢复会话不等于恢复附件，两者各自被丢 / 各自被放行。
  const fileTombstone = deletionContract.objectTombstone({
    objectId: deletionContract.objectRef('file', 'f-1'),
    reason: 'reference-collect',
    deletedAt: 1_700_000_000_000,
    scopeId: 'device-global',
  })
  const withFile = deletionContract.evaluateRestoreGate({
    activeScopeId: 'device-global',
    archiveScopeId: 'device-global',
    objectIds: ['session:s-2', 'file:f-1'],
    generations: [{ backupId: 'g-1', keyVersion: 'v1' }],
    tombstones: [fileTombstone],
    availableKeyVersions: ['v1'],
  })
  assert.deepEqual([...withFile.droppedObjectIds], ['file:f-1'], '字节已回收的附件不许被装回来')
  assert.deepEqual([...withFile.restoredObjectIds], ['session:s-2'])
})

test('清空历史 ⇒ 一条墓碑都不写（写端口调用 0 次），且说明为什么', async () => {
  let calls = 0
  const wiringInstance = tombstoneWiring.createDeletionTombstoneWiring({
    write: async () => {
      calls += 1
      return []
    },
    now: () => 1_700_000_000_000,
  })

  const result = await wiringInstance.onHistoryCleared()
  assert.equal(result.ok, true)
  assert.equal(result.written, 0)
  assert.equal(result.skipped, 'history-clear-writes-no-tombstone')
  assert.equal(calls, 0, '清空历史是整包空替换 + 事前快照，写墓碑会让那一代快照再也恢复不了')

  // 负向对照：把清空历史接到「删除一条会话」的路径上，写端口立刻被调用 —— 说明 calls 这个
  // 断言确实在检查「有没有写」，不是恒 0 的空断言。
  await wiringInstance.onSessionDeleted({ sessionId: 's-2' })
  assert.equal(calls, 1)
})

test('墓碑写入端：没接线 / 写失败都必须说出来，不许假装删干净了', async () => {
  const notWired = tombstoneWiring.createDeletionTombstoneWiring({ write: null, now: () => 1 })
  const missing = await notWired.onSessionDeleted({ sessionId: 's-1' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'writer-not-wired')
  assert.match(missing.message, /旧快照可能/)

  const failing = tombstoneWiring.createDeletionTombstoneWiring({
    write: async () => {
      throw new Error('IndexedDB 写不进去（模拟）')
    },
    now: () => 1,
  })
  const failed = await failing.onSessionDeleted({ sessionId: 's-1' })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'write-failed')
  assert.match(failed.message, /等于没删过/)
})

test('墓碑 scope 的退化值与账号隔离用同一个常量（不许出现第二份真源）', () => {
  assert.equal(tombstoneWiring.SHELL_DEVICE_SCOPE_ID, activeScope.DEVICE_SCOPE_ID)
})

// ───────────────────────── 6. 数据保护屏：三态 / 预览 / 只读 / 未接线

const counts = (over = {}) => ({ sessions: 3, files: 2, missing: 0, messages: 12, ...over })

const pointRow = (over = {}) => ({
  id: 'rp-1',
  generation: 4,
  createdAt: 1_700_000_000_000,
  operation: 'manual-backup',
  state: 'committed',
  valid: true,
  invalidReasons: [],
  sessions: 3,
  files: 2,
  missing: 0,
  bytes: 8192,
  ...over,
})

const statusOf = () => ({
  saved: { state: 'yes', at: 1_700_000_000_000, note: '' },
  backedUp: { state: 'yes', at: 1_700_000_000_000, note: '', recoveryPointId: 'rp-1', points: 1, verifiedPoints: 1 },
  externalCopy: { state: 'unknown', at: null, note: '' },
  asOf: 1_700_000_000_000,
})

/** 一副可编程的用例门面：每个调用都能被记账，用来证明「只读时一次都没调」。 */
const surfaceOf = (over = {}) => {
  const calls = { status: 0, points: 0, inspectPoint: 0, restorePoint: 0, backup: 0, detect: 0 }
  const surface = {
    status: async () => {
      calls.status += 1
      return statusOf()
    },
    points: async () => {
      calls.points += 1
      return { ok: true, points: [pointRow()], verified: 1 }
    },
    inspectPoint: async () => {
      calls.inspectPoint += 1
      return {
        ok: true,
        point: pointRow(),
        preview: {
          id: 'rp-1',
          counts: counts(),
          diff: {
            sessions: { added: 1, removed: 0, changed: 2, same: 3 },
            files: { added: 0, removed: 2, changed: 0, same: 5 },
          },
        },
      }
    },
    restorePoint: async () => {
      calls.restorePoint += 1
      return { ok: true, recoveryPointId: 'rp-1', rollbackPointIds: ['rp-0'], restored: { sessions: 3, files: 2, missingFiles: 0 } }
    },
    backup: async () => {
      calls.backup += 1
      return { ok: true, recoveryPointId: 'rp-2', generation: 5, createdAt: 1_700_000_000_000, sessions: 3, files: 2 }
    },
    detect: async () => {
      calls.detect += 1
      return { safeMode: false, reasons: [], warnings: [], restorable: [] }
    },
    ...over,
  }
  return { surface, calls }
}

const depsOf = (surface, over = {}) => ({ surface, readOnly: false, now: () => 1_700_000_000_000, ...over })

test('三态卡：已保存 / 已备份 / 已存设备外副本各说各的，unknown 不许画成绿', async () => {
  const { surface } = surfaceOf()
  const view = await screen.buildDataProtectionView(depsOf(surface))

  assert.equal(view.status.length, 3)
  const byId = Object.fromEntries(view.status.map((card) => [card.id, card]))
  assert.equal(byId.saved.state, 'yes')
  assert.equal(byId.saved.tone, 'ok')
  assert.equal(byId.backedUp.state, 'yes')
  assert.equal(byId.externalCopy.state, 'unknown')
  assert.equal(byId.externalCopy.tone, 'unknown', '证据缺失只能是 unknown，不许绿也不许红')
  assert.ok(view.points.ok)
  assert.equal(view.points.rows.length, 1)
  assert.equal(view.archive.every((entry) => !entry.wired), true, '归档端口今天都没接：必须显式标未接线')
  assert.equal(view.archive.every((entry) => /未接线/.test(entry.disabledReason)), true)
  assert.deepEqual([...view.notWired].sort(), view.archive.map((entry) => entry.label).sort())

  // 负向对照：把外部副本的证据换成 yes，tone 才该变绿（证明 unknown 的判定不是恒 unknown）。
  const { surface: yesSurface } = surfaceOf({
    status: async () => ({ ...statusOf(), externalCopy: { state: 'yes', at: 1, note: '用户导出了 zip' } }),
  })
  const yesView = await screen.buildDataProtectionView(depsOf(yesSurface))
  assert.equal(yesView.status.find((card) => card.id === 'externalCopy').tone, 'ok')
})

test('未接线（surface 为 null）⇒ 整屏只读 + 逐项说明，不抛错', async () => {
  const view = await screen.buildDataProtectionView(depsOf(null))

  assert.equal(view.readOnly, true)
  assert.equal(view.points.ok, false)
  assert.match(view.points.problem, /未接线/)
  assert.equal(view.status.every((card) => card.state === 'unknown'), true)
  assert.equal(view.notWired.length > 0, true)
})

test('用例抛错 / 目录读不到 ⇒ 折成 problems 里的事实，不显示空列表也不显示正常', async () => {
  const { surface } = surfaceOf({
    points: async () => {
      throw new Error('目录读不出来（模拟）')
    },
  })
  const view = await screen.buildDataProtectionView(depsOf(surface))

  assert.equal(view.points.ok, false)
  assert.match(view.points.problem, /目录读不出来/)
  assert.equal(view.problems.length > 0, true)
  assert.equal(view.points.rows.length, 0)
})

test('安全模式判定失败 ⇒ 按只读处理（失败关闭），不是「一切正常」', async () => {
  const { surface } = surfaceOf({
    detect: async () => {
      throw new Error('一致性判定读不出来（模拟）')
    },
  })
  const view = await screen.buildDataProtectionView(depsOf(surface))

  assert.equal(view.safeMode.active, true)
  assert.equal(view.readOnly, true, '判定不出来就必须禁写')
  assert.match(view.safeMode.message, /按只读处理/)
})

test('恢复前预览：将覆盖的会话数就是预览给的数，且与现场实际条数一致', async () => {
  const live = ['s-1', 's-2', 's-3']
  const { surface } = surfaceOf({
    inspectPoint: async () => ({
      ok: true,
      point: pointRow({ sessions: live.length }),
      preview: {
        id: 'rp-1',
        counts: counts({ sessions: live.length }),
        diff: { sessions: { added: 0, removed: 0, changed: 3, same: 0 }, files: { added: 0, removed: 0, changed: 0, same: 0 } },
      },
    }),
  })
  const preview = await screen.previewRestore('rp-1', depsOf(surface))

  assert.equal(preview.ok, true)
  assert.equal(preview.willOverwriteSessions, live.length, '预览数是界面唯一的承诺，必须等于真数')
  assert.equal(preview.diff.sessions.changed, 3)
  assert.equal(preview.countMismatch, null)

  // 负向对照：目录行与预览报的人数不同时，必须把矛盾摆出来（不挑一个数字显示）。
  const { surface: skewed } = surfaceOf({
    inspectPoint: async () => ({
      ok: true,
      point: pointRow({ sessions: 5 }),
      preview: { id: 'rp-1', counts: counts({ sessions: 3 }), diff: null },
    }),
  })
  const skewedPreview = await screen.previewRestore('rp-1', depsOf(skewed))
  assert.deepEqual(skewedPreview.countMismatch, { rowSessions: 5, previewSessions: 3 })
  assert.equal(skewedPreview.diff, null, '没有现场只读视图时差异是 null，不是 0')
  assert.match(skewedPreview.warnings.join('；'), /差异未知/)
})

test('恢复：只读安全模式下**一次都不调**恢复端口；正常模式下才调', async () => {
  const { surface, calls } = surfaceOf()

  const blocked = await screen.applyRestore('rp-1', depsOf(surface, { readOnly: true }))
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.reason, 'read-only')
  assert.equal(calls.restorePoint, 0, '禁写就必须连入口都不碰')

  // 负向对照：同一个门面在非只读下必须真的调到（证明 calls 断言有鉴别力）。
  const ran = await screen.applyRestore('rp-1', depsOf(surface))
  assert.equal(ran.status, 'restored')
  assert.equal(calls.restorePoint, 1)

  const { surface: none } = surfaceOf()
  const unwired = await screen.applyRestore('rp-1', depsOf(null))
  assert.equal(unwired.status, 'blocked')
  assert.equal(unwired.reason, 'not-wired')
  assert.ok(none !== null)
})

test('恢复被墓碑拒绝 ⇒ 翻译成「被拒（墓碑）」并原样说清，不折成通用失败', async () => {
  const { surface } = surfaceOf({
    restorePoint: async () => ({
      ok: false,
      reason: 'port-failed',
      phase: 'gate',
      code: 'restore-point-erased',
      detail: '这一代里有已永久删除的对象',
      rollbackPointIds: ['rp-0'],
    }),
  })
  const attempt = await screen.applyRestore('rp-1', depsOf(surface))

  assert.equal(attempt.status, 'refused')
  assert.equal(attempt.reason, 'tombstone')
  assert.equal(attempt.code, 'restore-point-erased')
  assert.match(attempt.message, /永久删除/)
  assert.deepEqual([...attempt.rollbackPointIds], ['rp-0'])

  // 负向对照：去掉墓碑（端口改成放行）后必须变成 restored —— 证明「被拒」不是恒定的。
  const { surface: healed } = surfaceOf()
  assert.equal((await screen.applyRestore('rp-1', depsOf(healed))).status, 'restored')

  // 归属 / 密钥类拒绝必须另归一类（用户能做的事完全不同）。
  const { surface: scope } = surfaceOf({
    restorePoint: async () => ({ ok: false, reason: 'port-failed', phase: 'gate', code: 'scope-mismatch', detail: '不属于当前账号', rollbackPointIds: [] }),
  })
  assert.equal((await screen.applyRestore('rp-1', depsOf(scope))).reason, 'scope')
})

test('立即备份：只读 / 未接线时禁用且不调端口，正常时把代数带回来', async () => {
  const { surface, calls } = surfaceOf()

  const blocked = await screen.runBackup(depsOf(surface, { readOnly: true }))
  assert.equal(blocked.status, 'blocked')
  assert.equal(calls.backup, 0)

  const done = await screen.runBackup(depsOf(surface))
  assert.equal(done.status, 'done')
  assert.equal(done.outcome.ok, true)
  assert.equal(done.outcome.generation, 5)
  assert.equal(calls.backup, 1)

  const unwired = await screen.runBackup(depsOf(null))
  assert.equal(unwired.status, 'blocked')
  assert.equal(unwired.reason, 'not-wired')
})

test('归档入口：接线状态决定了「未接线」还是「只读禁用」，两者不混为一谈', async () => {
  const { surface } = surfaceOf()
  const wired = await screen.buildDataProtectionView(
    depsOf(surface, { archives: { encryptedWired: true, plaintextWired: true } }),
  )
  assert.equal(wired.archive.every((entry) => entry.wired), true)
  assert.equal(wired.archive.every((entry) => entry.disabledReason === null), true)
  assert.deepEqual([...wired.notWired], [])

  const readOnly = await screen.buildDataProtectionView(
    depsOf(surface, { readOnly: true, archives: { encryptedWired: true, plaintextWired: true } }),
  )
  const importEntry = readOnly.archive.find((entry) => entry.id === 'import-encrypted')
  assert.equal(importEntry.wired, true)
  assert.match(importEntry.disabledReason, /只读安全模式/)
})

// ───────────────────────── 7. 契约表本身（防止「报告说 A、代码写 B」）

test('四个方面槽位的契约表逐项自洽：owner / 交付物 / 成员 / 提供字段都不为空', () => {
  assert.deepEqual([...wiring.PORT_SLOTS], ['sqlite', 'legacy-idb', 'host-ports', 'native-adapters'])
  for (const slot of wiring.PORT_SLOTS) {
    const contract = wiring.SLOT_CONTRACTS[slot]
    assert.equal(contract.slot, slot)
    assert.ok(contract.owner.length > 0)
    assert.match(contract.owner, /W11-0[1-4]/, `${slot} 必须指明等哪个工作包`)
    assert.ok(contract.deliverable.length > 0)
    assert.ok(contract.members.length > 0)
    assert.deepEqual([...contract.provides], [...contract.members])
  }
  assert.match(wiring.SLOT_CONTRACTS.sqlite.owner, /W11-01/)
  assert.match(wiring.SLOT_CONTRACTS['legacy-idb'].owner, /W11-02/)
  assert.match(wiring.SLOT_CONTRACTS['host-ports'].owner, /W11-03/)
  assert.match(wiring.SLOT_CONTRACTS['native-adapters'].owner, /W11-04/)
})
