// [layer: unit | 依赖: 无（真实首启闸门 + 真实启动序列 + 内存标记口；读源码做结构钉子） | 耗时: <1s]
//
// 「新手机恢复旧备份」的用户路径（规格 docs/product/FILE-STORAGE-UX-SPEC.md §1）：
//   首启页 →「导入旧版聊天记录」→ 说明页「创建空聊天库并去导入」→ 二次确认 → 写标记 + 开库
//   → 库就绪后自动打开「聊天记录与备份」→ 选文件 / 口令 / 确认 → 导入 → 回主界面。
//
// 修前的病灶：首启态没有任何导航器，`router.push('/data-protection')` 是空操作；就算路由到了，
// 容器也是 null，导入无处可写。选的方案 A：导入分支经**二次确认**后与「直接开始使用」同样先写标记再开库，
// 库就绪（导航器已挂载、容器非空）之后再进 /data-protection。
//
// 这里钉住：
//   ① 选导入 + 已确认 ⇒ 先写标记再开库；
//   ② 选导入但未确认 ⇒ 不写标记、不开库；
//   ③ unreadable / version-unknown / probe-failed ⇒ 无论选什么（含导入已确认）都拒绝、不开库、不写标记；
//   ④ 导入完成后再次冷启动 ⇒ 零探测直达 ready；
//   ⑤ 标记写失败 ⇒ 不开库；
//   ⑥ 「库就绪后才跳」的纯判定、说明页 / 根布局的结构接线、文案（禁用词 + 不夸口）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const { RESCUE_COPY, rescueReasonLine } = await loadTsModule('apps/mobile/src/presentation/rescue/rescueCopy.ts')
const { runStartupSequence } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')

const SCREEN = read('apps/mobile/src/presentation/rescue/FirstRunChoiceScreen.tsx')
const LAYOUT = read('apps/mobile/app/_layout.tsx')

const IMPORT = firstRun.FIRST_RUN_IMPORT_CONFIRMED
const KEY = firstRun.FRESH_INSTALL_MARKER_KEY

// ───────────────────────────── 替身（只替端口，不替被测逻辑） ─────────────────────────────

const bridgeLessProbe = (result = { status: 'capability-blocked' }) => {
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
        return result
      },
    },
  }
}

const availableProbe = (result) => {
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

const kvBackend = (map = new Map(), { failWrite = false } = {}) => ({
  map,
  ports: (key) => ({
    read: async () => (map.has(key) ? map.get(key) : null),
    write: async (value) => {
      if (failWrite) throw new Error('disk full')
      map.set(key, value)
    },
    remove: async () => {
      map.delete(key)
    },
    now: () => 1_700_000_000_000,
  }),
})

const noMigrationMarker = {
  read: async () => ({ status: 'absent', detail: '存储里没有迁移完成标记' }),
  commit: async () => ({ status: 'invalid', detail: '本用例不写迁移标记' }),
  clear: async () => {},
}

const gate = ({ kv, probe = bridgeLessProbe(), choice }) => {
  const io = recordingIo()
  return {
    io,
    probe,
    run: () =>
      firstRun.runFirstRunGatedBoot({
        probe: probe.port,
        marker: noMigrationMarker,
        freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(KEY)),
        io: io.io,
        choice,
        now: () => 1_700_000_000_000,
      }),
  }
}

// ───────────── ① 选导入 + 已确认 ⇒ 先写标记，再开库 ─────────────

test('FIRST-RUN-IMPORT ①：选导入且已二次确认 ⇒ 先写标记再开库（capability-blocked 不再否决）', async () => {
  const kv = kvBackend()
  const { io, run } = gate({ kv, choice: IMPORT })
  const outcome = await run()
  assert.equal(outcome.kind, 'opened', `已确认必须建库，实际 ${outcome.kind}`)
  assert.equal(outcome.path, 'explicit-import-confirmed')
  const writeAt = outcome.trace.indexOf('write-fresh-install-marker')
  const openAt = outcome.trace.indexOf('open-sqlite')
  assert.ok(writeAt >= 0, `trace 必须有写标记：${outcome.trace.join(' → ')}`)
  assert.ok(openAt > writeAt, `写标记必须在开库之前：${outcome.trace.join(' → ')}`)
  assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'])
  assert.equal(kv.map.has(KEY), true, '标记必须真的写进存储')
})

test('FIRST-RUN-IMPORT ①：「没探到旧库」（not-found / not-probed）时同样允许，因为用户已显式选择', async () => {
  for (const status of ['not-found', 'not-probed']) {
    const kv = kvBackend()
    const { io, run } = gate({ kv, probe: availableProbe({ status }), choice: IMPORT })
    const outcome = await run()
    assert.equal(outcome.kind, 'opened', status)
    assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'], status)
  }
})

