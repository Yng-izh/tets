// [layer: unit | 依赖: 无（纯 Node；本文件只调纯函数，不碰文件系统 / IndexedDB / 网络） | 耗时: <1s]
//
// W13-07 子项 A：备份保留策略（上游 #993 / #1005 / #1006）。
//
// 钉住五件必须成立的事：
//   §1 常量口径：手动/自动 3 + 安全备份 2 = 5（不是「5 份里随便挑 5 份」）；
//   §2 0 / 3 / 5 / 7 份穷举：名额内全留、超额删**最旧**，两个桶各自独立记名额；
//   §3 时间戳损坏（NaN）**不占最新保护位**：它必须是被删的那一个，而不是把真最新的挤出去；
//   §4 `protectIds`（本次恢复目标）**永不被删**，且不占名额 —— 否则「从 A 恢复」之后清理把 A 删掉，
//      下一次就没得恢复了（#1005）；
//   §5 空库 / 丢库时安全备份**不挡死恢复**（#993）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-07-retention.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 顺序要求：hook 先装，再动态 import 源码（静态 import 会被提升，那时 .js→.ts 还不成立）。
installTsResolve()

const {
  planRetention,
  requiresSafetyBackupBeforeRestore,
  isUsableTimestamp,
  KEEP_MANUAL_DEFAULT,
  KEEP_SAFETY_DEFAULT,
  MAX_TOTAL_BACKUPS,
} = await loadTsModule('src/features/data-protection/retention.ts')

/** 造一条备份记录；`at` 传 'nan' 表示时间戳损坏。 */
const entry = (id, kind, at) => ({ id, kind, createdAt: at === 'nan' ? Number.NaN : at })

test('§1 常量：手动/自动 3 份 + 恢复前安全备份 2 份 = 总上限 5', () => {
  assert.equal(KEEP_MANUAL_DEFAULT, 3, '上游口径是「手动/自动备份保留最新 3 份」')
  assert.equal(KEEP_SAFETY_DEFAULT, 2, '上游口径是「恢复前安全备份另外保留 K = 2 份」')
  assert.equal(MAX_TOTAL_BACKUPS, 5, '3 + 2 = 5，两个桶各自记名额')
})

test('§2 穷举：0 份 → 无保留无删除（不报错、不造出一条假的 keep）', () => {
  const plan = planRetention({ entries: [] })
  assert.deepEqual(plan.keep, [])
  assert.deepEqual(plan.remove, [])
  assert.deepEqual(plan.reasons, {})
})

test('§2 穷举：3 份手动备份全部在名额内 → 全留', () => {
  const plan = planRetention({
    entries: [entry('m1', 'manual', 1000), entry('m2', 'manual', 2000), entry('m3', 'manual', 3000)],
  })
  assert.deepEqual(plan.keep, ['m3', 'm2', 'm1'], 'keep 是新→旧')
  assert.deepEqual(plan.remove, [])
  assert.deepEqual(plan.reasons.m3, ['newest-manual'])
})

test('§2 穷举：5 份（3 手动 + 2 安全）正好等于上限 → 一份都不删', () => {
  const plan = planRetention({
    entries: [
      entry('m1', 'manual', 1000),
      entry('m2', 'manual', 2000),
      entry('m3', 'manual', 3000),
      entry('s1', 'safety', 1500),
      entry('s2', 'safety', 2500),
    ],
  })
  assert.equal(plan.keep.length, MAX_TOTAL_BACKUPS, '5 份正好顶到 3 + 2')
  assert.deepEqual(plan.remove, [], '满额但不超额：不许提前删')
  assert.deepEqual([...plan.keep].sort(), ['m1', 'm2', 'm3', 's1', 's2'])
})

