// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W11-07 · 移动端「会话抽屉 + 设置屏」展示层（`src/presentation/settings/**`）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w11-07-mobile-sessions-settings.test.mjs
//
// 六个断言组，每组都配负向对照（注入违规必须红、还原必须绿）：
//   [1] 分组边界：今天 / 昨天 / 7 天内 / 跨月各一条
//   [2] 分组边界负向：边界时刻（今天 00:00 前 1ms）与时区（+08 vs UTC）不得串组
//   [3] 删除写墓碑 + 清空历史不写墓碑（两条负向对照：拿对方的日志跑自己的断言必须红）
//   [4] 卡密重复提交只扣一次（负向：换新幂等键 = 二次扣减，同一个断言必须红）
//   [5] 更新检查：验签失败 ⇒「更新已停用」，绝不落到「可更新」
//   [6] 端口缺失 ⇒ 区块禁用且有「未接线」标记（负向：端口齐全时必须判「已接线」，假装可用即红）
//   [7] 静态：`src/presentation/settings/**` 零 idb / @capacitor / 网络客户端 import
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const presentation = await loadTsModule('src/presentation/settings/index.ts')
const walletModule = await loadTsModule('src/features/wallet/index.ts')
const deletionContract = await loadTsModule('src/services/chat/protection/deletionContract.ts')

const { createSessionsScreen, createSettingsScreen, UNWIRED_LABEL, UPDATE_DISABLED_LABEL } = presentation
const { createWalletService } = walletModule

// ───────────────────────── 公共夹具 ─────────────────────────

const DAY = 86_400_000
/** 固定时刻：2026-03-01 00:30 (+08) = 2026-02-28T16:30Z。挑这个点是为了让「今天 00:00 前 1ms」落在昨天。 */
const NOW = Date.UTC(2026, 1, 28, 16, 30)

/** UTC+8 的日界（不依赖运行环境的时区）。 */
const plus8StartOfDay = (atMs) => {
  const shifted = new Date(atMs + 8 * 3_600_000)
  shifted.setUTCHours(0, 0, 0, 0)
  return shifted.getTime() - 8 * 3_600_000
}

/** UTC 的日界：同一个时刻在另一个时区里本该落到别的桶。 */
const utcStartOfDay = (atMs) => {
  const shifted = new Date(atMs)
  shifted.setUTCHours(0, 0, 0, 0)
  return shifted.getTime()
}

const LABELS = {
  sessionHistoryTimelineLabelToday: '今天',
  sessionHistoryTimelineLabelYesterday: '昨天',
  sessionHistoryTimelineLabel7days: '近 7 天',
  sessionHistoryTimelineLabel30days: '近 30 天',
}
/** 分组文案（真实现由 i18n 注入；这里给出可直接比较的字面值）。 */
const translate = (key) => LABELS[key] ?? key

/** 负向对照工具：`fn` 是「本该红」的断言。它没红就说明这条断言抓不到违规。 */
const expectRed = (fn, label) => {
  let red = false
  try {
    fn()
  } catch {
    red = true
  }
  assert.equal(red, true, `负向对照失败：「${label}」本该报错却是绿的`)
}

const makeSessionStore = (seed) => {
  const sessions = new Map()
  for (const session of seed) {
    sessions.set(session.id, { messages: [], ...session })
  }
  return {
    ids: () => [...sessions.keys()],
    async loadSessionSummaries() {
      return [...sessions.values()].map((session) => {
        const summary = {
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        }
        return typeof session.pinnedAt === 'number' ? { ...summary, pinnedAt: session.pinnedAt } : summary
      })
    },
    async loadSession(id) {
      return sessions.get(id)
    },
    async saveSession(session) {
      sessions.set(session.id, session)
    },
    async renameSession(id, title) {
      sessions.set(id, { ...sessions.get(id), title })
    },
    async deleteSession(id) {
      sessions.delete(id)
    },
  }
}

const session = (id, updatedAt) => ({ id, title: `会话 ${id}`, createdAt: updatedAt, updatedAt })