// ───────────── ② 选导入但未确认 ⇒ 不开库 ─────────────

test('FIRST-RUN-IMPORT ②：只点了「导入旧版聊天记录」（未确认）⇒ 不写标记、不开库；没选更是', async () => {
  for (const choice of ['import-from-old-version', null]) {
    const kv = kvBackend()
    const { io, run } = gate({ kv, choice })
    const outcome = await run()
    assert.equal(outcome.kind, choice === null ? 'needs-choice' : 'import-required', String(choice))
    assert.deepEqual(io.calls, [], `${choice}：open / initSchema 一次都不许调`)
    assert.equal(kv.map.has(KEY), false, `${choice}：未确认不许写标记`)
  }
})

test('FIRST-RUN-IMPORT ②：「确认」不是首启页的第三个选项（页面可点选项仍只有两个）', () => {
  assert.deepEqual([...firstRun.FIRST_RUN_CHOICES], ['start-fresh', 'import-from-old-version'])
  assert.deepEqual(
    firstRun.FIRST_RUN_OPTIONS.map((option) => option.id),
    ['start-fresh', 'import-from-old-version'],
  )
  assert.equal(IMPORT, 'import-confirmed')
})

// ───────────── ③ 三类不可信结论：任何选择都拒绝 ─────────────

test('FIRST-RUN-IMPORT ③：unreadable / version-unknown / probe-failed ⇒ 选导入（含已确认）也拒绝，不开库不写标记', async () => {
  for (const status of ['unreadable', 'version-unknown', 'probe-failed']) {
    for (const choice of [IMPORT, 'import-from-old-version', 'start-fresh']) {
      const kv = kvBackend()
      const { io, run } = gate({ kv, probe: availableProbe({ status, reason: `${status}-reason` }), choice })
      const outcome = await run()
      assert.equal(outcome.kind, 'refused', `${status}/${choice} 必须拒绝，实际 ${outcome.kind}`)
      assert.equal(outcome.code, `legacy-store-${status}`)
      assert.deepEqual(io.calls, [], `${status}/${choice}：open / initSchema 一次都不许调`)
      assert.equal(kv.map.has(KEY), false, `${status}/${choice}：不许写标记`)
    }
  }
})

test('FIRST-RUN-IMPORT ③：纯判定里 NEVER_OPEN 先于任何用户选择返回（含导入已确认）', () => {
  for (const status of firstRun.NEVER_OPEN_STATUSES) {
    const decision = firstRun.decideFirstRunBoot({ preflight: { status, reason: 'x' }, choice: IMPORT })
    assert.equal(decision.kind, 'refused', status)
    assert.equal(decision.code, `legacy-store-${status}`)
  }
  assert.deepEqual([...firstRun.NEVER_OPEN_STATUSES].sort(), ['probe-failed', 'unreadable', 'version-unknown'])
})

// ───────────── ④ 导入后再次冷启动 ⇒ 零探测直达 ready ─────────────

test('FIRST-RUN-IMPORT ④：确认建库后再次冷启动（用户不再选）⇒ 零探测直接开库', async () => {
  const kv = kvBackend()
  const first = await gate({ kv, choice: IMPORT }).run()
  assert.equal(first.kind, 'opened')

  const second = gate({ kv, choice: null })
  const reopened = await second.run()
  assert.equal(reopened.kind, 'opened', '标记命中的机器不该再问用户')
  assert.equal(reopened.path, 'fresh-install-confirmed')
  assert.deepEqual(second.probe.calls, [], '冷启动零探测')
  assert.deepEqual(second.io.calls, ['open-sqlite', 'init-schema'])
})

// ───────────── ⑤ 标记写失败 ⇒ 不开库 ─────────────

test('FIRST-RUN-IMPORT ⑤：标记没写成功 ⇒ 不开库（不留下「半确认」的空库）', async () => {
  const kv = kvBackend(new Map(), { failWrite: true })
  const { io, run } = gate({ kv, choice: IMPORT })
  const outcome = await run()
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.code, firstRun.FIRST_RUN_MARKER_WRITE_FAILED_CODE)
  assert.deepEqual(io.calls, [])
})

// ───────────── 真实启动序列：未确认 / 拒绝落成 blocked，且没有容器 ─────────────

