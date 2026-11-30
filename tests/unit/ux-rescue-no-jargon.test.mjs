// [layer: unit | 依赖: 无（读源码字面量 + 纯 TS 文案常量，不碰 RN / 网络） | 耗时: <1s]
//
// UX-RESCUE 禁用词机检（规格 docs/product/FILE-STORAGE-UX-SPEC.md §3 §6）：
// 救援页 / 启动失败页**默认可见**的字符串不得出现规格 §6 的禁用词，也不得出现「端口」「装配」「卸载重装」。
// 范围：
//   · `app/_layout.tsx`、`rescue/RescueScreen.tsx` 里的 JSX 文本 / label 类属性 / `{'…'}` 子节点；
//   · 它们渲染的文案常量 `RESCUE_COPY` 全部叶子字符串，以及 `describeRecoveryNotice().text`（不含 `detail`）；
//   · **不扫** `RescueDiagnostics.tsx`：那是「查看技术与诊断信息」折叠区的内部，规格明确允许技术词出现在展开之后。
//     折叠区默认收起这件事由 `ux-rescue-copy.test.mjs` 钉。
//
// 防空转：提取器先证明取得到已知文案；再证明含禁用词的样例、被注入禁用词的真实源码 / 真实常量都会判红。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

const LAYOUT = 'apps/mobile/app/_layout.tsx'
const SCREEN = 'apps/mobile/src/presentation/rescue/RescueScreen.tsx'
const DIAGNOSTICS = 'apps/mobile/src/presentation/rescue/RescueDiagnostics.tsx'

/** 规格 §6 的禁用词（与 ux-entry-no-jargon 同一份清单；那个文件是测试入口，不能 import）。 */
export const BANNED_TERMS = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion',
  'kdfVersion', '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite',
  'CAS', '内容寻址', 'SHA', 'revision', '原子', '写入私有目录', 'Error', 'guard-failed',
  'SnapshotCaptureError', 'BackupCryptoError',
]
/** 本任务追加：救援页的内部词与旧的吓人口径。 */
export const RESCUE_BANNED = ['端口', '装配', '卸载重装', '重装', '装配契约', 'reason', 'failure']

const escapeRe = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const termRe = (term) =>
  /^[\x00-\x7f]+$/.test(term)
    ? new RegExp(`(?<![A-Za-z])${escapeRe(term)}(?![a-z])`, term === term.toLowerCase() ? 'i' : '')
    : new RegExp(escapeRe(term))

export const findBanned = (strings, terms = [...BANNED_TERMS, ...RESCUE_BANNED]) => {
  const hits = []
  for (const text of strings) {
    for (const term of terms) {
      if (termRe(term).test(text)) hits.push({ term, text })
    }
  }
  return hits
}

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')

const ATTRS =
  'label|title|placeholder|accessibilityLabel|accessibilityHint|confirmLabel|cancelLabel|detail|description|message'

/** 取一份 TSX 源码里的用户可见字符串字面量（JSX 文本 + 文案类属性 + `{\'…\'}` 子节点 + Alert 文案）。 */
export const visibleStrings = (rawSrc) => {
  const src = stripComments(rawSrc)
  const out = []
  const attrRe = new RegExp(
    `\\b(?:${ATTRS})=(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:'([^']*)'|"([^"]*)"|\`([^\`]*)\`)\\s*\\})`,
    'g',
  )
  for (const m of src.matchAll(attrRe)) out.push(m.slice(1).find((x) => x !== undefined))
  for (const m of src.matchAll(/(?<=>)([^<>{}]+)(?=<)/g)) {
    const text = m[1].trim()
    if (/[\u4e00-\u9fff]/.test(text) || /[A-Za-z]{2,}/.test(text)) out.push(text)
  }
  for (const m of src.matchAll(/\{\s*'([^'\n]*[\u4e00-\u9fff][^'\n]*)'\s*\}/g)) out.push(m[1])
  for (const m of src.matchAll(/Alert\.alert\(/g)) {
    let depth = 1
    let i = m.index + m[0].length
    const start = i
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth += 1
      else if (src[i] === ')') depth -= 1
      i += 1
    }
    for (const s of src.slice(start, i - 1).matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)) out.push(s[1] ?? s[2])
  }
  return out.filter((x) => typeof x === 'string' && x.length > 0)
}

