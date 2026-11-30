// [layer: unit | 依赖: 无（读源码 + 纯 TS 文案常量 + 真实跑 runStartupRecovery） | 耗时: <1s]
//
// UX-RESCUE 文案与结构钉子（规格 docs/product/FILE-STORAGE-UX-SPEC.md §3 §6）：
//   1. 救援页 / 版本过新页的新文案逐字钉住（标题、「聊天记录没有被删除」、下一步、不要卸载、重试 + 不会删记录）；
//   2. 失败原因分类：`legacy-store-*`（旧记录无法确认 / 读不出来）→ 只说「重试 / 完全关闭后重新打开」（不引导导入，见 ⑥）；其它 → 通用一句；
//   3. 启动恢复没能执行 → 统一一句「上次操作没有完全结束…」，原始错误只进 detail；
//   4. 「查看技术与诊断信息」折叠区默认收起，展开后才有原文与「复制诊断信息」，复制走现有剪贴板端口；
//   5. 页面结构：重试按钮接 onRetry；诊断行只经折叠区渲染；_layout 接线。
// 每条结构断言都有证伪用例（把源码改坏，断言必须翻红）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

const LAYOUT = read('apps/mobile/app/_layout.tsx')
const SCREEN = read('apps/mobile/src/presentation/rescue/RescueScreen.tsx')
const DIAGNOSTICS = read('apps/mobile/src/presentation/rescue/RescueDiagnostics.tsx')

const { RESCUE_COPY, classifyRescueReason, rescueReasonLine, describeRecoveryNotice } = await loadTsModule(
  'apps/mobile/src/presentation/rescue/rescueCopy.ts',
)
const { runStartupRecovery } = await loadTsModule('apps/mobile/src/shell/startupRecovery.ts')

// ───────────── ① 新文案逐字 ─────────────

test('UX-RESCUE ① 救援页文案逐字等于任务规定', () => {
  assert.equal(RESCUE_COPY.title, '应用暂时无法启动')
  assert.equal(RESCUE_COPY.reassure, '别担心，你的聊天记录没有被删除。')
  assert.equal(
    RESCUE_COPY.nextStep,
    '请重试；如果仍然失败，请展开下方「查看技术与诊断信息」，点「复制诊断信息」发给我们。',
  )
  assert.equal(RESCUE_COPY.keepInstalled, '请先不要卸载应用，卸载会清除本机聊天记录。')
  assert.equal(RESCUE_COPY.retry, '重试')
  assert.equal(RESCUE_COPY.retryHint, '重试不会删除你的任何记录。')
  assert.equal(RESCUE_COPY.unfinished, '上次操作没有完全结束，应用会自动处理，请先不要卸载应用。')
  assert.equal(RESCUE_COPY.fold.toggleClosed, '查看技术与诊断信息')
  assert.equal(RESCUE_COPY.fold.copy, '复制诊断信息')
})

test('UX-RESCUE ① 版本过新页：标题 / 说明说清「记录没有丢失」「先升级」，按钮是「升级后重试」', () => {
  assert.equal(RESCUE_COPY.versionTooNew.title, '需要升级应用')
  assert.equal(RESCUE_COPY.versionTooNew.body, '你的聊天记录来自更新的版本，请先升级应用再打开。记录没有丢失。')
  assert.equal(RESCUE_COPY.versionTooNew.retry, '升级后重试')
})

// ───────────── ② 失败原因分类 ─────────────