/** 删 / 清空历史两条路共用的一副端口；`log` 记录**墓碑与清空**分别发生过什么。 */
const deletionPorts = (store, log) => ({
  store,
  clock: { now: () => NOW },
  translate,
  startOfDay: plus8StartOfDay,
  scope: { currentScopeId: async () => 'acct-1' },
  attachmentRefs: {
    refsOf: async () => ({ fileIds: ['f1', 'f2'], assetIds: ['a1'] }),
  },
  tombstones: {
    append: async (list) => {
      log.tombstones.push(...list)
      return list
    },
  },
  attachments: {
    reclaim: async (input) => {
      log.reclaimed.push(input)
      return { removedFiles: input.fileIds, removedAssets: input.assetIds }
    },
  },
  clearHistory: {
    clear: async () => {
      log.cleared += 1
    },
  },
})

const emptyLog = () => ({ tombstones: [], reclaimed: [], cleared: 0 })

const groupLabelOf = (groups, sessionId) => {
  const hit = groups.find((group) => group.sessions.some((entry) => entry.id === sessionId))
  return hit === undefined ? null : hit.label
}

// ───────────────────────── [1] 分组：四个桶各一条 ─────────────────────────

test('W11-07 分组：今天 / 昨天 / 7 天内 / 按月各归各位', async () => {
  const todayStart = plus8StartOfDay(NOW)
  const store = makeSessionStore([
    session('today', todayStart),
    session('yesterday', todayStart - 2 * 3_600_000),
    session('week', todayStart - 3 * DAY),
    session('month', todayStart - 40 * DAY),
  ])
  const screen = createSessionsScreen({
    store,
    clock: { now: () => NOW },
    translate,
    startOfDay: plus8StartOfDay,
  })
  const outcome = await screen.refresh()
  assert.equal(outcome.ok, true)
  const { groups, status } = screen.getState()
  assert.equal(status, 'ready')

  assert.equal(groupLabelOf(groups, 'today'), '今天')
  assert.equal(groupLabelOf(groups, 'yesterday'), '昨天')
  assert.equal(groupLabelOf(groups, 'week'), '近 7 天')
  // 跨月桶的 key 是 `YYYY-MM`，label 与 key 相同（没有对应的时间桶文案）。
  const monthLabel = groupLabelOf(groups, 'month')
  assert.match(monthLabel, /^\d{4}-\d{2}$/)
  assert.notEqual(monthLabel, '今天')
  // 40 天前必然越过「近 30 天」，落到月份桶 —— 四个桶互不相同。
  assert.equal(new Set([groupLabelOf(groups, 'today'), groupLabelOf(groups, 'yesterday'), groupLabelOf(groups, 'week'), monthLabel]).size, 4)
})

// ───────────────────────── [2] 分组负向：边界时刻 / 时区 ─────────────────────────

test('W11-07 分组负向：边界时刻不串组（今天 00:00 前 1ms 必须落昨天）', async () => {
  const todayStart = plus8StartOfDay(NOW)
  const store = makeSessionStore([
    session('edge-in', todayStart),
    session('edge-out', todayStart - 1),
  ])
  const screen = createSessionsScreen({
    store,
    clock: { now: () => NOW },
    translate,
    startOfDay: plus8StartOfDay,
  })
  await screen.refresh()
  const { groups } = screen.getState()

  assert.equal(groupLabelOf(groups, 'edge-in'), '今天')
  assert.equal(groupLabelOf(groups, 'edge-out'), '昨天')
  // 负向对照：把两者写成同组就必须红 —— 这条断言就是「边界不串组」的判据。
  expectRed(
    () => assert.equal(groupLabelOf(groups, 'edge-out'), groupLabelOf(groups, 'edge-in')),
    '边界时刻与今天同组'
  )
})

