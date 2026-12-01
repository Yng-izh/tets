// [layer: unit | 依赖: 无（纯 TS 闸门 + 内存标记端口，不碰真 RN / 真 SecureStore / 真 SQLite） | 耗时: <1s]
//
// 首启闭环（`apps/mobile/src/shell/firstRunChoice.ts` + `bootPorts.preflightLegacyStore`）：
// 首次打开**什么都不问**直接进聊天页，并钉住顺序。
//
// 修前的死锁链路：`_layout.tsx` 的 `resolveLegacyProbeBridge()` 恒 undefined（WebView 探测路线已整套删除）
// ⇒ `openDatabaseAfterLegacyProbe()` 恒 `capability-blocked` ⇒ 抛 `BootDatabaseRefusedError`
// ⇒ **新老用户都永久停在救急页**。后来的「首启选择页」解了死锁，但让每个新用户多点 2~5 下；
// 旧版数据在 WebView IndexedDB、新库在 `files/SQLite/`，目录隔离，建空库不碰它，所以改成自动。
//
// 这里钉住的六条（顺序即事实）：
//   1. 迁移完成标记命中 ⇒ 直接 ready：**零探测**、零阻塞；
//   2. 两条标记都不命中 + `capability-blocked` ⇒ **自动**写「全新安装」标记，**先于**开库，随后 ready（无选择步骤）；
//   3. 此后每次启动零探测直达 ready；
//   4. 真探到旧库（`ok`）⇒ 开库交给迁移，**不**写「全新安装」标记；
//   5. `unreadable` / `version-unknown` / `probe-failed` ⇒ **拒绝**：不开库、不写标记；
//   6. 缺 `readTombstones` ⇒ 启动入口的决策必须点名它、且**不注入**（装配层据此失败关闭，
//      restore 侧的「原因点名 readTombstones」由 `r2boot-entry` ③ 钉，见该用例）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const bootPorts = await loadTsModule('apps/mobile/src/shell/adapters/bootPorts.ts')
const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')

// ───────────────────────────── 替身（只替「端口」，不替被测逻辑） ─────────────────────────────

/** 会记账的探测口：`calls` 就是要证明「零探测」的那份证据。 */
const countingProbe = (result) => {
  const calls = []
  return {
    calls,
    port: {
      capability: () => {
        calls.push('capability')
        return { status: 'available', reason: 'probe-bridge', detail: '' }
      },
      probe: async () => {
        calls.push('probe')
        return result
      },
    },
  }
}

/** 没有探测通道（生产真机就是这个状态：桥已删除，capability 恒 blocked）。 */
const bridgeLessProbe = () => {
  const calls = []
  return {
    calls,
    port: {
      capability: () => {
        calls.push('capability')
        return { status: 'blocked', reason: 'missing-bridge', detail: 'no-probe-channel' }
      },
      probe: async () => {
        calls.push('probe')
        return { status: 'capability-blocked' }
      },
    },
  }
}

/** 记「有没有人碰过数据库」：open / initSchema 各记一次。 */
const recordingIo = () => {
  const calls = []
  return {
    calls,
    io: {
      open: async () => {
        calls.push('open-sqlite')
        return { name: 'driver' }
      },
      initSchema: async () => {
        calls.push('init-schema')
      },
    },
  }
}

/** 键值后端（SecureStore 的替身）：两次「启动」共享同一个 Map 才能验「下次启动零探测」。 */
const kvBackend = (map = new Map()) => ({
  map,
  ports: (key) => ({
    read: async () => (map.has(key) ? map.get(key) : null),
    write: async (value) => {
      map.set(key, value)
    },
    remove: async () => {
      map.delete(key)
    },
    now: () => 1_700_000_000_000,
  }),
})

/** 迁移完成标记：`status` 直给（本用例只关心「命中/不命中」对启动的影响）。 */
const migrationMarker = (status, detail = '标记结论') => ({
  read: async () => ({ status, detail }),
  commit: async () => ({ status: 'invalid', detail: '本用例不写迁移标记' }),
  clear: async () => {},
})

const noMarkers = () => migrationMarker('absent', '存储里没有迁移完成标记（可能从未迁移过）')

const runGate = (overrides) => {
  const io = recordingIo()
  const probe = overrides.probe ?? bridgeLessProbe()
  const input = {
    probe: probe.port,
    freshInstall: overrides.freshInstall,
    io: io.io,
    now: () => 1_700_000_000_000,
    ...(overrides.marker === undefined ? {} : { marker: overrides.marker }),
  }
  return { io, probe, run: () => firstRun.runFirstRunGatedBoot(input) }
}

// ───────────────────────── ① 迁移完成标记命中 ⇒ ready，零探测 ─────────────────────────

test('WIRE-BOOT ①：迁移完成标记命中 ⇒ 直接建库进 ready，一次探测都不发', async () => {
  const kv = kvBackend()
  const { io, probe, run } = runGate({
    marker: migrationMarker('migrated', '已迁移：v12 → v15（attempt-1）'),
    freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY)),
  })

  const outcome = await run()
  assert.equal(outcome.kind, 'opened', `标记命中必须能开库，实际 ${outcome.kind}`)
  assert.equal(outcome.path, 'already-migrated')
  assert.deepEqual(probe.calls, [], '有迁移完成标记时不许问 capability / probe（零探测）')
  assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'], '结论允许后 open 必须排在 initSchema 之前')
  assert.equal(outcome.preflight.status, 'already-migrated')
  assert.equal(outcome.preflight.probeSkipped, true)
  assert.equal(outcome.preflight.mustMigrate, false, '已迁完的机器不许再迁一次')
})

// ─────────────── ② 两条标记都没有 + capability-blocked ⇒ 自动写标记，再开库 ───────────────

