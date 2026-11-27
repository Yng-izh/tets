// [layer: unit | 依赖: fake-indexeddb（devDependencies；缺失即失败，不 skip）| 耗时: <5s]
// P3-f B07：受保护点、有效引用计数、配额淘汰；并钉住 D6 已有保留行为（最近 2 代 + 最后一个非空点，最多 3 代）不回退。
// 纯规则部分不依赖 IDB；IDB 部分证明 commit 剪枝真的读了受保护标记。fake-indexeddb 非真机，真实配额 NOT_RUN。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3f-retention-protected.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dumpProtection, guardFor, reset, seedLive } from '../helpers/p3f-env.mjs'
import { loadRestore, retentionGuard, withDeps } from '../helpers/p3f-restore-env.mjs'

const { planRetention, refCounts } = await import('../../src/services/chat/protection/restoreRetention.ts')

const g = (n, over = {}) => ({ backupId: `g${n}`, generation: n, valid: true, nonEmpty: true, protected: false, bytes: 10, ...over })
const plan = (gens, opts = { keepRecent: 2 }) => planRetention(gens, opts)

test('D6 行为不回退：最近 2 代 + 最后一个非空点；常规只留 2 代', () => {
  assert.deepEqual(plan([g(1), g(2), g(3)]).drop, ['g1'])
  const p = plan([g(1), g(2, { nonEmpty: false }), g(3, { nonEmpty: false }), g(4, { nonEmpty: false }), g(5, { nonEmpty: false })])
  assert.deepEqual(p.keep.sort(), ['g1', 'g4', 'g5'], '空点不能挤掉唯一非空点；总数 ≤ 3')
  assert.deepEqual(plan([]).keep, [])
})

test('受保护点：不被淘汰，且不占用「最近 N 代」名额', () => {
  const p = plan([g(1, { protected: true }), g(2), g(3), g(4)])
  assert.deepEqual(p.keep.sort(), ['g1', 'g3', 'g4'])
  assert.deepEqual(p.drop, ['g2'])
  assert.ok(p.reasons.g1.includes('protected'))
  const neg = plan([g(1), g(2), g(3), g(4)])
  assert.deepEqual(neg.drop.sort(), ['g1', 'g2'], '负控：不受保护时 g1 会被淘汰')
})

test('永不淘汰最后一个有效非空点：较新的点无效/为空也一样', () => {
  const p = plan([g(1), g(2, { valid: false }), g(3, { valid: false }), g(4, { nonEmpty: false, valid: false })])
  assert.ok(p.keep.includes('g1'))
  assert.deepEqual(p.drop.sort(), ['g2', 'g3', 'g4'], '无效且未保护的点可淘汰')
  assert.ok(plan([g(1, { protected: true, valid: false }), g(2)]).keep.includes('g1'), '用户保护的无效点也保留（只读证据）')
})

test('有效引用计数：被保留点依赖的旧点不得淘汰（依赖链），链断开后才可淘汰', () => {
  const gens = [g(1), g(2, { dependsOn: ['g1'] }), g(3, { dependsOn: ['g2'] }), g(4, { dependsOn: ['g3'] })]
  assert.deepEqual(refCounts(gens), { g1: 1, g2: 1, g3: 1, g4: 0 })
  assert.deepEqual(plan(gens).drop, [], '整条链都被引用')
  assert.deepEqual(plan([g(1), g(2, { dependsOn: ['g1'] }), g(3), g(4)]).drop.sort(), ['g1', 'g2'], '链头 g2 不被保留时，g1 随之可淘汰')
  assert.deepEqual(plan([g(1), g(2, { valid: false, dependsOn: ['g1'] }), g(3), g(4)]).drop.sort(), ['g1', 'g2'],
    '无效点的引用不计入有效引用')
  assert.deepEqual(plan([g(1), g(2, { dependsOn: ['g9'] }), g(3)]).drop, ['g1'], '指向不存在对象的引用被忽略')
})

test('配额：超限先淘汰最旧的非受保护点；永不淘汰受保护点与最后一个非空点；仍超限则标 overQuota', () => {
  const gens = [g(1), g(2), g(3), g(4)]
  assert.equal(plan(gens, { keepRecent: 2, quotaBytes: 25 }).overQuota, false)
  const mid = plan(gens, { keepRecent: 2, quotaBytes: 15 })
  assert.deepEqual(mid.keep, ['g4'])
  assert.equal(mid.overQuota, false)
  const tight = plan(gens, { keepRecent: 2, quotaBytes: 5 })
  assert.deepEqual(tight.keep, ['g4'], '最后一个有效非空点不可淘汰')
  assert.equal(tight.overQuota, true, '仍超限 → 调用方必须失败关闭/提示，而不是删用户数据')
  const prot = plan([g(1, { protected: true }), g(2), g(3)], { keepRecent: 2, quotaBytes: 5 })
  assert.deepEqual(prot.keep.sort(), ['g1', 'g3'])
  assert.equal(prot.overQuota, true)
})