test('W11-07 分组负向：同一个时刻在不同时区不得落进同一个桶', async () => {
  const store = makeSessionStore([session('tz', plus8StartOfDay(NOW) - 3_600_000)])
  const inPlus8 = createSessionsScreen({ store, clock: { now: () => NOW }, translate, startOfDay: plus8StartOfDay })
  const inUtc = createSessionsScreen({ store, clock: { now: () => NOW }, translate, startOfDay: utcStartOfDay })
  await inPlus8.refresh()
  await inUtc.refresh()

  const plus8Label = groupLabelOf(inPlus8.getState().groups, 'tz')
  const utcLabel = groupLabelOf(inUtc.getState().groups, 'tz')
  assert.equal(plus8Label, '昨天')
  assert.equal(utcLabel, '今天')
  // 时区要是真的被忽略了（比如纯层自己 new Date），这两条必然相同。
  expectRed(() => assert.equal(plus8Label, utcLabel), '时区被忽略（+08 与 UTC 同组）')
})

// ───────────────────────── [3] 墓碑：删会话写、清空历史不写 ─────────────────────────

const assertDeleteWroteTombstone = (log) => {
  assert.equal(log.tombstones.length, 1, '删会话必须写且只写一条墓碑')
  const [tombstone] = log.tombstones
  assert.equal(tombstone.objectId, 'session:s1')
  assert.equal(tombstone.reason, 'session-delete')
  // 闭包带走的字节要能审计：只写 scope 说不出「丢了哪些附件」（合同按字典序归一）。
  assert.deepEqual([...tombstone.collected], ['asset:a1', 'file:f1', 'file:f2'])
  // 与 W10-04 合同产出的对象逐字段相等 —— 形状不是本层自己编的。
  const expected = deletionContract.objectTombstone({
    objectId: deletionContract.objectRef('session', 's1'),
    reason: 'session-delete',
    deletedAt: NOW,
    scopeId: 'acct-1',
    collected: ['file:f1', 'file:f2', 'asset:a1'],
  })
  assert.deepEqual(tombstone, expected)
}

const assertClearWroteNoTombstone = (log) => {
  assert.equal(log.tombstones.length, 0, '清空历史不得写墓碑（会话还在，写墓碑会让恢复把它当已删）')
  assert.equal(log.cleared, 1, '清空历史必须真的调了清空端口')
}

const runDelete = async () => {
  const log = emptyLog()
  const store = makeSessionStore([session('s1', NOW - 3_600_000), session('s2', NOW - 7_200_000)])
  const screen = createSessionsScreen(deletionPorts(store, log))
  await screen.refresh()
  const outcome = await screen.removeSession('s1')
  return { log, outcome, store, screen }
}

const runClearHistory = async () => {
  const log = emptyLog()
  const store = makeSessionStore([session('s1', NOW - 3_600_000)])
  const screen = createSessionsScreen(deletionPorts(store, log))
  await screen.refresh()
  const outcome = await screen.clearHistory()
  return { log, outcome, store, screen }
}

test('W11-07 墓碑：删会话写墓碑并回收字节，清空历史不写墓碑', async () => {
  const deletion = await runDelete()
  assert.equal(deletion.outcome.ok, true)
  assertDeleteWroteTombstone(deletion.log)
  assert.deepEqual(deletion.store.ids(), ['s2'], '删除之后存储里只剩另一条会话')
  assert.deepEqual(deletion.log.reclaimed, [
    { sessionId: 's1', scopeId: 'acct-1', fileIds: ['f1', 'f2'], assetIds: ['a1'] },
  ])

  const cleared = await runClearHistory()
  assert.equal(cleared.outcome.ok, true)
  assert.equal(cleared.outcome.value.wroteTombstone, false)
  assertClearWroteNoTombstone(cleared.log)
})

test('W11-07 墓碑负向：两条断言交叉套用必须各自变红', async () => {
  const deletion = await runDelete()
  const cleared = await runClearHistory()
  // 把「清空历史」的日志喂给「删除必须写墓碑」的判据 → 必须红。
  expectRed(() => assertDeleteWroteTombstone(cleared.log), '清空历史的日志通过了「必须写墓碑」')
  // 把「删除」的日志喂给「清空历史不得写墓碑」的判据 → 必须红。
  expectRed(() => assertClearWroteNoTombstone(deletion.log), '删除的日志通过了「不得写墓碑」')
})

