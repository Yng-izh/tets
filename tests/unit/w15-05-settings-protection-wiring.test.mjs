// [layer: unit | 依赖: 无（纯 Node + 内存 FilePort + fflate 真压真解） | 耗时: <2s]
//
// W15-05 · 移动端设置屏 & 数据保护屏正式切换（`settingsRuntime.ts` / `protectionRuntime.ts` /
// `app/(main)/settings.tsx` / `app/(main)/data-protection.tsx`）与恢复写回闭环单测。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w15-05-settings-protection-wiring.test.mjs
//
// 覆盖四组核心契约：
//   §1 `extractSettingsPortsFromContainer`：
//      - `container === null` 时返回 `{}`（4 已接 + 9 明确不支持）；
//      - 传入装配好 `features` 的容器后，13 个区块从“4 已接 + 9 不支持”自动切换为对应区块 `wired: true`（13/13 全绿）；
//      - 危险操作（清空历史、删除全部会话、重置 Key、恢复默认设置）过三道门后真正触发底层删除/重置回调，
//        未过任一道门时底层回调零调用。
//   §2 `protectionRuntime` 恢复写回闭环（补齐 W13-07 缺口）：
//      - 选定恢复点 → 要求先做安全备份（`safetyBackupRan === true`）→ 从 `privateDirBackupAdapter` 读出备份内容
//        并调用 `writeBackRestoredData` 与 `sessionStore.saveSession` 真正写回会话 → 回读校验通过
//        → 被恢复的目标代进入 `protectIds`，在 `planRetention` 与 `pruneByRetention` 中被保留绝不清理。
//   §3 导入恶意包（含 `../evil.json`）与其余五类坏包在 runtime 层被 `archiveImport` 直接拦下，`writeBack` 零调用；
//      立即备份走 `planBackupSpace` 四档空间预判，不足或未知大包时备份端口零调用。
//   §4 路由源码接线校验：`app/(main)/settings.tsx` 与 `app/(main)/data-protection.tsx` 已正式挂载
//      W14-05 的 `SettingsScreen` / `ProtectionScreen` 与 `settingsRuntime` / `protectionRuntime`。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const settingsRuntime = await loadTsModule('apps/mobile/src/presentation/settings/settingsRuntime.ts')
const settingsBlocks = await loadTsModule('apps/mobile/src/presentation/settings/settingsBlocks.ts')
const settingsPanels = await loadTsModule('apps/mobile/src/presentation/settings/settingsPanelsViewModel.ts')
const dangerMod = await loadTsModule('apps/mobile/src/presentation/settings/dangerousAction.ts')
const storageMod = await loadTsModule('apps/mobile/src/presentation/settings/storageMigrationStatus.ts')

const protectionRuntime = await loadTsModule('apps/mobile/src/presentation/data-protection/protectionRuntime.ts')
const adapterMod = await loadTsModule('src/infrastructure/backup/privateDirBackupAdapter.ts')
const { createFakeFilePort } = await loadTsModule('src/services/platform/filePortFake.ts')

const MB = 1024 * 1024
const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')

const makePrivateDirAdapter = (nowFn = () => 1_760_000_000_000) => {
  const fake = createFakeFilePort()
  const adapter = adapterMod.createPrivateDirBackupAdapter({
    files: fake,
    checksum: { sha256Hex },
    now: nowFn,
    rename: adapterMod.createFilePortRename(fake),
  })
  return { adapter, fake }
}

const point = (over = {}) => ({
  id: 'b-1',
  generation: 1,
  createdAtMs: 1_000,
  operation: 'manual-backup',
  sessions: 2,
  files: 1,
  missing: 0,
  valid: true,
  invalidReasons: [],
  state: 'committed',
  ...over,
})

// ───────────────────────── §1 extractSettingsPortsFromContainer + 危险操作三道门 ─────────────────────────