test('UX-RESCUE ② BootDatabaseRefusedError 的 code 分类：旧记录无法确认 / 读不出来 → 重试或重新打开；其它 → 通用', () => {
  const table = {
    'legacy-store-capability-blocked': 'legacy-unconfirmed',
    'legacy-store-probe-failed': 'legacy-unconfirmed',
    'legacy-store-unreadable': 'legacy-unreadable',
    'legacy-store-version-unknown': 'legacy-unreadable',
    'legacy-store-some-future-status': 'legacy-unconfirmed',
    'assembly-failed': 'generic',
    'unknown': 'generic',
    '': 'generic',
  }
  for (const [code, kind] of Object.entries(table)) assert.equal(classifyRescueReason(code), kind, code)
  assert.equal(classifyRescueReason(null), 'generic')

  const lines = ['legacy-unconfirmed', 'legacy-unreadable', 'generic'].map(rescueReasonLine)
  assert.equal(new Set(lines).size, 3, '三类各说各的话')
  for (const line of lines.slice(0, 2)) {
    // 救援态数据库没打开，导入写不了库：不许再说「先去导入旧版备份」，只说实际能做的（见 ⑥）。
    assert.match(line, /点「重试」/)
    assert.match(line, /完全关闭应用后重新打开/)
    assert.match(line, /没有新建任何空白记录/)
    assert.doesNotMatch(line, /导入|聊天记录与备份|备份/, '兑现不了的导入引导不得回来')
  }
  assert.equal(
    lines[0],
    '暂时无法确认这台手机上有没有旧版聊天记录，所以应用先不继续启动，也没有新建任何空白记录。请点「重试」；如果仍然不行，请完全关闭应用后重新打开。',
  )
  assert.equal(
    lines[1],
    '旧版聊天记录暂时读不出来，所以应用先不继续启动，也没有新建任何空白记录。请点「重试」；如果仍然不行，请完全关闭应用后重新打开。',
  )
  assert.doesNotMatch(lines[2], /导入旧版备份/, '通用文案不乱引导导入')
  assert.equal(lines[2], '应用启动时遇到了问题，我们没有改动你的任何记录。')
})

test('UX-RESCUE ② 页面真的按 failure.code 取分类（证伪：改成固定通用就翻红）', () => {
  const wired = (src) => /rescueReasonLine\(classifyRescueReason\(result\.failure === null \? null : result\.failure\.code\)\)/.test(src)
  assert.ok(wired(SCREEN), 'RescueScreen 必须用 result.failure.code 分类')
  assert.equal(wired(SCREEN.replace('result.failure.code', "'generic'")), false)
})

// ───────────── ③ 启动恢复提示 ─────────────

test('UX-RESCUE ③ 启动恢复没能执行 / 有记录没恢复：统一说「上次操作没有完全结束…」，原始句只在 detail', async () => {
  const notWired = await runStartupRecovery({ recover: null })
  const failed = await runStartupRecovery({
    recover: async () => {
      throw new Error('disk I/O error')
    },
  })
  const dropped = await runStartupRecovery({ recover: async () => [{ bad: true }] })
  for (const report of [notWired, failed, dropped]) {
    const view = describeRecoveryNotice(report)
    assert.equal(view.text, '上次操作没有完全结束，应用会自动处理，请先不要卸载应用。', report.status)
    assert.equal(view.level, 'warning')
    assert.ok(view.detail.length >= 1)
  }
  assert.ok(describeRecoveryNotice(failed).detail.some((l) => l.includes('disk I/O error')))
  assert.ok(describeRecoveryNotice(notWired).detail.some((l) => l.includes('启动恢复没能执行')), '旧原句留在折叠区')
})

test('UX-RESCUE ③ 恢复成功：只说「已恢复 N 条」，逐条消息 id 进折叠区；没有东西可恢复 → 不出声', async () => {
  const ok = await runStartupRecovery({
    recover: async () => [
      { messageId: 'm-1', sessionId: 's-1', savedChars: 12 },
      { messageId: 'm-2', sessionId: 's-1', savedChars: 5 },
    ],
  })
  const view = describeRecoveryNotice(ok)
  assert.equal(view.text, '已恢复 2 条中断的回复。')
  assert.equal(view.level, 'info')
  assert.ok(!view.text.includes('m-1'))
  assert.ok(view.detail.some((l) => l.includes('m-1') && l.includes('12')))
  const partial = await runStartupRecovery({
    recover: async () => [{ messageId: 'm-1', sessionId: 's-1', savedChars: 1 }, { bad: true }],
  })
  assert.equal(describeRecoveryNotice(partial).text, '已恢复 1 条中断的回复。另有部分内容暂时没能恢复。')
  assert.equal(describeRecoveryNotice(await runStartupRecovery({ recover: async () => [] })), null)
  assert.equal(describeRecoveryNotice(null), null)
})

// ───────────── ④ 折叠区 ─────────────

/** 折叠区默认收起的判据：open 状态初值为 false，且展开内容与复制按钮都在 `{open ? (` 分支里。 */
const foldIsCollapsedByDefault = (src) => {
  if (!/const \[open, setOpen\] = useState\(false\)/.test(src)) return false
  const gate = src.indexOf('{open ? (')
  if (gate < 0) return false
  const copy = src.indexOf('RESCUE_COPY.fold.copy}')
  const lines = src.indexOf('lines.map(')
  return copy > gate && lines > gate
}

