// [layer: unit | 依赖: 无（纯 Node；只调纯策略函数，不碰文件系统 / IndexedDB / 网络 / 真实时钟） | 耗时: <1s]
//
// P4-d：数据保护「纯策略」收敛到 `packages/core/src/data-protection/` 之后的第一组钉子。
//
// 迁入包内的是**只有判定、没有 IO**的那几块：scope 隔离、快照代保留、manifest 对账、
// 删除合同（墓碑判定）、流式检查点。每条用例都对着一个已经发生过或差点发生的失效：
//
//   §1 scopeIsolation   不同账号的物理键互斥，越权读写一律拒绝（B14）—— 一个账号不能看见 / 删除另一个账号的备份；
//   §2 restoreRetention 「最后一个有效点」与「受保护点」永不清理（DS04）—— 配额再紧也不许把唯一可用的一代删掉；
//   §3 verifySnapshot   缺对象 = 损坏，必须报 object-missing / dangling-reference，绝不 ok:true（DS05）；
//   §4 deletionContract 永久删除 / 注销之后恢复不得复活正文（DS07 / B12）—— 墓碑挡在写回之前；
//   §5 streamCheckpoint 1 秒或 4 KiB 先到者触发落盘（W8-13 / A19）—— 时间以「注入的增量」进入判定，不用 setTimeout。
//
// 两个**注入点**在用例里也是显式的：`verifySnapshot` 的 canonicalize（core 不复制应用层的 canonical 序列化）、
// `decideCheckpoint` 的时间增量（core 不读时钟）。这正是本切片「切断反向依赖」的验收面。
//
//   node --test tests/unit/p4d-protection-policy.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 顺序要求：hook 先装，再动态 import 源码（静态 import 会被提升，那时 .js→.ts 还不成立）。
installTsResolve()

const POLICY = 'packages/core/src/data-protection/policy/'
const scopeIsolation = await loadTsModule(`${POLICY}scopeIsolation.ts`)
const restoreRetention = await loadTsModule(`${POLICY}restoreRetention.ts`)
const verify = await loadTsModule(`${POLICY}verifySnapshot.ts`)
const deletion = await loadTsModule(`${POLICY}deletionContract.ts`)
const coreTypes = await loadTsModule(`${POLICY}types.ts`)
const appTypes = await loadTsModule('src/services/chat/protection/types.ts')
const limits = await loadTsModule('src/services/limits.ts')
// 判定层被 `tests/unit/w8-13-l2-stream-checkpoint.test.mjs` 的源码结构断言钉在 src 路径（阈值单源 limits.ts），
// 所以 core 侧不复制第二份实现 —— 这里验证的就是同一份判定：1 秒 / 4 KiB 先到者。
const checkpoint = await loadTsModule('src/services/chat/protection/streamCheckpoint.ts')

const sha256 = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

// ───────────────────────────────── §1 scope 隔离（B14）

test('§1 scopeIsolation：不同账号的物理键互斥，越权读写一律拒绝', async () => {
  const { scopedKey, assertScopeMatches, createScopedArchive, ScopeIsolationError } = scopeIsolation

  // 物理键带 scope 前缀：两个账号的同名对象是两份字节，不可能互相覆盖。
  assert.equal(scopedKey('acct-A', 'latest.bin'), 'acct-A::latest.bin')
  assert.notEqual(scopedKey('acct-A', 'latest.bin'), scopedKey('acct-B', 'latest.bin'))
  // 试图用 `../` 或 `::` 伪造另一个分区：直接拒（键名里不许有分隔符）。
  assert.throws(() => scopedKey('acct-A', 'acct-B/latest.bin'), (e) => e.code === 'scope-key-invalid')

  // 归档声明的 scope 与当前账号不一致 = 越权，不是「兼容旧数据」。
  assert.throws(
    () => assertScopeMatches('acct-B', 'acct-A'),
    (e) => e instanceof ScopeIsolationError && e.code === 'scope-mismatch'
  )
  // 任一侧未知都拒绝，绝不回落成某个默认账号。
  assert.throws(() => assertScopeMatches(undefined, 'acct-A'), (e) => e.code === 'scope-unknown')
  assert.throws(() => assertScopeMatches('acct-A', null), (e) => e.code === 'scope-unknown')

  // 端口按 scope 分区；本层负责判定「这段读写属于谁」。
  const bytesByKey = new Map()
  let acting = 'acct-A'
  const archive = createScopedArchive(
    {
      async read(scope, name) {
        return bytesByKey.get(`${scope}|${name}`)
      },
      async write(scope, name, bytes) {
        bytesByKey.set(`${scope}|${name}`, bytes)
      },
      async remove(scope, name) {
        bytesByKey.delete(`${scope}|${name}`)
      },
      async list(scope) {
        return [...bytesByKey.keys()]
          .filter((key) => key.startsWith(`${scope}|`))
          .map((key) => key.slice(scope.length + 1))
      },
    },
    { activeScope: () => acting }
  )

  await archive.write('latest.bin', new Uint8Array([1, 2, 3]))
  assert.equal(archive.scopeId(), 'acct-A')

  // A 的字节对 B 不可见；显式声明「这是 B 的归档」再去读 = 越权。
  acting = 'acct-B'
  assert.equal(await archive.read('latest.bin'), undefined)
  await assert.rejects(
    () => archive.readAs('acct-A', 'latest.bin'),
    (e) => e.code === 'scope-mismatch'
  )
  await assert.rejects(
    () => archive.removeAs('acct-A', 'latest.bin'),
    (e) => e.code === 'scope-mismatch'
  )

  // 切回 A：字节还在（B 没删掉、也没读走）。
  acting = 'acct-A'
  assert.deepEqual([...(await archive.read('latest.bin'))], [1, 2, 3])
})