test('§2 穷举：7 份（4 手动 + 3 安全）→ 删最旧的各一份，留 3 + 2', () => {
  const plan = planRetention({
    entries: [
      entry('m1', 'manual', 1000),
      entry('s1', 'safety', 1100),
      entry('m2', 'manual', 1200),
      entry('s2', 'safety', 1300),
      entry('m3', 'manual', 1400),
      entry('s3', 'safety', 1500),
      entry('m4', 'manual', 1600),
    ],
  })
  assert.deepEqual(plan.keep, ['m4', 's3', 'm3', 's2', 'm2'], '两个桶各按自己的名额取最新，整体新→旧')
  assert.deepEqual(plan.remove, ['m1', 's1'], '删的是两个桶里各自最旧的那份')
  assert.equal(plan.keep.length + plan.remove.length, 7)
  // 名额是**每桶独立**的：安全备份不许吃掉手动的 3 个名额，反之亦然。
  assert.deepEqual(plan.keep.filter((id) => id.startsWith('m')), ['m4', 'm3', 'm2'])
  assert.deepEqual(plan.keep.filter((id) => id.startsWith('s')), ['s3', 's2'])
})

test('§3 NaN 时间戳不占最新保护位：3 份正常 + 1 份 NaN → 删的是 NaN 那一份', () => {
  const plan = planRetention({
    entries: [
      entry('m1', 'manual', 1000),
      entry('m2', 'manual', 2000),
      entry('m3', 'manual', 3000),
      entry('broken', 'manual', 'nan'),
    ],
  })
  assert.deepEqual(plan.keep, ['m3', 'm2', 'm1'], 'NaN 不许把真最新的挤出去')
  assert.deepEqual(plan.remove, ['broken'])
  assert.deepEqual(plan.reasons.broken, ['timestamp-unusable'])
  // 负向对照：如果实现拿 Number.isFinite 之外的东西当「可用」，NaN 会排进前 3，m1 被删。
  assert.ok(!plan.remove.includes('m1'), '负向对照：正常备份不能被 NaN 顶掉')
})

test('§3 全是 NaN 时也不崩：一份名额都分不出去，全部进 remove（不是静默保留）', () => {
  const plan = planRetention({
    entries: [entry('a', 'manual', 'nan'), entry('b', 'manual', 'nan'), entry('c', 'safety', 'nan')],
  })
  assert.deepEqual(plan.keep, [])
  assert.deepEqual([...plan.remove].sort(), ['a', 'b', 'c'])
  assert.ok(plan.remove.every((id) => plan.reasons[id].includes('timestamp-unusable')))
  assert.equal(isUsableTimestamp(Number.NaN), false)
  assert.equal(isUsableTimestamp(0), true)
})

test('§4 protectIds 命中不被删：受保护的是最旧那份（超出名额）也照留，且不挤掉正常名额', () => {
  const plan = planRetention({
    entries: [
      entry('m1', 'manual', 1000),
      entry('s1', 'safety', 1100),
      entry('m2', 'manual', 1200),
      entry('s2', 'safety', 1300),
      entry('m3', 'manual', 1400),
      entry('s3', 'safety', 1500),
      entry('m4', 'manual', 1600),
    ],
    // 「用户点了从 m1 恢复」：m1 本来该被删掉。
    protectIds: ['m1'],
  })
  assert.ok(plan.keep.includes('m1'), '本次恢复目标绝不能被清理掉（#1005）')
  assert.deepEqual(plan.reasons.m1, ['protected'])
  // 保护不占名额：m2 / m3 / m4 仍然要留，不能因为多留了 m1 就再删一份正常备份。
  assert.deepEqual(
    plan.keep.filter((id) => id.startsWith('m')),
    ['m4', 'm3', 'm2', 'm1']
  )
  assert.deepEqual(plan.remove, ['s1'], '除了被保护的 m1，超额的只剩 s1')
})

test('§4 受保护的是一份 NaN 时间的备份 → 也必须留（保护优先于「时间不可用就删」）', () => {
  const plan = planRetention({
    entries: [entry('m1', 'manual', 1000), entry('broken', 'manual', 'nan')],
    protectIds: ['broken'],
  })
  assert.deepEqual(plan.keep, ['m1', 'broken'], '名额内的正常备份 + 受保护的损坏备份都留')
  assert.deepEqual(plan.reasons.broken, ['protected'])
  assert.deepEqual(plan.remove, [])
})

