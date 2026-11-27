// [layer: unit | 依赖: 无（纯 Node；端口全部是本地替身，不连网络/IndexedDB） | 耗时: <5s]
//
// W8-10：F12 反馈 / F13 公告 / F14 更新 / F15 数据保护 四个功能模块的行为门。
// 本文件钉四件必须成立的硬约束（每一条都有「不满足就红」的断言，不是 happy path 展示）：
//
//   §1 A25 公告失败独立降级：拉不到公告只降级，不抛错、不清已读、不把「未知」说成「0 条未读」，
//          聊天链路照样完成（本层在依赖图上根本不连聊天）。
//   §2 F15 五个标准用例的状态可追踪：backupNow / list / inspect / restore / getProtectionStatus
//          每一步失败都有机器可读原因；「已保存 / 已备份 / 用户已存外部副本」三态互不顶替（DS09）。
//   §3 B24 伪造备份成功必须被拒：守卫 resolve 但没落下任何一代 → 失败；新增的代没通过校验 → 失败；
//          恢复端口返回 ok:true 却没给计数 → 失败。
//          负向对照：把「验证通过才标 committed / 才报成功」换成「守卫返回即成功」的实现，
//          同一组断言立刻变红（用同构的 mutant 现场证明这条用例真的能区分）。
//   §4 F12/F14：默认不上传隐私内容（未同意时载荷里 userContent 恒为 null）、脱敏失效即拒绝上传、
//          没有预览不许提交；更新链路拿不到真源判定就拒绝调用安装器（伪造 decision 无效）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w8-10-feat-ops-protection.test.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

// 顺序要求：hook 先装，再动态 import 源码（静态 import 会被提升，那时 .js→.ts 还不成立）。
installTsResolve()

const announcements = await loadTsModule('src/features/announcements/index.ts')
const dataProtection = await loadTsModule('src/features/data-protection/index.ts')
const feedback = await loadTsModule('src/features/feedback/index.ts')
const updates = await loadTsModule('src/features/updates/index.ts')

const T = 1_760_000_000_000
const clock = () => T

// ───────────────────────────────────────────── §1 A25 公告独立降级

const readStore = (initial = []) => {
  const state = { ids: [...initial], writes: 0 }
  return {
    state,
    read() {
      return [...state.ids]
    },
    write(next) {
      state.writes += 1
      state.ids = [...next]
    },
  }
}

const okRow = (over = {}) => ({
  id: 'a1',
  title: '维护通知',
  body: '今晚 22:00 例行维护',
  level: 'info',
  publishedAt: T - 60_000,
  ...over,
})

test('§1 A25：公告拉取失败只降级，聊天照常完成、已读状态原样保留', async () => {
  const store = readStore(['a1'])
  const before = [...store.state.ids]
  const failingPort = {
    list: async () => {
      throw new Error('ECONNRESET')
    },
  }
  // 聊天侧要做的三件事：发消息、存、渲染。公告失败不该让它们任何一个 reject。
  const chatSend = async () => ({ messageId: 'msg-1', persisted: true })
  const [listed, sent] = await Promise.all([
    announcements.listAnnouncements({ port: failingPort, store }),
    chatSend(),
  ])
  assert.equal(listed.ok, false, '拉取失败必须是 ok:false，不能抛错也不能假装成功')
  assert.equal(listed.degraded.reason, 'network')
  assert.deepEqual(listed.items, [])
  // 关键：未知就是未知。返回 0 会把「3 条未读」抹成「没有未读」。
  assert.equal(listed.unread, null, '失败时 unread 必须是 null（未知），不能是 0')
  assert.deepEqual(store.state.ids, before, '降级不得清掉已读状态')
  assert.equal(store.state.writes, 0, '降级路径不得写已读状态')
  assert.deepEqual(sent, { messageId: 'msg-1', persisted: true }, '聊天链路没有被公告拖住')
})

test('§1 公告降级：坏行整份判无效（不跳过坏行让用户以为看全了）', async () => {
  const port = { list: async () => [okRow(), okRow({ id: 'a2', level: 'critical' })] }
  const result = await announcements.listAnnouncements({ port, store: readStore() })
  assert.equal(result.ok, false)
  assert.equal(result.degraded.reason, 'invalid-response')
  assert.match(result.degraded.detail, /row\[1\]\.level/)
  assert.deepEqual(result.items, [])
})