const leaves = (value, acc = []) => {
  if (typeof value === 'string') acc.push(value)
  else if (Array.isArray(value)) value.forEach((v) => leaves(v, acc))
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((v) => leaves(v, acc))
  return acc
}

const copyModule = await loadTsModule('apps/mobile/src/presentation/rescue/rescueCopy.ts')
const recoveryModule = await loadTsModule('apps/mobile/src/shell/startupRecovery.ts')
const { RESCUE_COPY, describeRecoveryNotice, rescueReasonLine } = copyModule

/** 真实走一遍启动恢复，拿到各状态的报告（含原始英文错误），再看默认可见那句。 */
const realReports = async () => {
  const failing = Object.assign(new Error('SqliteError: disk I/O error'), { code: 'SQLITE_IOERR' })
  return [
    await recoveryModule.runStartupRecovery({ recover: null }),
    await recoveryModule.runStartupRecovery({
      recover: async () => {
        throw failing
      },
    }),
    await recoveryModule.runStartupRecovery({
      recover: async () => [{ messageId: 'm-1', sessionId: 's-1', savedChars: 12 }, { bad: true }],
    }),
    await recoveryModule.runStartupRecovery({ recover: async () => [{ bad: true }] }),
  ]
}

// ───────────── 提取器本身要有效（防空转） ─────────────

