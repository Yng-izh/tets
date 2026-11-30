// [layer: unit | 依赖: 无（纯 Node：内存 store / 假 FilePort / node:crypto 当摘要端口；不连网络 / IndexedDB / 真实时钟） | 耗时: <4s]
//
// S07：五层冗余备份收口。十条用例逐条钉住四层的**不可退让**性质：
//
//   §1  L2 操作日志与主记录**同事务**：主记录回滚时日志一起消失（不是「紧接着写」）；
//   §2  L2 幂等重放：同 opId 同内容不写第二行、同 opId 不同内容判冲突、跳号判失败、
//       篡改一行 → 校验和不过；**界面动作（`ui:`）被拒**（不把 UI 操作写进核心数据日志）；
//   §3  流式检查点仍是「每 1 秒或 4 KiB 先到者」，重启后恢复到**最近确认持久化**的位置；
//   §4  L3 调度器：**活跃期内有新写入**才触发，约 10 分钟一个窗口，未到点 / 没新写入都不跑；
//   §5  L3 保留策略：每日点 7 天 / 每周点 4 周 / 升级前 30 天，**最后有效点与受保护点永不淘汰**；
//   §6  L3 如实汇报：错过窗口被检测并上报，且**调度间隔本身不是 RPO 达标证据**；
//   §7  manifest 十二个必填字段全在（formatVersion / schemaVersion / backupId / parentBackupId /
//       generation / scopeId / snapshotRevision / lastDurableSequence / recordCounts / 对象摘要 /
//       依赖关系 / 密钥版本）；
//   §8  缺一不 COMMITTED（逐字段删掉都只能 STAGING）；
//   §9  未验证完 / 未认证 / 归档不在 → 一律不得标 COMMITTED（**「ZIP 存在」不是完成**）；
//   §10 L5 变更前保护：保护点未验证通过时破坏性操作**一次都不会被执行**（用执行计数钉住）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s07-five-layers.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 顺序要求：hook 先装，再动态 import 源码（静态 import 会被提升，那时 .js→.ts 还不成立）。
installTsResolve()

const CORE = 'packages/core/src/data-protection/'
const manifestCommit = await loadTsModule(`${CORE}manifestCommit.ts`)
const scheduler = await loadTsModule(`${CORE}scheduler.ts`)
const preChangeGuard = await loadTsModule(`${CORE}preChangeGuard.ts`)
const operationLog = await loadTsModule('packages/infrastructure/src/storage/outbox/operationLogJournal.ts')
const outbox = await loadTsModule('packages/infrastructure/src/storage/outbox/outboxJournal.ts')
const checkpoint = await loadTsModule('src/services/chat/protection/streamCheckpoint.ts')
const adapterModule = await loadTsModule('packages/infrastructure/src/backup/private-dir-adapter.ts')
const { createFakeFilePort } = await loadTsModule('src/services/platform/filePortFake.ts')