test('§1 公告降级：已读存储读不到时整份列表不可信（read 标记不能瞎猜）', async () => {
  const port = { list: async () => [okRow()] }
  const brokenStore = {
    read() {
      throw new Error('storage denied')
    },
    write() {},
  }
  const result = await announcements.listAnnouncements({ port, store: brokenStore })
  assert.equal(result.ok, false)
  assert.equal(result.degraded.reason, 'read-state-unavailable')
  assert.equal(result.unread, null)
})

test('§1 公告正常路径：未读数由已读状态算出，markRead 只追加', async () => {
  const store = readStore(['a1'])
  const port = { list: async () => [okRow(), okRow({ id: 'a2', publishedAt: T, level: 'warning' })] }
  const listed = await announcements.listAnnouncements({ port, store })
  assert.equal(listed.ok, true)
  assert.deepEqual(
    listed.items.map((item) => [item.id, item.read]),
    [
      ['a2', false],
      ['a1', true],
    ],
    '新→旧排序，a1 已读'
  )
  assert.equal(listed.unread, 1)

  const marked = await announcements.markAnnouncementRead('a2', { store, total: 2 })
  assert.deepEqual(marked, { ok: true, unread: 0 })
  assert.deepEqual(store.state.ids, ['a1', 'a2'], '只追加，不重排不清空')
})

test('§1 公告 markRead 失败不抛错：坏 id / 存储拒写都返回 ok:false', async () => {
  const store = readStore([])
  assert.deepEqual(await announcements.markAnnouncementRead('', { store, total: 1 }), {
    ok: false,
    reason: 'invalid-id',
    unread: null,
  })
  const denied = {
    read() {
      return []
    },
    write() {
      throw new Error('quota')
    },
  }
  assert.deepEqual(await announcements.markAnnouncementRead('a1', { store: denied, total: 1 }), {
    ok: false,
    reason: 'store-unavailable',
    unread: null,
  })
  assert.equal(store.state.writes, 0)
})

