// [layer: unit | 依赖: 无（全部内存 SQLite 驱动 + 内存宿主端口，不碰真网络 / IDB / RN / Expo） | 耗时: <2s]
//
// W15-02：移动端 15/15 Feature 真实适配器全量收口 + 一键生产装配（`assembleFullMobileEnvironment`）。
//
// 验证目标：
//   1. `describeFullFeatureWiring()` 15/15 全部 `wired: true` 且 `fullWiredFeatureCount() === 15`；
//   2. `createMemorySqliteDriver()` + `applySqliteSchema()` + 内存 `network` / `secureStore` / `files` / `adapters`，
//      调用 `assembleFullMobileEnvironment(...)` 一次性装配出 `RootEnvironment`；
//   3. 丢进 `runStartupSequence` 真跑完四步，断言 `result.state.kind === 'ready'`，`mayRenderMainUi(result.state) === true`，
//      `result.steps` 为 `['assemble', 'read-persistence', 'migrate', 'enter-ui']`；
//   4. 断言生成的 `container.features` 下 15 个模块（`sessions`, `messages`, `chat`, `accounts`, `models`, `wallet`,
//      `purchases`, `settings`, `memory`, `attachments`, `announcements`, `updates`, `history`, `feedback`, `dataProtection`）
//      全部可调用且不抛 `undefined` 错误，且 `container.features.accounts.gateway` 暴露扩展方法。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
// 装配层会一路 import 到读 `__ENDPOINTS__` / `__API_ORIGIN__` / `__INTERNAL_BUILD__` 的模块：
// 构建期注入值在这里按仓内唯一事实来源摆好（与 `--import ./tests/helpers/injected.mjs` 同一份口径）。
installEndpointsGlobals()
// 墓碑后端（`chat-demo-deletion`）是 IDB：备份与恢复都真的读它（读不出来就失败关闭），
// 用例里用 fake-indexeddb 顶这个宿主能力，而不是把墓碑端口换成「永远空集」的替身。
await import('fake-indexeddb/auto')
// 墓碑读口：接真的是 `tombstoneStore`（读不出来必须抛，装配层不折成空集）。装配层只认端口形状，
// 因此这里注入「真读取 + 真后端（fake-indexeddb 顶宿主能力）」，不是把墓碑换成永远空集的替身。
const { readPersistedTombstones } = await loadTsModule('src/services/chat/protection/tombstoneStore.ts')

const { createMemorySqliteDriver } = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')
const { assertSecureKey, assertSecureValue } = await loadTsModule('src/services/platform/secureStore.ts')
const { createFeedbackDraft } = await loadTsModule('src/features/feedback/index.ts')
const { jsonCodec } = await loadTsModule('src/features/settings/index.ts')
const { inspectArchive, planImport } = await loadTsModule('src/features/history/index.ts')

const adapters = await loadTsModule('apps/mobile/src/shell/adapters/index.ts')
const { MOBILE_FEATURE_KEYS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')
const { composeRoot } = await loadTsModule('apps/mobile/src/shell/composeRoot.ts')
const { runStartupSequence, mayRenderMainUi } = await loadTsModule('apps/mobile/src/bootstrap/index.ts')

const createMemorySecureStore = () => {
  const map = new Map()
  return {
    get: async (key) => {
      assertSecureKey(key)
      return map.has(key) ? map.get(key) : null
    },
    set: async (key, value) => {
      assertSecureKey(key)
      assertSecureValue(value)
      map.set(key, value)
    },
    remove: async (key) => {
      assertSecureKey(key)
      map.delete(key)
    },
    keys: async () => [...map.keys()],
  }
}

const createMemoryFilePort = () => {
  const files = new Map()
  return {
    readBytes: async (rawPath) => {
      const p = normalizeLogicalPath(rawPath)
      const bytes = files.get(p)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `file not found: ${p}`)
      }
      return bytes.slice()
    },
    writeBytes: async (rawPath, bytes) => {
      const p = normalizeLogicalPath(rawPath)
      files.set(p, bytes.slice())
    },
    exists: async (rawPath) => {
      const p = normalizeLogicalPath(rawPath)
      return files.has(p)
    },
    remove: async (rawPath) => {
      const p = normalizeLogicalPath(rawPath)
      files.delete(p)
    },
    list: async (prefix = '') => {
      const norm = prefix === '' ? '' : normalizeLogicalPath(prefix)
      return [...files.keys()]
        .filter((k) => norm === '' || k === norm || k.startsWith(`${norm}/`))
        .sort()
    },
  }
}

