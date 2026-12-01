// [layer: unit | 依赖: 无（纯 Node，静态读源码） | 耗时: <1s]
//
// 「聊天记录与备份」页：默认可见的字符串字面量不得含规格 §6 禁用词。
//
// 扫描对象 = 页面里**默认可见**的源码（屏幕组件、文案表、存储卡片视图、路由）：
//   · 提取字符串字面量（'..' ".." `..`）与 JSX 文本节点；注释不算；`console.*(...)` 调用整体剔除（日志不是界面）；
//   · **排除折叠区内部**：`DiagnosticsPanel.tsx` / `diagnosticsReport.ts` / `backupCopy.ts`（自动备份文案）只在用户展开折叠区后才出现，允许工程词；
//     但折叠区必须真的默认收起 —— 本文件同时钉住「屏幕只在 diagnosticsOpen 为真时才渲染 DiagnosticsPanel」。
//   · 能证伪：喂含禁用词的样例（以及把禁用词注入真实屏幕源码的副本）必须红。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-no-jargon.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT } from '../helpers/dom-env.mjs'

const DP = 'apps/mobile/src/presentation/data-protection'
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8')

/** 规格 §6 禁用词（与 docs/product/FILE-STORAGE-UX-SPEC.md 逐字一致）。 */
const BANNED = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion', 'kdfVersion',
  '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite', 'CAS', '内容寻址', 'SHA',
  'revision', '原子', '写入私有目录', 'Error', 'guard-failed', 'SnapshotCaptureError', 'BackupCryptoError',
]

/** 去注释（字符串感知）：返回只剩代码与字符串的源码。 */
const stripComments = (source) => {
  let out = ''
  let index = 0
  let quote = null
  while (index < source.length) {
    const ch = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += ch
      if (ch === '\\') {
        out += next ?? ''
        index += 2
        continue
      }
      if (ch === quote) quote = null
      index += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    out += ch
    index += 1
  }
  return out
}

/** 剔除 `console.xxx( ... )` 整个调用（字符串感知的括号配对）。 */
const stripConsoleCalls = (source) => {
  let out = ''
  let index = 0
  while (index < source.length) {
    const rest = source.slice(index)
    const hit = /^console\.(warn|log|error|info|debug)\s*\(/.exec(rest)
    if (hit === null) {
      out += source[index]
      index += 1
      continue
    }
    index += hit[0].length
    let depth = 1
    let quote = null
    while (index < source.length && depth > 0) {
      const ch = source[index]
      if (quote !== null) {
        if (ch === '\\') index += 1
        else if (ch === quote) quote = null
      } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      index += 1
    }
  }
  return out
}

/** 取出默认可见的文本：字符串字面量内容 + JSX 文本节点。import / export-from 行不算。 */
const visibleTexts = (source, { jsx = true } = {}) => {
  const code = stripConsoleCalls(stripComments(source))
    .split('\n')
    .filter((line) => !/^\s*(import\b|export\s+(type\s+)?\{[^}]*\}\s+from\b|\}\s+from\b)/.test(line))
    .join('\n')
  const texts = []
  const literal = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g
  for (let match = literal.exec(code); match !== null; match = literal.exec(code)) {
    // 模板字面量里的 ${表达式} 是代码标识符，不是界面文字：去掉再比对
    texts.push((match[1] ?? match[2] ?? match[3] ?? '').replace(/\$\{[^}]*\}/g, ''))
  }
  if (jsx) {
    const jsxText = /[>}]([^<>{}=;\n][^<>{}]*)</g
    for (let match = jsxText.exec(code); match !== null; match = jsxText.exec(code)) {
      texts.push(match[1] ?? '')
    }
  }
  return texts
}

const scan = (source, options) => {
  const hits = []
  for (const text of visibleTexts(source, options)) {
    for (const word of BANNED) {
      if (text.includes(word)) hits.push({ word, text })
    }
  }
  return hits
}

/** 默认可见的源码（折叠区内部 `DiagnosticsPanel.tsx` / `diagnosticsReport.ts` 不在其中）。 */
const VISIBLE_FILES = [
  `${DP}/ProtectionScreen.tsx`,
  `${DP}/userMessages.ts`,
  `${DP}/storageCardView.ts`,
  `${DP}/importDetect.ts`,
  `${DP}/linkImport.ts`,
  `${DP}/plainExport.ts`,
  'apps/mobile/app/(screen)/data-protection.tsx',
]
const FOLDED_FILES = [`${DP}/DiagnosticsPanel.tsx`, `${DP}/diagnosticsReport.ts`, `${DP}/backupCopy.ts`]

test('默认可见的字符串字面量不含规格 §6 禁用词', () => {
  for (const file of VISIBLE_FILES) {
    const source = read(file)
    const jsx = file.endsWith('.tsx')
    const texts = visibleTexts(source, { jsx })
    assert.ok(texts.length > 0 || file.endsWith('importDetect.ts'), `${file} 应当提取到字面量（扫描器不能是空转）`)
    assert.deepEqual(scan(source, { jsx }), [], `${file} 默认可见文案里有禁用词`)
  }
  // 屏幕与文案表必须真的扫到了大量中文文案（防止正则退化成什么也没扫）
  const screenTexts = visibleTexts(read(`${DP}/ProtectionScreen.tsx`)).length
  const copyTexts = visibleTexts(read(`${DP}/userMessages.ts`), { jsx: false }).length
  assert.ok(screenTexts >= 3, `屏幕字面量太少（${screenTexts}）`)
  assert.ok(copyTexts >= 60, `文案表字面量太少（${copyTexts}）`)
})