test('W11-07 墓碑负向：摘掉墓碑端口后删除必须被拒，且什么都没删', async () => {
  const log = emptyLog()
  const store = makeSessionStore([session('s1', NOW - 3_600_000)])
  const ports = deletionPorts(store, log)
  const broken = { ...ports, tombstones: undefined }
  const screen = createSessionsScreen(broken)
  await screen.refresh()
  const outcome = await screen.removeSession('s1')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'unwired')
  assert.deepEqual(store.ids(), ['s1'], '失败关闭：墓碑端口缺失时不许真的删掉会话')
  assert.equal(screen.getState().blocks.delete.wired, false)
})

// ───────────────────────── [4] 卡密：重复提交只扣一次 ─────────────────────────

const makeWalletHarness = () => {
  const seen = new Set()
  let charged = 0
  let points = 0
  const gateway = {
    fetchBalance: async () => ({ kind: 'ok', value: { points, serverRevision: String(charged), fetchedAtMs: NOW } }),
    fetchUsage: async () => ({ kind: 'ok', value: { records: [], nextCursor: null } }),
    redeem: async ({ requestId }) => {
      // 账本侧的唯一去重手段就是幂等键：同一个 requestId 再来一次 = 回放，不扣钱。
      if (!seen.has(requestId)) {
        seen.add(requestId)
        charged += 1
        points += 100
      }
      return {
        kind: 'ok',
        value: { points: 100, pending: false, balance: { points, serverRevision: String(charged), fetchedAtMs: NOW }, requestId },
      }
    },
    claim: async ({ requestId }) => ({
      kind: 'ok',
      value: { points: 0, balance: { points, serverRevision: String(charged), fetchedAtMs: NOW }, requestId },
    }),
  }
  const store = { read: async () => null, write: async () => {}, clear: async () => {} }
  const service = createWalletService({ gateway, store, clock: { nowMs: () => NOW } })
  return { gateway, service, charges: () => charged, distinctKeys: () => seen.size }
}

const makeSettingsScreen = (harness) => {
  let idCalls = 0
  const screen = createSettingsScreen({
    wallet: harness.service,
    ids: {
      next: () => {
        idCalls += 1
        return `req-${idCalls}`
      },
    },
  })
  return { screen, idCalls: () => idCalls }
}

const assertChargedOnce = (harness) => {
  assert.equal(harness.charges(), 1, '同一张卡密重复提交只允许扣减一次')
  assert.equal(harness.distinctKeys(), 1, '两次提交必须共用同一个幂等键')
}

test('W11-07 卡密：同一卡密重复提交只扣一次，幂等键只生成一次', async () => {
  const harness = makeWalletHarness()
  const { screen, idCalls } = makeSettingsScreen(harness)

  const first = await screen.redeemCard('CARD-9X0')
  const second = await screen.redeemCard('CARD-9X0')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.value.requestId, second.value.requestId, '两次提交必须带同一个 requestId')
  assert.equal(idCalls(), 1, '同一卡密只生成一把幂等键（失败重试也复用同一把）')
  assertChargedOnce(harness)

  const view = screen.getState().redeem
  assert.equal(view.kind, 'ok')
  assert.equal(view.points, 100)
  assert.equal(view.pending, false)
})

test('W11-07 卡密负向：去掉幂等键（每次新 requestId）必须被判成二次扣减', async () => {
  const harness = makeWalletHarness()
  // 模拟实现退化：直接拿两个不同的 requestId 打同一个卡密 —— 这正是「没有幂等键」的形态。
  await harness.gateway.redeem({ cardNo: 'CARD-9X0', requestId: 'raw-1' })
  await harness.gateway.redeem({ cardNo: 'CARD-9X0', requestId: 'raw-2' })
  assert.equal(harness.charges(), 2)
  expectRed(() => assertChargedOnce(harness), '缺幂等键导致的二次扣减没有被断言抓住')
})

test('W11-07 卡密失败关闭：没有幂等键来源就不许兑换', async () => {
  const harness = makeWalletHarness()
  const screen = createSettingsScreen({ wallet: harness.service })
  const outcome = await screen.redeemCard('CARD-9X0')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'unwired')
  assert.equal(harness.charges(), 0, '没有幂等键来源时绝不发起兑换（更不许替调用方编一个键）')
})

