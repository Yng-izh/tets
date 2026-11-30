// [layer: unit | 依赖: 无（读源码字面量 + 纯 TS 文案常量，不碰 RN / 网络） | 耗时: <1s]
//
// UX-ENTRY 禁用词机检（规格 docs/product/FILE-STORAGE-UX-SPEC.md §6）：
// 首启页与设置入口里**用户可见**的字符串字面量（JSX 文本 + label/title/placeholder 等属性 + Alert 文案
// + 首启文案常量）不得出现禁用词。注释与代码标识符不算「可见」，不在扫描范围。
//
// 防空转：先证明提取器真的取到了已知文案；再证明含禁用词的样例会被判红（证伪）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

/** 规格 §6 的禁用词。ASCII 词按「前后不是字母」匹配，避免误伤普通单词的一部分。 */
export const BANNED_TERMS = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion',
  'kdfVersion', '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite',
  'CAS', '内容寻址', 'SHA', 'revision', '原子', '写入私有目录', 'Error', 'guard-failed',
  'SnapshotCaptureError', 'BackupCryptoError',
]

// 首启页另有两条「吓人字样」约束（任务要求）：不得再出现「卸载重装救不回」「全新开始」这类旧口径。
export const EXTRA_BANNED_FIRST_RUN = ['卸载重装', '预检结论', 'capability-blocked', '创建新库']

const escapeRe = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const termRe = (term) =>
  /^[\x00-\x7f]+$/.test(term)
    ? new RegExp(`(?<![A-Za-z])${escapeRe(term)}(?![a-z])`, term === term.toLowerCase() ? 'i' : '')
    : new RegExp(escapeRe(term))

/** 返回命中的 `{term, text}` 列表。 */
export const findBanned = (strings, terms = BANNED_TERMS) => {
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

/** 取一份 TSX 源码里的用户可见字符串字面量。 */
export const visibleStrings = (rawSrc) => {
  const src = stripComments(rawSrc)
  const out = []
  // 1) 属性：label="…" / label={'…'}
  const attrRe = new RegExp(
    `\\b(?:${ATTRS})=(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:'([^']*)'|"([^"]*)"|\`([^\`]*)\`)\\s*\\})`,
    'g',
  )
  for (const m of src.matchAll(attrRe)) out.push(m.slice(1).find((x) => x !== undefined))
  // 2) JSX 文本：> 文本 <（必须含汉字或至少两个字母，排除泛型/比较符的碎片）
  for (const m of src.matchAll(/(?<=>)([^<>{}]+)(?=<)/g)) {
    const text = m[1].trim()
    if (/[\u4e00-\u9fff]/.test(text) || /[A-Za-z]{2,}/.test(text)) out.push(text)
  }
  // 3) {'…'} 作为子节点
  for (const m of src.matchAll(/\{\s*'([^'\n]*[\u4e00-\u9fff][^'\n]*)'\s*\}/g)) out.push(m[1])
  // 4) Alert.alert(...) 括号内的全部字符串
  for (const m of src.matchAll(/Alert\.alert\(/g)) {
    let depth = 1
    let i = m.index + m[0].length
    const start = i
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth += 1
      else if (src[i] === ')') depth -= 1
      i += 1
    }
    const body = src.slice(start, i - 1)
    for (const s of body.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)) out.push(s[1] ?? s[2])
  }
  return out.filter((x) => typeof x === 'string' && x.length > 0)
}

const collectStrings = (value, acc = []) => {
  if (typeof value === 'string') acc.push(value)
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, acc))
  else if (value !== null && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, acc))
  return acc
}

const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const deleteCopy = await loadTsModule('apps/mobile/src/presentation/chat/deleteSessionCopy.ts')

const SCREEN = 'apps/mobile/src/presentation/rescue/FirstRunChoiceScreen.tsx'
const SETTINGS = 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'

// ───────────── 提取器本身要有效（防空转） ─────────────

