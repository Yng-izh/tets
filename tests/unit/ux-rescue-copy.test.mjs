// [layer: unit | 依赖: 无（读源码 + 纯 TS 文案常量 + 真实跑 runStartupRecovery） | 耗时: <1s]
//
// UX-RESCUE 文案与结构钉子（规格 docs/product/FILE-STORAGE-UX-SPEC.md §3 §6）：
//   1. 救援页 / 版本过新页的新文案逐字钉住（标题、「聊天记录没有被删除」、下一步、不要卸载、重试 + 不会删记录）；
//   2. 失败原因分类：`legacy-store-*`（旧记录无法确认 / 读不出来）→ 引导先导入旧版备份；其它 → 通用一句；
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

test('UX-RESCUE ② BootDatabaseRefusedError 的 code 分类：旧记录无法确认 → 导入旧版备份；其它 → 通用', () => {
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
    assert.match(line, /请先在「聊天记录与备份」页导入旧版备份/)
    assert.match(line, /点「重试」/)
  }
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