test('§1 结构断言：公告模块不依赖聊天链路（降级在依赖图上就断开了）', async () => {
  for (const rel of ['src/features/announcements/index.ts', 'src/features/announcements/types.ts']) {
    const source = await readFile(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(
      source,
      /from '\.\.\/\.\.\/services\/chat\//,
      `${rel} 不得 import 聊天链路（否则公告失败会顺着依赖反噬聊天）`
    )
  }
})

// ───────────────────────────────────────────── §2 F15 五个标准用例

const pointRow = (over = {}) => ({
  id: 'gen-3',
  generation: 3,
  createdAt: T - 3_600_000,
  operation: 'pre-restore',
  state: 'committed',
  valid: true,
  invalidReasons: [],
  sessions: 2,
  files: 1,
  missing: 0,
  bytes: 8_192,
  ...over,
})

/** 可变的只读目录替身：`rows` 是函数，方便模拟「守卫跑完之后目录里多了一代」。 */
const catalogOf = (rows, options = {}) => {
  const state = { listCalls: 0, previewCalls: [], rows: typeof rows === 'function' ? null : [...rows] }
  return {
    state,
    rowsFn: typeof rows === 'function' ? rows : () => state.rows,
    async list() {
      state.listCalls += 1
      if (options.listThrows) {
        throw new Error('idb open failed')
      }
      return [...this.rowsFn()]
    },
    async preview(id) {
      state.previewCalls.push(id)
      if (options.previewThrows) {
        throw new Error('verify failed')
      }
      const row = this.rowsFn().find((item) => item.id === id)
      assert.ok(row, `预览了不存在的代 ${id}`)
      return {
        id,
        counts: { sessions: row.sessions, files: row.files, missing: row.missing, messages: row.sessions * 3 },
        diff: {
          sessions: { added: 0, removed: 0, changed: 0, same: row.sessions },
          files: { added: 0, removed: 0, changed: 0, same: row.files },
        },
      }
    },
  }
}

test('§2 listRecoveryPoints：校验数如实统计；读不到目录不许返回空列表冒充「没有恢复点」', async () => {
  const catalog = catalogOf([
    pointRow({ id: 'gen-3', generation: 3 }),
    pointRow({ id: 'gen-2', generation: 2, valid: false, invalidReasons: ['object-missing:file:x'] }),
  ])
  const listed = await dataProtection.listRecoveryPoints({ catalog })
  assert.equal(listed.ok, true)
  assert.deepEqual(
    listed.points.map((row) => row.id),
    ['gen-3', 'gen-2'],
    '新→旧'
  )
  assert.equal(listed.verified, 1, '只有校验通过的那一代计入 verified')

  const broken = await dataProtection.listRecoveryPoints({ catalog: catalogOf([], { listThrows: true }) })
  assert.equal(broken.ok, false)
  assert.equal(broken.reason, 'unreadable')
  assert.equal('points' in broken, false, '失败时不给 points，界面无法把失败当空列表渲染')
})

test('§2 inspect：找到 / 找不到 / 未提交 / 校验不过 各有明确原因', async () => {
  const catalog = catalogOf([
    pointRow({ id: 'gen-3' }),
    pointRow({ id: 'gen-4', generation: 4, state: 'staging' }),
    pointRow({ id: 'gen-5', generation: 5, valid: false, invalidReasons: ['hash-mismatch:session:a'] }),
  ])

  const found = await dataProtection.inspectRecoveryPoint('gen-3', { catalog })
  assert.equal(found.ok, true)
  assert.equal(found.preview.counts.messages, 6)
  assert.equal(found.preview.diff.sessions.same, 2)

  assert.deepEqual(
    await dataProtection.inspectRecoveryPoint('gen-9', { catalog }).then((r) => [r.ok, r.reason]),
    [false, 'not-found']
  )
  assert.deepEqual(
    await dataProtection.inspectRecoveryPoint('gen-4', { catalog }).then((r) => [r.ok, r.reason]),
    [false, 'not-committed']
  )
  const invalid = await dataProtection.inspectRecoveryPoint('gen-5', { catalog })
  assert.deepEqual([invalid.ok, invalid.reason], [false, 'invalid'])
  assert.deepEqual(invalid.invalidReasons, ['hash-mismatch:session:a'], '原因原样带出，不吞')
  assert.equal(
    catalog.state.previewCalls.includes('gen-5'),
    false,
    '校验不过的代不预览（读的就是已知损坏的字节）'
  )

  const unreadable = await dataProtection.inspectRecoveryPoint('gen-3', {
    catalog: catalogOf([], { listThrows: true }),
  })
  assert.deepEqual([unreadable.ok, unreadable.reason], [false, 'unreadable'])
})

test('§2 restore：成功带计数；失败带 phase/code；不存在则连端口都不调', async () => {
  const catalog = catalogOf([pointRow({ id: 'gen-3' })])
  let calls = 0
  const port = {
    async restore() {
      calls += 1
      return {
        ok: true,
        rollbackPointIds: ['gen-9'],
        restored: { sessions: 2, files: 1, missingFiles: 0 },
      }
    },
  }
  const restored = await dataProtection.restoreRecoveryPoint('gen-3', { port, catalog })
  assert.equal(restored.ok, true)
  assert.equal(restored.recoveryPointId, 'gen-3')
  assert.deepEqual(restored.rollbackPointIds, ['gen-9'])
  assert.deepEqual(restored.restored, { sessions: 2, files: 1, missingFiles: 0 })

  const failing = {
    async restore() {
      calls += 1
      return { ok: false, phase: 'verify-staged', code: 'hash-mismatch', detail: 'session:a', rollbackPointIds: ['gen-9'] }
    },
  }
  const failed = await dataProtection.restoreRecoveryPoint('gen-3', { port: failing, catalog })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'port-failed')
  assert.deepEqual([failed.phase, failed.code], ['verify-staged', 'hash-mismatch'])
  assert.deepEqual(failed.rollbackPointIds, ['gen-9'], '回滚点原样带出（用户还能退回去）')

  const before = calls
  const missing = await dataProtection.restoreRecoveryPoint('gen-404', { port, catalog })
  assert.deepEqual([missing.ok, missing.reason], [false, 'not-found'])
  assert.equal(calls, before, '目标代不存在时绝不调用恢复入口（现场一定没动）')
})