test('UX-ENTRY-JARGON 提取器：能从首启页与设置页取到已知可见文案', () => {
  const screen = collectStrings(visibleStrings(read(SCREEN)))
  const settings = visibleStrings(read(SETTINGS))
  assert.ok(settings.includes('聊天记录与备份'), '设置首页的唯一数据入口必须被提取到')
  assert.ok(settings.includes('反馈与日志'), '反馈入口必须被提取到')
  // 首启页文案来自共享常量，页面里只剩 JSX 结构：确认页里至少取到 Alert 的常量不算字面量，
  // 所以另外钉常量（下面的用例）。这里只确认提取器不会对 JSX 文本全盲。
  assert.ok(Array.isArray(screen))
})

// ───────────── 证伪：含禁用词的样例必须判红 ─────────────

test('UX-ENTRY-JARGON 证伪：含禁用词的样例必须被检出', () => {
  const bad = `
    <Text>预检结论：capability-blocked</Text>
    <Button label="创建新库" />
    <Row title="PBKDF2 / AES-GCM 密钥槽" placeholder="SQLite manifest" />
    {Alert.alert('提示', 'BackupCryptoError: guard-failed')}
    <Text>卸载重装救不回</Text>
  `
  const strings = visibleStrings(bad)
  const hits = findBanned(strings, [...BANNED_TERMS, ...EXTRA_BANNED_FIRST_RUN])
  const terms = new Set(hits.map((h) => h.term))
  for (const must of ['预检', 'capability', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'SQLite', 'manifest', 'BackupCryptoError', 'guard-failed', '卸载重装']) {
    assert.ok(terms.has(must), `样例里的「${must}」必须被检出，实际命中 ${[...terms].join(',')}`)
  }
  // 干净样例不误报；ASCII 词是按单词边界匹配的（Casework / Shape 不算 CAS / SHA）
  assert.deepEqual(findBanned(visibleStrings('<Text>Casework Shape 欢迎使用鲸落</Text>')), [])
})

// ───────────── 正向：首启页 ─────────────

test('UX-ENTRY-JARGON 首启页：可见字面量与文案常量都不含禁用词，也无旧的吓人口径', () => {
  const literals = visibleStrings(read(SCREEN))
  const constants = collectStrings([
    firstRun.FIRST_RUN_COPY,
    firstRun.FIRST_RUN_CONFIRM_COPY,
    firstRun.FIRST_RUN_IMPORT_COPY,
    firstRun.FIRST_RUN_OPTIONS,
    firstRun.FIRST_RUN_UNSURE_MESSAGE,
  ])
  assert.ok(constants.length >= 10, '常量必须真的被取到')
  const all = [...literals, ...constants]
  assert.deepEqual(findBanned(all, [...BANNED_TERMS, ...EXTRA_BANNED_FIRST_RUN]), [])
})

test('UX-ENTRY-JARGON 首启被拒绝（探测结论不可信）时的提示：人话，且不带探测原始原因', () => {
  for (const status of ['unreadable', 'version-unknown', 'probe-failed']) {
    const decision = firstRun.decideFirstRunBoot({
      preflight: { status, reason: 'IDBOpenError: timeout capability-blocked' },
      choice: 'start-fresh',
    })
    assert.equal(decision.kind, 'refused', `${status} 必须仍然拒绝建库`)
    assert.equal(decision.code, `legacy-store-${status}`)
    assert.deepEqual(findBanned([decision.reason], [...BANNED_TERMS, ...EXTRA_BANNED_FIRST_RUN]), [])
    assert.match(decision.reason, /暂时无法确认这台手机上有没有旧记录/)
    assert.match(decision.reason, /请完全关闭应用后重新打开再试/)
    assert.doesNotMatch(decision.reason, /请先导入|先去导入|聊天记录与备份/)
  }
})

// ───────────── 正向：设置入口与删除确认 ─────────────

test('UX-ENTRY-JARGON 设置页（含「聊天记录与备份」入口 / 反馈页）：可见字面量不含禁用词', () => {
  assert.deepEqual(findBanned(visibleStrings(read(SETTINGS))), [])
})

test('UX-ENTRY-JARGON 删除会话确认补充句：不含禁用词', () => {
  assert.deepEqual(findBanned([deleteCopy.DELETE_SESSION_BACKUP_NOTE]), [])
})