test('UX-RESCUE-JARGON 提取器：_layout 里能取到已知可见文案；RescueScreen 的可见文本全部来自常量', () => {
  const layout = visibleStrings(read(LAYOUT))
  assert.ok(layout.includes('重新登录'), '_layout 的登录过期横幅文案必须被提取到')
  assert.ok(layout.includes('知道了'))
  const screenSrc = read(SCREEN)
  assert.deepEqual(visibleStrings(screenSrc), [], 'RescueScreen.tsx 不许手写中文可见文本：一律走 RESCUE_COPY')
  const uses = screenSrc.match(/\{RESCUE_COPY\./g) ?? []
  assert.ok(uses.length >= 7, `RescueScreen 应从 RESCUE_COPY 取文案，实际引用 ${uses.length} 处`)
  assert.ok(leaves(RESCUE_COPY).length >= 20, '常量必须真的被取到')
})

// ───────────── 证伪 ─────────────

test('UX-RESCUE-JARGON 证伪：旧版救援页的真实文案样例必须被检出', () => {
  const bad = `
    <Text>本机装配失败，无法进入应用</Text>
    <Text>这台机器缺少运行所需的端口，应用不会以「看起来正常」的状态启动。</Text>
    <Text style={styles.subtitle}>还没接上的端口（装配契约）</Text>
    <Text>2. 请勿卸载重装：卸载会一并清掉旧库，之后再也读不回来。</Text>
    <Text>BackupCryptoError: guard-failed</Text>
  `
  const terms = new Set(findBanned(visibleStrings(bad)).map((h) => h.term))
  for (const must of ['装配', '端口', '卸载重装', '重装', '装配契约', 'BackupCryptoError', 'guard-failed']) {
    assert.ok(terms.has(must), `样例里的「${must}」必须被检出，实际命中 ${[...terms].join(',')}`)
  }
  assert.deepEqual(findBanned(visibleStrings('<Text>Casework Shape 应用暂时无法启动</Text>')), [])
})

test('UX-RESCUE-JARGON 证伪：往真实 RescueScreen / _layout 源码注入一句旧文案，机检必须变红', () => {
  for (const rel of [SCREEN, LAYOUT]) {
    const clean = read(rel)
    assert.deepEqual(findBanned(visibleStrings(clean)), [], `${rel} 当前应是干净的`)
    const polluted = clean.replace(/<\/(ScrollView|View)>/, '<Text>本机装配失败，无法进入应用</Text></$1>')
    assert.notEqual(polluted, clean, '注入必须真的发生')
    const terms = new Set(findBanned(visibleStrings(polluted)).map((h) => h.term))
    assert.ok(terms.has('装配'), `${rel}：注入「装配」后必须被检出`)
  }
})

test('UX-RESCUE-JARGON 证伪：往真实 RESCUE_COPY 注入禁用词，常量扫描必须变红', () => {
  assert.deepEqual(findBanned(leaves(RESCUE_COPY)), [], 'RESCUE_COPY 当前应是干净的')
  const polluted = { ...RESCUE_COPY, retry: '重试启动（不会重跑已完成的迁移，端口 SQLite）' }
  const terms = new Set(findBanned(leaves(polluted)).map((h) => h.term))
  assert.ok(terms.has('端口') && terms.has('SQLite'))
})

// ───────────── 正向：默认可见 ─────────────

test('UX-RESCUE-JARGON _layout.tsx 与 RescueScreen.tsx：默认可见字符串不含禁用词 / 端口 / 装配 / 卸载重装', () => {
  assert.deepEqual(findBanned(visibleStrings(read(LAYOUT))), [])
  assert.deepEqual(findBanned(visibleStrings(read(SCREEN))), [])
})

test('UX-RESCUE-JARGON 两个文件整份源码（含注释）不含旧的吓人文案与「卸载重装」', () => {
  for (const rel of [LAYOUT, SCREEN]) {
    const src = read(rel)
    for (const old of [
      '本机装配失败', '重试启动', '数据恢复入口', '还没接上的端口', '已接上的端口', '卸载重装', '重装',
      '启动恢复没能执行', '只读安全模式（禁止写入', '可以这样处理',
    ]) {
      assert.ok(!src.includes(old), `${rel} 不得再含「${old}」`)
    }
  }
})

test('UX-RESCUE-JARGON RESCUE_COPY 全部叶子文案不含禁用词，也不含「卸载重装」，且给出正向提示', () => {
  assert.deepEqual(findBanned(leaves(RESCUE_COPY)), [])
  assert.equal(RESCUE_COPY.keepInstalled, '请先不要卸载应用，卸载会清除本机聊天记录。')
})

test('UX-RESCUE-JARGON 每一类失败原因的一句话、各状态的恢复提示：默认可见部分不含禁用词，原始错误不外泄', async () => {
  for (const kind of ['legacy-unconfirmed', 'legacy-unreadable', 'generic']) {
    assert.deepEqual(findBanned([rescueReasonLine(kind)]), [], kind)
  }
  const reports = await realReports()
  assert.deepEqual(reports.map((r) => r.status), ['not-wired', 'failed', 'recovered', 'clear'])
  for (const report of reports) {
    const notice = describeRecoveryNotice(report)
    assert.notEqual(notice, null, report.status)
    assert.deepEqual(findBanned([notice.text]), [], `${report.status}: ${notice.text}`)
    assert.ok(!/SqliteError|SQLITE_IOERR|recovery-not-wired|未保存内容可能丢失|形状不认识/.test(notice.text), notice.text)
    // 原文没有丢：只是挪进了折叠区
    assert.ok(notice.detail.length >= 1)
  }
  const failed = describeRecoveryNotice(reports[1])
  assert.ok(failed.detail.some((line) => line.includes('SqliteError')), '原始错误必须留在 detail（折叠区）')
})

test('UX-RESCUE-JARGON 折叠区文件不在扫描范围，但旧文案没被删掉，而是挪进了折叠区', () => {
  const inside = read(DIAGNOSTICS)
  for (const kept of ['原因：', '还没接上的端口（装配契约）', '已接上的端口（装配契约）', '缺口 [', '已走流程：']) {
    assert.ok(inside.includes(kept), `折叠区应保留原文「${kept}」`)
  }
})