test('§2 getProtectionStatus：三态互不顶替（有恢复点 ≠ 已保存 ≠ 已另存）', async () => {
  const catalog = catalogOf([pointRow({ id: 'gen-3' })])
  // 只有恢复点、没有写入确认、没有外部副本登记 → yes / unknown / unknown
  const status = await dataProtection.getProtectionStatus({ catalog, now: clock })
  assert.equal(status.backedUp.state, 'yes')
  assert.equal(status.backedUp.recoveryPointId, 'gen-3')
  assert.equal(status.backedUp.verifiedPoints, 1)
  assert.equal(status.saved.state, 'unknown', '没有写入确认就不许说「已保存」')
  assert.equal(status.externalCopy.state, 'unknown', '没登记就不许猜「已另存」')
  assert.equal(status.asOf, T)

  // 有写入确认 + 用户明确说没有外部副本 → yes / yes / no
  const withEvidence = await dataProtection.getProtectionStatus({
    catalog,
    now: clock,
    saved: { lastAcknowledgedWrite: async () => ({ at: T - 1_000 }) },
    externalCopy: { state: async () => ({ state: 'no' }) },
  })
  assert.equal(withEvidence.saved.state, 'yes')
  assert.equal(withEvidence.saved.at, T - 1_000)
  assert.equal(withEvidence.externalCopy.state, 'no')

  // 目录读不到 → backedUp=unknown（不是 no：别冤枉用户「没备份」）
  const unreadable = await dataProtection.getProtectionStatus({
    catalog: catalogOf([], { listThrows: true }),
    now: clock,
  })
  assert.equal(unreadable.backedUp.state, 'unknown')
  assert.equal(unreadable.backedUp.recoveryPointId, null)

  // 有恢复点但没有一代通过校验 → no（读不回来不算备份）
  const allInvalid = await dataProtection.getProtectionStatus({
    catalog: catalogOf([pointRow({ id: 'gen-2', valid: false, invalidReasons: ['hash-mismatch:x'] })]),
    now: clock,
  })
  assert.equal(allInvalid.backedUp.state, 'no')
  assert.match(allInvalid.backedUp.note, /没有一代通过校验/)
})

test('§2 结构断言：数据保护模块不拥有第二份可编辑主库（没有 db/store/idb 直连）', async () => {
  const sources = [
    'src/features/data-protection/types.ts',
    'src/features/data-protection/backup.ts',
    'src/features/data-protection/points.ts',
    'src/features/data-protection/status.ts',
    'src/features/data-protection/index.ts',
  ]
  for (const rel of sources) {
    const source = await readFile(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(source, /services\/chat\/(db|store|sessionRepository)/, `${rel} 不得直连主库`)
    assert.doesNotMatch(source, /from 'idb'/, `${rel} 不得自己开 IndexedDB`)
    // 目录端口只读：出现任何写主库的方法名都属于越界。
    assert.doesNotMatch(source, /\b(clearStaging|commitStaged|stageSession|saveSession)\s*\(/, `${rel} 不得持有写主库入口`)
  }
})

// ───────────────────────────────────────────── §3 B24 伪造备份成功必须被拒

test('§3 backupNow：守卫 resolve 但目录没多出一代 → 失败（缺报告不许报成功）', async () => {
  const catalog = catalogOf([pointRow({ id: 'gen-3' })])
  const lyingGuard = async (run) => run() // 什么都不做，直接放行 —— 典型的「跳过验证」替身
  const result = await dataProtection.backupNow({ guard: lyingGuard, catalog })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-recovery-point')
  assert.match(result.detail, /没有新增/)
})

test('§3 backupNow：新增的一代没通过校验 → 失败（未验证的代不算备份）', async () => {
  let rows = [pointRow({ id: 'gen-3' })]
  const catalog = catalogOf(() => rows)
  const guardThatCommitsUnverified = async (run) => {
    await run()
    // 模拟「无条件标 committed」：代落下了，但对象从来没对过账。
    rows = [...rows, pointRow({ id: 'gen-4', generation: 4, valid: false, invalidReasons: ['object-missing:file:a'] })]
  }
  const result = await dataProtection.backupNow({ guard: guardThatCommitsUnverified, catalog })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'unverified-recovery-point')
  assert.match(result.detail, /gen-4/)
  assert.match(result.detail, /object-missing/)
})

test('§3 backupNow：校验通过才报成功，并给出可追踪的恢复点 id / 代数 / 内容', async () => {
  let rows = [pointRow({ id: 'gen-3' })]
  const catalog = catalogOf(() => rows)
  const guardThatVerifies = async (run) => {
    await run()
    rows = [...rows, pointRow({ id: 'gen-4', generation: 4, sessions: 5, files: 3 })]
  }
  const result = await dataProtection.backupNow({ guard: guardThatVerifies, catalog })
  assert.equal(result.ok, true)
  assert.equal(result.recoveryPointId, 'gen-4')
  assert.equal(result.generation, 4)
  assert.deepEqual([result.sessions, result.files], [5, 3])
  assert.equal(catalog.state.listCalls, 2, '备份前后各读一次目录（回读证据）')
})

test('§3 backupNow：守卫抛错 → 失败关闭，不报成功', async () => {
  const catalog = catalogOf([pointRow({ id: 'gen-3' })])
  const guardThrows = async () => {
    throw new Error('snapshot verification failed before destructive op')
  }
  const result = await dataProtection.backupNow({ guard: guardThrows, catalog })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'guard-failed')
  assert.match(result.detail, /verification failed/)
})