test('FIRST-RUN-IMPORT 启动序列：导入说明态与拒绝态都是 blocked（无容器、无导航器可去）', async () => {
  const loaderFor = (probe, choice) => async () => {
    const kv = kvBackend()
    const outcome = await gate({ kv, probe, choice }).run()
    if (outcome.kind === 'import-required') {
      throw new firstRun.FirstRunImportRequiredError({ reason: outcome.reason, importEntry: outcome.importEntry })
    }
    if (outcome.kind === 'refused') {
      throw Object.assign(new Error(outcome.reason), { name: 'BootDatabaseRefusedError', code: outcome.code })
    }
    throw new Error(`本用例不该走到 ${outcome.kind}`)
  }
  const importResult = await runStartupSequence({ load: loaderFor(bridgeLessProbe(), 'import-from-old-version') })
  assert.equal(importResult.state.kind, 'blocked')
  assert.equal(importResult.state.code, firstRun.FIRST_RUN_IMPORT_REQUIRED_CODE)
  assert.equal(importResult.container, null, '说明态没有容器：所以说明页不能自己 push 路由')

  const refused = await runStartupSequence({
    load: loaderFor(availableProbe({ status: 'unreadable', reason: 'x' }), IMPORT),
  })
  assert.equal(refused.state.kind, 'blocked')
  assert.equal(refused.state.code, 'legacy-store-unreadable')
  assert.equal(refused.container, null)
})

// ───────────── ⑥ 库就绪后才跳转：纯判定 ─────────────

test('FIRST-RUN-IMPORT ⑥：shouldJumpToImportEntry 只在「已确认 + 就绪 + 导航器已挂载 + 没跳过」时为真', () => {
  const base = { pending: true, ready: true, navigationReady: true, alreadyJumped: false }
  assert.equal(firstRun.shouldJumpToImportEntry(base), true)
  for (const key of ['pending', 'ready', 'navigationReady']) {
    assert.equal(firstRun.shouldJumpToImportEntry({ ...base, [key]: false }), false, `${key}=false 不许跳`)
  }
  assert.equal(firstRun.shouldJumpToImportEntry({ ...base, alreadyJumped: true }), false, '只跳一次')
  assert.equal(firstRun.FIRST_RUN_IMPORT_ENTRY_ROUTE, '/data-protection')
})

// ───────────── ⑥ 结构接线：说明页 / 跳转组件 / 根布局 ─────────────

const importScreenSource = () => {
  const start = SCREEN.indexOf('export const FirstRunImportScreen')
  const end = SCREEN.indexOf('type ImportEntryJumpProps')
  assert.ok(start > 0 && end > start, '必须取到 FirstRunImportScreen 源码')
  return SCREEN.slice(start, end)
}

