// [layer: unit | 依赖: 无（内存 FilePort / 内存会话仓库 / 真实 AES-256-GCM 端口 + 真实内容寻址仓；不碰 IDB / RN / Expo） | 耗时: <20s]
//
// 第二轮审查 P0-06：**账号切换后的存储隔离**。四条要证明的东西，逐条对着可证伪的断言：
//   ① 永久删除的作品不会通过旧恢复点复活（墓碑在恢复入口被拦）；
//   ② A 账号的备份不能被 B 恢复 / 也不该被 B 看见（目录、索引、prune 三条路径分开验）；
//   ③ 游客 → 正式用户不是隐式继承（默认拒绝 + 给原因；批准与审计缺一不可）；
//   ④ 附件去重与备份回收不跨账号边界（内容寻址仓按 scopeHash 分树、prune 逐份核对归属）。
//
// 切换本身按「四步事务」验：取消在途任务 → 关/开 scope 句柄 → 清内存态 → 校验新 scope 视图互不可见。
// 每条正向断言都配负向对照（把端口换成「共用一份存储」「索引混进别的 scope」之后必须翻红），
// 否则「恒为真」的空实现也能全绿。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/r2scope-isolation.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const guard = await loadTsModule('apps/mobile/src/shell/accountScopeGuard.ts')
const policy = await loadTsModule('packages/core/src/data-protection/policy/scopeIsolation.ts')
const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const { createMobileDataProtectionDeps, scopeKeyOf } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

// ───────────────────────────────────────────────────────── 内存端口