test('§1a extractSettingsPortsFromContainer：null 容器返回空对象（4 已接 + 9 不支持），装配容器后 13 块全变 wired', () => {
  const nullPorts = settingsRuntime.extractSettingsPortsFromContainer(null)
  assert.deepEqual(nullPorts, {})
  const nullBlocks = settingsBlocks.resolveSettingsBlocks(nullPorts)
  assert.deepEqual(settingsBlocks.summarizeBlocks(nullBlocks), { wired: 4, unsupported: 9 })

  // 部分装配：只给 models + wallet（缺 ids）→ models 与 ledger 变绿，redeem 仍因缺 ids 为 unsupported
  const partialContainer = {
    features: {
      models: { probe: async () => {} },
      wallet: { service: {} },
    },
  }
  const partialBlocks = settingsRuntime.resolveSettingsBlocksFromContainer(partialContainer)
  assert.equal(partialBlocks.find((b) => b.id === 'models').wired, true)
  assert.equal(partialBlocks.find((b) => b.id === 'ledger').wired, true)
  assert.equal(partialBlocks.find((b) => b.id === 'redeem').wired, false)
  assert.deepEqual([...partialBlocks.find((b) => b.id === 'redeem').missingCapabilities], ['ids'])

  // 完整装配容器：features 全部到位 → 13 个区块全部 wired: true，0 个 unsupported
  const fullContainer = {
    features: {
      models: { sources: () => [] },
      accounts: { service: {} },
      wallet: { service: {} },
      purchases: { service: {} },
      updates: { check: async () => {} },
      feedback: { preview: async () => {}, submit: async () => {} },
      history: { export: async () => {} },
      sessions: { list: async () => [], remove: async () => {} },
      ids: { next: () => 'id-1' },
    },
  }
  const fullPorts = settingsRuntime.extractSettingsPortsFromContainer(fullContainer)
  const fullBlocks = settingsBlocks.resolveSettingsBlocks(fullPorts)
  assert.deepEqual(settingsBlocks.summarizeBlocks(fullBlocks), { wired: 13, unsupported: 0 })
  for (const block of fullBlocks) {
    assert.equal(block.status, 'wired', `区块 ${block.id} 应当切换为 wired`)
    assert.equal(block.wired, true)
    assert.equal(block.reasonKey, null)
  }

  // 喂给 selectSettingsPanels 也能得到 13 wired / 0 unsupported
  const panelView = settingsPanels.selectSettingsPanels({
    ports: fullPorts,
    preferences: { theme: 'system', streamFlushMs: 40, clampedFrom: null },
    storage: storageMod.unknownStorageFacts(15),
    readOnly: storageMod.noReadOnly(),
    dangerGate: dangerMod.createDangerGate(),
  })
  assert.deepEqual(panelView.summary, { wired: 13, unsupported: 0 })
})

test('§1b 危险操作三道门：未发起 / 未勾选 / 未接通时底层回调零调用；三道门齐后真正触发删除与重置回调', async () => {
  const calls = { historyClear: 0, sessionsDelete: 0, resetKey: 0, resetPreferences: 0 }
  const handlers = {
    historyClear: async () => {
      calls.historyClear += 1
    },
    sessionsDelete: async () => {
      calls.sessionsDelete += 1
    },
    resetKey: async () => {
      calls.resetKey += 1
    },
    resetPreferences: () => {
      calls.resetPreferences += 1
    },
  }

  const freshGate = dangerMod.createDangerGate()

  // G1 没发起 → not-armed，回调零调用
  const g1Fail = await settingsRuntime.executeDangerousAction({
    gate: freshGate,
    id: 'resetPreferences',
    handlers,
  })
  assert.equal(g1Fail.ok, false)
  assert.equal(g1Fail.code, 'not-armed')
  assert.equal(calls.resetPreferences, 0)

  // G2 发起了但没勾选「不可撤销」→ ack-required，回调零调用
  const armedOnly = dangerMod.armDangerousAction(freshGate, 'resetPreferences')
  const g2Fail = await settingsRuntime.executeDangerousAction({
    gate: armedOnly,
    id: 'resetPreferences',
    handlers,
  })
  assert.equal(g2Fail.ok, false)
  assert.equal(g2Fail.code, 'ack-required')
  assert.equal(calls.resetPreferences, 0)

  // G3 勾选了但对应端口未接通（空 ports 下 historyClear）→ unsupported，回调零调用
  const ackedHistory = dangerMod.setIrreversibleAcknowledged(
    dangerMod.armDangerousAction(freshGate, 'historyClear'),
    true,
  )
  const g3Fail = await settingsRuntime.executeDangerousAction({
    gate: ackedHistory,
    id: 'historyClear',
    ports: {},
    handlers,
  })
  assert.equal(g3Fail.ok, false)
  assert.equal(g3Fail.code, 'unsupported')
  assert.equal(calls.historyClear, 0)

  // 三道门全过：resetPreferences（内置已接）+ historyClear / sessionsDelete / resetKey（容器已接）
  const wiredPorts = settingsRuntime.extractSettingsPortsFromContainer({
    features: {
      models: { reset: () => {} },
      history: { clear: () => {} },
      sessions: { remove: () => {} },
    },
  })

  for (const actionId of ['resetPreferences', 'historyClear', 'sessionsDelete', 'resetKey']) {
    const readyGate = dangerMod.setIrreversibleAcknowledged(
      dangerMod.armDangerousAction(freshGate, actionId),
      true,
    )
    const res = await settingsRuntime.executeDangerousAction({
      gate: readyGate,
      id: actionId,
      ports: wiredPorts,
      handlers,
    })
    assert.equal(res.ok, true, `${actionId} 过三道门后应当成功执行`)
    assert.equal(res.id, actionId)
    assert.equal(res.executed, true)
  }

  assert.deepEqual(calls, {
    historyClear: 1,
    sessionsDelete: 1,
    resetKey: 1,
    resetPreferences: 1,
  })
})