test('FIRST-RUN-IMPORT ⑥：说明页必须先二次确认才通知根布局；本页不做路由跳转（此时没有导航器）', () => {
  const body = importScreenSource()
  assert.match(
    body,
    /Alert\.alert\(FIRST_RUN_IMPORT_COPY\.confirm\.title, FIRST_RUN_IMPORT_COPY\.confirm\.message/,
  )
  assert.match(body, /style=\{styles\.primaryButton\} onPress=\{confirmCreateThenImport\}/, '主按钮只能走确认函数')
  const direct = body.match(/onChoose\(/g) ?? []
  assert.equal(direct.length, 1, 'onChoose 只能出现一次（在「创建并去导入」确认按钮里）')
  assert.match(
    body,
    /text: FIRST_RUN_IMPORT_COPY\.confirm\.confirmLabel, onPress: \(\) => onChoose\(FIRST_RUN_IMPORT_CONFIRMED\)/,
  )
  assert.doesNotMatch(body, /cancelLabel[^\n]*onPress/, '「再想想」不得触发任何选择')
  for (const forbidden of ['router', 'useRouter', 'push(', '<Link', 'Linking', 'onRetry']) {
    assert.ok(!body.includes(forbidden), `说明页不得含「${forbidden}」：首启态没有导航器，跳转是空操作`)
  }
  assert.match(body, /onPress=\{onBack\}/, '「返回」接 onBack')
})

test('FIRST-RUN-IMPORT ⑥：跳转组件等导航器挂载后只 push 一次到 /data-protection', () => {
  const start = SCREEN.indexOf('export const FirstRunImportEntryJump')
  const end = SCREEN.indexOf('const styles = StyleSheet.create')
  const jump = SCREEN.slice(start, end)
  assert.ok(start > 0 && end > start)
  assert.match(jump, /useRootNavigationState\(\)\?\.key/)
  assert.match(jump, /shouldJumpToImportEntry\(\{ pending, ready, navigationReady, alreadyJumped: jumped\.current \}\)/)
  assert.equal((jump.match(/router\.push\(/g) ?? []).length, 1)
  assert.match(jump, /router\.push\(FIRST_RUN_IMPORT_ENTRY_ROUTE\)/)
  assert.match(jump, /jumped\.current = true[\s\S]*router\.push/, '先记「已跳」再 push')
  assert.match(jump, /onDone\(\)/)
})

test('FIRST-RUN-IMPORT ⑥：根布局——确认才置待办、重试清待办、跳转组件只挂在主界面就绪分支里', () => {
  assert.match(LAYOUT, /setImportEntryPending\(choice === FIRST_RUN_IMPORT_CONFIRMED\)/)
  assert.match(LAYOUT, /firstRunChoiceRef\.current = null\s+setImportEntryPending\(false\)/, '重试 / 返回清待办')
  assert.match(LAYOUT, /<FirstRunImportScreen[\s\S]*?onChoose=\{chooseFirstRun\}[\s\S]*?onBack=\{retry\}[\s\S]*?\/>/)
  const jumpAt = LAYOUT.indexOf('<FirstRunImportEntryJump')
  const readyAt = LAYOUT.indexOf('{result !== null && !readOnlyMode && isReady ? (')
  const rescueAt = LAYOUT.indexOf('<RescueScreen')
  assert.ok(jumpAt > readyAt && readyAt > 0 && jumpAt < rescueAt, '跳转组件必须在 isReady 分支里（容器非空、Stack 已挂载）')
  assert.match(LAYOUT, /<FirstRunImportEntryJump pending=\{importEntryPending\} ready=\{isReady\}/)
  assert.equal((LAYOUT.match(/<FirstRunImportEntryJump/g) ?? []).length, 1)
})

// ───────────── 文案：如实、无禁用词 ─────────────

const SPEC_BANNED = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion', 'kdfVersion',
  '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite', 'CAS', '内容寻址', 'SHA',
  'revision', '原子', '写入私有目录', 'Error', 'guard-failed', 'SnapshotCaptureError', 'BackupCryptoError',
  '端口', '装配', '卸载重装', '重装',
]
const flatten = (value, acc = []) => {
  if (typeof value === 'string') acc.push(value)
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((v) => flatten(v, acc))
  return acc
}
const hitsIn = (strings) =>
  strings.flatMap((text) =>
    SPEC_BANNED.filter((term) =>
      /^[\x00-\x7f]+$/.test(term) ? new RegExp(`(?<![A-Za-z])${term}(?![a-z])`).test(text) : text.includes(term),
    ).map((term) => `${term} ← ${text}`),
  )

test('FIRST-RUN-IMPORT 文案：说明页 / 二次确认如实说明「先创建空聊天库，再导入」，且无禁用词', () => {
  const copy = firstRun.FIRST_RUN_IMPORT_COPY
  assert.equal(copy.title, '导入旧版聊天记录')
  assert.match(copy.body, /先在这台手机上创建一个空的聊天库，再/)
  assert.equal(copy.openLabel, '创建空聊天库并去导入')
  assert.equal(copy.backLabel, '返回')
  assert.match(copy.confirm.message, /会先在这台手机上创建一个空的聊天库，再把备份导入进去/)
  assert.equal(copy.confirm.confirmLabel, '创建并去导入')
  assert.equal(copy.confirm.cancelLabel, '再想想')
  for (const old of ['我已导入，继续', '导入完成后回到这里继续', '打开聊天记录与备份']) {
    assert.ok(!flatten(copy).some((text) => text.includes(old)), `旧的兑现不了的说法「${old}」不得再出现`)
  }
  assert.deepEqual(hitsIn(flatten([copy, firstRun.FIRST_RUN_COPY, firstRun.FIRST_RUN_CONFIRM_COPY, firstRun.FIRST_RUN_OPTIONS])), [])
  // 证伪：含禁用词的样例必须被检出
  assert.ok(hitsIn(['先卸载重装', '端口未装配']).length >= 3)
})

test('FIRST-RUN-IMPORT 文案：救援态 / 拒绝态没有兑现不了的句子（库没打开，不许说「先去导入」）', () => {
  const unsure = firstRun.FIRST_RUN_UNSURE_MESSAGE
  assert.match(unsure, /暂时无法确认这台手机上有没有旧记录/)
  assert.match(unsure, /请完全关闭应用后重新打开再试/)
  assert.doesNotMatch(unsure, /请先导入|先去导入|重启应用/)
  assert.deepEqual(hitsIn([unsure]), [])
  const rescue = flatten(RESCUE_COPY).filter((text) => text !== RESCUE_COPY.readOnly.openBackup)
  for (const text of rescue) {
    assert.doesNotMatch(text, /先导入|去导入|请导入/, `救援文案不得承诺导入：${text}`)
  }
  for (const kind of ['legacy-unconfirmed', 'legacy-unreadable', 'generic']) {
    assert.doesNotMatch(rescueReasonLine(kind), /导入/, kind)
  }
  assert.deepEqual(hitsIn(rescue), [])
})