// ───────────────────────── [5] 更新检查：验签失败 ⇒ 更新已停用 ─────────────────────────

const makeUpdatePort = (behavior) => ({
  capability: () => ({ status: 'available', reason: 'supported', detail: '' }),
  installed: async () => ({ version: '1.4.0', versionCode: 140 }),
  check: async ({ channel }) => {
    if (behavior.kind === 'available') {
      return {
        kind: 'available',
        installed: { version: '1.4.0', versionCode: 140 },
        candidate: {
          channel,
          version: '1.5.0',
          versionCode: 150,
          url: 'https://dl.example.com/app-1.5.0.apk',
          sha256: 'a'.repeat(64),
          size: 1024,
        },
      }
    }
    const error = new Error(`验签失败（${behavior.kind}）`)
    error.kind = behavior.kind
    throw error
  },
})

const assertUpdateDisabled = (view) => {
  assert.equal(view.kind, 'disabled', '验签失败必须落成 disabled（不是 available / failed）')
  assert.equal(view.label, UPDATE_DISABLED_LABEL)
  assert.equal(view.label, '更新已停用')
}

test('W11-07 更新：验签失败 ⇒「更新已停用」而不是「可更新」', async () => {
  for (const kind of ['signature-invalid', 'signature-required']) {
    const screen = createSettingsScreen({ appUpdate: makeUpdatePort({ kind }) })
    const outcome = await screen.checkUpdate('stable')
    const view = screen.getState().update
    assertUpdateDisabled(view)
    assert.equal(view.detail.startsWith(kind), true, '停用原因要带可定位的码')
    assert.equal(outcome.ok, true, '「已停用」是一次完成的检查，不是调用失败')
    // 负向对照：验签失败绝不能被当成「可更新」。
    expectRed(() => assert.equal(view.kind, 'available'), '验签失败被当成可更新')
  }
})

test('W11-07 更新：可更新与网络失败分别落成 available / failed（负向：两者都不许说成已停用）', async () => {
  const okScreen = createSettingsScreen({ appUpdate: makeUpdatePort({ kind: 'available' }) })
  await okScreen.checkUpdate('stable')
  const available = okScreen.getState().update
  assert.equal(available.kind, 'available')
  assert.equal(available.version, '1.5.0')
  expectRed(() => assertUpdateDisabled(available), '可更新被误判成已停用')

  const brokenScreen = createSettingsScreen({ appUpdate: makeUpdatePort({ kind: 'network' }) })
  await brokenScreen.checkUpdate('stable')
  const failed = brokenScreen.getState().update
  assert.equal(failed.kind, 'failed')
  expectRed(() => assertUpdateDisabled(failed), '网络失败被误判成已停用（会把用户吓退）')
})

// ───────────────────────── [6] 端口缺失 ⇒ 未接线并禁用 ─────────────────────────

const assertBlockUnwired = (screen, state, blockId) => {
  const block = state.blocks[blockId]
  assert.equal(block.wired, false, `${blockId} 端口缺失时必须判为未接线`)
  assert.equal(block.missing.length > 0, true, '未接线必须点名缺了哪些端口')
  assert.equal(block.note.startsWith(UNWIRED_LABEL), true, `未接线标记必须以「${UNWIRED_LABEL}」开头`)
  assert.equal(screen.getState().blocks[blockId].wired, false)
}

test('W11-07 失败关闭：会话抽屉缺端口 ⇒ 区块未接线且动作被拒', async () => {
  const screen = createSessionsScreen({})
  const state = screen.getState()
  for (const blockId of ['list', 'rename', 'pin', 'delete', 'clear-history', 'search']) {
    assertBlockUnwired(screen, state, blockId)
  }
  assert.equal(state.status, 'unwired', '端口全缺时不许显示成空列表（那会被读成「会话都没了」）')
  assert.equal(state.search.kind, 'unwired')

  const removal = await screen.removeSession('s1')
  assert.equal(removal.ok, false)
  assert.equal(removal.code, 'unwired')
  const search = await screen.setQuery('鲸落')
  assert.equal(search.ok, false)
  assert.equal(search.code, 'unwired')
  assert.equal(screen.getState().refusal.code, 'unwired', '被拒的操作必须留下原因，不能静默')
})