test('确定性：输入顺序不影响结果', () => {
  const a = [g(1, { protected: true }), g(2), g(3), g(4, { nonEmpty: false })]
  assert.deepEqual(plan([...a].reverse()), plan(a))
})

const clearGuard = () => retentionGuard('clear-history')(async () => {})
const setProtected = (id, v) => withDeps((d) => d.catalog.setProtected(id, v))

test('IDB：受保护快照扛过多次 commit 剪枝；取消保护后下一次剪枝才淘汰', async () => {
  await reset()
  await seedLive()
  await clearGuard()
  const first = (await dumpProtection()).gens[0].backupId
  await setProtected(first, true)
  for (let i = 0; i < 4; i += 1) { await clearGuard() }
  let gens = (await dumpProtection()).gens
  assert.ok(gens.some((x) => x.backupId === first && x.protected === true), `受保护点仍在：${gens.map((x) => x.generation)}`)
  assert.equal(gens.length, 3, '2 个最近代 + 1 个受保护点')
  await setProtected(first, false)
  await clearGuard()
  gens = (await dumpProtection()).gens
  assert.ok(!gens.some((x) => x.backupId === first), '取消保护后按常规规则淘汰')
})

test('IDB：未保护时 D6 行为不变（3 次破坏性操作后只剩 2 代）；对象随代一并删除', async () => {
  await reset()
  await seedLive()
  for (let i = 0; i < 3; i += 1) { await clearGuard() }
  const { gens, objects } = await dumpProtection()
  assert.deepEqual(gens.map((x) => x.generation), [2, 3])
  assert.equal(Object.keys(objects).length, 2 * 5)
})

const quotaGuard = (quotaBytes, liveOver) => guardFor('clear-history', {
  open: async () => {
    const m = await loadRestore()
    const b = await m.openRetentionGuardBackends({ quotaBytes })
    return liveOver ? { ...b, readLiveCounts: async () => ({ ...(await b.readLiveCounts()), ...liveOver }) } : b
  },
})

test('IDB 配额：超限且无可淘汰点 → 新代不提交、旧点原样、破坏性操作不执行（失败关闭）', async () => {
  await reset()
  await seedLive()
  await clearGuard() // gen1（完整副本，约 70KB 附件）
  const before = await dumpProtection()
  let ran = false
  await assert.rejects(quotaGuard(1)(async () => { ran = true }), (e) => e.name === 'QuotaExceededError')
  assert.equal(ran, false)
  assert.deepEqual(await dumpProtection(), before, '旧点与对象原样，暂存代已清')
  await assert.doesNotReject(quotaGuard(10_000_000)(async () => {}), '负控：配额充足时同一操作成功')
})

test('IDB 配额：可淘汰的旧非保护点先被淘汰；受保护点不动', async () => {
  await reset()
  await seedLive()
  await clearGuard(); await clearGuard()
  const [g1] = (await dumpProtection()).gens
  await setProtected(g1.backupId, true)
  const one = (await dumpProtection()).gens[1].manifest.objects.reduce((s, o) => s + o.byteLength, 0)
  await quotaGuard(one * 2 + 10)(async () => {}) // 3 个点放不下 → 淘汰最旧的非保护点
  const gens = (await dumpProtection()).gens
  assert.deepEqual(gens.map((x) => x.generation), [1, 3], `受保护 gen1 与新 gen3 在，gen2 被淘汰：${gens.map((x) => x.generation)}`)
})

test('F3 变异杀手：验证失败（现场计数不符）时旧有效点不被提前淘汰', async () => {
  await reset()
  await seedLive()
  await clearGuard(); await clearGuard()
  const before = await dumpProtection()
  await assert.rejects(quotaGuard(undefined, { sessions: 99 })(async () => {}))
  assert.deepEqual(await dumpProtection(), before)
})

test('有效引用计数：无效点的引用不计入（变异杀手）', () => {
  assert.deepEqual(refCounts([g(1), g(2, { valid: false, dependsOn: ['g1'] })]), { g1: 0, g2: 0 })
  assert.deepEqual(refCounts([g(1), g(2, { dependsOn: ['g1', 'g1', 'gX'] })]), { g1: 1, g2: 0 }, '重复引用只算一次，悬空引用忽略')
})

test('IDB 提交事务原子：剪枝中途失败 → 整个提交（含 committed 标记与已做的剪枝）回滚', async () => {
  await reset()
  await seedLive()
  await clearGuard(); await clearGuard()
  const before = await dumpProtection()
  const proto = IDBObjectStore.prototype
  const orig = proto.delete
  proto.delete = function (...a) { if (this.name === 'objects') { throw new Error('prune boom') } return orig.apply(this, a) }
  try { await assert.rejects(clearGuard()) } finally { proto.delete = orig }
  const after = await dumpProtection()
  assert.deepEqual(after.gens.filter((x) => x.state === 'committed'), before.gens, '旧代记录原样（未被剪枝，未多出 committed 新代）')
  for (const k of Object.keys(before.objects)) { assert.equal(after.objects[k], before.objects[k], `对象 ${k} 仍在`) }
})