test('WIRE-BOOT ②：没有标记 ⇒ 自动写「全新安装」标记（先于开库）再 ready，没有任何选择步骤', async () => {
  const kv = kvBackend()
  const freshStore = firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY))
  const events = []
  const watchedFresh = {
    read: freshStore.read,
    commit: async (input) => {
      events.push('write-marker')
      return freshStore.commit(input)
    },
    clear: freshStore.clear,
  }
  const { io, run } = runGate({ marker: noMarkers(), freshInstall: watchedFresh })
  const outcome = await run()
  assert.equal(outcome.kind, 'opened', `首次启动必须直接开库，实际 ${outcome.kind}`)
  assert.equal(outcome.path, 'auto-first-launch')
  assert.deepEqual(events, ['write-marker'])
  const writeAt = outcome.trace.indexOf('write-fresh-install-marker')
  const openAt = outcome.trace.indexOf('open-sqlite')
  assert.equal(writeAt >= 0, true, `trace 里必须有写标记这一步：${outcome.trace.join(' → ')}`)
  assert.equal(openAt > writeAt, true, `写标记必须排在开库之前：${outcome.trace.join(' → ')}`)
  assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'])
  assert.equal(kv.map.has(firstRun.FRESH_INSTALL_MARKER_KEY), true, '标记必须真的写进存储')
  assert.equal('options' in outcome, false, '没有「选项」这个概念了')
})

// ───────────── ③ 此后每次启动零探测直达 ready ─────────────

test('WIRE-BOOT ③：自动写标记后，下次启动零探测直达 ready', async () => {
  const kv = kvBackend()
  const freshKey = firstRun.FRESH_INSTALL_MARKER_KEY
  const first = runGate({
    marker: noMarkers(),
    freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(freshKey)),
  })
  assert.equal((await first.run()).kind, 'opened')

  // 第二次启动：同一份存储、新的 store 实例 ⇒ 零探测直达 ready。
  const second = runGate({
    marker: noMarkers(),
    freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(freshKey)),
  })
  const reopened = await second.run()
  assert.equal(reopened.kind, 'opened')
  assert.equal(reopened.path, 'fresh-install-confirmed')
  assert.deepEqual(second.probe.calls, [], '「全新安装」标记命中后同样不许探测')
  assert.deepEqual(second.io.calls, ['open-sqlite', 'init-schema'])
})

// ───────────── ④ 真探到旧库 ⇒ 开库交给迁移，不写「全新安装」标记 ─────────────

test('WIRE-BOOT ④：探到旧库（ok）⇒ 开库走迁移，不写「全新安装」标记', async () => {
  const kv = kvBackend()
  const { io, run } = runGate({
    probe: countingProbe({ status: 'ok', version: 12, recordCount: 3 }),
    marker: noMarkers(),
    freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY)),
  })
  const outcome = await run()
  assert.equal(outcome.kind, 'opened')
  assert.equal(outcome.path, 'legacy-data-found')
  assert.equal(outcome.preflight.mustMigrate, true)
  assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'])
  assert.equal(kv.map.has(firstRun.FRESH_INSTALL_MARKER_KEY), false, '有旧库时绝不能写成「全新安装」')
})

// ─── ⑤ unknown / unreadable 一律不得建空库 ───

test('WIRE-BOOT ⑤：unreadable / version-unknown / probe-failed ⇒ 拒绝：不建空库、不写标记', async () => {
  for (const status of ['unreadable', 'version-unknown', 'probe-failed']) {
    const kv = kvBackend()
    const probe = countingProbe({ status, reason: `${status}-reason` })
    const { io, run } = runGate({
      probe,
      marker: noMarkers(),
      freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY)),
    })
    const outcome = await run()
    assert.equal(outcome.kind, 'refused', `${status} 必须落拒绝，实际 ${outcome.kind}`)
    assert.equal(outcome.code, `legacy-store-${status}`)
    assert.deepEqual(io.calls, [], `${status} 时 open / initSchema 一次都不许调`)
    assert.equal(kv.map.has(firstRun.FRESH_INSTALL_MARKER_KEY), false, `${status} 时不许写「全新安装」标记`)
    assert.match(outcome.reason, /旧数据可能还在/)
    assert.match(outcome.reason, /请完全关闭应用后重新打开再试/, '拒绝提示必须是人话并给出兑现得了的下一步')
    assert.doesNotMatch(outcome.reason, /请先导入|先去导入|聊天记录与备份/, '库没打开，导入无处可写：不许承诺导入')
    assert.doesNotMatch(outcome.reason, /legacy|probe|capability|预检|unreadable|version-unknown|probe-failed/i)
  }
})

// ───────── ⑥ 缺 readTombstones ⇒ 启动入口点名它、且不注入 ─────────

test('WIRE-BOOT ⑥：缺 readTombstones ⇒ 决策 blocked 且点名它，入参里没有这个键（装配据此失败关闭）', () => {
  const ports = bootPorts.createBootPorts({
    // 宿主文件端口只给整份读写（`createNativeFilePort()` 的真实形状）
    files: {
      readBytes: async () => new Uint8Array(),
      writeBytes: async () => {},
      exists: async () => false,
      remove: async () => {},
      list: async () => [],
    },
    // 旧库探测桥已删除：生产恒这个状态
  })
  const decision = ports.decisions.find((entry) => entry.port === 'readTombstones')
  assert.equal(decision.status, 'blocked')
  assert.equal(decision.injected, false)
  assert.match(decision.reason, /readTombstones/, '原因必须点名 readTombstones（不是「不支持」这种空话）')
  assert.equal(
    Object.prototype.hasOwnProperty.call(ports.hostInputs, 'readTombstones'),
    false,
    '缺了就**不许**注入：装配层据此走失败关闭，而不是折成空集',
  )
})
