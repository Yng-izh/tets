// [layer: unit | 依赖: 无 | 耗时: <1s]
// W8-14：永久删除 / 注销擦除合同 + 多账号 scope 隔离（10 §5.6、DS06 / DS07、B12 / B14）。
//
// 每条防护都配一条负向对照：去掉墓碑校验 / 换成未擦除的密钥版本 / 换回正确 scope 之后，
// 同一个用例必须翻转结论。只断言 happy path 的话，「恒为真」的空实现也能全绿。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-14-deletion-scope-guard.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
const del = await import('../../src/services/chat/protection/deletionContract.ts')
const iso = await import('../../src/services/chat/protection/scopeIsolation.ts')

/** 一份「旧归档」的字节替身：用来证明正文有没有被装回来，而不只是看对象 id 列表。 */
const archived = new Map([
  ['session:s1', '注销前的保密正文'],
  ['file:f1', 'f1 附件字节'],
  ['session:s2', 's2 的普通闲聊'],
])
const restoreContent = (verdict) => verdict.restoredObjectIds.map((id) => archived.get(id))

/** 对象图：s1 与 s2 共享资源 a1；f-orphan 指向任何人都不引用它。 */
const graph = () => ({
  sessions: [
    { id: 's1', files: ['f1'], assets: ['a1'] },
    { id: 's2', files: ['f2'], assets: ['a1'] },
  ],
  fileIds: ['f1', 'f2', 'f-orphan'],
  assetIds: ['a1'],
})