const T0 = 1_760_000_000_000
const DAY = 24 * 60 * 60 * 1000
const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const sha256Text = async (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/** 内存 KV store + copy-on-write 事务：回滚 = 恢复快照（用来证明「同事务」确实成立）。 */
const createMemoryStore = () => {
  const data = new Map()
  return {
    data,
    read: async (key) => data.get(key),
    write: async (key, text) => {
      data.set(key, text)
    },
  }
}

const transactional = (store) => async (run) => {
  const before = new Map(store.data)
  try {
    return await run()
  } catch (err) {
    store.data.clear()
    for (const [key, value] of before) {
      store.data.set(key, value)
    }
    throw err
  }
}

// ───────────────────────────────────────────────────────── §1 L2 同事务

test('§1 L2：操作日志与主记录同事务提交 —— 主记录回滚时日志一起消失', async () => {
  const store = createMemoryStore()
  const log = operationLog.createOperationLog('device-global', {
    store,
    checksum: sha256Text,
    transaction: transactional(store),
  })
  const draft = {
    opId: 'op-1',
    scopeId: 'device-global',
    objectId: 'session:s-1',
    revision: 1,
    seq: 1,
    at: T0,
  }

  // 主记录写失败 → 事务回滚：主记录与日志**同时**不可见。
  await assert.rejects(
    () =>
      log.appendWithMainWrite(draft, async () => {
        await store.write('main/session-s-1.json', '{"id":"s-1"}')
        throw new Error('主记录写失败')
      }),
    /主记录写失败/,
  )
  assert.equal(store.data.has('main/session-s-1.json'), false, '主记录必须回滚')
  assert.equal(store.data.has(operationLog.operationLogKey('device-global')), false, '日志必须与主记录一起回滚')
  assert.deepEqual(await log.replay(), [], '回滚后没有任何已提交条目')

  // 主记录写成功 → 两者一起可见，且能恢复到「最近确认持久化的位置」。
  const appended = await log.appendWithMainWrite(draft, async () => {
    await store.write('main/session-s-1.json', '{"id":"s-1"}')
  })
  assert.equal(appended.kind, 'appended')
  assert.equal(store.data.has('main/session-s-1.json'), true)
  const replayed = await log.replay()
  assert.equal(replayed.length, 1)
  assert.deepEqual(
    { opId: replayed[0].opId, objectId: replayed[0].objectId, revision: replayed[0].revision, seq: replayed[0].seq, commitState: replayed[0].commitState },
    { opId: 'op-1', objectId: 'session:s-1', revision: 1, seq: 1, commitState: 'committed' },
    '落盘条目必须带齐 opId / objectId / revision / seq / 提交状态',
  )
  assert.deepEqual(await log.durableResumePoint(), {
    seq: 1,
    revision: 1,
    opId: 'op-1',
    objectId: 'session:s-1',
    at: T0,
  })
})

// ───────────────────────────────────────────────────────── §2 L2 幂等重放

test('§2 L2：重放幂等（同 opId 不写第二行）、冲突/跳号/篡改一律失败关闭，UI 操作被拒', async () => {
  const store = createMemoryStore()
  const log = operationLog.createOperationLog('device-global', {
    store,
    checksum: sha256Text,
    transaction: transactional(store),
  })
  const draft = { opId: 'op-1', scopeId: 'device-global', objectId: 'message:m-1', revision: 1, seq: 1, at: T0 }
  assert.equal((await log.append(draft)).kind, 'appended')

  // 同一份提交重放（重试 / 重启后补做）：no-op，不写第二行。
  const again = await log.append(draft)
  assert.equal(again.kind, 'duplicate')
  assert.equal((await log.replay()).length, 1, '幂等命中不许追加第二行')

  // 同 opId 不同内容 = 两个不同提交抢一个 id：拒绝（静默覆盖会丢一次真实提交）。
  await assert.rejects(() => log.append({ ...draft, revision: 2 }), /opId-conflict/)

  // 跳号 = 上一次没落盘：不把断裂的流水当连续。
  await assert.rejects(() => log.append({ ...draft, opId: 'op-3', seq: 3 }), /seq-gap/)

  // UI 操作不属于核心数据提交日志：`ui:` 前缀直接拒。
  await assert.rejects(
    () => log.append({ ...draft, opId: 'op-ui', objectId: 'ui:button-click', seq: 2 }),
    /界面动作/,
  )

  // 篡改磁盘上一行的 revision → 重放时校验和不过（不返回部分条目）。
  const key = operationLog.operationLogKey('device-global')
  const lines = store.data.get(key).trim().split('\n')
  const tampered = JSON.parse(lines[1])
  tampered.revision = 9
  store.data.set(key, `${[lines[0], JSON.stringify(tampered)].join('\n')}\n`)
  await assert.rejects(() => log.replay(), /checksum-mismatch/)
})

// ───────────────────────────────────────────────────────── §3 流式检查点 + 重启恢复

test('§3 流式检查点仍是「1 秒或 4 KiB 先到者」；重启恢复到最近确认持久化的位置', async () => {
  // 阈值只有一个来源（`src/services/limits.ts`），这里钉住「没被悄悄改过」。
  assert.deepEqual(
    { ms: checkpoint.DEFAULT_CHECKPOINT_THRESHOLDS.ms, bytes: checkpoint.DEFAULT_CHECKPOINT_THRESHOLDS.bytes },
    { ms: 1000, bytes: 4096 },
  )

  let counters = checkpoint.noCheckpointProgress()
  const small = checkpoint.decideCheckpoint(counters, { bytes: 1024, elapsedMs: 400 })
  assert.equal(small.write, false, '1 KiB + 400ms：两条都没到，继续攒')
  counters = small.counters
  const byBytes = checkpoint.decideCheckpoint(counters, { bytes: 3072, elapsedMs: 200 })
  assert.equal(byBytes.write, true)
  assert.equal(byBytes.reason, 'bytes', '4 KiB 先到就按字节落盘，不等时间')
  counters = byBytes.counters
  const byMs = checkpoint.decideCheckpoint(counters, { bytes: 10, elapsedMs: 1000 })
  assert.equal(byMs.write, true)
  assert.equal(byMs.reason, 'ms', '慢速小包靠 1 秒兜底')

  // 落盘 → 进程被杀 → 新实例（= 重启）只能恢复到**最近确认持久化**的那一帧。
  const store = createMemoryStore()
  const deps = { store, checksum: sha256Text, transaction: transactional(store) }
  const journal = outbox.createOutboxJournal('m-1', deps)
  await journal.append(1, { text: '第一段', at: T0 })
  await journal.append(2, { text: '第一段第二段', at: T0 + 1000 })

  const restarted = outbox.createOutboxJournal('m-1', deps)
  const resume = operationLog.streamResumePoint(await restarted.replay(0))
  assert.equal(resume.seq, 2, '恢复到最后一个已确认落盘的检查点')
  assert.equal(resume.text, '第一段第二段')
  assert.equal(resume.textLength, '第一段第二段'.length)
  // 恢复出来的状态是「中断、有 N 字已保存」，不许写成终态（A19）。
  assert.equal(checkpoint.interruptedStreamNotice(resume.text).status, 'interrupted')
  // 没有可恢复正文时不伪造一段空正文。
  assert.equal(operationLog.streamResumePoint([]), null)
})

// ───────────────────────────────────────────────────────── §4 L3 触发条件

const createLifecycle = () => {
  const active = []
  const inactive = []
  return {
    port: {
      onActive: (run) => {
        active.push(run)
        return () => {}
      },
      onInactive: (run) => {
        inactive.push(run)
        return () => {}
      },
    },
    activate: () => active.forEach((run) => run()),
  }
}

const createTimer = () => {
  const timers = []
  return {
    port: {
      every: (ms, run) => {
        timers.push({ ms, run })
        return () => {}
      },
    },
    timers,
  }
}

test('§4 L3：调度器只在「活跃期 + 有新写入 + 过了窗口」时触发一次备份', async () => {
  let now = T0
  let durableWriteSeq = 0
  let state = scheduler.emptySchedulerState()
  const runs = []
  const lifecycle = createLifecycle()
  const timer = createTimer()
  const driver = scheduler.createBackupScheduler({
    now: () => now,
    readDurableWriteSeq: async () => durableWriteSeq,
    readState: async () => state,
    writeState: async (next) => {
      state = next
    },
    runner: {
      runBackup: async (request) => {
        runs.push(request)
        return { ok: true, backupId: `b-${runs.length}`, verifiedObjects: 3, declaredObjects: 3, detail: 'ok' }
      },
    },
    lifecycle: lifecycle.port,
    timer: timer.port,
  })

  await driver.start()
  assert.deepEqual(
    timer.timers.map((item) => item.ms),
    [scheduler.BACKUP_INTERVAL_MS],
    '定时器按约 10 分钟的窗口注册',
  )
  assert.equal(scheduler.BACKUP_INTERVAL_MS, 10 * 60 * 1000)
  assert.equal(runs.length, 0, '启动时应用还不活跃：一次都不跑')

  lifecycle.activate()
  const idle = await driver.tick()
  assert.equal(idle.decision.reason, 'no-new-writes', '活跃但没有新写入：不备份')
  assert.equal(runs.length, 0)

  durableWriteSeq = 3
  const first = await driver.tick()
  assert.equal(first.decision.reason, 'first-backup')
  assert.equal(first.ran, true)
  assert.equal(runs.length, 1)
  assert.equal(state.lastSuccessAt, T0, '只有成功才推进「上次成功时间」')
  assert.equal(state.coveredWriteSeq, 3, '成功备份必须记下覆盖到的写入序号')

  const sameData = await driver.tick()
  assert.equal(sameData.decision.reason, 'no-new-writes', '没有新写入时反复 tick 不会重复备份')
  assert.equal(runs.length, 1)

  now = T0 + 5 * 60 * 1000
  durableWriteSeq = 4
  const tooEarly = await driver.tick()
  assert.equal(tooEarly.decision.reason, 'interval-not-elapsed', '有新写入但还没到 10 分钟窗口：不触发')
  assert.equal(runs.length, 1)

  now = T0 + 10 * 60 * 1000
  const due = await driver.tick()
  assert.equal(due.decision.reason, 'new-writes-due')
  assert.equal(runs.length, 2, '窗口到了且确有新写入：触发第二次')
  assert.equal(state.coveredWriteSeq, 4)
  driver.stop()
})

// ───────────────────────────────────────────────────────── §5 L3 保留策略

test('§5 L3：每日 7 天 / 每周 4 周 / 升级前 30 天；最后有效点与受保护点永不淘汰', async () => {
  const points = [
    { backupId: 'daily-today', createdAt: T0 - 3_600_000, tier: 'daily', verified: true },
    { backupId: 'daily-today-dup', createdAt: T0 - 7_200_000, tier: 'daily', verified: true },
    { backupId: 'daily-expired', createdAt: T0 - 9 * DAY, tier: 'daily', verified: true },
    { backupId: 'weekly-keep', createdAt: T0 - 14 * DAY, tier: 'weekly', verified: true },
    { backupId: 'weekly-expired', createdAt: T0 - 40 * DAY, tier: 'weekly', verified: true },
    { backupId: 'pre-upgrade-keep', createdAt: T0 - 20 * DAY, tier: 'pre-upgrade', verified: true },
    { backupId: 'pre-upgrade-expired', createdAt: T0 - 40 * DAY, tier: 'pre-upgrade', verified: true },
    { backupId: 'protected-old', createdAt: T0 - 200 * DAY, tier: 'manual', verified: true, protected: true },
    { backupId: 'unverified-newest', createdAt: T0 - 60_000, tier: 'daily', verified: false },
  ]
  const plan = scheduler.planScheduledRetention({ points, now: T0 })

  assert.ok(plan.keep.includes('daily-today'), '当天最新的点保留')
  assert.ok(plan.drop.includes('daily-today-dup'), '同一天更早的点淘汰（每日点 = 每天一个）')
  assert.ok(plan.drop.includes('daily-expired'), '每日点只留 7 天')
  assert.ok(plan.keep.includes('weekly-keep'), '每周点保留 4 周')
  assert.ok(plan.drop.includes('weekly-expired'), '超过 4 周的每周点淘汰')
  assert.ok(plan.keep.includes('pre-upgrade-keep'), '升级前保护点在 30 天内保留')
  assert.ok(plan.drop.includes('pre-upgrade-expired'), '超过 30 天且无其它豁免：可淘汰')
  assert.deepEqual(plan.reasons['pre-upgrade-keep'], ['pre-upgrade-protected'])
  assert.ok(plan.keep.includes('protected-old'), '受保护点即使 200 天前也永不淘汰')
  assert.ok(plan.drop.includes('unverified-newest'), '未验证的点不占名额（读不回来，留住它只是占空间）')
  assert.ok(plan.lastValidPointId !== null)
  assert.ok(plan.keep.includes(plan.lastValidPointId), '最后有效点必须在保留集里')

  // 极端情形：唯一有效的点已经超出所有窗口 —— 仍然不许删（删了就没有可用恢复了）。
  const onlyValid = scheduler.planScheduledRetention({
    points: [
      { backupId: 'only-valid', createdAt: T0 - 90 * DAY, tier: 'daily', verified: true },
      { backupId: 'newer-but-broken', createdAt: T0 - 60_000, tier: 'daily', verified: false },
    ],
    now: T0,
  })
  assert.equal(onlyValid.lastValidPointId, 'only-valid')
  assert.ok(onlyValid.keep.includes('only-valid'), '最后有效点被强制保留')
  assert.deepEqual(onlyValid.reasons['only-valid'], ['last-valid-point'])
  assert.ok(onlyValid.drop.includes('newer-but-broken'))
})

// ───────────────────────────────────────────────────────── §6 L3 错过窗口 / 不谎报 RPO

test('§6 L3：错过窗口被如实上报，且调度间隔本身不被当作 RPO 达标证据', async () => {
  const now = T0 + 45 * 60 * 1000
  const lastSuccessAt = T0
  const missed = scheduler.detectMissedWindows({ now, lastSuccessAt, intervalMs: scheduler.BACKUP_INTERVAL_MS })
  assert.equal(missed.missed, true, '45 分钟没成功备份 → 必须报「错过窗口」')
  assert.ok(missed.windows >= 3, `错过的窗口数按整周期报（收到 ${missed.windows}）`)
  assert.equal(missed.rpoEvidence, 'not-evidence', '间隔不是 RPO 证据')
  assert.match(missed.detail, /错过/)

  // 从未成功过 ≠ 错过窗口：那是另一件事（用户该去做第一次备份）。
  const never = scheduler.detectMissedWindows({ now, lastSuccessAt: null, intervalMs: scheduler.BACKUP_INTERVAL_MS })
  assert.equal(never.basis, 'never-succeeded')
  assert.equal(never.missed, false)

  // 状态快照只复述事实：最近成功时间 / 覆盖序号 / 失败 / 过期，一个都不许编。
  const status = scheduler.backupSchedulerStatus({
    state: {
      lastSuccessAt,
      coveredWriteSeq: 12,
      lastAttemptAt: T0 + 50 * 60 * 1000,
      lastFailure: { at: T0 + 50 * 60 * 1000, reason: 'verify-failed', detail: '对象对账失败' },
    },
    now,
    intervalMs: scheduler.BACKUP_INTERVAL_MS,
    points: [{ backupId: 'b-old', createdAt: T0 - 90 * DAY, tier: 'daily', verified: true }],
  })
  assert.equal(status.lastSuccessAt, lastSuccessAt)
  assert.equal(status.coveredWriteSeq, 12)
  assert.equal(status.lastFailure.reason, 'verify-failed', '失败记录不许被后来的成功抹掉')
  assert.equal(status.missed.missed, true)
  assert.equal(status.rpoEvidence, 'not-evidence')
  assert.match(status.detail, /不是 RPO 证据/)

  // 调度器在跑（间隔到了、也触发了）并不等于「备份是新的」：状态里仍然是错过窗口。
  let now2 = now
  let state = {
    lastSuccessAt,
    coveredWriteSeq: 12,
    lastAttemptAt: null,
    lastFailure: null,
  }
  const lifecycle = createLifecycle()
  const timer = createTimer()
  const driver = scheduler.createBackupScheduler({
    now: () => now2,
    readDurableWriteSeq: async () => 99,
    readState: async () => state,
    writeState: async (next) => {
      state = next
    },
    runner: {
      runBackup: async () => ({ ok: false, reason: 'verify-failed', detail: '对账没过', failures: ['hash-mismatch'] }),
    },
    lifecycle: lifecycle.port,
    timer: timer.port,
  })
  await driver.start() // 先 start 才会注册生命周期订阅（active 由事件推上来）
  lifecycle.activate()
  const failed = await driver.tick()
  assert.equal(failed.ran, true)
  assert.equal(state.lastSuccessAt, lastSuccessAt, '失败的尝试不许推进「上次成功」')
  assert.equal(state.coveredWriteSeq, 12, '失败也不许推进「覆盖到哪」，否则下次会因为「没新写入」不再补备份')
  assert.equal(state.lastFailure.reason, 'verify-failed')
  const afterFail = await driver.status()
  assert.equal(afterFail.missed.missed, true, '尝试过但没成功：仍然如实报错过窗口')
  assert.equal(afterFail.rpoEvidence, 'not-evidence')
  driver.stop()
})

// ───────────────────────────────────────────────────────── manifest：适配器夹具

const setupAdapter = (options = {}) => {
  const fake = createFakeFilePort()
  const ports = {
    readBytes: (target) => fake.readBytes(target),
    writeBytes: (target, bytes) => fake.writeBytes(target, bytes),
    exists: (target) => fake.exists(target),
    remove: (target) => fake.remove(target),
    list: (prefix) => fake.list(prefix),
  }
  const adapter = adapterModule.createPrivateDirBackupAdapter({
    files: ports,
    checksum: { sha256Hex },
    now: () => T0,
    rename: adapterModule.createFilePortRename(ports),
    // 明文过渡态（不注入 crypto / keyRef）：清单是明文 JSON，便于逐字段核对结构。
    ...(options.deletedSessions === undefined ? {} : { deletedSessions: options.deletedSessions }),
  })
  return { adapter, fake }
}

const documents = [
  { id: 'session:s-1', body: '会话一正文' },
  { id: 'session:s-2', body: '会话二正文' },
]
const attachments = [{ id: 'file:f-1', mime: 'image/png', bytes: Uint8Array.from([1, 2, 3, 4]) }]
const identity = {
  scopeId: 'device-global',
  generation: 3,
  parentBackupId: 'b-1759999999000',
  snapshotRevision: 7,
  lastDurableSequence: 42,
}
const dependencies = [{ from: 'session:s-1', to: 'file:f-1' }]

const readManifest = async (fake, path) => JSON.parse(new TextDecoder().decode(await fake.readBytes(path)))

// ───────────────────────────────────────────────────────── §7 manifest 字段齐全

test('§7 manifest 十二个必填字段全部落地：结构/代数/归属/修订/覆盖序号/计数/摘要/依赖/密钥版本', async () => {
  assert.equal(manifestCommit.BACKUP_MANIFEST_FORMAT_VERSION, adapterModule.MANIFEST_FORMAT_VERSION, '两侧结构版本必须同值')
  assert.equal(adapterModule.DEFAULT_SCOPE_ID, 'device-global')

  const { adapter, fake } = setupAdapter()
  const created = await adapter.createBackupSet({ documents, attachments, identity, dependencies })
  assert.equal(created.ok, true)
  const manifest = await readManifest(fake, created.paths.manifest)

  // 逐字段在场（这是「能恢复」的最小信息集）。
  assert.deepEqual(manifestCommit.inspectManifestFields(manifest), [], '不允许有任何缺失/不合法字段')
  assert.equal(manifest.formatVersion, 1)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.backupId, created.id)
  assert.equal(manifest.parentBackupId, identity.parentBackupId, '增量链的上一代必须写明')
  assert.equal(manifest.generation, 3)
  assert.equal(manifest.scopeId, 'device-global')
  assert.equal(manifest.snapshotRevision, 7)
  assert.equal(manifest.lastDurableSequence, 42, '覆盖到哪一条已确认写入必须写明')
  assert.deepEqual(manifest.recordCounts, { documents: 2, attachments: 1, bytes: documents.reduce((sum, doc) => sum + Buffer.byteLength(doc.body), 0) + 4 })
  assert.deepEqual(manifest.dependencies, dependencies, '对象间依赖关系写进清单顶层')
  assert.equal(manifest.commitState, 'COMMITTED')
  assert.equal(manifest.encryption.algorithm, 'none')
  assert.equal(manifest.encryption.keyVersion, null, '明文过渡态没有密钥版本（null 而不是编一个）')

  // 对象摘要 + 依赖逐条在场（sha256 都来自真实字节）。
  const objectIds = manifest.objects.map((object) => object.id).sort()
  assert.deepEqual(objectIds, ['file:f-1', 'session:s-1', 'session:s-2'])
  for (const object of manifest.objects) {
    assert.match(object.sha256, /^[0-9a-f]{64}$/, `${object.id} 必须有 sha256`)
  }
  assert.deepEqual(manifest.objects.find((object) => object.id === 'session:s-1').dependsOn, ['file:f-1'])
  assert.deepEqual(manifest.objects.find((object) => object.id === 'session:s-2').dependsOn, [])

  // 字段齐全 + 逐对象核过 + 认证通过 + 归档在 → 才可以标 COMMITTED。
  const decision = manifestCommit.decideManifestCommitState({
    manifest,
    verification: { declaredObjects: manifest.objects.length, checkedObjects: manifest.objects.length, failures: [], authenticationPassed: true },
    archivesPresent: true,
  })
  assert.equal(decision.state, 'COMMITTED', decision.detail)

  // 归属身份缺省时按「未接线退化口径」**照实**写，不伪装成某个账号。
  const { adapter: plainAdapter, fake: plainFake } = setupAdapter()
  const plain = await plainAdapter.createBackupSet({ documents })
  const plainManifest = await readManifest(plainFake, plain.paths.manifest)
  assert.equal(plainManifest.scopeId, 'device-global')
  assert.equal(plainManifest.generation, 1)
  assert.equal(plainManifest.parentBackupId, null, '第一代必须显式 null（不是缺字段）')
  assert.equal(plainManifest.lastDurableSequence, null)
})