// ───────────────────────────────── §2 保留策略（DS04）

test('§2 restoreRetention：最后一个有效点与受保护点永不清理（配额再紧也一样）', () => {
  const { planRetention } = restoreRetention
  const gen = (backupId, generation, extra = {}) => ({
    backupId,
    generation,
    valid: true,
    nonEmpty: true,
    protected: false,
    bytes: 10,
    ...extra,
  })

  // 受保护点（用户挑的恢复目标 / 手动钉住的那一代）比所有名额都旧，而且配额只够一代 —— 仍然保留。
  const pinned = [
    gen('g1', 1, { protected: true }),
    gen('g2', 2),
    gen('g3', 3),
    gen('g4', 4),
    gen('g5', 5),
  ]
  const tight = planRetention(pinned, { keepRecent: 2, quotaBytes: 20 })
  assert.ok(tight.keep.includes('g1'), '受保护点不得因配额被淘汰')
  assert.ok(tight.keep.includes('g5'), '最后一个有效非空点不得被淘汰')
  assert.equal(tight.overQuota, false, '只留得住「受保护 + 最后有效点」时不算超配额')
  assert.deepEqual(tight.drop, ['g2', 'g3', 'g4'], '可淘汰的是中间那些普通代')

  // 「最后一个有效非空点」独立于「最近 N 代」：最新那代是空的（nonEmpty:false）时，
  // 允许淘汰它，但不许连带淘汰上一代有效正文。
  const trailingEmpty = [gen('g1', 1), gen('g2', 2), gen('g3', 3, { nonEmpty: false })]
  const keepLast = planRetention(trailingEmpty, { keepRecent: 1, quotaBytes: 10 })
  assert.deepEqual(keepLast.keep, ['g2'], '最后一个有效非空点是 g2，配额只够一代时留下的必须是它')
  assert.ok(keepLast.drop.includes('g3'), '空的最后一代不占「最后有效点」的名额')
  assert.deepEqual(keepLast.reasons.g2, ['last-valid-nonempty'])

  // 所有保留理由都不可淘汰（全受保护）时，配额只能报 overQuota 让调用方失败关闭 —— 不许硬删。
  const allPinned = [gen('g1', 1, { protected: true }), gen('g2', 2, { protected: true })]
  const stuck = planRetention(allPinned, { keepRecent: 0, quotaBytes: 1 })
  assert.equal(stuck.overQuota, true, '留不住的必须如实报 overQuota，不能悄悄删掉受保护点')
  assert.deepEqual(stuck.drop, [])
})

// ───────────────────────────────── §3 对账失败关闭（DS05）

const manifestOf = (objects, recordCounts) => {
  const base = {
    formatVersion: coreTypes.SNAPSHOT_FORMAT_VERSION,
    schemaVersion: 12,
    backupId: 'b1',
    parentBackupId: null,
    generation: 1,
    scopeId: 'acct-A',
    sourceAppVersion: 'p4d',
    createdAt: 1,
    snapshotRevision: 1,
    lastDurableSequence: null,
    recordCounts: { sessions: 0, messages: 0, files: 0, assets: 0, ...recordCounts },
    objects,
    encryption: { algorithm: 'none', keyVersion: null },
    verification: { state: 'committed' },
    manifestSha256: '',
  }
  // 用例自己按同一个 canonicalize 端口算摘要：core 不内置 canonical 序列化，摘要由注入的实现算。
  return { ...base, manifestSha256: sha256(JSON.stringify({ ...base, manifestSha256: '' })) }
}
const entryOf = (id, kind, bytes, dependsOn = []) => ({
  id,
  kind,
  byteLength: bytes.length,
  sha256: sha256(bytes),
  dependsOn,
})
// 注入点（core 侧 `VerifyOptions.canonicalize`）：纯 Node 下用一个确定性的序列化即可。
const canonicalize = (value) => Buffer.from(JSON.stringify(value))