test('§3 负向对照：把「验证通过才标 committed」改成「守卫返回即成功」，同一断言立刻变红', async () => {
  // 这是 backup.ts 里那段回读证据的**等价变异体**：删掉回读、信任守卫的 resolve。
  // 它必须与真实实现给出相反结论 —— 否则说明真实实现其实没在拦伪造成功（用例是假绿）。
  const mutantBackupNow = async ({ guard }) => {
    await guard(async () => {})
    return { ok: true, recoveryPointId: 'trusted-guard', generation: 0, createdAt: 0, sessions: 0, files: 0 }
  }
  const catalog = catalogOf([pointRow({ id: 'gen-3' })])
  const lyingGuard = async (run) => run()

  const mutant = await mutantBackupNow({ guard: lyingGuard, catalog })
  const real = await dataProtection.backupNow({ guard: lyingGuard, catalog })

  assert.equal(mutant.ok, true, '变异体在「什么都没落下」时仍报成功（这就是要被拦住的伪造成功）')
  assert.equal(real.ok, false, '真实实现必须拒绝同一个守卫 —— 否则 §3 第一条是假绿')
  assert.notDeepEqual(
    [mutant.ok, mutant.recoveryPointId],
    [real.ok, real.recoveryPointId ?? null],
    '两者结论必须相反，这条对照才有意义'
  )
})

test('§3 restore：端口返回 ok:true 却没有恢复计数 → 判失败（伪造成功）', async () => {
  const catalog = catalogOf([pointRow({ id: 'gen-3' })])
  const forgedPort = { restore: async () => ({ ok: true, rollbackPointIds: [] }) }
  const result = await dataProtection.restoreRecoveryPoint('gen-3', { port: forgedPort, catalog })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'inconsistent-result')
  assert.equal(result.code, 'missing-restore-counts')
})

// ───────────────────────────────────────────── §4 F12 反馈：默认不上传隐私内容

const redactorOf = (replacer = (text) => text) => ({ redact: (value) => (typeof value === 'string' ? replacer(value) : value) })
const diagnosticPort = (snapshot) => ({ collect: async () => snapshot })

const baseDraft = (over = {}) =>
  feedback.createFeedbackDraft(
    {
      description: '点开设置就白屏',
      category: 'bug',
      contact: 'me@example.com',
      ...over,
    },
    clock
  )