test('折叠区默认收起：屏幕只在 diagnosticsOpen 为真时才渲染 DiagnosticsPanel，且初值为 false', () => {
  const screen = stripComments(read(`${DP}/ProtectionScreen.tsx`))
  assert.match(screen, /const \[diagnosticsOpen, setDiagnosticsOpen\] = useState\(false\)/)
  assert.match(screen, /diagnosticsOpen \? <DiagnosticsPanel \{\.\.\.props\.diagnostics\} \/> : null/)
  assert.equal((screen.match(/<DiagnosticsPanel/g) ?? []).length, 1, 'DiagnosticsPanel 只能在这一处、且在条件分支里渲染')
  // 折叠区内部确实放了工程信息（证明「排除」排除的是真东西，而不是一个空壳）
  const folded = FOLDED_FILES.map(read).join('\n')
  for (const word of ['PBKDF2', '密钥槽', '快照代数']) {
    assert.ok(read(`${DP}/DiagnosticsPanel.tsx`).includes(word) || folded.includes(word), `折叠区应含 ${word}`)
  }
  // 默认可见页面里「展开」「复制诊断信息」入口都有（入口是页面最底部一行小灰字）
  const copy = read(`${DP}/userMessages.ts`)
  assert.match(copy, /遇到问题？查看诊断信息/)
  assert.match(copy, /复制诊断信息/)
})

test('屏幕默认可见的入口文案齐全：标题 / 导出 / 导入 / 链接 / 清理缓存；「立即备份」只在折叠区文案里', () => {
  const copy = read(`${DP}/userMessages.ts`)
  for (const text of ['聊天记录与备份', '导出所有聊天记录', '导入聊天记录', '从链接导入', '清理缓存']) {
    assert.ok(copy.includes(text), `文案表缺「${text}」`)
  }
  // 旧版默认可见的卡片标题 / 大按钮不得回来：「立即备份」搬进折叠区专用文案文件
  for (const text of ['立即备份', '换机与导入导出', '导出备份文件', '存储空间', '清理临时缓存']) {
    assert.equal(copy.includes(text), false, `默认可见文案表里不得再有「${text}」`)
  }
  assert.ok(read(`${DP}/backupCopy.ts`).includes('立即备份'), '「立即备份」在折叠区专用文案里')
  assert.equal(copy.includes('数据保护'), false, '旧标题「数据保护」不得再出现在默认文案里')
})

test('证伪：含禁用词的样例必须被扫出来', () => {
  // 字符串字面量（三种引号）
  assert.deepEqual(scan(`const a = '密钥槽状态'`).map((hit) => hit.word), ['密钥槽'])
  assert.deepEqual(scan(`const a = "PBKDF2 600k"`).map((hit) => hit.word), ['PBKDF2'])
  assert.deepEqual(scan('const a = `快照代数 ${n}`').map((hit) => hit.word), ['快照代数'])
  assert.deepEqual(scan('const a = `正常 ${rawError}`'), [], '模板里的表达式标识符不算界面文字')
  // JSX 文本节点
  assert.deepEqual(scan('<Text>写入私有目录</Text>').map((hit) => hit.word), ['写入私有目录'])
  // 每个禁用词都能被抓到（逐词证伪，防止名单里有词被漏扫）
  for (const word of BANNED) {
    assert.ok(scan(`const t = 'x ${word} y'`).some((hit) => hit.word === word), `没扫出禁用词「${word}」`)
  }
  // 把禁用词注入真实屏幕源码的副本：必须红
  const real = read(`${DP}/ProtectionScreen.tsx`)
  const injected = real.replace("label={COPY.exportButton}", "label={'导出所有聊天记录（SQLite 原子写入）'}")
  assert.notEqual(injected, real, '注入点必须存在')
  const hits = scan(injected).map((hit) => hit.word)
  assert.ok(hits.includes('SQLite') && hits.includes('原子'), `注入后应被扫出：${JSON.stringify(hits)}`)
  // 把禁用词注入文案表的副本：必须红
  const copyInjected = read(`${DP}/userMessages.ts`).replace("exportDone: '聊天记录文件已生成'", "exportDone: '聊天记录文件已生成（COMMITTED）'")
  assert.ok(scan(copyInjected, { jsx: false }).some((hit) => hit.word === 'COMMITTED'))
})

test('扫描器自身的误报边界：注释与 console 日志不算界面', () => {
  assert.deepEqual(scan(`// 这里提到 PBKDF2 与 密钥槽\nconst a = '正常文案'`), [])
  assert.deepEqual(scan(`/* AES-GCM */ const a = '正常文案'`), [])
  assert.deepEqual(scan(`console.warn('[protection] 密钥槽读不出来：' + detail)\nconst a = '正常文案'`), [])
  assert.deepEqual(scan(`import { x } from './quickCryptoNative.js'\nconst a = 'ok'`), [])
  // 但 console 之外的同一句话仍然被抓
  assert.equal(scan(`console.warn('x')\nconst a = '密钥槽读不出来'`).length, 1)
})
