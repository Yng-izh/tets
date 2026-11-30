// [layer: unit | 依赖: 无（fake 槽位 + 内存端口 + 源码与运行时接线校验，不碰网络 / IDB / RN / Android） | 耗时: <1s]
//
// W15-06：根布局 `_layout.tsx`、主聊天工作台 `index.tsx` 与会话抽屉 `sessions.tsx` 入口合龙测试。
//
// 覆盖四组核心契约（每组均配负向对照）：
//   1. `app/_layout.tsx` 接入了 `runStartupSequence` / `mayRenderMainUi` 与
//      `ChatScreenPortsProvider` + `createChatScreenPorts`，并保留既有 W11-08 契约；
//   2. 四态拦截：`blocked` / `version-too-new` / `recovering` 绝不挂载主界面或暴露可写聊天端口；
//      只有 `ready`（且非只读）时才构造并注入 `ChatScreenPorts`，且注入后 `createChatScreenCore`
//      直接进入 `assembly.ready === true`（消除「本机装配未完成，输入已关闭」）；
//   3. 入口分层——`app/index.tsx` 能去 `/settings`（抽屉底部「账号与设置」），`/sessions` 在首页
//      **没有**入口；`/models`、`/wallet`、`/login` 由设置页承载（经弹层 `openRoute` 落到
//      `router.push`）。断言的是「真有一条通往该路由的导航调用」，不看某种具体写法；
//   4. `app/(screen)/sessions.tsx` 支持点选会话或新建会话跳回 `/` 并切换 `sessionId`。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))