const makePort = () => {
  const store = new Map()
  return {
    store,
    async read(scope, name) {
      return store.get(`${scope}::${name}`)
    },
    async write(scope, name, bytes) {
      store.set(`${scope}::${name}`, bytes)
    },
    async remove(scope, name) {
      store.delete(`${scope}::${name}`)
    },
    async list(scope) {
      const prefix = `${scope}::`
      return [...store.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
    },
  }
}

// ───────────────────────── 一、删除：墓碑 + 引用闭包回收 ─────────────────────────

test('删会话：只被它引用的附件与孤儿字节被回收，仍被别的会话引用的资源必须留下', () => {
  const plan = del.planReferenceClosureReclaim({ ...graph(), deleteSessionIds: ['s1'], scopeId: 'acct-A', deletedAt: 1000 })
  assert.deepEqual(plan.removedSessions, ['s1'])
  assert.deepEqual(plan.removedFiles, ['f-orphan', 'f1'])
  assert.deepEqual(plan.removedAssets, [])
  assert.deepEqual(plan.retainedAssets, ['a1'], 's2 还引用 a1：不能因为挂在被删会话上就删掉别人的数据')

  const byId = new Map(plan.tombstones.map((tombstone) => [tombstone.objectId, tombstone]))
  assert.deepEqual([...byId.keys()].sort(), ['file:f-orphan', 'file:f1', 'session:s1'])
  assert.equal(byId.get('session:s1').reason, 'session-delete')
  assert.equal(byId.get('file:f1').reason, 'reference-collect')
  assert.equal(byId.get('session:s1').scopeId, 'acct-A')
  assert.deepEqual([...byId.get('session:s1').collected], ['asset:a1', 'file:f1'], '墓碑要能说清带走了什么')

  // 负向对照：换成删 s2，f1 必须留下 —— 证明回收是按「存活引用闭包」算的，不是见到就删。
  const other = del.planReferenceClosureReclaim({ ...graph(), deleteSessionIds: ['s2'], scopeId: 'acct-A', deletedAt: 1000 })
  assert.equal(other.removedFiles.includes('f1'), false)
  assert.deepEqual(other.removedFiles, ['f-orphan', 'f2'])
  assert.deepEqual(other.retainedAssets, ['a1'])
})

test('要求删除但图里不存在的会话：照样留墓碑（防止将来恢复旧归档把它带回来）', () => {
  const plan = del.planReferenceClosureReclaim({ ...graph(), deleteSessionIds: ['s-ghost'], scopeId: 'acct-A', deletedAt: 1000 })
  assert.deepEqual(plan.unknownSessionIds, ['s-ghost'])
  assert.ok(plan.tombstones.some((tombstone) => tombstone.objectId === 'session:s-ghost'))
  // 负向对照：不删除任何东西必须显式报错，不能「静默成功」让调用方以为删了
  assert.throws(
    () => del.planReferenceClosureReclaim({ ...graph(), deleteSessionIds: [], scopeId: 'acct-A', deletedAt: 1000 }),
    (err) => err.code === 'empty-batch'
  )
})

test('注销擦除计划：scope 墓碑 + 逐对象墓碑 + 待擦密钥版本；空注销直接报错', () => {
  const plan = del.planAccountErasure({
    scopeId: 'acct-A',
    deletedAt: 2000,
    objectIds: ['session:s1', 'file:f1'],
    keyVersions: ['v1'],
  })
  assert.equal(plan.tombstones[0].kind, 'scope')
  assert.deepEqual([...plan.tombstones[0].collected], ['file:f1', 'session:s1'])
  assert.deepEqual(plan.keyVersions, ['v1'])
  assert.throws(
    () => del.planAccountErasure({ scopeId: 'acct-A', deletedAt: 2000, objectIds: [], keyVersions: [] }),
    (err) => err.code === 'empty-batch'
  )
  // 负向对照：scope 未知时连「谁被删了」都记不下来，必须拒绝而不是写一条无主墓碑
  assert.throws(
    () => del.planAccountErasure({ scopeId: undefined, deletedAt: 2000, objectIds: ['session:s1'], keyVersions: [] }),
    (err) => err.code === 'scope-unknown'
  )
})

// ───────────────────────── 二、B12：注销后恢复旧归档不得复活正文 ─────────────────────────

const erasure = del.planAccountErasure({
  scopeId: 'acct-A',
  deletedAt: 2000,
  objectIds: ['session:s1', 'file:f1', 'session:s2'],
  keyVersions: ['v1'],
})

const oldArchive = {
  activeScopeId: 'acct-A',
  archiveScopeId: 'acct-A',
  objectIds: ['session:s1', 'file:f1', 'session:s2'],
  generations: [{ backupId: 'bk-1', keyVersion: 'v1' }],
  chosenBackupId: 'bk-1',
  availableKeyVersions: ['v1'],
  tombstones: erasure.tombstones,
}

test('B12：注销后恢复旧归档，整账号墓碑 ⇒ 一个对象都不写回，正文无法复活', () => {
  const verdict = del.evaluateRestoreGate(oldArchive)
  assert.equal(verdict.allowed, false)
  assert.ok(verdict.reasons.includes('scope-erased'))
  assert.deepEqual(verdict.restoredObjectIds, [])
  assert.equal(restoreContent(verdict).includes('注销前的保密正文'), false)
  assert.throws(() => del.assertRestoreAllowed(verdict), (err) => err.code === 'scope-erased')
})

test('B12 负向对照：把墓碑校验去掉（tombstones 置空），同一份归档立刻把正文装回来', () => {
  const bypass = del.evaluateRestoreGate({ ...oldArchive, tombstones: [] })
  assert.equal(bypass.allowed, true)
  assert.equal(restoreContent(bypass).includes('注销前的保密正文'), true, '失去墓碑校验就是复活路径')
})

const sessionDelete = del.planReferenceClosureReclaim({
  ...graph(),
  deleteSessionIds: ['s1'],
  scopeId: 'acct-A',
  deletedAt: 1000,
})

test('对象级墓碑：只丢弃已删对象，其余仍可恢复；正文不在恢复结果里', () => {
  const verdict = del.evaluateRestoreGate({ ...oldArchive, tombstones: sessionDelete.tombstones })
  assert.equal(verdict.allowed, true)
  assert.deepEqual([...verdict.droppedObjectIds].sort(), ['file:f1', 'session:s1'])
  assert.deepEqual(verdict.restoredObjectIds, ['session:s2'])
  assert.equal(restoreContent(verdict).includes('注销前的保密正文'), false)
  // 负向对照：不带墓碑时 s1 会回到恢复集合里 —— 差异只由墓碑造成
  const noTombstones = del.evaluateRestoreGate({ ...oldArchive, tombstones: [] })
  assert.ok(noTombstones.restoredObjectIds.includes('session:s1'))
})

test('全部对象都被墓碑命中 ⇒ 拒绝恢复，不能静默写回一个空库', () => {
  const onlyDeleted = del.evaluateRestoreGate({
    ...oldArchive,
    objectIds: ['session:s1', 'file:f1'],
    tombstones: sessionDelete.tombstones,
  })
  assert.equal(onlyDeleted.allowed, false)
  assert.ok(onlyDeleted.reasons.includes('restore-point-erased'))
  assert.throws(() => del.assertRestoreAllowed(onlyDeleted), (err) => err.code === 'restore-point-erased')
  // 负向对照：同一个归档多带一个存活对象就能恢复，说明拒绝的原因是「没有可恢复内容」
  const withSurvivor = del.evaluateRestoreGate({
    ...oldArchive,
    objectIds: ['session:s1', 'file:f1', 'session:s2'],
    tombstones: sessionDelete.tombstones,
  })
  assert.equal(withSurvivor.allowed, true)
})

test('墓碑只在自己账号内生效：A 的墓碑不会挡住 B 的归档', () => {
  const verdict = del.evaluateRestoreGate({
    ...oldArchive,
    activeScopeId: 'acct-B',
    archiveScopeId: 'acct-B',
    tombstones: sessionDelete.tombstones,
  })
  assert.equal(verdict.allowed, true)
  assert.equal(verdict.restoredObjectIds.length, 3)
  // 负向对照：把 scope 声明改回 A，同一批墓碑立即生效
  assert.equal(del.evaluateRestoreGate({ ...oldArchive, tombstones: sessionDelete.tombstones }).allowed, true)
  assert.equal(
    del.evaluateRestoreGate({ ...oldArchive, archiveScopeId: 'acct-B', tombstones: sessionDelete.tombstones }).allowed,
    false
  )
})

// ───────────────────────── 三、DS07：密钥材料密码学擦除 ─────────────────────────

test('擦除密钥版本：材料读不出、剩余版本只剩 v2，该代在恢复判定里不可解', async () => {
  const keyRing = new Map([
    ['v1', 'material-1'],
    ['v2', 'material-2'],
  ])
  const keyPort = {
    listKeyVersions: async () => [...keyRing.keys()],
    readKeyMaterial: async (version) => keyRing.get(version),
    eraseKeyVersion: async (version) => {
      keyRing.delete(version)
    },
  }
  const result = await del.eraseKeyVersions(keyPort, ['v1'])
  assert.deepEqual(result.erased, ['v1'])
  assert.deepEqual(result.remaining, ['v2'])
  assert.equal(await keyPort.readKeyMaterial('v1'), undefined, '材料必须真的消失，不只是从索引里摘掉')

  const gate = del.evaluateRestoreGate({ ...oldArchive, tombstones: [], availableKeyVersions: result.remaining })
  assert.equal(gate.allowed, false)
  assert.ok(gate.reasons.includes('key-erased'))
  assert.deepEqual(gate.droppedGenerations, ['bk-1'])
  assert.throws(() => del.assertRestoreAllowed(gate), (err) => err.code === 'key-erased')

  // 负向对照：同一份字节改用未擦除的 v2 代就能解 —— 拒绝的原因确实是密钥被擦，而不是别的校验
  const alive = del.evaluateRestoreGate({
    ...oldArchive,
    tombstones: [],
    generations: [{ backupId: 'bk-2', keyVersion: 'v2' }],
    chosenBackupId: 'bk-2',
    availableKeyVersions: result.remaining,
  })
  assert.equal(alive.allowed, true)
})

test('擦除端口谎报（只标记不擦）⇒ key-erase-unverified，绝不装成成功', async () => {
  const liar = {
    listKeyVersions: async () => ['v1'],
    readKeyMaterial: async () => 'still-there',
    eraseKeyVersion: async () => {},
  }
  await assert.rejects(() => del.eraseKeyVersions(liar, ['v1']), (err) => err.code === 'key-erase-unverified')
  // 负向对照：真的擦掉了就不抛错（同一断言的反面）
  const real = {
    listKeyVersions: async () => ['v2'],
    readKeyMaterial: async () => undefined,
    eraseKeyVersion: async () => {},
  }
  assert.deepEqual((await del.eraseKeyVersions(real, ['v1'])).remaining, ['v2'])
})

test('密钥环读不到（端口故障）⇒ key-ring-unreadable，不能假设「没被擦除」', () => {
  const verdict = del.evaluateRestoreGate({ ...oldArchive, tombstones: [], availableKeyVersions: undefined })
  assert.equal(verdict.allowed, false)
  assert.ok(verdict.reasons.includes('key-ring-unreadable'))
  // 负向对照：读得到并且版本尚在时放行
  assert.equal(del.evaluateRestoreGate({ ...oldArchive, tombstones: [] }).allowed, true)
})

// ───────────────────────── 四、失败关闭的判定面 ─────────────────────────

test('墓碑版本未知 ⇒ 抛 tombstone-version（宁可拒恢复，也不猜字段）', () => {
  assert.throws(
    () => del.tombstoneIndex([{ ...sessionDelete.tombstones[0], version: 99 }]),
    (err) => err.code === 'tombstone-version'
  )
  // 负向对照：版本正确时能正常建索引并判定
  const index = del.tombstoneIndex(sessionDelete.tombstones)
  assert.equal(del.isObjectTombstoned(index, 'acct-A', 'session:s1'), true)
  assert.equal(del.isObjectTombstoned(index, 'acct-A', 'session:s2'), false)
})

test('scope 判定不了就拒绝恢复（不是「随便挑一个」）', () => {
  const noDeclared = del.evaluateRestoreGate({ ...oldArchive, archiveScopeId: undefined, tombstones: [] })
  assert.equal(noDeclared.allowed, false)
  assert.ok(noDeclared.reasons.includes('scope-unknown'))

  const noActive = del.evaluateRestoreGate({ ...oldArchive, activeScopeId: null, tombstones: [] })
  assert.equal(noActive.allowed, false)
  assert.ok(noActive.reasons.includes('scope-unknown'))

  const mismatch = del.evaluateRestoreGate({ ...oldArchive, archiveScopeId: 'acct-B', tombstones: [] })
  assert.equal(mismatch.allowed, false)
  assert.ok(mismatch.reasons.includes('scope-mismatch'))

  // 负向对照：scope 一致时同一条归档可以恢复
  assert.equal(del.evaluateRestoreGate({ ...oldArchive, tombstones: [] }).allowed, true)
})

// ───────────────────────── 五、B14：多账号 scope 隔离 ─────────────────────────

test('B14 归档按账号隔离：B 看不到 A 的备份，显式指向 A 的读写一律拒绝', async () => {
  const port = makePort()
  const controller = iso.createScopeController()
  controller.activate('acct-A')
  const archive = iso.createScopedArchive(port, { activeScope: () => controller.current().scopeId, controller })

  const payloadA = new TextEncoder().encode('A 的备份字节')
  await archive.write('latest.bin', payloadA)
  assert.equal(port.store.has('acct-A::latest.bin'), true, '物理键必须带 scope 前缀')

  controller.activate('acct-B')
  assert.equal(await archive.read('latest.bin'), undefined, 'B 在自己的分区里当然读不到 A 的字节')
  await assert.rejects(() => archive.readAs('acct-A', 'latest.bin'), (err) => err.code === 'scope-mismatch')
  await assert.rejects(() => archive.removeAs('acct-A', 'latest.bin'), (err) => err.code === 'scope-mismatch')

  // 负向对照：同一个 scope 内显式读取是允许的；A 的字节也没被覆盖
  const payloadB = new TextEncoder().encode('B 的备份字节')
  await archive.write('latest.bin', payloadB)
  assert.deepEqual(await archive.readAs('acct-B', 'latest.bin'), payloadB)
  assert.deepEqual(port.store.get('acct-A::latest.bin'), payloadA)
  assert.deepEqual(await archive.list(), ['latest.bin'])
})

test('scope 未知（登出 / 尚未加载）⇒ 读写删除全部拒绝，且不回落成默认账号', async () => {
  const port = makePort()
  const controller = iso.createScopeController()
  controller.activate('acct-A')
  const archive = iso.createScopedArchive(port, { activeScope: () => controller.current().scopeId })
  await archive.write('latest.bin', new Uint8Array([1]))

  controller.activate(null)
  await assert.rejects(() => archive.read('latest.bin'), (err) => err.code === 'scope-unknown')
  await assert.rejects(() => archive.write('latest.bin', new Uint8Array([2])), (err) => err.code === 'scope-unknown')
  await assert.rejects(() => archive.list(), (err) => err.code === 'scope-unknown')
  assert.throws(() => controller.begin('backup:v1'), (err) => err.code === 'scope-unknown')
  assert.deepEqual(port.store.get('acct-A::latest.bin'), new Uint8Array([1]), '未知 scope 下不得写任何分区')

  // 负向对照：重新给出已知账号即可继续，数据没丢也没被写进「默认账号」
  controller.activate('acct-A')
  assert.deepEqual(await archive.read('latest.bin'), new Uint8Array([1]))
})

test('键名里塞别的账号路径 ⇒ scope-key-invalid（不能靠键名伪造分区）', async () => {
  const controller = iso.createScopeController()
  controller.activate('acct-A')
  const archive = iso.createScopedArchive(makePort(), { activeScope: () => controller.current().scopeId })
  await assert.rejects(() => archive.read('acct-B/latest.bin'), (err) => err.code === 'scope-key-invalid')
  await assert.rejects(
    () => archive.write('acct-B::latest.bin', new Uint8Array([1])),
    (err) => err.code === 'scope-key-invalid'
  )
  // 负向对照：普通键名可用
  assert.equal(await archive.read('latest.bin'), undefined)
})

test('切账号取消旧任务：旧任务再写就抛 scope-cancelled，已结束的任务不算被取消', () => {
  const controller = iso.createScopeController()
  controller.activate('acct-A')
  const task = controller.begin('backup:v1')
  assert.doesNotThrow(() => task.assertAlive())

  assert.equal(controller.activate('acct-B').cancelled, 1)
  assert.equal(task.state, 'cancelled')
  assert.throws(() => task.assertAlive(), (err) => err.code === 'scope-cancelled')
  assert.equal(controller.pending(), 0)

  // 负向对照：任务正常结束之后再切账号，不算「取消」
  const done = controller.begin('restore:v1')
  done.finish()
  assert.equal(controller.activate('acct-A').cancelled, 0)
})

test('写备份写到一半被切账号：结果必须报 scope-cancelled，字节也不得落到新账号分区', async () => {
  const controller = iso.createScopeController()
  controller.activate('acct-A')
  const port = makePort()
  let release = () => {}
  const slow = {
    ...port,
    write: async (scope, name, bytes) => {
      await new Promise((resolve) => {
        release = resolve
      })
      await port.write(scope, name, bytes)
    },
  }
  const archive = iso.createScopedArchive(slow, { activeScope: () => controller.current().scopeId, controller })
  const pending = archive.write('latest.bin', new Uint8Array([9]))
  controller.activate('acct-B')
  release()

  await assert.rejects(() => pending, (err) => err.code === 'scope-cancelled')
  assert.equal(port.store.has('acct-B::latest.bin'), false, '绝不能写进新账号的分区')
  assert.equal(port.store.has('acct-A::latest.bin'), true, '旧分区里那份字节由墓碑 / 擦除链路处理')
})

test('scopedKey / assertScopeMatches：非字符串、空串、跨账号一律拒绝', () => {
  assert.equal(iso.scopedKey('acct-A', 'latest.bin'), 'acct-A::latest.bin')
  assert.throws(() => iso.scopedKey(null, 'latest.bin'), (err) => err.code === 'scope-unknown')
  assert.throws(() => iso.scopedKey('  ', 'latest.bin'), (err) => err.code === 'scope-unknown')
  assert.throws(() => iso.scopedKey('acct-A', 'a::b'), (err) => err.code === 'scope-key-invalid')
  assert.throws(() => iso.assertScopeMatches(undefined, 'acct-A'), (err) => err.code === 'scope-unknown')
  assert.throws(() => iso.assertScopeMatches('acct-B', 'acct-A'), (err) => err.code === 'scope-mismatch')
  assert.throws(() => iso.assertScopeMatches('acct-A', null), (err) => err.code === 'scope-unknown')
  assert.equal(iso.assertScopeMatches('acct-A', 'acct-A'), 'acct-A')
})