// ───────────────────────── §2 protectionRuntime 恢复写回闭环 ─────────────────────────

test('§2 恢复写回闭环：选定恢复点 → 先做安全备份 → 读出备份并调 writeBackRestoredData / saveSession 真正写回 → 回读校验通过 → 目标代进入 protectIds 在 planRetention 中被保留', async () => {
  let clock = 1_760_000_000_000
  const { adapter } = makePrivateDirAdapter(() => clock)

  // 先在私有目录里创建 6 代真实备份集（测试保留策略 6 留 3 时最旧的目标代 p1 是否被保护）
  const createdIds = []
  for (let i = 1; i <= 6; i += 1) {
    clock = 1_760_000_000_000 + i * 1_000
    const created = await adapter.createBackupSet({
      documents: [
        {
          id: `sess-${i}-a`,
          body: JSON.stringify({
            id: `sess-${i}-a`,
            title: `第 ${i} 代会话 A`,
            createdAt: clock,
            updatedAt: clock,
            messages: [{ id: 'm1', role: 'user', content: `hello gen ${i}` }],
          }),
        },
        {
          id: `sess-${i}-b`,
          body: JSON.stringify({
            id: `sess-${i}-b`,
            title: `第 ${i} 代会话 B`,
            createdAt: clock,
            updatedAt: clock,
            messages: [],
          }),
        },
      ],
      attachments: [
        { id: `att-${i}`, mime: 'image/png', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, i]) },
      ],
    })
    assert.equal(created.ok, true)
    createdIds.push(created.id)
  }

  const targetId = createdIds[0] // 选最旧的第 1 代恢复：若无 protectIds 必被 planRetention 淘汰
  const points = createdIds.map((id, idx) =>
    point({
      id,
      generation: idx + 1,
      createdAtMs: 1_760_000_000_000 + (idx + 1) * 1_000,
      sessions: 2,
      files: 1,
    }),
  )

  const stepOrder = []
  const savedSessions = new Map()
  const writtenAttachments = new Map()

  const outcome = await protectionRuntime.executeRestoreFlow({
    points,
    targetId,
    capturableObjects: 5, // 非空库 → 要求先做安全备份
    datastoreReadable: true,
    privateDirAdapter: adapter,
    runSafetyBackup: async () => {
      stepOrder.push('safetyBackup')
      return { ok: true, id: 'safety-before-restore-1' }
    },
    writeBackRestoredData: async (payload) => {
      stepOrder.push('writeBack')
      for (const att of payload.attachments) {
        writtenAttachments.set(att.id, att)
      }
      return {
        sessions: payload.documents.length,
        files: payload.attachments.length,
        missingFiles: 0,
      }
    },
    sessionStore: {
      saveSession: async (session) => {
        savedSessions.set(session.id, session)
      },
      loadSession: async (id) => savedSessions.get(id),
    },
    verifyRestoredData: async (payload) => {
      stepOrder.push('verify')
      return (
        payload.documents.every((d) => savedSessions.has(d.id)) &&
        payload.attachments.every((a) => writtenAttachments.has(a.id))
      )
    },
  })

  assert.equal(outcome.ok, true)
  // 顺序必须是：先做安全备份 → 写回数据 → 回读校验
  assert.deepEqual(stepOrder, ['safetyBackup', 'writeBack', 'verify'])
  assert.equal(outcome.safetyBackupRan, true)
  assert.equal(outcome.safetyBackupId, 'safety-before-restore-1')
  assert.equal(outcome.verified, true)

  // 会话与附件真正写回到了目标存储（补齐 W13-07「只读回未写回」缺口）
  assert.deepEqual([...savedSessions.keys()], ['sess-1-a', 'sess-1-b'])
  assert.equal(savedSessions.get('sess-1-a').title, '第 1 代会话 A')
  assert.equal(writtenAttachments.has('att-1'), true)
  assert.equal(writtenAttachments.get('att-1').mime, 'image/png')

  // 被恢复的最旧一代 targetId 进入 protectIds，在 planRetention 与实际磁盘中均被保留！
  assert.equal(outcome.protectIds.includes(targetId), true)
  assert.equal(outcome.retention.keep.includes(targetId), true)
  assert.equal(outcome.retention.remove.includes(targetId), false)
  assert.equal(outcome.resultView.status, 'success')
  assert.equal(outcome.resultView.targetKept, true)

  // pruneByRetention 已执行：6 份手动备份只留最新 3 份 + 受保护的第 1 份 = 4 份，第 1 份仍在盘上
  const remaining = await adapter.listBackupSets()
  assert.equal(remaining.ok, true)
  const remainingIds = remaining.sets.map((s) => s.id)
  assert.equal(remainingIds.includes(targetId), true, '刚用来恢复的第 1 代绝不能被清理掉')
  assert.equal(remainingIds.length, 4)
})