test('§4 预览：未同意上传正文时 userContent 为 null（不是空串、不是空对象）', async () => {
  const draft = baseDraft()
  assert.equal(draft.allowUserContent, false, '缺省即不同意')
  const preview = await feedback.previewFeedback(draft, {
    diagnostics: diagnosticPort({ app: { version: '1.4.0' }, note: 'x' }),
    redactor: redactorOf(),
    now: clock,
  })
  assert.equal(preview.includesUserContent, false)
  assert.equal(preview.userContent, null)
  assert.deepEqual(preview.diagnostics.fields, ['app', 'note'])
})

test('§4 提交：没预览不许发；预览后改了草稿要重新预览', async () => {
  const sent = []
  const port = { send: async (request) => (sent.push(request), { ok: true, id: 'fb-1' }) }
  const draft = baseDraft()

  const noPreview = await feedback.submitFeedback(draft, { preview: null, port, now: clock })
  assert.deepEqual([noPreview.ok, noPreview.code], [false, 'preview-required'])
  assert.equal(sent.length, 0, '没有预览绝不发网络请求')

  const preview = await feedback.previewFeedback(draft, {
    diagnostics: diagnosticPort({ app: { version: '1.4.0' } }),
    redactor: redactorOf(),
    now: clock,
  })
  const edited = baseDraft({ description: '点开设置就白屏（补充：只在暗色模式）' })
  const stale = await feedback.submitFeedback(edited, { preview, port, now: clock })
  assert.deepEqual([stale.ok, stale.code], [false, 'preview-required'])
  assert.equal(sent.length, 0, '预览与草稿不一致绝不发')
})

test('§4 提交：脱敏失效 → 拒绝上传（宁可让用户重试，也不把密钥发出去）', async () => {
  const sent = []
  const port = { send: async (request) => (sent.push(request), { ok: true, id: 'fb-1' }) }
  const draft = baseDraft()
  // 身份脱敏器 = 端口失效：诊断里带的 token 原样留在载荷里。
  const preview = await feedback.previewFeedback(draft, {
    diagnostics: diagnosticPort({ note: 'retry with sk-abcdefghijklmnopqrstuvwx failed' }),
    redactor: redactorOf(),
    now: clock,
  })
  const result = await feedback.submitFeedback(draft, { preview, port, now: clock })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unredacted-diagnostics')
  assert.equal(sent.length, 0, '脱敏失效时不得发送')
  assert.deepEqual(feedback.findUnredactedLeaks(preview.diagnostics.redacted), ['note'])
})