test('§3 verifySnapshot：缺对象必须报损坏，绝不返回成功（DS05）', async () => {
  const sessionBytes = Buffer.from('session-body')
  const fileBytes = Buffer.from('file-bytes')

  // 正常路径的对照：两个对象都在 → ok:true（否则下面的 not-ok 断言没有意义）。
  const healthy = manifestOf(
    [entryOf('session:s1', 'session', sessionBytes, ['file:f1']), entryOf('file:f1', 'file', fileBytes)],
    { sessions: 1, files: 1 }
  )
  const stored = new Map([
    ['session:s1', new Uint8Array(sessionBytes)],
    ['file:f1', new Uint8Array(fileBytes)],
  ])
  const port = {
    async readObject(_backupId, objectId) {
      return stored.get(objectId)
    },
  }
  const ok = await verify.verifySnapshot(healthy, port, { hash: async (data) => sha256(data), canonicalize })
  assert.equal(ok.ok, true, '对象齐全 + 摘要对得上时必须通过')
  assert.equal(ok.checkedObjects, 2)

  // 缺对象 ≡ 损坏：被引用但读不回来的对象不许当「刚好空」。
  stored.delete('file:f1')
  const missing = await verify.verifySnapshot(healthy, port, { hash: async (data) => sha256(data), canonicalize })
  assert.equal(missing.ok, false, '缺对象必须失败关闭')
  assert.ok(
    missing.failures.some((failure) => failure.code === 'object-missing'),
    `缺对象必须报 object-missing，实际：${JSON.stringify(missing.failures)}`
  )

  // dangling reference：依赖了一个既不在 objects 也没登记进 missingObjects 的 id。
  const dangling = manifestOf([entryOf('session:s1', 'session', sessionBytes, ['file:f9'])], { sessions: 1 })
  const danglingPort = {
    async readObject() {
      return new Uint8Array(sessionBytes)
    },
  }
  const result = await verify.verifySnapshot(dangling, danglingPort, {
    hash: async (data) => sha256(data),
    canonicalize,
  })
  assert.equal(result.ok, false, '悬空引用必须失败关闭')
  assert.ok(
    result.failures.some((failure) => failure.code === 'dangling-reference'),
    `悬空引用必须报 dangling-reference，实际：${JSON.stringify(result.failures)}`
  )
})

// ───────────────────────────────── §4 删除合同：恢复不复活（DS07 / B12）

test('§4 deletionContract：永久删除 / 注销之后恢复不得复活正文（DS07）', () => {
  const {
    objectTombstone,
    planAccountErasure,
    evaluateRestoreGate,
    assertRestoreAllowed,
    DeletionContractError,
  } = deletion

  const base = {
    activeScopeId: 'acct-A',
    archiveScopeId: 'acct-A',
    objectIds: ['session:s1'],
    generations: [{ backupId: 'g1', keyVersion: null }],
    availableKeyVersions: [],
  }

  // 对照：没有墓碑 → 放行（否则「被拒」可能只是别的原因）。
  const allowed = evaluateRestoreGate({ ...base, tombstones: [] })
  assert.equal(allowed.allowed, true)
  assert.deepEqual(allowed.restoredObjectIds, ['session:s1'])

  // 对象级墓碑：归档里还带着这份正文，恢复时必须逐对象丢弃，且整次恢复被拒。
  const afterDelete = evaluateRestoreGate({
    ...base,
    tombstones: [
      objectTombstone({ objectId: 'session:s1', reason: 'session-delete', deletedAt: 100, scopeId: 'acct-A' }),
    ],
  })
  assert.equal(afterDelete.allowed, false, '已永久删除的对象不得恢复')
  assert.deepEqual(afterDelete.droppedObjectIds, ['session:s1'])
  assert.deepEqual(afterDelete.restoredObjectIds, [])
  assert.ok(afterDelete.reasons.includes('restore-point-erased'))
  assert.throws(
    () => assertRestoreAllowed(afterDelete),
    (e) => e instanceof DeletionContractError && e.code === 'restore-point-erased'
  )

  // 注销（scope 级墓碑）：整账号擦除后，谁的归档都进不来 —— 即使归档本身「完整」。
  const erasure = planAccountErasure({ scopeId: 'acct-A', deletedAt: 200, objectIds: ['session:s1'], keyVersions: [] })
  const afterErasure = evaluateRestoreGate({ ...base, tombstones: erasure.tombstones })
  assert.equal(afterErasure.allowed, false)
  assert.ok(afterErasure.reasons.includes('scope-erased'))

  // 别的账号的墓碑不影响本账号（否则一个账号注销会毁掉另一个账号的备份）。
  const otherScope = evaluateRestoreGate({
    ...base,
    tombstones: [
      objectTombstone({ objectId: 'session:s1', reason: 'session-delete', deletedAt: 300, scopeId: 'acct-B' }),
    ],
  })
  assert.equal(otherScope.allowed, true, '跨账号的墓碑不得波及本账号')
})