test('UX-RESCUE ④ 折叠区默认收起，展开后才渲染原文与「复制诊断信息」（证伪：初值 true / 把内容挪出分支都翻红）', () => {
  assert.ok(foldIsCollapsedByDefault(DIAGNOSTICS))
  assert.equal(foldIsCollapsedByDefault(DIAGNOSTICS.replace('[open, setOpen] = useState(false)', '[open, setOpen] = useState(true)')), false)
  assert.equal(foldIsCollapsedByDefault(DIAGNOSTICS.replace('{open ? (', '{true ? (')), false)
  // 默认可见的只有开关文案
  assert.match(DIAGNOSTICS, /open \? RESCUE_COPY\.fold\.toggleOpen : RESCUE_COPY\.fold\.toggleClosed/)
})

test('UX-RESCUE ④ 「复制诊断信息」走仓库现有剪贴板端口，失败如实提示、不假装已复制', () => {
  assert.match(DIAGNOSTICS, /createProductionClipboardAudioPort\(\)/)
  assert.match(DIAGNOSTICS, /clipboard\.writeText\(lines\.join\('\\n'\)\)/)
  assert.match(DIAGNOSTICS, /\(\) => setCopyState\('copied'\)/)
  assert.match(DIAGNOSTICS, /\(\) => setCopyState\('failed'\)/)
  assert.equal(RESCUE_COPY.fold.copyFailed, '没能复制，请截图发给我们。')
  const portSrc = read('apps/mobile/src/shell/adapters/productionPorts.ts')
  assert.match(portSrc, /export const createProductionClipboardAudioPort/, '复用的端口必须真实存在')
})

test('UX-RESCUE ④ 折叠区保留原文：原因 / 缺口 / 阶段 / 端口清单 / 版本号', () => {
  for (const kept of [
    '`原因：${result.failure.message}（${result.failure.code}）`',
    '`缺口 [${gap.kind}] ${gap.name}：${gap.detail}`',
    "'还没接上的端口（装配契约）'",
    "'已接上的端口（装配契约）'",
    'foundVersion',
    'supportedVersion',
  ]) {
    assert.ok(DIAGNOSTICS.includes(kept), `折叠区应保留「${kept}」`)
  }
})

// ───────────── ⑤ 页面结构 / _layout 接线 ─────────────

test('UX-RESCUE ⑤ 救援页：主按钮「重试」接 onRetry 且附「不会删除」提示；诊断行只经折叠区渲染', () => {
  assert.match(SCREEN, /onPress=\{onRetry\}>\s*<Text style=\{styles\.buttonText\}>\{RESCUE_COPY\.retry\}<\/Text>/)
  assert.match(SCREEN, /\{RESCUE_COPY\.retryHint\}/)
  assert.match(SCREEN, /\{RESCUE_COPY\.keepInstalled\}/)
  assert.match(SCREEN, /<DiagnosticsFold lines=\{diagnosticLines\} \/>/)
  assert.ok(!/diagnosticLines\.map|lines\.map/.test(SCREEN), '诊断行不得绕过折叠区直接渲染')
  assert.match(SCREEN, /onPress=\{onEnterReadOnly\}/, '仍能进只读模式')
  // 证伪：有人把诊断行直接铺在页面上
  assert.ok(/diagnosticLines\.map|lines\.map/.test(SCREEN.replace('<DiagnosticsFold', '{diagnosticLines.map((l) => l)}<DiagnosticsFold')))
})