// ───────────────────────── §3 恶意包导入拦截 & 立即备份空间预判 ─────────────────────────

test('§3a 导入恶意包（含 ../evil.json）与其它五类坏包在 runtime 层被 archiveImport 直接拦下，writeBack 零调用', async () => {
  let writeBackCalls = 0
  const writeBackImportedArchive = async () => {
    writeBackCalls += 1
  }

  // 路径穿越恶意包
  const evilResult = await protectionRuntime.executeArchiveImport({
    archive: {
      looksLikeZip: true,
      entries: [{ name: 'manifest.json' }, { name: '../evil.json' }],
      declaredCount: 2,
    },
    writeBackImportedArchive,
  })

  assert.equal(evilResult.ok, false)
  assert.equal(evilResult.inspection.code, 'path-traversal')
  assert.equal(evilResult.titleKey, 'protection.import.error.pathTraversal')
  assert.deepEqual([...evilResult.inspection.accepted], [])
  assert.equal(writeBackCalls, 0, '路径穿越包被拒时 writeBack 必须零调用')

  // 其余五类错误同样零调用
  const otherBadArchives = [
    { looksLikeZip: false, entries: [{ name: 'manifest.json' }] },
    { looksLikeZip: true, entries: [] },
    { looksLikeZip: true, entries: [{ name: 'data.bin' }, { name: 'manifest.json' }] },
    { looksLikeZip: true, entries: [{ name: 'manifest.json' }], declaredCount: 3 },
    { looksLikeZip: true, entries: [{ name: 'manifest.json' }, { name: 'a.bin' }, { name: 'A.bin' }] },
  ]
  for (const bad of otherBadArchives) {
    const res = await protectionRuntime.executeArchiveImport({
      archive: bad,
      writeBackImportedArchive,
    })
    assert.equal(res.ok, false)
    assert.equal(writeBackCalls, 0)
  }

  // 合规包通过校验 → 触发一次 writeBack
  const goodResult = await protectionRuntime.executeArchiveImport({
    archive: {
      looksLikeZip: true,
      entries: [{ name: 'manifest.json' }, { name: 'backups/main.bin' }],
      declaredCount: 2,
    },
    writeBackImportedArchive,
  })
  assert.equal(goodResult.ok, true)
  assert.equal(goodResult.writtenBack, true)
  assert.equal(writeBackCalls, 1)
})