// ───────────────────────────────── §5 流式检查点（W8-13 / A19）

test('§5 streamCheckpoint：1 秒或 4 KiB 先到者触发（时间由注入的增量驱动）', () => {
  const { decideCheckpoint, decideForcedCheckpoint, noCheckpointProgress, DEFAULT_CHECKPOINT_THRESHOLDS } = checkpoint

  // 阈值单源：判定模块的默认值必须等于 limits.ts 的 1000ms / 4096B。
  assert.deepEqual(DEFAULT_CHECKPOINT_THRESHOLDS, {
    ms: limits.STREAM_CHECKPOINT_MS,
    bytes: limits.STREAM_CHECKPOINT_BYTES,
  })
  assert.equal(DEFAULT_CHECKPOINT_THRESHOLDS.ms, 1000)
  assert.equal(DEFAULT_CHECKPOINT_THRESHOLDS.bytes, 4096)

  // 注入的 clock：判定只吃「距上次判定的毫秒增量」，本用例自己推进时间，不用 setTimeout。
  let now = 0
  let lastDecisionAt = 0
  let counters = noCheckpointProgress()
  const onDelta = (bytes, advanceMs) => {
    now += advanceMs
    const decision = decideCheckpoint(counters, { bytes, elapsedMs: now - lastDecisionAt })
    if (decision.write) {
      lastDecisionAt = now
    }
    counters = decision.counters
    return decision
  }

  // 慢速小包：999ms + 少量字节 → 不落盘；再过 1ms 攒满 1 秒 → 按时间触发。
  assert.equal(onDelta(50, 999).write, false, '999ms / 不足 4 KiB 时不落盘')
  const byMs = onDelta(50, 1)
  assert.equal(byMs.write, true, '1 秒先到就要落盘')
  assert.equal(byMs.reason, 'ms')
  assert.deepEqual(byMs.counters, { pendingMs: 0, pendingBytes: 0 }, '落盘后累计量清零')

  // 大块先到：一次灌进 4 KiB，时间只过了 100ms → 按字节触发，不等 1 秒。
  counters = noCheckpointProgress()
  now = 0
  lastDecisionAt = 0
  const byBytes = onDelta(limits.STREAM_CHECKPOINT_BYTES, 100)
  assert.equal(byBytes.write, true, '4 KiB 先到就要落盘')
  assert.equal(byBytes.reason, 'bytes')

  // 结束 / 停止时的强制落盘：还有未落盘字节就写一次，没有就不写（不做无收益的 IO）。
  assert.equal(decideForcedCheckpoint(noCheckpointProgress()).write, false)
  const forced = decideForcedCheckpoint({ pendingMs: 120, pendingBytes: 7 })
  assert.equal(forced.write, true)
  assert.equal(forced.reason, 'forced')
})

// ───────────────────────────────── 迁移等值：包内副本不得与应用层真源漂移

test('§6 迁移等值：core 侧的常量/类型口径与 src 侧真源一致（只读断言，不改真源）', () => {
  // 快照格式版本与限额：core 带了副本，值必须与应用层完全一致，否则同一次备份两边判不同结果。
  assert.equal(coreTypes.SNAPSHOT_FORMAT_VERSION, appTypes.SNAPSHOT_FORMAT_VERSION)
  assert.deepEqual(coreTypes.DEFAULT_SNAPSHOT_LIMITS, appTypes.DEFAULT_SNAPSHOT_LIMITS)
  // 加密算法清单（原在 snapshotCrypto.ts）：明文 + 密封两种，拼写必须一致。
  assert.deepEqual([...coreTypes.SNAPSHOT_ENCRYPTION_ALGORITHMS], ['none', 'AES-256-GCM'])
})