test('UX-RESCUE ⑤ _layout：用独立的 RescueScreen，端口清单作为 ports 传入折叠区，版本过新页同样走折叠区', () => {
  assert.match(LAYOUT, /import \{ RecoveryNotice, RescueScreen \} from '\.\.\/src\/presentation\/rescue\/RescueScreen\.js'/)
  assert.match(LAYOUT, /ports=\{readPortDiagnostics\(\)\}/)
  assert.ok(!/const RescueScreen = /.test(LAYOUT), '救援页已搬出 _layout')
  assert.match(LAYOUT, /<DiagnosticsFold lines=\{diagnosticLines\} \/>/)
  assert.match(LAYOUT, /buildVersionTooNewLines\(/)
  assert.match(LAYOUT, /\{RESCUE_COPY\.versionTooNew\.title\}/)
  assert.match(LAYOUT, /\{RESCUE_COPY\.versionTooNew\.retry\}/)
  assert.match(LAYOUT, /\{RESCUE_COPY\.readOnly\.banner\}/)
})

// ───────────── ⑥ 救援态「导入」到底兑现不兑现（调查结论的机检） ─────────────
// 结论：不能。BootDatabaseRefusedError 在开库之前就抛 ⇒ 启动序列 blocked，container 与 boot 都是 null：
//   · 「聊天记录与备份」页的导入 / 存储卡片都读 runtime.container；容器为 null ⇒ 导入端口不接线、存储摘要置灰；
//   · RescueScreen 在没有容器时连「仅查看」入口都不给；`<Slot />` 只在只读模式渲染。
// 所以救援页不许承诺「先去导入旧版备份」，也不许做指向 /data-protection 的入口。

const { runStartupSequence } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')

test('UX-RESCUE ⑥ 真跑启动序列：旧库拒绝开库 ⇒ blocked 且没有容器 / 迁移结论（导入无处可写）', async () => {
  for (const code of ['legacy-store-unreadable', 'legacy-store-version-unknown', 'legacy-store-probe-failed']) {
    const refused = Object.assign(new Error('refused before opening the database'), {
      name: 'BootDatabaseRefusedError',
      code,
    })
    const result = await runStartupSequence({
      load: async () => {
        throw refused
      },
    })
    assert.equal(result.state.kind, 'blocked', code)
    assert.equal(result.state.code, code)
    assert.equal(result.container, null, `${code}: 救援态没有容器`)
    assert.equal(result.boot, null, `${code}: 没有迁移结论`)
    assert.deepEqual([...result.steps], ['assemble'], `${code}: 装配之后一步都没走`)
    // 与 RescueScreen 同一条判据：没有 bootstrap、也不是 recovering+容器 ⇒ 连「仅查看」都不开放
    const canViewOnly =
      result.boot !== null || (result.state.kind === 'recovering' && result.container !== null)
    assert.equal(canViewOnly, false, code)
  }
})

test('UX-RESCUE ⑥ 源码钉：导入链路依赖已装配的容器；救援页不做指向 /data-protection 的入口', () => {
  const archive = read('apps/mobile/src/presentation/data-protection/useProtectionArchive.ts')
  assert.match(archive, /const history = asHistory\(runtime\.container\)/, '导入端口取自 runtime.container')
  assert.match(
    archive,
    /if \(history === null \|\| selected\.crypto === null\) \{\s*return \{ wiring, history, value: null/,
    '没有容器 ⇒ 导入不接线',
  )
  const route = read('apps/mobile/app/(screen)/data-protection.tsx')
  assert.match(route, /surface: runtime\.container === null \? null : runtime\.container\.features\.dataProtection/)
  assert.match(
    SCREEN,
    /const canViewOnly =\s*bootstrap !== null \|\| \(bootState !== null && bootState\.kind === 'recovering' && result\.container !== null\)/,
  )
  for (const forbidden of ['data-protection', 'useRouter', 'router.push', '<Link', 'Linking']) {
    assert.ok(!SCREEN.includes(forbidden), `RescueScreen 不得含「${forbidden}」：救援态下导入兑现不了`)
  }
  // 证伪：有人把入口加回救援页，断言必须翻红
  assert.ok(SCREEN.replace('<DiagnosticsFold', '<Link href="/data-protection" /><DiagnosticsFold').includes('data-protection'))
})

test('UX-RESCUE ⑥ 救援态下默认可见的原因句只给「重试 / 重新打开 / 复制诊断信息」，不再承诺导入', () => {
  for (const kind of ['legacy-unconfirmed', 'legacy-unreadable', 'generic']) {
    assert.doesNotMatch(rescueReasonLine(kind), /导入|聊天记录与备份/, kind)
  }
  assert.doesNotMatch(RESCUE_COPY.nextStep, /导入/)
  // 「聊天记录与备份」入口只留在已有容器的只读模式里
  assert.equal(RESCUE_COPY.readOnly.openBackup, '打开「聊天记录与备份」（仅查看）')
  assert.match(LAYOUT, /<Link href="\/data-protection">\{RESCUE_COPY\.readOnly\.openBackup\}<\/Link>/)
})