const createMemoryNetworkPort = () => {
  const encoder = new TextEncoder()
  return {
    fetchJson: async (req) => {
      const url = req.url
      if (url.includes('/api/v1/auth/login') || url.includes('/api/v1/auth/register')) {
        return {
          status: 200,
          headers: {},
          data: {
            access_token: 'tok-access-1',
            refresh_token: 'tok-refresh-1',
            expires_in: 3600,
            user: {
              id: 'acc-1001',
              email: 'user@example.com',
              display_name: '测试用户',
              balance: 88.5,
            },
          },
        }
      }
      if (url.includes('/api/v1/auth/send-verify-code')) {
        return { status: 200, headers: {}, data: { sent: true } }
      }
      if (url.includes('/api/v1/user/profile')) {
        return {
          status: 200,
          headers: {},
          data: {
            id: 'acc-1001',
            email: 'user@example.com',
            display_name: '测试用户',
            balance: 120.5,
          },
        }
      }
      if (url.includes('/api/v1/usage')) {
        return {
          status: 200,
          headers: {},
          data: {
            points: 12.5,
            requests: 5,
            periodStartMs: 1_700_000_000_000,
            periodEndMs: 1_700_000_100_000,
          },
        }
      }
      if (url.includes('/api/v1/orders') && req.method === 'POST' && !url.endsWith('/pay')) {
        return {
          status: 200,
          headers: {},
          data: {
            orderId: 'ord-1001',
            planId: 'plan-basic',
            status: 'created',
            amountYuan: 30,
            createdAtMs: 1_700_000_000_000,
            updatedAtMs: 1_700_000_000_000,
          },
        }
      }
      if (url.includes('/api/v1/orders/') && url.endsWith('/pay')) {
        return {
          status: 200,
          headers: {},
          data: {
            payUrl: 'https://pay.example.com/ord-1001',
            status: 'paying',
          },
        }
      }
      if (url.includes('/api/v1/orders/')) {
        return {
          status: 200,
          headers: {},
          data: {
            orderId: 'ord-1001',
            planId: 'plan-basic',
            status: 'paid',
            amountYuan: 30,
            updatedAtMs: 1_700_000_050_000,
          },
        }
      }
      if (url.includes('/api/v1/redeem')) {
        return {
          status: 200,
          headers: {},
          data: {
            points: 30,
          },
        }
      }
      if (url.includes('/api/v1/legacy/claim')) {
        return {
          status: 200,
          headers: {},
          data: {
            points: 15,
          },
        }
      }
      if (url.includes('/api/v1/feedback')) {
        return {
          status: 200,
          headers: {},
          data: {
            id: 'fb-9001',
          },
        }
      }
      if (url.includes('announcements')) {
        return {
          status: 200,
          headers: {},
          data: {
            version: 1,
            announcements: [
              {
                id: 'ann-1',
                title: '系统升级公告',
                body: '移动端全量 15 个模块已就绪',
                publishedAt: 1_700_000_000_000,
                level: 'info',
              },
            ],
          },
        }
      }
      if (url.includes('/models')) {
        return {
          status: 200,
          headers: {},
          data: { data: [{ id: 'deepseek-v4.1-flash' }] },
        }
      }
      return { status: 200, headers: {}, data: { ok: true } }
    },
    fetchStream: async () => {
      const ssePayload = [
        'data: {"id":"chatcmpl-1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"你好，我是全量装配后的助手！"},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":8}}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      const bytes = encoder.encode(ssePayload)
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      })
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body,
        hadBody: true,
      }
    },
  }
}

const createMemoryPlatformAdapters = () => {
  const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: {
      capability,
      snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: 1_700_000_000_000 }),
      subscribe: () => () => {},
    },
    clipboardAudio: {
      capability: () => ({ clipboard: capability(), audio: capability() }),
      writeText: async () => {},
      readText: async () => '',
      playCue: async () => {},
    },
    checkout: {
      capability,
      openPayPage: async () => ({ status: 'opened' }),
      verifyPayment: async () => ({ status: 'verified' }),
    },
    deviceIdentity: {
      capability,
      read: async () => ({ deviceId: 'dev-0001', createdAt: 1_700_000_000_000 }),
      rotate: async () => ({ deviceId: 'dev-0002', createdAt: 1_700_000_001_000 }),
    },
    appUpdate: {
      capability,
      installed: async () => ({ version: '1.0.0', versionCode: 1 }),
      check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }),
      apply: async () => ({ installed: true, versionCode: 2 }),
    },
  }
}

