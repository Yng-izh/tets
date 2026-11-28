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
//   3. `app/index.tsx` 顶栏具备去往 `/sessions`、`/models`、`/wallet`、`/login`（及已登录 `/profile`）、
//      `/settings` 的可达 `<Link>` 导航入口，且文案支持 zh / en 双语；
//   4. `app/(main)/sessions.tsx` 支持点选会话或新建会话跳回 `/` 并切换 `sessionId`。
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

  // 版本过新拦截页必须展示 foundVersion / supportedVersion 与「数据比应用新，请升级 App，数据没有丢失」
  assert.match(source, /bootState\.kind === 'version-too-new'/, '必须单列 version-too-new 分支')
  assert.match(source, /VersionTooNewScreen/, '必须渲染 VersionTooNewScreen 拦截页')
  assert.match(source, /foundVersion/, '必须展示 foundVersion')
  assert.match(source, /supportedVersion/, '必须展示 supportedVersion')
  assert.ok(source.includes('数据比应用新，请升级 App，数据没有丢失'), '必须包含不丢数据升级提示文案')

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

// ───────────────────────── 3. `app/index.tsx` 顶栏导航入口与双语覆盖

test('3. app/index.tsx 具备去往 /sessions、/models、/wallet、/login（及 /profile）、/settings 的可达导航入口', () => {
  const source = readFileSync(path.join(REPO, 'apps/mobile/app/index.tsx'), 'utf8')

  const requiredRoutes = ['/sessions', '/models', '/wallet', '/login', '/settings']
  for (const route of requiredRoutes) {
    const linkPattern = new RegExp(`<Link\\s+[^>]*href=["']${route.replace('/', '\\/')}["']`)
    assert.match(source, linkPattern, `app/index.tsx 顶栏必须包含指向 ${route} 的 <Link>`)
  }
  assert.match(source, /<Link\s+[^>]*href=["']\/profile["']/, '已登录态应包含指向 /profile 的 <Link>')

  // 负向对照：删掉任一导航入口（如 /wallet），同一条正则必须变红
  const broken = source.replace(/href=["']\/wallet["']/g, 'href="/broken"')
  assert.equal(/<Link\s+[^>]*href=["']\/wallet["']/.test(broken), false)
})

// ───────────────────────── 4. `app/(main)/sessions.tsx` 会话切换回跳

test('4. app/(main)/sessions.tsx 支持点选已有会话或新建会话跳回 / 并切换会话', () => {
  const sessionsSource = readFileSync(path.join(REPO, 'apps/mobile/app/(main)/sessions.tsx'), 'utf8')
  const layoutSource = readFileSync(path.join(REPO, 'apps/mobile/app/_layout.tsx'), 'utf8')

  assert.match(sessionsSource, /buildSessionSwitchHref/, 'sessions.tsx 必须提供会话切换 href 构造器')
  assert.match(sessionsSource, /\/\?sessionId=/, 'sessions.tsx 点选会话必须带 sessionId 跳回 /')
  assert.match(sessionsSource, /router\.replace\(buildSessionSwitchHref\(/, '点选或新建会话必须调用 router.replace 跳回主工作台')
  assert.match(sessionsSource, /<Link\s+[^>]*href=["']\/["']/, 'sessions.tsx 顶栏应提供返回聊天工作台 / 的链接')

  // 根布局从全局路由参数读取 sessionId 并传给 createChatScreenPorts
  assert.match(layoutSource, /useGlobalSearchParams/, '_layout.tsx 必须读取全局路由参数 sessionId')
  assert.match(layoutSource, /sessionId:\s*options\.sessionId/, '_layout.tsx 必须把 sessionId 传给 createChatScreenPorts')
})