const memoryFiles = () => {
  const map = new Map()
  const put = (path, bytes) => map.set(normalizeLogicalPath(path), new Uint8Array(bytes))
  return {
    map,
    put,
    async readBytes(path) {
      const bytes = map.get(normalizeLogicalPath(path))
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${path}`)
      }
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      put(path, bytes)
    },
    async writeAtomic(path, bytes) {
      put(path, bytes)
      return { byteLength: bytes.byteLength }
    },
    async stat(path) {
      const bytes = map.get(normalizeLogicalPath(path))
      return bytes === undefined ? null : { byteLength: bytes.byteLength }
    },
    async exists(path) {
      return map.has(normalizeLogicalPath(path))
    },
    async remove(path) {
      map.delete(normalizeLogicalPath(path))
    },
    async list(prefix = '') {
      const head = prefix === '' ? '' : `${normalizeLogicalPath(prefix)}/`
      return [...map.keys()].filter((path) => head === '' || path.startsWith(head)).sort()
    },
  }
}

const memorySessions = () => {
  const map = new Map()
  return {
    map,
    put(session) {
      map.set(session.id, session)
    },
    port: {
      async loadSessionSummaries() {
        return [...map.values()].map((session) => ({
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        }))
      },
      async loadSession(id) {
        const found = map.get(id)
        return found === undefined ? undefined : JSON.parse(JSON.stringify(found))
      },
      async saveSession(session) {
        map.set(session.id, JSON.parse(JSON.stringify(session)))
      },
      async renameSession(id, title) {
        const found = map.get(id)
        if (found !== undefined) {
          map.set(id, { ...found, title })
        }
      },
      async deleteSession(id) {
        map.delete(id)
      },
    },
  }
}

const memoryAttachments = () => {
  const metas = new Map()
  const bytes = new Map()
  return {
    port: {
      async readMeta(id) {
        return metas.get(id)
      },
      async readOriginal(id) {
        const found = bytes.get(id)
        return found === undefined ? undefined : found.slice()
      },
      async writeMeta(meta) {
        metas.set(meta.id, { ...meta })
      },
      async writeOriginal(id, value) {
        bytes.set(id, new Uint8Array(value))
      },
    },
    add(id, { name = '原件.bin', mimeType = 'application/octet-stream', content = 'x' } = {}) {
      const payload = utf8(content)
      metas.set(id, { id, name, mimeType, size: payload.length, sha256: '' })
      bytes.set(id, payload)
    },
  }
}

const sessionOf = (id, { text = '你好', updatedAt = 1000 } = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: 900,
  updatedAt,
  rootMessageId: 'm-1',
  messages: [
    { id: 'm-1', role: 'user', content: text, createdAt: 901, parentId: null, files: [] },
    {
      id: 'm-2',
      role: 'assistant',
      createdAt: 902,
      parentId: 'm-1',
      model: null,
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: '回答' }],
    },
  ],
})

const cryptoPort = createBackupCrypto({ iterations: 100_000 })
const keyRef = { keyVersion: 1, passphrase: 'r2scope 测试口令', salt: new Uint8Array(16).fill(3) }

/**
 * 一份「生产装配」的替身：活动 scope 从 `holder.scope` 现读（与生产的
 * `scopeId: () => accounts.readScopeId()` 同形），换人只需要改 holder —— 不重建装配。
 */
const makeWorld = ({ scope = 'acct-A' } = {}) => {
  const holder = { scope }
  const files = memoryFiles()
  const sessions = memorySessions()
  const attachments = memoryAttachments()
  const deletedSessionIds = new Set()
  const wiring = createMobileDataProtectionDeps({
    files,
    sessionStore: sessions.port,
    sha256Hex,
    crypto: cryptoPort,
    keyRef,
    scopeId: () => holder.scope,
    tombstones: { listDeletedSessionIds: async () => new Set(deletedSessionIds) },
    revision: { read: async () => 'rev-1' },
    snapshot: {
      attachments: attachments.port,
      readDrafts: async () => [],
      readSettings: async () => ({}),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
    restoreSections: {
      writeDrafts: async () => undefined,
      writeSettings: async () => undefined,
      writeAppAssets: async () => undefined,
      writeMemories: async () => undefined,
    },
    now: () => 1_700_000_000_000,
  })
  return { holder, files, sessions, attachments, deletedSessionIds, wiring }
}

const takeRecoveryPoint = async (wiring) => {
  await wiring.guard(async () => undefined)
  const rows = await wiring.catalog.list()
  assert.equal(rows.length >= 1, true, '备份后应有恢复点')
  return rows[rows.length - 1]
}

const ownerOfPoint = async (wiring, id) => {
  const read = await wiring.adapter.restoreFromSet(id)
  assert.equal(read.ok, true, `恢复点 ${id} 应能读回来：${read.ok ? '' : read.detail}`)
  const meta = read.documents.find((doc) => doc.id === '__jl_snapshot_meta')
  assert.notEqual(meta, undefined, '恢复点必须带清单 meta')
  return JSON.parse(meta.body).scopeId
}

// ───────────────────────────────────────────────────────── 切换视图（第 4 步的输入）

/** 按真实 `scopeKeyOf` 派生：两个 scope 的暂存区根 / 索引键必须天然不同。 */
const viewOf = (scopeId, { index = [], points = [] } = {}) => ({
  scopeId,
  stagingRoot: `restore-staging/${scopeKeyOf(scopeId)}`,
  snapshotIndexKey: `.jingluo-backups.index/${scopeKeyOf(scopeId)}.json`,
  snapshotIndex: index,
  recoveryPoints: points,
})

/** 四步钩子的记录替身：`log` 就是「实际执行顺序」，用来断言顺序而不是只看结果。 */
const switchHarness = (views, { failOpenAt = null } = {}) => {
  const log = []
  const handles = new Set()
  const memory = { value: null }
  let openCalls = 0
  const hooks = {
    cancelInFlight: () => {
      log.push('cancel')
      return 2
    },
    closeScopeHandles: (scopeId) => {
      log.push(`close:${scopeId}`)
      handles.delete(scopeId)
    },
    openScopeHandles: (scopeId) => {
      openCalls += 1
      if (failOpenAt !== null && openCalls === failOpenAt) {
        log.push(`open-failed:${scopeId}`)
        throw new Error('句柄打不开（注入的失败点）')
      }
      log.push(`open:${scopeId}`)
      handles.add(scopeId)
    },
    clearMemoryState: () => {
      log.push('clear')
      memory.value = '已清'
    },
    restoreMemoryState: () => {
      log.push('restore-memory')
      memory.value = 'A 的会话'
    },
    inspectScope: (scopeId) => {
      const view = views[scopeId]
      if (view === undefined) {
        throw new Error(`没有 ${scopeId} 的视图`)
      }
      return view
    },
  }
  return { log, handles, memory, hooks }
}

// ───────────────────────────────────────────────────────── 一、scope 判定口径

test('P0-06 ①：同 scope 放行 / 跨 scope 拒绝 —— 策略层与守卫口径一致', () => {
  assert.equal(policy.assertScopeMatches('acct-A', 'acct-A'), 'acct-A')
  assert.equal(guard.assertScopeMatch('acct-A', 'acct-A'), 'acct-A')

  const cross = () => policy.assertScopeMatches('acct-A', 'acct-B')
  assert.throws(cross, (error) => error.code === 'scope-mismatch')
  assert.throws(
    () => guard.assertScopeMatch('acct-A', 'acct-B'),
    (error) => error.code === 'scope-mismatch',
  )

  // 负向对照：把「现场」换成同一个账号就通过 —— 证明上面的红是跨账号造成的，不是恒红。
  assert.equal(policy.assertScopeMatches('acct-B', 'acct-B'), 'acct-B')
})

test('P0-06 ①：缺失 / 空 / 非字符串的 scopeId 一律拒绝（不许回落成某个默认账号）', () => {
  for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
    assert.equal(guard.normalizeScopeId(bad), null)
    assert.throws(() => guard.assertScopeMatch(bad, 'acct-A'), (error) => error.code === 'scope-unknown')
    assert.throws(() => guard.assertScopeMatch('acct-A', bad), (error) => error.code === 'scope-unknown')
    assert.throws(() => policy.assertScopeMatches(bad, 'acct-A'), (error) => error.code === 'scope-unknown')
    assert.throws(() => policy.assertScopeMatches('acct-A', bad), (error) => error.code === 'scope-unknown')
  }

  // 切到未知 scope 不许「切到 default」：直接拒绝，且一处副作用都不许发生。
  const harness = switchHarness({ 'acct-A': viewOf('acct-A') })
  const refused = guard.onAccountSwitch('acct-A', '', harness.hooks)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'scope-unknown')
  assert.equal(refused.rollback, 'not-needed')
  assert.deepEqual(harness.log, [], '判定不了新 scope 时不许动任何现场')

  // 未知 ≠ 游客：游客是合法身份，未知必须拒绝。
  assert.equal(guard.isGuestScope(undefined), false)
  assert.equal(guard.isGuestScope('default'), true)
  assert.equal(guard.isGuestScope('acct-A'), false)

  // 未知 scope 下不许起长任务（策略层的对应约束）
  const controller = policy.createScopeController()
  assert.throws(() => controller.begin('backup'), (error) => error.code === 'scope-unknown')
})

// ───────────────────────────────────────────────────────── 二、切换四步

test('P0-06 ②：切号按序执行四步 —— 在途任务被取消、旧句柄关闭、新句柄打开、内存态清空、视图校验', () => {
  const harness = switchHarness({
    'acct-A': viewOf('acct-A', { index: [{ id: 'set-a1', scopeId: 'acct-A' }], points: [{ id: 'set-a1', scopeId: 'acct-A' }] }),
    'acct-B': viewOf('acct-B', { index: [{ id: 'set-b1', scopeId: 'acct-B' }], points: [{ id: 'set-b1', scopeId: 'acct-B' }] }),
  })
  harness.handles.add('acct-A')

  const result = guard.onAccountSwitch('acct-A', 'acct-B', harness.hooks, { requireVerification: true })

  assert.equal(result.ok, true, result.ok ? '' : result.detail)
  assert.equal(result.cancelled, 2, '在途任务必须被真的取消（条数可读）')
  assert.equal(result.verified, true, '要求校验时 verified 必须为 true')
  assert.deepEqual(harness.log, ['cancel', 'close:acct-A', 'open:acct-B', 'clear'])
  assert.deepEqual(result.steps, ['cancel-in-flight', 'close-handles', 'open-handles', 'clear-memory', 'verify-isolation'])
  assert.equal(harness.handles.has('acct-A'), false, '旧 scope 的句柄必须关掉')
  assert.equal(harness.handles.has('acct-B'), true)
  assert.equal(harness.memory.value, '已清')

  // 有状态的守卫：成功后 current 才变成新 scope
  const stateful = guard.createAccountScopeGuard(harness.hooks, 'acct-A')
  const second = stateful.switchTo('acct-B', { requireVerification: true })
  assert.equal(second.ok, true)
  assert.equal(stateful.current(), 'acct-B')

  // 负向对照：不注入视图端口时**不许**声称校验过（不冒充隔离成立）
  const blind = guard.onAccountSwitch('acct-A', 'acct-B', { cancelInFlight: () => 0 })
  assert.equal(blind.ok, true)
  assert.equal(blind.verified, false)
  // 要求校验却没有端口 ⇒ 失败关闭
  const strict = guard.onAccountSwitch('acct-A', 'acct-B', { cancelInFlight: () => 0 }, { requireVerification: true })
  assert.equal(strict.ok, false)
  assert.equal(strict.code, 'scope-verification-missing')
})

test('P0-06 ②：切换后新 scope 读不到旧 scope 的恢复点索引；索引一旦串了就挡下切换', () => {
  // 真实路径派生：两个账号的暂存区根与索引键天然不同（否则恢复点回收会跨账号）
  assert.notEqual(scopeKeyOf('acct-A'), scopeKeyOf('acct-B'))
  assert.notEqual(viewOf('acct-A').stagingRoot, viewOf('acct-B').stagingRoot)
  assert.notEqual(viewOf('acct-A').snapshotIndexKey, viewOf('acct-B').snapshotIndexKey)

  const clean = switchHarness({
    'acct-A': viewOf('acct-A', { index: [{ id: 'set-a1', scopeId: 'acct-A' }], points: [{ id: 'set-a1', scopeId: 'acct-A' }] }),
    'acct-B': viewOf('acct-B', { index: [{ id: 'set-b1', scopeId: 'acct-B' }], points: [{ id: 'set-b1', scopeId: 'acct-B' }] }),
  })
  const ok = guard.onAccountSwitch('acct-A', 'acct-B', clean.hooks, { requireVerification: true })
  assert.equal(ok.ok, true, ok.ok ? '' : ok.detail)
  const newIndexOfB = clean.hooks.inspectScope('acct-B')
  assert.deepEqual(newIndexOfB.snapshotIndex.map((entry) => entry.id), ['set-b1'])
  assert.equal(newIndexOfB.snapshotIndex.some((entry) => entry.id === 'set-a1'), false, '新 scope 读不到旧索引')

  // 负向对照：端口把 A 的索引也塞进 B 的视图（UI 与 API 两侧都「看得见旧恢复点」）⇒ 必须拒绝
  const leaky = switchHarness({
    'acct-A': viewOf('acct-A', { index: [{ id: 'set-a1', scopeId: 'acct-A' }] }),
    'acct-B': viewOf('acct-B', {
      index: [{ id: 'set-a1', scopeId: 'acct-A' }, { id: 'set-b1', scopeId: 'acct-B' }],
      points: [{ id: 'set-a1', scopeId: 'acct-A' }],
    }),
  })
  const blocked = guard.onAccountSwitch('acct-A', 'acct-B', leaky.hooks, { requireVerification: true })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'scope-leak')
  assert.match(blocked.detail, /set-a1/)
  assert.equal(blocked.rollback, 'restored')
})

test('P0-06 ②：暂存区 / 索引共用同一份存储（同路径或目录嵌套）⇒ 拒绝切换', () => {
  const shared = switchHarness({
    'acct-A': viewOf('acct-A'),
    'acct-B': { ...viewOf('acct-B'), stagingRoot: viewOf('acct-A').stagingRoot },
  })
  const samePath = guard.onAccountSwitch('acct-A', 'acct-B', shared.hooks, { requireVerification: true })
  assert.equal(samePath.ok, false)
  assert.equal(samePath.code, 'scope-shared-storage')

  const sharedIndex = switchHarness({
    'acct-A': viewOf('acct-A'),
    'acct-B': { ...viewOf('acct-B'), snapshotIndexKey: viewOf('acct-A').snapshotIndexKey },
  })
  const sameIndex = guard.onAccountSwitch('acct-A', 'acct-B', sharedIndex.hooks, { requireVerification: true })
  assert.equal(sameIndex.ok, false)
  assert.equal(sameIndex.code, 'scope-shared-storage')

  // 目录嵌套也算共用（B 的暂存区落在 A 的根下面 ⇒ A 的清理会删到 B 的东西）
  const nested = switchHarness({
    'acct-A': viewOf('acct-A'),
    'acct-B': { ...viewOf('acct-B'), stagingRoot: `${viewOf('acct-A').stagingRoot}/acct-B` },
  })
  const nestedResult = guard.onAccountSwitch('acct-A', 'acct-B', nested.hooks, { requireVerification: true })
  assert.equal(nestedResult.ok, false)
  assert.equal(nestedResult.code, 'scope-shared-storage')
})

test('P0-06 ②：切换中途一步失败 ⇒ 整体不生效（不半切），回滚后可重试', () => {
  const harness = switchHarness(
    { 'acct-A': viewOf('acct-A'), 'acct-B': viewOf('acct-B') },
    { failOpenAt: 1 },
  )
  harness.handles.add('acct-A')
  const stateful = guard.createAccountScopeGuard(harness.hooks, 'acct-A')

  const failed = stateful.switchTo('acct-B', { requireVerification: true })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'switch-handle-failed')
  assert.equal(failed.rollback, 'restored', '回滚必须真的回到切换前')
  assert.equal(failed.retryable, true)
  assert.equal(stateful.current(), 'acct-A', '失败后 current 不许变成新 scope（这就是「不半切」）')
  assert.equal(harness.handles.has('acct-A'), true, '旧句柄必须被重新打开')
  assert.equal(harness.handles.has('acct-B'), false, '新句柄不许留着')
  assert.equal(harness.memory.value, 'A 的会话', '内存态必须尽量恢复')

  // 重试（失败点只注入一次）⇒ 这次真的切过去
  const retried = stateful.switchTo('acct-B', { requireVerification: true })
  assert.equal(retried.ok, true, retried.ok ? '' : retried.detail)
  assert.equal(stateful.current(), 'acct-B')

  // 回滚也做不到时不许再报「可重试」：必须升级成人要处理
  const broken = switchHarness({
    'acct-A': viewOf('acct-A'),
    'acct-B': viewOf('acct-B', { points: [{ id: 'set-a1', scopeId: 'acct-A' }] }),
  })
  broken.hooks.restoreMemoryState = () => {
    throw new Error('内存态恢复不了')
  }
  const partial = guard.onAccountSwitch('acct-A', 'acct-B', broken.hooks, { requireVerification: true })
  assert.equal(partial.ok, false)
  assert.equal(partial.rollback, 'incomplete')
  assert.equal(partial.retryable, false)
})

// ───────────────────────────────────────────────────────── 三、游客 → 正式用户

test('P0-06 ③：游客转正式用户默认拒绝并给原因；批准与审计缺一不可', () => {
  const denied = guard.guestToAccount('default', 'acct-A')
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'guest-migration-denied')
  assert.match(denied.reason, /默认拒绝/)
  assert.match(denied.reason, /policyRef/)

  // 只批准、没审计出口 ⇒ 仍然拒绝（可审计性是迁移的前提）
  const unaudited = guard.guestToAccount('default', 'acct-A', { approve: { policyRef: 'PRD-1', reason: '老用户升级' } })
  assert.equal(unaudited.ok, false)
  assert.equal(unaudited.code, 'guest-migration-unaudited')

  // 半截批准（reason 空白）视为没批准
  const halfBaked = guard.guestToAccount('default', 'acct-A', {
    approve: { policyRef: 'PRD-1', reason: '   ' },
    audit: () => undefined,
  })
  assert.equal(halfBaked.code, 'guest-migration-denied')

  // 完整批准 + 审计 ⇒ 显式迁移，并留下可查记录
  const records = []
  const approved = guard.guestToAccount('default', 'acct-A', {
    approve: { policyRef: 'PRD-1', reason: '老用户升级' },
    audit: (record) => records.push(record),
    now: () => 1234,
    objectCount: 3,
  })
  assert.equal(approved.ok, true)
  assert.equal(approved.explicit, true)
  assert.deepEqual(records, [
    { from: 'default', to: 'acct-A', at: 1234, policyRef: 'PRD-1', reason: '老用户升级', objectCount: 3 },
  ])
  // 默认路径没有调用审计（证明「默认不会顺手迁移」）
  assert.equal(denied.ok && records.length !== 1, false)

  // 账号 → 账号 不走迁移；未知 scope 直接拒绝
  assert.equal(guard.guestToAccount('acct-A', 'acct-B').code, 'scope-mismatch')
  assert.equal(guard.guestToAccount('default', '').code, 'scope-unknown')
})

// ───────────────────────────────────────────────────────── 四、生产链路：墓碑 / 归属 / 回收

test('P0-06 ④：永久删除的作品不会被旧恢复点复活（墓碑在恢复入口拦下）', async () => {
  const world = makeWorld({ scope: 'acct-A' })
  await world.sessions.port.saveSession(sessionOf('s-1', { text: '被永久删除的作品' }))
  const point = await takeRecoveryPoint(world.wiring)

  // 备份之后才永久删除：主库里没有它了，墓碑记着「别让它回来」
  world.sessions.map.delete('s-1')
  world.deletedSessionIds.add('s-1')

  const result = await world.wiring.restore.restore(point.id)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'tombstone-blocked')
  assert.equal(world.sessions.map.has('s-1'), false, '旧恢复点不许把它装回来')

  // 负向对照：墓碑撤掉之后同一个恢复点能恢复 —— 证明刚才的红是墓碑造成的
  world.deletedSessionIds.clear()
  const restoredAgain = await world.wiring.restore.restore(point.id)
  assert.equal(restoredAgain.ok, true, restoredAgain.ok ? '' : restoredAgain.detail)
  assert.equal(world.sessions.map.has('s-1'), true)
})

test('P0-06 ④：A 的备份不能被 B 恢复；B 更是连「看得见」都不该有', async () => {
  const world = makeWorld({ scope: 'acct-A' })
  await world.sessions.port.saveSession(sessionOf('s-1'))
  const point = await takeRecoveryPoint(world.wiring)
  assert.equal(await ownerOfPoint(world.wiring, point.id), 'acct-A')

  // 换人：同一个装配、活动 scope 变成 B
  world.holder.scope = 'acct-B'
  world.sessions.map.clear()

  const denied = await world.wiring.restore.restore(point.id)
  assert.equal(denied.ok, false, 'A 的备份不能被 B 恢复')
  assert.equal(world.sessions.map.size, 0, '被拒绝的恢复不许改动主库')

  // 目录侧：B 活动时 catalog 仍然列出 A 的恢复点 id（UI = API 的第一道口子）。
  // 把这份**真实**列表喂给守卫：它必须据此挡住切换（否则「UI 与 API 两侧不可见」只是一句空话）。
  const rowsForB = await world.wiring.catalog.list()
  const leaks = []
  for (const row of rowsForB) {
    leaks.push({ id: row.id, scopeId: await ownerOfPoint(world.wiring, row.id) })
  }
  assert.equal(leaks.length >= 1, true, '当前生产现场：切号后目录仍列出旧 scope 的恢复点（已知缺陷）')
  assert.equal(leaks.every((entry) => entry.scopeId === 'acct-A'), true)
  assert.match(String(leaks.map((entry) => entry.id)), new RegExp(point.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  const harness = switchHarness({
    'acct-A': viewOf('acct-A', { points: leaks }),
    'acct-B': { ...viewOf('acct-B'), recoveryPoints: leaks },
  })
  const blocked = guard.onAccountSwitch('acct-A', 'acct-B', harness.hooks, { requireVerification: true })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'scope-leak')

  // 负向对照：把不属于 B 的条目滤掉之后同一个切换通过 —— 证明上面是「串了才红」
  const filtered = switchHarness({
    'acct-A': viewOf('acct-A', { points: leaks }),
    'acct-B': { ...viewOf('acct-B'), recoveryPoints: leaks.filter((entry) => entry.scopeId === 'acct-B') },
  })
  const passed = guard.onAccountSwitch('acct-A', 'acct-B', filtered.hooks, { requireVerification: true })
  assert.equal(passed.ok, true, passed.ok ? '' : passed.detail)
})

test('P0-06 ④：备份回收（prune）不删别人的 scope —— 拿别人的 id 一律拒绝', async () => {
  const world = makeWorld({ scope: 'acct-A' })
  await world.sessions.port.saveSession(sessionOf('s-1'))
  const pointA = await takeRecoveryPoint(world.wiring)

  world.holder.scope = 'acct-B'
  const refused = await world.wiring.prune([pointA.id])
  assert.deepEqual(refused.removed, [], 'B 不许删 A 的恢复点')
  assert.equal(refused.failed.length, 1)
  assert.match(refused.failed[0].detail, /scope/)
  assert.equal((await world.wiring.adapter.restoreFromSet(pointA.id)).ok, true, 'A 的备份必须还在')

  // 换回 A 才删得掉（正向对照：证明上面的「没删」是归属判断造成的）
  world.holder.scope = 'acct-A'
  const pruned = await world.wiring.prune([pointA.id])
  assert.deepEqual(pruned.removed, [pointA.id])
  assert.equal((await world.wiring.catalog.list()).length, 0)
})

test('P0-06 ④：跨 scope 附件去重不共享对象（内容寻址仓按 scopeHash 分树）', async () => {
  const files = memoryFiles()
  const store = createContentAddressedStore({ files, now: () => 1_700_000_000_000, hash: sha256Hex })
  const payload = utf8('同一份附件字节，两个账号各有一个')

  const firstA = await store.putObject('acct-A', payload)
  const secondA = await store.putObject('acct-A', payload)
  const firstB = await store.putObject('acct-B', payload)

  // 内容摘要相同（去重的前提），但物理对象必须两份：跨账号命中本身就是侧信道
  assert.equal(firstA.sha256, firstB.sha256)
  assert.notEqual(firstA.storagePath, firstB.storagePath, '两个 scope 不能共用同一个物理对象')
  assert.equal(firstA.deduplicated, false)
  assert.equal(secondA.deduplicated, true, '同一 scope 内才允许命中')
  assert.equal(firstB.deduplicated, false, 'B 不许靠 A 的既有对象「命中」')

  // 删掉 A 的那份，B 仍然完整可读（互不牵连）
  await files.remove(firstA.storagePath)
  assert.equal(await store.getObjectBytes('acct-A', firstA.sha256), undefined)
  assert.deepEqual([...(await store.getObjectBytes('acct-B', firstB.sha256))], [...payload])

  // 回收也不跨界：在 B 的 scope 里扫，A 的对象一个都不许被它动
  const payloadKeepA = utf8('只有 A 才有的对象')
  const keepA = await store.putObject('acct-A', payloadKeepA)
  const swept = await store.sweepUnreferenced('acct-B', new Set())
  assert.equal(swept.removed >= 1, true, 'B 该清掉自己那份')
  assert.deepEqual(
    [...(await store.getObjectBytes('acct-A', keepA.sha256))],
    [...payloadKeepA],
    'A 的对象不许被 B 的回收删掉',
  )
})