test('W15-02 子项 B：describeFullFeatureWiring 15 个 feature 全部 wired === true，且不破坏既有 describeFeatureWiring', () => {
  const fullRows = adapters.describeFullFeatureWiring()
  assert.equal(fullRows.length, 15)
  assert.equal(adapters.fullWiredFeatureCount(), 15)
  assert.deepEqual(
    fullRows.map((row) => row.feature).sort(),
    [...MOBILE_FEATURE_KEYS].sort(),
  )
  for (const row of fullRows) {
    assert.equal(row.wired, true, `${row.feature} 必须已接线`)
    assert.equal(row.state, 'wired')
    assert.equal(typeof row.provider, 'string')
    assert.equal(row.provider.length > 0, true)
    assert.equal(row.needs, '无')
  }
})

test('W15-02 子项 A + B + C：assembleFullMobileEnvironment 一键装配 + runStartupSequence 四步到 ready + 15 个 feature 容器全真实可调', async () => {
  const driver = createMemorySqliteDriver()
  let now = 1_700_000_000_000
  const clock = {
    now: () => {
      now += 100
      return now
    },
  }
  let seq = 0
  const ids = {
    next: () => {
      seq += 1
      return `w15-id-${seq}`
    },
  }

  await applySqliteSchema(driver, { now: () => clock.now() })

  const network = createMemoryNetworkPort()
  const secureStore = createMemorySecureStore()
  const files = createMemoryFilePort()
  const platformAdapters = createMemoryPlatformAdapters()
  const baseUrl = 'https://consume.example.com'

  // 1. 一键装配出 RootEnvironment，丢进 runStartupSequence 跑完四步
  const startupResult = await runStartupSequence({
    load: () =>
      adapters.assembleFullMobileEnvironment({
        platform: 'ios',
        // 旧库探测结论：本用例的宿主没有旧库探测桥，显式声明「确认没有旧库」才配走「建空库」那条路
        // （缺省是 unknown ⇒ 安全模式，不 ready）。绝不靠替身谎报 available:true / recordCount:0。
        legacySource: adapters.createAbsentLegacyIdbSlotPorts(12),
        readTombstones: () => readPersistedTombstones(),
        driver,
        network,
        secureStore,
        files,
        adapters: platformAdapters,
        baseUrl,
        clock,
        ids,
      }),
    readPersistence: async () => ({ kind: 'ok' }),
  })

  assert.equal(startupResult.state.kind, 'ready')
  assert.equal(mayRenderMainUi(startupResult.state), true)
  assert.deepEqual([...startupResult.steps], ['assemble', 'read-persistence', 'migrate', 'enter-ui'])
  assert.notEqual(startupResult.container, null)

  const container = startupResult.container
  const { features } = container

  // 校验 15 个模块键全部存在
  for (const key of MOBILE_FEATURE_KEYS) {
    assert.notEqual(features[key], undefined, `container.features.${key} 不能为 undefined`)
    assert.notEqual(features[key], null, `container.features.${key} 不能为 null`)
  }

  // ── 1) accounts：service + gateway 双暴露，登录落入 SecureStore ──
  assert.equal(typeof features.accounts.service.login, 'function')
  assert.equal(typeof features.accounts.gateway.sendVerifyCode, 'function')
  assert.equal(typeof features.accounts.gateway.loginWithTwoFactor, 'function')

  const loginRes = await features.accounts.service.login({
    email: 'user@example.com',
    password: 'secret-password',
  })
  assert.equal(loginRes.ok, true)
  assert.equal(loginRes.snapshot.identity.accountId, 'acc-1001')
  // 聊天只认「托管 Key」（登录后由网关下发，存在账号的 modelKey 里）；登录 JWT 打 /v1/** 是 401，不再回落。
  // 本用例的假网络没有走下发流程，所以这里显式放一把，等价于「已登录且 Key 已对齐」。
  await container.ports.features.accounts.store.writeModelKey('acc-1001', 'managed-key-w15-02')

  // ── 2) chat + 3) sessions + 4) messages：发送一轮对话，落入 SQLite 会话仓储 ──
  const chatSendRes = await features.chat.send({
    session: null,
    text: '你好，测试一下全量装配',
    files: [],
  })
  assert.equal(chatSendRes.ok, true)
  assert.equal(chatSendRes.value.status, 'done')
  assert.equal(chatSendRes.value.hasText, true)
  const sessionId = chatSendRes.value.session.id

  const sessionListRes = await features.sessions.list()
  assert.equal(sessionListRes.ok, true)
  assert.equal(sessionListRes.value.length, 1)
  assert.equal(sessionListRes.value[0].id, sessionId)

  const renameRes = await features.sessions.rename(sessionId, 'W15-02 会话标题')
  assert.equal(renameRes.ok, true)

  const openRes = await features.sessions.open(sessionId)
  assert.equal(openRes.ok, true)
  assert.equal(openRes.value.title, 'W15-02 会话标题')

  const appendRes = await features.messages.append({
    session: openRes.value,
    parentId: openRes.value.messages.at(-1)?.id ?? null,
    messages: [
      {
        id: 'msg-extra-user',
        role: 'user',
        content: '第二轮用户追问：记忆与历史能否读到？',
        files: [],
        createdAt: clock.now(),
      },
    ],
  })
  assert.equal(appendRes.ok, true)
  await container.ports.features.sessions.store.saveSession(appendRes.value)

  // ── 5) memory：TranscriptPort 从会话读取原文并生成派生记忆，写入 session_memory 表 ──
  const memUpdateRes = await features.memory.update({
    sessionId,
    budgetChars: 200,
  })
  assert.equal(memUpdateRes.sessionId, sessionId)
  assert.equal(memUpdateRes.written > 0, true)

  const memRecallRes = await features.memory.recall({
    sessionId,
    query: '全量装配',
  })
  assert.equal(memRecallRes.scanned > 0, true)
  assert.equal(memRecallRes.hits.length > 0, true)

  // ── 6) settings：读写 SQLite settings 表并恢复默认 ──
  const themeSpec = {
    key: 'appearance.theme',
    owner: 'settings',
    defaultValue: 'system',
    codec: jsonCodec(),
  }
  const initialTheme = await features.settings.get(themeSpec)
  assert.equal(initialTheme.value, 'system')
  assert.equal(initialTheme.status, 'default')

  const updatedTheme = await features.settings.update(themeSpec, 'dark')
  assert.equal(updatedTheme.value, 'dark')
  assert.equal(updatedTheme.status, 'explicit')

  const restoredTheme = await features.settings.restoreDefault(themeSpec)
  assert.equal(restoredTheme.value, 'system')
  assert.equal(restoredTheme.status, 'default')

  // ── 7) models：三源目录列表 + 凭证写入 + 探活 + 选择落库 ──
  const sources = await features.models.sources()
  assert.equal(sources.some((s) => s.sourceId === 'builtin'), true)
  assert.equal(sources.some((s) => s.sourceId === 'thirdparty'), true)
  assert.equal(sources.some((s) => s.sourceId === 'deepseek-official'), true)

  await container.ports.features.models.credentials.write('deepseek-official', 'sk-test-credential-123456')
  const probeRes = await features.models.probe({ sourceId: 'deepseek-official' })
  assert.equal(probeRes.ok, true)

  const selectedModel = await features.models.select({ sourceId: 'builtin' })
  assert.equal(selectedModel.sourceId, 'builtin')
  const currentModel = await features.models.current()
  assert.deepEqual(currentModel, selectedModel)

  // ── 8) wallet：兑换与缓存回读（SQLite wallet_cache 表） ──
  const redeemRes = await features.wallet.service.redeem({
    cardNo: 'CARD-1234-5678-9012',
    requestId: 'req-redeem-1',
  })
  assert.equal(redeemRes.ok, true)
  assert.equal(redeemRes.value.points, 30)

  const usageRes = await features.wallet.service.getUsage({ limit: 10 })
  assert.equal(usageRes.ok, true)
  assert.equal(usageRes.value.records.length, 1)

  // ── 9) purchases：建单 + 发起支付 + 订单对账（SQLite orders_cache 表） ──
  const orderCreateRes = await features.purchases.service.createOrder({
    planId: 'plan-basic',
    amountYuan: 30,
    requestId: 'req-order-1',
  })
  assert.equal(orderCreateRes.ok, true)
  assert.equal(orderCreateRes.value.orderId, 'ord-1001')

  const payRes = await features.purchases.service.pay('ord-1001')
  assert.equal(payRes.ok, true)
  assert.equal(payRes.value.kind, 'payLink')

  const reconcileRes = await features.purchases.service.reconcile('ord-1001')
  assert.equal(reconcileRes.ok, true)

  // ── 10) attachments：添加附件 + 读取解析 + 释放 ──
  const attBytes = new TextEncoder().encode('附件正文内容：W15-02')
  const addedAtt = await features.attachments.add({
    name: 'note.txt',
    mimeType: 'text/plain',
    bytes: attBytes,
    sessionId,
    messageId: `${sessionId}\u001fmsg-extra-user`,
  })
  assert.equal(addedAtt.meta.id.startsWith('att:'), true)
  const resolvedAtt = await features.attachments.resolve(addedAtt.meta.id)
  assert.equal(resolvedAtt.state, 'present')
  const releasedAtt = await features.attachments.release({
    kind: 'references',
    refs: [addedAtt.reference],
  })
  assert.equal(releasedAtt.collected.includes(addedAtt.meta.id), true)

  // ── 11) announcements：拉取远程公告 + 标记已读 ──
  const annList = await features.announcements.list()
  assert.equal(annList.ok, true)
  assert.equal(annList.items.length, 1)
  const annRead = await features.announcements.markRead('ann-1', annList.items.length)
  assert.equal(annRead.ok, true)
  assert.equal(annRead.unread, 0)

  // ── 12) updates：evaluate + channel ──
  const channel = features.updates.channel('stable')
  assert.equal(channel, 'stable')
  const evalDecision = features.updates.evaluate({
    rows: [],
    installed: { versionCode: 1, artifactVariant: 'default' },
    channel: 'stable',
  })
  assert.equal(evalDecision.ok, false)

  // ── 13) history：导出当前会话归档 + 检查归档 + 规划并提交导入 ──
  const exported = await features.history.export({})
  assert.equal(exported.stats.sessions, 1)
  const inspected = features.history.inspect(exported.entries)
  assert.equal(inspected.document.sessions.length, 1)
  const importPlan = features.history.plan(
    inspected,
    { sessionIds: [], attachments: [] },
    { strategy: 'merge' },
  )
  const committedImport = await features.history.commit({
    plan: importPlan,
    document: inspected.document,
    originals: inspected.originals,
  })
  assert.equal(committedImport.merged.length + committedImport.written.length, 1)

  // ── 14) feedback：生成脱敏预览 + 提交获得回执 id ──
  const draft = createFeedbackDraft(
    {
      description: '测试反馈，含手机号 13812345678',
      category: 'bug',
      contact: 'tester@example.com',
      allowUserContent: true,
    },
    () => clock.now(),
  )
  const preview = await features.feedback.preview(draft)
  assert.equal(preview.includesUserContent, true)
  const submitRes = await features.feedback.submit(draft, preview)
  assert.deepEqual(submitRes, { ok: true, id: 'fb-9001' })

  // ── 15) dataProtection：立即备份 + 列出恢复点 + 检查恢复点 + 恢复 + 状态三态 ──
  const backupRes = await features.dataProtection.backup()
  assert.equal(backupRes.ok, true)
  const pointsRes = await features.dataProtection.points()
  assert.equal(pointsRes.ok, true)
  assert.equal(pointsRes.verified >= 1, true)

  const inspectPointRes = await features.dataProtection.inspectPoint(backupRes.recoveryPointId)
  assert.equal(inspectPointRes.ok, true)
  assert.equal(inspectPointRes.preview.counts.sessions >= 1, true)

  const restoreRes = await features.dataProtection.restorePoint(backupRes.recoveryPointId)
  assert.equal(restoreRes.ok, true)
  assert.equal(restoreRes.restored.sessions >= 1, true)

  const statusRes = await features.dataProtection.status()
  assert.equal(statusRes.saved.state, 'yes')
  assert.equal(statusRes.backedUp.state, 'yes')

  // composeRoot(env) 也能直接同步拿到容器并正常 dispose
  const directEnv = await adapters.assembleFullMobileEnvironment({
    platform: 'android',
    legacySource: adapters.createAbsentLegacyIdbSlotPorts(12),
    readTombstones: () => readPersistedTombstones(),
    driver,
    network,
    secureStore,
    files,
    adapters: platformAdapters,
    baseUrl,
    clock,
    ids,
  })
  const directContainer = composeRoot(directEnv)
  assert.equal(directContainer.platform, 'android')
  await container.dispose()
})