test('W11-07 失败关闭：设置屏缺端口 ⇒ 七个区块全部未接线且动作被拒', async () => {
  const screen = createSettingsScreen({})
  const state = screen.getState()
  for (const blockId of ['models', 'accounts', 'redeem', 'ledger', 'orders', 'updates', 'feedback']) {
    assertBlockUnwired(screen, state, blockId)
  }
  assert.equal(state.update.kind, 'unwired')
  const checked = await screen.checkUpdate('stable')
  assert.equal(checked.ok, false)
  assert.equal(checked.code, 'unwired')
  const redeemed = await screen.redeemCard('CARD-9X0')
  assert.equal(redeemed.ok, false)
  assert.equal(redeemed.code, 'unwired')
})

test('W11-07 失败关闭负向：端口齐全时必须判「已接线」，假装可用会被抓住', async () => {
  const full = createSessionsScreen(deletionPorts(makeSessionStore([session('s1', NOW)]), emptyLog()))
  // 负向对照一：把「必须未接线」套到端口齐全的屏幕上 → 必须红。
  expectRed(() => assertBlockUnwired(full, full.getState(), 'delete'), '端口齐全却被判成未接线')
  assert.equal(full.getState().blocks.delete.wired, true)

  // 负向对照二：假装「未接线但动作可用」——端口缺失的屏幕里，动作必须仍返回 unwired。
  const unwired = createSessionsScreen({})
  const removal = await unwired.removeSession('s1')
  expectRed(
    () => assert.equal(removal.ok, true, '端口缺失却返回成功'),
    '端口缺失却假装删除成功'
  )
})

// ───────────────────────── [7] 静态：展示层零平台 / 网络客户端 import ─────────────────────────

const PRESENTATION_DIR = path.join(ROOT, 'src', 'presentation', 'settings')

const FORBIDDEN_SPECIFIERS = [
  [/^idb(\/|$)/, 'idb'],
  [/^@capacitor(\/|$)/, '@capacitor'],
  [/services\/api\/(client|sse|openaiAdapter)\.js$/, '网络客户端'],
  [/services\/ours\/(transport|api|storage)\.js$/, 'ours 传输层'],
  [/diagnostics\/transport\.(http|legacy)\.js$/, '诊断上传客户端'],
  [/^expo(-|\/)/, 'expo 原生模块'],
]

const specifiersOf = (text) => {
  const found = []
  const patterns = [
    /^\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]/gm,
    /^\s*import\s*['"]([^'"]+)['"]/gm,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      found.push(match[1])
    }
  }
  return found
}

const scanEntries = (entries) => {
  const hits = []
  for (const entry of entries) {
    for (const specifier of specifiersOf(entry.text)) {
      for (const [pattern, label] of FORBIDDEN_SPECIFIERS) {
        if (pattern.test(specifier)) {
          hits.push(`${entry.file} -> ${specifier} (${label})`)
        }
      }
    }
  }
  return hits
}

const readPresentationEntries = () =>
  fs
    .readdirSync(PRESENTATION_DIR, { recursive: true })
    .map((name) => String(name).split(path.sep).join('/'))
    .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(PRESENTATION_DIR, name), 'utf8') }))

test('W11-07 静态：展示层零 idb / @capacitor / 网络客户端 import', () => {
  const entries = readPresentationEntries()
  assert.equal(entries.length > 0, true, '扫描范围不能是空的（空扫描等于没有门禁）')
  assert.deepEqual(scanEntries(entries), [])

  // 负向对照：把一行违规 import 植进去，同一个扫描器必须抓到。
  const planted = [...entries, { file: 'planted.ts', text: "import { openDB } from 'idb'\n" }]
  assert.deepEqual(scanEntries(planted), ['planted.ts -> idb (idb)'])
})