test('§3b executeBackupNow：先过 planBackupSpace，空间不足或未知大包时阻断且不调备份端口', async () => {
  let backupCalls = 0
  const feature = {
    backup: async () => {
      backupCalls += 1
      return {
        ok: true,
        recoveryPointId: 'rp-10',
        generation: 10,
        createdAt: 1_760_000_000_000,
        sessions: 3,
        files: 2,
      }
    },
  }

  // 空间不足 → 阻断，backup 零调用
  const insufficient = await protectionRuntime.executeBackupNow({
    freeBytes: 2 * MB,
    payloadBytes: 10 * MB,
    feature,
  })
  assert.equal(insufficient.ok, false)
  assert.equal(insufficient.reason, 'space-blocked')
  assert.equal(insufficient.space.tier, 'insufficient')
  assert.equal(backupCalls, 0)

  // 空间未知 + 大包（>8MB）→ 无法确认，backup 零调用
  const unknownLarge = await protectionRuntime.executeBackupNow({
    freeBytes: null,
    payloadBytes: 20 * MB,
    feature,
  })
  assert.equal(unknownLarge.ok, false)
  assert.equal(unknownLarge.reason, 'space-blocked')
  assert.equal(unknownLarge.space.tier, 'unknown-large')
  assert.equal(backupCalls, 0)

  // 空间充足 → 放行并调用 backup
  const allowed = await protectionRuntime.executeBackupNow({
    freeBytes: 100 * MB,
    payloadBytes: 10 * MB,
    feature,
  })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.generation, 10)
  assert.equal(backupCalls, 1)
})

// ───────────────────────── §4 路由文件正式挂载 W14-05 架构校验 ─────────────────────────

test('§4 路由接线：app/(main)/settings.tsx 与 app/(main)/data-protection.tsx 已切换到 W14-05 组件与 Runtime', () => {
  const settingsRouteSource = readFileSync(
    path.join(ROOT, 'apps/mobile/app/(main)/settings.tsx'),
    'utf8',
  )
  assert.ok(
    settingsRouteSource.includes('presentation/settings/SettingsScreen.js'),
    'settings.tsx 必须挂载 W14-05 的 SettingsScreen',
  )
  assert.ok(
    settingsRouteSource.includes('extractSettingsPortsFromContainer'),
    'settings.tsx 必须通过 extractSettingsPortsFromContainer 从容器提取端口',
  )
  assert.ok(
    settingsRouteSource.includes('translateUntrusted'),
    'settings.tsx 必须使用 translateUntrusted 进行文案翻译',
  )
  assert.ok(
    !settingsRouteSource.includes('const SETTINGS_PORTS: SettingsScreenPorts = {}'),
    'settings.tsx 不得再写死旧的空 SETTINGS_PORTS',
  )

  const protectionRouteSource = readFileSync(
    path.join(ROOT, 'apps/mobile/app/(screen)/data-protection.tsx'),
    'utf8',
  )
  assert.ok(
    protectionRouteSource.includes('presentation/data-protection/ProtectionScreen.js'),
    'data-protection.tsx 必须挂载 W14-05 的 ProtectionScreen',
  )
  assert.ok(
    protectionRouteSource.includes('executeRestoreFlow') &&
      protectionRouteSource.includes('executeBackupNow') &&
      protectionRouteSource.includes('useProtectionArchive'),
    'data-protection.tsx 必须接入 protectionRuntime 的备份/恢复写回闭环与统一导入链路（useProtectionArchive）',
  )
  // 「聊天记录与备份」页改版后，导入校验闭环由统一入口 `useProtectionArchive` 承担（原先路由里只在注释里提到
  // `executeArchiveImport`，并没有真的调用它）：这里改为钉住这条链路本身 —— 按文件头识别 → 鲸落备份文件走
  // 预校验 + 确认后才提交，DeepSeek ZIP 走 inspect + plan，确认后才 commit；未确认不写库。
  const archiveHookSource = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/data-protection/useProtectionArchive.ts'),
    'utf8',
  )
  for (const needle of ['detectImportFormat', 'preparePortableImport', 'commitPortableImport', 'history.inspect', 'history.plan', '.commit({ plan, document: inspection.document']) {
    assert.ok(archiveHookSource.includes(needle), `useProtectionArchive 必须接入 ${needle}`)
  }
  assert.ok(archiveHookSource.includes('confirm: { confirmed: true }'), '鲸落备份文件导入必须带确认凭据才写库')
  assert.equal(protectionRouteSource.includes("title={translateUntrusted('protection.title')}"), false, '页面标题已改为「聊天记录与备份」')
})