const wiring = await loadTsModule('apps/mobile/src/shell/featureWiring.ts')
const { FEATURE_PORT_REQUIREMENTS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')
const bootStateMod = await loadTsModule('apps/mobile/src/bootstrap/bootState.ts')
const sequenceMod = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const chatWiring = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const chatCore = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')

const { PORT_SLOTS } = wiring

// ───────────────────────── 0. 装配夹具（与 W14-01 同口径）

const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
const outOfScope = (name) => async () => {
  throw new Error(`${name} 不该在启动与端口装配阶段被调用`)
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

const featurePorts = (overrides = {}) => {
  const base = Object.fromEntries(
    Object.entries(FEATURE_PORT_REQUIREMENTS).map(([feature, members]) => [
      feature,
      Object.fromEntries(members.map((member) => [member, outOfScope(`${feature}.${member}`)])),
    ]),
  )
  for (const [feature, patch] of Object.entries(overrides)) {
    base[feature] = { ...base[feature], ...patch }
  }
  return base
}

const platformAdapters = () => ({
  lifecycle: { capability, snapshot: outOfScope('lifecycle.snapshot'), subscribe: outOfScope('lifecycle.subscribe') },
  clipboardAudio: {
    capability: () => ({ clipboard: capability(), audio: capability() }),
    writeText: outOfScope('clipboardAudio.writeText'),
    readText: outOfScope('clipboardAudio.readText'),
    playCue: outOfScope('clipboardAudio.playCue'),
  },
  checkout: { capability, openPayPage: outOfScope('checkout.openPayPage'), verifyPayment: outOfScope('checkout.verifyPayment') },
  deviceIdentity: { capability, read: outOfScope('deviceIdentity.read'), rotate: outOfScope('deviceIdentity.rotate') },
  appUpdate: { capability, installed: outOfScope('appUpdate.installed'), check: outOfScope('appUpdate.check'), apply: outOfScope('appUpdate.apply') },
})

const WITNESS_EMPTY = { committedAt: '', hasData: false }

const slotFixtures = (over = {}) => ({
  sqlite: () => ({
    target: {
      ensureStore: async () => {},
      writeAll: async () => {},
      count: async () => 0,
      readIds: async () => [],
      witness: async () => WITNESS_EMPTY,
      markCommitted: async () => {},
      close: async () => {},
    },
    witness: async () => WITNESS_EMPTY,
    journalStore: over.journalStore ?? memoryStore(),
    stateStore: over.stateStore ?? memoryStore(),
  }),
  'legacy-idb': () => ({
    source: {
      version: async () => 12,
      storeNames: async () => ['sessions'],
      count: async () => 0,
      readAll: async () => [],
      close: async () => {},
    },
    sourceSnapshot: async () => ({ available: true, version: 12, recordCount: 0 }),
  }),
  'host-ports': () => ({ network: {}, secureStore: {}, files: {} }),
  'native-adapters': () => ({ adapters: platformAdapters() }),
})

const seedFor = (featureOverrides = {}) => ({
  platform: 'ios',
  features: featurePorts(featureOverrides),
  snapshot: {},
  clock: { now: () => 1_700_000_000_000 },
  ids: { next: () => 'id-1' },
  checksum: { sha256: async (text) => `h:${text.length}` },
})

const readyLoader = (featureOverrides = {}) => {
  const fixtures = slotFixtures()
  const registry = wiring.createPortRegistry()
  for (const slot of PORT_SLOTS) {
    registry.register(slot, fixtures[slot], { origin: `w15-06-test:${slot}` })
  }
  return {
    registry,
    load: wiring.createMobileEnvironmentLoader(seedFor(featureOverrides), registry),
  }
}

/**
 * 与 `app/_layout.tsx` 中 `resolveChatScreenPorts` 完全一致的门禁逻辑：
 * 只有 `mayRenderMainUi(seq.state)` 为真、非只读、且 `seq.container !== null` 时才构造 `ChatScreenPorts`。
 */
const gateChatPorts = (seq, { readOnly = false, sessionId = null } = {}) => {
  if (seq === null || readOnly || !bootStateMod.mayRenderMainUi(seq.state) || seq.container === null) {
    return null
  }
  return chatWiring.createChatScreenPorts(seq.container, { sessionId })
}

// ───────────────────────── 1. `app/_layout.tsx` 接入校验

test('1. app/_layout.tsx 接入 runStartupSequence / mayRenderMainUi 与 ChatScreenPortsProvider + createChatScreenPorts', () => {
  const source = readFileSync(path.join(REPO, 'apps/mobile/app/_layout.tsx'), 'utf8')

  // 必须真的调用 runStartupSequence、mayRenderMainUi、createChatScreenPorts 并挂载 ChatScreenPortsProvider
  assert.match(source, /\brunStartupSequence\s*\(/, '根布局必须调用 runStartupSequence')
  assert.match(source, /\bmayRenderMainUi\s*\(/, '根布局必须调用 mayRenderMainUi 四态守卫')
  assert.match(source, /\bcreateChatScreenPorts\s*\(/, '根布局必须调用 createChatScreenPorts 构造聊天端口')
  assert.match(source, /<ChatScreenPortsProvider\s+ports=\{chatPorts\}>/, 'ready 分支必须用 ChatScreenPortsProvider 注入 chatPorts')
  assert.match(source, /<ChatScreenPortsProvider\s+ports=\{null\}>/, '只读安全模式分支必须显式向 ChatScreenPortsProvider 传 null')

  // 版本过新拦截页必须展示 foundVersion / supportedVersion 与「请先升级应用再打开。记录没有丢失。」
  // （默认可见文案改成人话，来自 rescueCopy.ts；版本号进折叠区「查看技术与诊断信息」）
  assert.match(source, /bootState\.kind === 'version-too-new'/, '必须单列 version-too-new 分支')
  assert.match(source, /VersionTooNewScreen/, '必须渲染 VersionTooNewScreen 拦截页')
  assert.match(source, /foundVersion/, '必须展示 foundVersion')
  assert.match(source, /supportedVersion/, '必须展示 supportedVersion')
  assert.ok(source.includes('RESCUE_COPY.versionTooNew.body'), '拦截页必须渲染不丢数据的升级提示文案')
  const copySource = readFileSync(path.join(REPO, 'apps/mobile/src/presentation/rescue/rescueCopy.ts'), 'utf8')
  assert.ok(copySource.includes('请先升级应用再打开。记录没有丢失。'), '升级提示必须同时说明「记录没有丢失」')
  assert.ok(!source.includes('数据比应用新，请升级 App'), '旧文案不得残留（含注释，避免断言被注释蒙混）')

  // 负向对照：一段没有挂载 ChatScreenPortsProvider 的旧版 _layout，上述断言必须能抓出缺失
  const legacySource = source.replace(/<ChatScreenPortsProvider[^>]*>/g, '<View>')
  assert.equal(/<ChatScreenPortsProvider\s+ports=\{chatPorts\}>/.test(legacySource), false)
})

// ───────────────────────── 2. 四态拦截与 ChatScreenPorts 注入门禁

test('2a. 四态拦截：blocked / version-too-new / recovering 绝不挂载主界面或暴露可写聊天端口', async () => {
  // (1) blocked：缺槽位导致装配失败
  const blockedSeq = await sequenceMod.runStartupSequence({
    load: wiring.createMobileEnvironmentLoader(seedFor(), wiring.createPortRegistry()),
  })
  assert.equal(blockedSeq.state.kind, 'blocked')
  assert.equal(bootStateMod.mayRenderMainUi(blockedSeq.state), false)
  assert.equal(gateChatPorts(blockedSeq), null, 'blocked 状态绝不构造 ChatScreenPorts')

  // (2) version-too-new：库版本高于当前应用支持版本
  const { load: loadForTooNew } = readyLoader()
  const tooNewSeq = await sequenceMod.runStartupSequence({
    load: loadForTooNew,
    readPersistence: async () => ({
      kind: 'version-too-new',
      reason: '存储版本 9 高于当前支持版本 3',
      foundVersion: 9,
      supportedVersion: 3,
    }),
  })
  assert.equal(tooNewSeq.state.kind, 'version-too-new')
  assert.equal(bootStateMod.mayRenderMainUi(tooNewSeq.state), false)
  assert.notEqual(tooNewSeq.container, null, '装配已完成但被版本守卫拦下')
  assert.equal(gateChatPorts(tooNewSeq), null, 'version-too-new 即使有 container 也绝不暴露聊天端口')

  // (3) recovering：持久化读取或迁移失败进入恢复态
  const { load: loadForRecovering } = readyLoader()
  const recoveringSeq = await sequenceMod.runStartupSequence({
    load: loadForRecovering,
    readPersistence: async () => {
      throw new Error('迁移状态损坏')
    },
  })
  assert.equal(recoveringSeq.state.kind, 'recovering')
  assert.equal(bootStateMod.mayRenderMainUi(recoveringSeq.state), false)
  assert.notEqual(recoveringSeq.container, null, 'recovering 保留容器供导出')
  assert.equal(gateChatPorts(recoveringSeq), null, 'recovering 绝不暴露可写聊天端口')

  // 对照：未拿到端口的聊天工作台核心处于 assembly.ready === false（即失败关闭）
  const unmountedCore = chatCore.createChatScreenCore(gateChatPorts(recoveringSeq))
  await unmountedCore.boot()
  assert.equal(unmountedCore.getSnapshot().assembly.ready, false)
  assert.equal(unmountedCore.getSnapshot().blockedReason, 'assembly-missing')
  unmountedCore.dispose()
})

test('2b. 只有 ready（且非只读）才构造并注入 ChatScreenPorts，聊天工作台解除「本机装配未完成」', async () => {
  const sessionsStore = {
    loadSessionSummaries: async () => [],
    loadSession: async (id) => ({
      id,
      title: '已切换会话',
      createdAt: 1_000,
      updatedAt: 2_000,
      messages: [],
    }),
    saveSession: async () => {},
    renameSession: async () => {},
    deleteSession: async () => {},
  }
  const { load } = readyLoader({
    sessions: { store: sessionsStore },
  })
  const readySeq = await sequenceMod.runStartupSequence({
    load,
    readPersistence: async () => ({ kind: 'ok' }),
  })
  assert.equal(readySeq.state.kind, 'ready')
  assert.equal(bootStateMod.mayRenderMainUi(readySeq.state), true)

  // 只读模式下（强制更新闸门或用户手动进只读模式）同样不暴露可写端口
  assert.equal(
    gateChatPorts(readySeq, { readOnly: true, sessionId: null }),
    null,
    'ready 但处于只读模式时不得暴露可写聊天端口',
  )

  // 正常 ready 模式：构造真端口并喂给 ChatScreenCore
  const portsNew = gateChatPorts(readySeq, { readOnly: false, sessionId: null })
  assert.notEqual(portsNew, null, 'ready 状态下必须构造出 ChatScreenPorts')
  assert.equal(portsNew.sessionId, 'new')

  const coreNew = chatCore.createChatScreenCore(portsNew)
  await coreNew.boot()
  const snapNew = coreNew.getSnapshot()
  assert.equal(snapNew.assembly.ready, true, '注入真端口后 assembly.ready 必须为 true，红色未装配横幅消失')
  assert.equal(snapNew.assembly.reason, null)
  assert.notEqual(snapNew.blockedReason, 'assembly-missing', '输入区不再被 assembly-missing 锁死')
  coreNew.dispose()

  // 指定 sessionId 切换会话：load() 真能从容器读出对应会话
  const portsExisting = gateChatPorts(readySeq, { readOnly: false, sessionId: 'sess-42' })
  assert.notEqual(portsExisting, null)
  assert.equal(portsExisting.sessionId, 'sess-42')
  const coreExisting = chatCore.createChatScreenCore(portsExisting)
  await coreExisting.boot()
  assert.equal(coreExisting.getSnapshot().title, '已切换会话')
  coreExisting.dispose()
})

test('2c. 删掉路由里的会话后：端口不再报它的 id、不再去盘上读它（死状态根因）', async () => {
  const loadedIds = []
  const sessionsStore = {
    loadSessionSummaries: async () => [],
    loadSession: async (id) => {
      loadedIds.push(id)
      return { id, title: '将被删除', createdAt: 1_000, updatedAt: 2_000, messages: [] }
    },
    saveSession: async () => {},
    renameSession: async () => {},
    deleteSession: async () => {},
  }
  const { load } = readyLoader({ sessions: { store: sessionsStore } })
  const seq = await sequenceMod.runStartupSequence({ load, readPersistence: async () => ({ kind: 'ok' }) })

  const ports = gateChatPorts(seq, { readOnly: false, sessionId: 'deleted-1' })
  assert.equal(ports.currentSessionId(), 'deleted-1', '删之前报的是路由里的会话')
  const first = await ports.useCases.load()
  assert.equal(first.ok, true)

  // 删掉正在看的会话 → 界面调 resetSession（index.tsx confirmDelete）
  ports.resetSession()
  assert.equal(ports.currentSessionId(), null, '删掉之后不得再报已删会话的 id（否则自定义提示词 / 分支 / 设置会写到幽灵 id 上）')
  loadedIds.length = 0
  const reloaded = await ports.useCases.load()
  assert.deepEqual(reloaded, { ok: true, session: null }, '重建 core 时不得再去读已删会话，而是一屏全新对话')
  assert.deepEqual(loadedIds, [], '没有对已删 id 的存储读取')

  // 负向对照：没有 resetSession 的端口，会话 id 一直是路由里的那个
  const untouched = gateChatPorts(seq, { readOnly: false, sessionId: 'deleted-1' })
  assert.equal(untouched.currentSessionId(), 'deleted-1')
})

// ───────────────────────── 3. `app/index.tsx` 顶栏导航入口与双语覆盖

test('3. 首页与设置页具备去往 /settings、/models、/wallet、/login 的可达导航入口', () => {
  const indexSource = readFileSync(path.join(REPO, 'apps/mobile/app/index.tsx'), 'utf8')
  const settingsSource = readFileSync(
    path.join(REPO, 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'),
    'utf8',
  )

  const settingsContainerSource = readFileSync(path.join(REPO, 'apps/mobile/app/(main)/settings.tsx'), 'utf8')

  // 旧 APK 首页没有顶栏链接：只有抽屉（对话列表）+ 「账号与设置」入口，其余页面都从设置页进。
  // 所以断言的是「真有一条通往该路由的导航调用」，而不是某种具体的 <Link> 写法。
  //
  // 设置弹层已从「7 个独立路由」收成「一个容器 + 内部切页」（`settingsNavContext.tsx`）：
  // 外部路由不再写成 `router.push('/models')` 字面量，而是 `openRoute('/models')` 交给容器。
  // 两种都是真导航，判定因此认三个 sink：`router.push` / `go` / `openRoute`；但 `openRoute`
  // 只有确实落到 `router.push` 才算数 —— 下面单独验这根线，否则「入口」可以是死码。
  const pushOf = (source, route) =>
    new RegExp(`(?:router\\.push|go|openRoute)\\(\\s*['"\`]${route.replace('/', '\\/')}['"\`]`).test(source)

  assert.equal(pushOf(indexSource, '/settings'), true, 'app/index.tsx 必须能去 /settings（抽屉「账号与设置」）')
  for (const route of ['/models', '/wallet', '/login']) {
    assert.equal(pushOf(settingsSource, route), true, `SettingsScreen 必须能去 ${route}`)
  }

  // 入口背后必须挂着真导航：设置页（没有 Provider 时的回落）与设置容器（弹层内部）都要 `router.push(route)`
  assert.match(
    settingsSource,
    /router\.push\(route\)/,
    'SettingsScreen 的 openRoute 必须回落到 router.push(route)，否则 openRoute(...) 只是一条死链接',
  )
  assert.match(
    settingsContainerSource,
    /router\.push\(route\)/,
    '设置容器 app/(main)/settings.tsx 的 openRoute 必须调用 router.push(route)',
  )

  // `/sessions` 整屏在首页**没有**入口：旧 APK 抽屉里只有一个会话列表，没有「查看全部会话」这种元素
  // （UI 以原版为准）。路由 `(screen)/sessions.tsx` 保留（下面第 4 组），但不在首页加入口。
  assert.equal(pushOf(indexSource, '/sessions'), false, 'app/index.tsx 不得有去 /sessions 的入口（旧 APK 抽屉没有）')
  assert.doesNotMatch(indexSource, /viewAll/, 'app/index.tsx 不应残留 viewAll 文案')

  // 负向对照：删掉任一入口（如 /wallet），同一条判定必须变红。
  // 要替换的是**现有**写法 `openRoute('/wallet')`：旧的 `router.push('/wallet')` 已不存在，
  // 拿它做 replace 一个字符都换不掉，负向对照会恒真（这条曾经就在空转）。
  const broken = settingsSource.replace(/openRoute\(\s*['"]\/wallet['"]\)/g, "openRoute('/broken')")
  assert.notEqual(broken, settingsSource, '负向对照必须真的改到源码：没命中说明 /wallet 入口的写法又变了')
  assert.equal(pushOf(broken, '/wallet'), false)
  // `/profile` 已随 `(auth)/profile.tsx` 一并移除；残留引用的负向断言在 w16-required-version-gate.test.mjs。
})

// ───────────────────────── 4. `app/(screen)/sessions.tsx` 会话切换回跳

test('4. app/(screen)/sessions.tsx 支持点选已有会话或新建会话跳回 / 并切换会话', () => {
  const sessionsSource = readFileSync(path.join(REPO, 'apps/mobile/app/(screen)/sessions.tsx'), 'utf8')
  const layoutSource = readFileSync(path.join(REPO, 'apps/mobile/app/_layout.tsx'), 'utf8')

  assert.match(sessionsSource, /buildSessionSwitchHref/, 'sessions.tsx 必须提供会话切换 href 构造器')
  assert.match(sessionsSource, /\/\?sessionId=/, 'sessions.tsx 点选会话必须带 sessionId 跳回 /')
  assert.match(sessionsSource, /router\.replace\(buildSessionSwitchHref\(/, '点选或新建会话必须调用 router.replace 跳回主工作台')
  assert.match(sessionsSource, /<Link\s+[^>]*href=["']\/["']/, 'sessions.tsx 顶栏应提供返回聊天工作台 / 的链接')

  // 根布局从全局路由参数读取 sessionId 并传给 createChatScreenPorts
  assert.match(layoutSource, /useGlobalSearchParams/, '_layout.tsx 必须读取全局路由参数 sessionId')
  assert.match(layoutSource, /sessionId:\s*options\.sessionId/, '_layout.tsx 必须把 sessionId 传给 createChatScreenPorts')
})