// ───────────────────────────────────────────────────────── §8 缺一不 COMMITTED

test('§8 缺一不 COMMITTED：十二个必填字段删掉任意一个都只能 STAGING', async () => {
  const { adapter, fake } = setupAdapter()
  const created = await adapter.createBackupSet({ documents, attachments, identity, dependencies })
  const manifest = await readManifest(fake, created.paths.manifest)
  const verification = {
    declaredObjects: manifest.objects.length,
    checkedObjects: manifest.objects.length,
    failures: [],
    authenticationPassed: true,
  }
  const base = manifestCommit.decideManifestCommitState({ manifest, verification, archivesPresent: true })
  assert.equal(base.state, 'COMMITTED')

  for (const field of manifestCommit.REQUIRED_MANIFEST_FIELDS) {
    const clone = JSON.parse(JSON.stringify(manifest))
    const path = field.split('.')
    if (path.length === 1) {
      delete clone[path[0]]
    } else {
      delete clone[path[0]][path[1]]
    }
    const decision = manifestCommit.decideManifestCommitState({ manifest: clone, verification, archivesPresent: true })
    assert.notEqual(decision.state, 'COMMITTED', `少了 ${field} 还敢标 COMMITTED`)
    assert.ok(decision.missingFields.includes(field), `必须点名缺的是 ${field}（收到 ${decision.missingFields.join(',')}）`)
  }

  // 字段在但取值被改坏（代数 0 / 空 scope / 覆盖序号 0）→ 同样不许 COMMITTED。
  for (const [field, mutate] of [
    ['generation', (clone) => { clone.generation = 0 }],
    ['scopeId', (clone) => { clone.scopeId = '' }],
    ['lastDurableSequence', (clone) => { clone.lastDurableSequence = 0 }],
    ['objects', (clone) => { clone.objects = [] }],
  ]) {
    const clone = JSON.parse(JSON.stringify(manifest))
    mutate(clone)
    const decision = manifestCommit.decideManifestCommitState({ manifest: clone, verification, archivesPresent: true })
    assert.equal(decision.state, 'STAGING', `${field} 的脏值必须被判 STAGING`)
  }
})