test('§4 提交：脱敏生效 → 上传成功；载荷里 userContent 恒为 null 且带回执 id', async () => {
  const sent = []
  const port = { send: async (request) => (sent.push(request), { ok: true, id: 'fb-7' }) }
  const draft = baseDraft()
  const preview = await feedback.previewFeedback(draft, {
    diagnostics: diagnosticPort({ note: 'retry with sk-abcdefghijklmnopqrstuvwx failed', token: 'abc' }),
    redactor: redactorOf((text) => text.replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')),
    now: clock,
  })
  assert.equal(preview.diagnostics.redacted.note, 'retry with [REDACTED] failed')
  assert.equal(preview.diagnostics.redacted.token, '[REDACTED]', '敏感键名整值替换')
  assert.ok(preview.diagnostics.redactedCount >= 1)

  const result = await feedback.submitFeedback(draft, { preview, port, now: clock })
  assert.deepEqual(result, { ok: true, id: 'fb-7' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].userContent, null, '未同意 → 载荷里绝不出现正文与联系方式')
  assert.equal(sent[0].schemaVersion, feedback.FEEDBACK_UPLOAD_SCHEMA_VERSION)
  assert.equal(sent[0].draftFingerprint, preview.draftFingerprint)
})

test('§4 提交：用户同意后才带正文；端口「成功」却没有回执 id 不算送达', async () => {
  const draft = baseDraft({ allowUserContent: true })
  const preview = await feedback.previewFeedback(draft, {
    diagnostics: diagnosticPort({ app: { version: '1.4.0' } }),
    redactor: redactorOf(),
    now: clock,
  })
  assert.equal(preview.includesUserContent, true)
  assert.deepEqual(preview.userContent, { description: '点开设置就白屏', contact: 'me@example.com' })

  const sent = []
  const goodPort = { send: async (request) => (sent.push(request), { ok: true, id: 'fb-8' }) }
  assert.deepEqual(await feedback.submitFeedback(draft, { preview, port: goodPort, now: clock }), {
    ok: true,
    id: 'fb-8',
  })
  assert.deepEqual(sent[0].userContent, { description: '点开设置就白屏', contact: 'me@example.com' })

  const noId = { send: async () => ({ ok: true }) }
  const invalid = await feedback.submitFeedback(draft, { preview, port: noId, now: clock })
  assert.deepEqual([invalid.ok, invalid.code], [false, 'transport-invalid'])

  const boom = {
    send: async () => {
      throw new Error('502')
    },
  }
  const failed = await feedback.submitFeedback(draft, { preview, port: boom, now: clock })
  assert.deepEqual([failed.ok, failed.code], [false, 'transport-failed'])
})

test('§4 预览失败不伪造：没接诊断端口 / 采集抛错都要显式失败', async () => {
  const draft = baseDraft()
  await assert.rejects(
    () => feedback.previewFeedback(draft, { redactor: redactorOf(), now: clock }),
    (err) => err.code === 'diagnostics-missing'
  )
  await assert.rejects(
    () =>
      feedback.previewFeedback(draft, {
        diagnostics: {
          collect: async () => {
            throw new Error('collector down')
          },
        },
        redactor: redactorOf(),
        now: clock,
      }),
    (err) => err.code === 'diagnostics-failed'
  )
})

test('§4 导出：本机副本带正文，诊断部分仍走脱敏', async () => {
  const draft = baseDraft()
  const preview = await feedback.previewFeedback(draft, {
    diagnostics: diagnosticPort({ note: 'Bearer abcdefghijklmnop' }),
    redactor: redactorOf((text) => text.replace(/Bearer [A-Za-z0-9._-]{12,}/gi, '[REDACTED]')),
    now: clock,
  })
  const bundle = feedback.exportFeedbackBundle(draft, preview)
  assert.match(bundle, /点开设置就白屏/, '导出是用户自己的副本，正文要在')
  assert.match(bundle, /\[REDACTED\]/)
  assert.doesNotMatch(bundle, /Bearer [A-Za-z0-9._-]{12,}/)
})

// ───────────────────────────────────────────── §4 F14 更新：真源 + 不可绕过

const installed = { versionCode: 17, artifactVariant: 'standard' }
const goodRelease = (over = {}) => ({
  version: '1.4.1',
  versionCode: 18,
  changes: ['修复白屏'],
  size: 1024,
  file: 'apk/app-standard.apk',
  buildType: 'stable',
  artifactVariant: 'standard',
  sha256: 'a'.repeat(64),
  ...over,
})

test('§4 更新评估：挑出可装的新版；缺 SHA256 不许说成「已是最新」', async () => {
  const decided = updates.evaluateUpdate({
    rows: [goodRelease(), goodRelease({ version: '1.4.0', versionCode: 16 })],
    installed,
    channel: 'stable',
  })
  assert.equal(decided.ok, true)
  assert.equal(decided.release.versionCode, 18)

  const incomplete = updates.evaluateUpdate({
    rows: [
      {
        version: '1.4.2',
        versionCode: 19,
        changes: [],
        size: 1024,
        file: 'apk/app-standard.apk',
        buildType: 'stable',
      },
    ],
    installed,
    channel: 'stable',
  })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.reason, 'no-installable-variant', '字段缺失 ≠ 已是最新')
  assert.notEqual(incomplete.reason, 'up-to-date')

  const upToDate = updates.evaluateUpdate({ rows: [goodRelease({ versionCode: 17 })], installed, channel: 'stable' })
  assert.deepEqual([upToDate.ok, upToDate.reason], [false, 'up-to-date'])

  const ambiguous = updates.evaluateUpdate({
    rows: [goodRelease(), goodRelease({ file: 'apk/app-standard-2.apk' })],
    installed,
    channel: 'stable',
  })
  assert.deepEqual([ambiguous.ok, ambiguous.reason], [false, 'policy-error'], '同号歧义不许随便挑一个')
})