test('§4 protectIds 指向不存在的 id 不产生幽灵条目', () => {
  const plan = planRetention({ entries: [entry('m1', 'manual', 1000)], protectIds: ['nope'] })
  assert.deepEqual(plan.keep, ['m1'])
  assert.deepEqual(plan.remove, [])
  assert.equal('nope' in plan.reasons, false, '目录里没有的 id 不许凭空出现在判定表里')
})

test('§2 名额可下调到 0：keepManual 0 → 手动桶一份不留（只留安全备份）', () => {
  const plan = planRetention({
    entries: [entry('m1', 'manual', 1000), entry('s1', 'safety', 2000)],
    keepManual: 0,
  })
  assert.deepEqual(plan.keep, ['s1'])
  assert.deepEqual(plan.remove, ['m1'])
  assert.deepEqual(plan.reasons.m1, ['over-manual-quota'])
})

test('§2 脏输入不放大保留：重复 id 只算一次、非法 kind 当 manual、非法名额回落默认值', () => {
  const plan = planRetention({
    entries: [
      entry('m1', 'manual', 1000),
      entry('m1', 'manual', 9000),
      { id: 'x', kind: 'something-else', createdAt: 500 },
      { id: '', kind: 'manual', createdAt: 100 },
      null,
    ],
    keepManual: 1,
    keepSafety: -3,
  })
  assert.equal(plan.keep.filter((id) => id === 'm1').length, 1, '同一个 id 不许出现两次')
  assert.equal(plan.reasons.m1.includes('newest-manual'), true)
  assert.ok(plan.reasons.x.includes('over-manual-quota'), '未知 kind 按 manual 处理（宁可早点淘汰）')
  assert.equal('' in plan.reasons, false, '空 id 直接丢弃，不进判定表')

  // 非法名额回落默认值（3 / 2），不是「0 份全删」那种把用户备份清空的行为。
  const fallback = planRetention({
    entries: [1, 2, 3, 4].map((n) => entry(`m${n}`, 'manual', n * 1000)),
    keepManual: Number.NaN,
    keepSafety: -3,
  })
  assert.deepEqual(fallback.keep, ['m4', 'm3', 'm2'], 'NaN 名额按默认 3 处理')
})

test('§5 空库 / 丢库时安全备份不挡死恢复（#993）', () => {
  const empty = requiresSafetyBackupBeforeRestore({ capturableObjects: 0, datastoreReadable: true })
  assert.equal(empty.required, false, '空库没有数据可备份：不能卡在「必须先备份」上')
  assert.equal(empty.reason, 'datastore-empty')
  assert.match(empty.detail, /空/)

  const lost = requiresSafetyBackupBeforeRestore({ capturableObjects: 0, datastoreReadable: false })
  assert.equal(lost.required, false, '丢库更要能恢复：先备份会直接死锁')
  assert.equal(lost.reason, 'datastore-unreadable')

  // 负向对照：有数据就必须先备份 —— 否则这条闸等于关掉了。
  const withData = requiresSafetyBackupBeforeRestore({ capturableObjects: 12, datastoreReadable: true })
  assert.equal(withData.required, true)
  assert.equal(withData.reason, 'capture-needed')
})

test('纯函数性质：同一输入两次调用结果完全一致（不依赖 Date / 随机 / sort 稳定性）', () => {
  const input = {
    entries: [
      entry('m1', 'manual', 1000),
      entry('m2', 'manual', 1000),
      entry('m3', 'manual', 2000),
      entry('s1', 'safety', 1000),
      entry('s2', 'safety', 'nan'),
    ],
  }
  assert.deepEqual(planRetention(input), planRetention(input))
  assert.deepEqual(planRetention(input).keep, ['m3', 'm1', 'm2', 's1'])
})