// ───────────────────────────────────────────────────────── §9 未验证完 / 认证 / 归档

test('§9 未验证完或未认证或归档不在 → 一律不得标 COMMITTED（「ZIP 存在」不是完成）', async () => {
  const { adapter, fake } = setupAdapter()
  const created = await adapter.createBackupSet({ documents, attachments, identity, dependencies })
  const manifest = await readManifest(fake, created.paths.manifest)
  const total = manifest.objects.length
  const clean = { declaredObjects: total, checkedObjects: total, failures: [], authenticationPassed: true }

  const cases = [
    { name: '对象对账失败', verification: { ...clean, failures: ['hash-mismatch'] }, archivesPresent: true, code: 'objects-unverified' },
    { name: '只核了一半', verification: { ...clean, checkedObjects: total - 1 }, archivesPresent: true, code: 'objects-unverified' },
    { name: '一个都没核', verification: { ...clean, checkedObjects: 0 }, archivesPresent: true, code: 'objects-unverified' },
    { name: '认证没过', verification: { ...clean, authenticationPassed: false }, archivesPresent: true, code: 'authentication-failed' },
    { name: '归档不在（只剩清单）', verification: clean, archivesPresent: false, code: 'archives-missing' },
  ]
  for (const item of cases) {
    const decision = manifestCommit.decideManifestCommitState({
      manifest,
      verification: item.verification,
      archivesPresent: item.archivesPresent,
    })
    assert.equal(decision.state, 'STAGING', `${item.name}：不许 COMMITTED`)
    assert.ok(
      decision.refusals.some((refusal) => refusal.code === item.code),
      `${item.name}：必须报 ${item.code}（收到 ${decision.refusals.map((refusal) => refusal.code).join(',')}）`,
    )
  }

  // 真删掉 ZIP：清单还在、`b-<ts>.zip` 不在 → 列表必须判它不完整（文件存在 ≠ 有效备份的反面）。
  await fake.remove(created.paths.main)
  const listed = await adapter.listBackupSets({ verifyBytes: true })
  const summary = listed.sets.find((set) => set.id === created.id)
  assert.equal(summary.complete, false, '归档不在的备份不许被算成完整')
  assert.ok(summary.problems.length > 0, '必须说清为什么不算有效')

  // 清单里写 STAGING（半成品）→ 解析层直接拒绝，不当有效备份。
  const stagingText = JSON.stringify({ ...manifest, commitState: 'STAGING' })
  const stagingParsed = adapterModule.parseManifest(stagingText)
  assert.equal(stagingParsed.ok, false)
  assert.match(stagingParsed.detail, /还没提交/)
})