test('§4 更新检查：连不上 / 清单脏 / 取消 三种失败分开说，不返回空清单', async () => {
  const aborted = new AbortController()
  const abortedResult = await updates.checkForUpdate({
    port: {
      fetch: async (signal) => {
        aborted.abort()
        throw new Error('AbortError')
      },
    },
    signal: aborted.signal,
  })
  assert.deepEqual([abortedResult.ok, abortedResult.reason], [false, 'aborted'])

  const offline = await updates.checkForUpdate({
    port: {
      fetch: async () => {
        throw new Error('MANIFEST_HTTP_502')
      },
    },
    signal: new AbortController().signal,
  })
  assert.deepEqual([offline.ok, offline.reason], [false, 'network'])

  const dirty = await updates.checkForUpdate({
    port: {
      fetch: async () => {
        throw new Error('INVALID_RELEASE')
      },
    },
    signal: new AbortController().signal,
  })
  assert.deepEqual([dirty.ok, dirty.reason], [false, 'manifest'], '清单坏了要人去看发布机，与断网不是一件事')

  const ok = await updates.checkForUpdate({
    port: { fetch: async () => ({ rows: [goodRelease()], base: 'http://dl.example' }) },
    signal: new AbortController().signal,
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.base, 'http://dl.example')
})

test('§4 更新安装：伪造 decision / 字段不全一律拒绝，安装器不被调用', async () => {
  const installedCalls = []
  const installer = {
    install: async (request) => {
      installedCalls.push(request)
      return { status: 'installer-opened' }
    },
  }
  const decision = updates.evaluateUpdate({ rows: [goodRelease()], installed, channel: 'stable' })
  assert.equal(decision.ok, true)

  // 1) 没评估就装
  const notEvaluated = await updates.openUpdate({
    decision: null,
    release: goodRelease(),
    installed,
    channel: 'stable',
    installer,
  })
  assert.deepEqual([notEvaluated.ok, notEvaluated.reason], [false, 'not-evaluated'])

  // 2) 伪造 decision：判定说 ok，但包里没有 SHA256（生产不能靠调用方自证）
  const noSha = goodRelease({ sha256: undefined })
  const forged = await updates.openUpdate({
    decision: { ok: true, release: noSha, selection: { incomplete: 0 } },
    release: noSha,
    installed,
    channel: 'stable',
    installer,
  })
  assert.deepEqual([forged.ok, forged.reason], [false, 'integrity'])
  assert.match(forged.detail, /sha256/)

  // 3) 用 A 的判定装 B 的包
  const swapped = await updates.openUpdate({
    decision,
    release: goodRelease({ file: 'apk/app-other.apk' }),
    installed,
    channel: 'stable',
    installer,
  })
  assert.deepEqual([swapped.ok, swapped.reason], [false, 'not-evaluated'])

  assert.equal(installedCalls.length, 0, '上面三条都不得让安装器被调用')

  // 4) 正常路径：安装器拿到的是 VerifiedRelease（sha256/size/变体/渠道都在）
  const opened = await updates.openUpdate({
    decision,
    release: decision.release,
    installed,
    channel: 'stable',
    installer,
  })
  assert.deepEqual(opened, { ok: true, status: 'installer-opened' })
  assert.equal(installedCalls.length, 1)
  assert.equal(installedCalls[0].release.sha256, 'a'.repeat(64))
  assert.equal(installedCalls[0].release.artifactVariant, 'standard')
  assert.equal(installedCalls[0].release.buildType, 'stable')

  // 5) 安装器抛错 → 失败关闭
  const boom = await updates.openUpdate({
    decision,
    release: decision.release,
    installed,
    channel: 'stable',
    installer: {
      install: async () => {
        throw new Error('installer denied')
      },
    },
  })
  assert.deepEqual([boom.ok, boom.reason], [false, 'installer-failed'])
})

test('§4 更新渠道：只从真源读，脏值回落调用方给的默认值', async () => {
  const memory = (value) => ({
    getItem: () => value,
    setItem: () => {},
    removeItem: () => {},
  })
  assert.equal(updates.resolveUpdateChannel('prerelease', memory('stable')), 'stable')
  assert.equal(updates.resolveUpdateChannel('prerelease', memory('release')), 'prerelease')
  assert.equal(updates.resolveUpdateChannel('stable', undefined), 'stable')
})