// ───────────────────────────────────────────────────────── §10 L5 变更前保护

test('§10 L5：保护点未验证通过时破坏性操作一次都不执行；验证通过才放行', async () => {
  let executed = 0
  const run = async () => {
    executed += 1
    return 'done'
  }
  const unverified = await preChangeGuard.guardDestructiveOperation({
    operation: 'clear-history',
    capturePoint: async () => ({
      backupId: 'b-1',
      commitState: 'COMMITTED',
      declaredObjects: 5,
      verifiedObjects: 4,
      failures: ['object-missing'],
      authenticationPassed: true,
    }),
    runOperation: run,
  })
  assert.equal(unverified.ok, false)
  assert.equal(unverified.problem.code, 'objects-unverified')
  assert.equal(unverified.protectionPointId, 'b-1', '半成品点的 id 也要如实带回')
  assert.equal(executed, 0, '保护点没过 → 破坏性操作一次都不许执行')

  const notCommitted = await preChangeGuard.guardDestructiveOperation({
    operation: 'import-overwrite',
    capturePoint: async () => ({
      backupId: 'b-2',
      commitState: 'STAGING',
      declaredObjects: 2,
      verifiedObjects: 2,
      failures: [],
      authenticationPassed: true,
    }),
    runOperation: run,
  })
  assert.equal(notCommitted.problem.code, 'not-committed')
  assert.equal(executed, 0)

  const unauthenticated = await preChangeGuard.guardDestructiveOperation({
    operation: 'import-overwrite',
    capturePoint: async () => ({
      backupId: 'b-3',
      commitState: 'COMMITTED',
      declaredObjects: 2,
      verifiedObjects: 2,
      failures: [],
      authenticationPassed: false,
    }),
    runOperation: run,
  })
  assert.equal(unauthenticated.problem.code, 'authentication-failed')
  assert.equal(executed, 0)

  const noPoint = await preChangeGuard.guardDestructiveOperation({
    operation: 'pre-restore',
    capturePoint: async () => null,
    runOperation: run,
  })
  assert.equal(noPoint.problem.code, 'no-point')
  assert.equal(executed, 0)

  const captureThrew = await preChangeGuard.guardDestructiveOperation({
    operation: 'pre-restore',
    capturePoint: async () => {
      throw new Error('磁盘满了')
    },
    runOperation: run,
  })
  assert.equal(captureThrew.problem.code, 'capture-failed')
  assert.equal(executed, 0)

  // 验证全过 → 放行，并带回保护点 id（「有回滚点」与「操作成功」是两件事，id 必须一起回来）。
  const allowed = await preChangeGuard.guardDestructiveOperation({
    operation: 'clear-history',
    capturePoint: async () => ({
      backupId: 'b-4',
      commitState: 'COMMITTED',
      declaredObjects: 5,
      verifiedObjects: 5,
      failures: [],
      authenticationPassed: true,
    }),
    runOperation: run,
  })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.protectionPointId, 'b-4')
  assert.equal(allowed.verifiedObjects, 5)
  assert.equal(executed, 1, '只有验证通过后才执行一次')
})
