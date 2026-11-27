// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-6：src/services/chat/pure/ 下的文件必须是「零平台依赖」的纯逻辑。
//
//   node tests/unit/p2-chat-pure-no-platform.test.mjs
//
// 静态扫描（不执行被测代码），分两层：
//   [1] 直接依赖：pure/ 下每个文件不得 import react / idb / @capacitor / store / i18n / polyfills，
//       也不得出现 window. / document. / localStorage / sessionStorage / indexedDB / navigator. / Capacitor
//   [2] 传递依赖：沿相对 import 走完整条闭包，闭包里的每个文件同样不得命中上面的规则
//   [3] 负向自证：对内置的违规样本，扫描器必须逐条报出；对干净样本必须零命中（否则守卫是空转的）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const pureDir = path.join(root, 'src/services/chat/pure')

/**
 * 去掉块注释与行注释：注释里提到 window / i18n 不算依赖。
 * 逐字符扫描并识别 ' " ` 字符串：字符串里的 `/*`、`//` 不是注释起点（旧版正则会被
 * `const s = '/*'` 吞掉后面的代码，造成漏检）。字符串内容原样保留（import 说明符要用）。
 * 已知局限：正则字面量里的引号、模板字符串 `${}` 里嵌套的引号按普通字符处理。
 */
const stripComments = (source) => {
  let out = ''
  let i = 0
  let quote = ''
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < source.length) {
        out += next
        i += 2
        continue
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = ''
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, '')
      i = stop
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * P2-8 的唯一豁免：语句级 `import type ... from '<…/i18n…>'`。
 * TypeScript 编译时整句擦除（tsconfig isolatedModules），不产生运行时依赖边；
 * 守卫要拦的是运行时平台依赖。豁免只针对 i18n 的类型导入：
 *   - `import { translate } from '…/i18n/…'`（值导入）仍然违规；
 *   - `import type … from 'react' / 'idb' / '@capacitor/*' / store / polyfills` 仍然违规；
 *   - 行内 `import { type X }` 不在豁免内（保守处理）。
 * 豁免语句在扫描与闭包遍历之前整句剔除，所以闭包也不会顺着它走进 i18n 的传递依赖图。
 */
const I18N_TYPE_IMPORT = /\bimport\s+type\s*\{[^{}'"`;]*\}\s*from\s*['"](?:[^'"]*\/)?i18n(?:\/[^'"]*)?['"]/g
const stripI18nTypeImports = (code) => code.replace(I18N_TYPE_IMPORT, '')

/** 抽出所有 import / export-from / 动态 import 的模块说明符 */
const specifiersOf = (code) => {
  const found = []
  const patterns = [
    /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      found.push(match[1])
    }
  }
  return found
}

const FORBIDDEN_SPECIFIER = [
  { name: 'react', test: (s) => s === 'react' || s.startsWith('react/') || s.startsWith('react-') },
  { name: 'idb', test: (s) => s === 'idb' || s.startsWith('idb/') },
  { name: '@capacitor', test: (s) => s.startsWith('@capacitor/') },
  { name: 'store', test: (s) => /(^|\/)store(\.js|\.ts)?$/.test(s) },
  { name: 'i18n', test: (s) => /(^|\/)i18n(\/|$)/.test(s) },
  { name: 'polyfills', test: (s) => /(^|\/)polyfills(\/|$)/.test(s) },
]

const FORBIDDEN_GLOBAL = [
  { name: 'window.', re: /\bwindow\./ },
  { name: 'document.', re: /\bdocument\./ },
  { name: 'localStorage', re: /\blocalStorage\b/ },
  { name: 'sessionStorage', re: /\bsessionStorage\b/ },
  { name: 'indexedDB', re: /\bindexedDB\b/ },
  { name: 'navigator.', re: /\bnavigator\./ },
  { name: 'Capacitor', re: /\bCapacitor[A-Za-z]*\b/ },
  // 经全局对象绕过 window. / document. 的写法
  { name: 'globalThis', re: /\bglobalThis\b/ },
  { name: 'self.', re: /\bself\s*(?:\.|\[)/ },
  // 说明符不是纯字面量的动态加载：静态扫描取不到说明符，一律禁止（import('@cap' + '/core') 之类）
  { name: 'dynamic-import:non-literal', re: /\bimport\s*\(\s*(?!['"][^'"]*['"]\s*\))/ },
  { name: 'require:non-literal', re: /\brequire\s*\(\s*(?!['"][^'"]*['"]\s*\))/ },
]

/** 扫一段源码，返回命中的违规名（去重） */
export const scanSource = (source) => {
  const code = stripI18nTypeImports(stripComments(source))
  const hits = new Set()
  for (const specifier of specifiersOf(code)) {
    for (const rule of FORBIDDEN_SPECIFIER) {
      if (rule.test(specifier)) {
        hits.add(`import:${rule.name}`)
      }
    }
  }
  for (const rule of FORBIDDEN_GLOBAL) {
    if (rule.re.test(code)) {
      hits.add(`global:${rule.name}`)
    }
  }
  return [...hits].sort()
}

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
  })

const resolveRelative = (from, specifier) => {
  const base = path.resolve(path.dirname(from), specifier)
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    base,
    `${base}.ts`,
    path.join(base, 'index.ts'),
  ]
  return candidates.find((file) => fs.existsSync(file) && fs.statSync(file).isFile())
}

/** 从一组入口出发，沿相对 import 求闭包 */
const closureOf = (entries) => {
  const seen = new Map()
  const unresolved = []
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file)) continue
    const source = fs.readFileSync(file, 'utf8')
    seen.set(file, source)
    for (const specifier of specifiersOf(stripI18nTypeImports(stripComments(source)))) {
      if (!specifier.startsWith('.')) continue
      if (/\.(css|svg|json)$/.test(specifier)) continue
      const target = resolveRelative(file, specifier)
      if (target) {
        queue.push(target)
      } else {
        unresolved.push(`${path.relative(root, file)} -> ${specifier}`)
      }
    }
  }
  return { files: seen, unresolved }
}

const rel = (file) => path.relative(root, file).split(path.sep).join('/')

// pureMessages.ts 不在 pure/ 下（P2-4 切片），单列并入扫描，作为 p2-messages-pure 之外的第二道守卫
const extraPureFiles = [path.join(root, 'src/services/chat/pureMessages.ts')]
const pureFiles = [
  ...(fs.existsSync(pureDir) ? walk(pureDir).filter((file) => /\.(ts|tsx|js|mjs)$/.test(file)) : []),
  ...extraPureFiles.filter((file) => fs.existsSync(file)),
]

test('[0] pure/ 目录存在且非空（防止守卫扫空目录后空转通过）', () => {
  assert.ok(
    pureFiles.length >= 4,
    `pure/ 下文件数 ${pureFiles.length}，应至少包含 requestBody / contextBudget / streamNotice / waitStage`
  )
})

test('[1] 直接依赖：pure/ 下每个文件零平台依赖', () => {
  const violations = []
  for (const file of pureFiles) {
    const hits = scanSource(fs.readFileSync(file, 'utf8'))
    if (hits.length > 0) {
      violations.push(`${rel(file)}: ${hits.join(', ')}`)
    }
  }
  assert.deepEqual(violations, [])
})

test('[2] 传递依赖：pure/ 的相对 import 闭包同样零平台依赖，且全部可解析', () => {
  const { files, unresolved } = closureOf(pureFiles)
  assert.deepEqual(unresolved, [], '闭包里有解析不到的相对 import，守卫会漏扫')
  const violations = []
  for (const [file, source] of files) {
    const hits = scanSource(source)
    if (hits.length > 0) {
      violations.push(`${rel(file)}: ${hits.join(', ')}`)
    }
  }
  assert.deepEqual(violations, [])
  assert.ok(files.size > pureFiles.length, '闭包应包含 pure/ 之外的依赖（如 limits.ts / providers.ts），否则传递扫描没生效')
})

test('[3] 负向自证：违规样本逐条被扫出，干净样本零命中', () => {
  const dirty = [
    ["import React from 'react'", 'import:react'],
    ["import { openDB } from 'idb'", 'import:idb'],
    ["import { Capacitor } from '@capacitor/core'", 'import:@capacitor'],
    ["import { useChatStore } from './store.js'", 'import:store'],
    // i18n 的值导入仍然违规；只有语句级 `import type` 从 i18n 取类型被豁免（见 I18N_TYPE_IMPORT）
    ["import { translate } from '../../i18n/index.js'", 'import:i18n'],
    ["import { type TranslationKey, translate } from '../../i18n/index.js'", 'import:i18n'],
    ["import type { Locale } from 'react'", 'import:react'],
    // 评审 review-p2-8 的绕过样本：`type` 在这里是默认导入的绑定名，是运行时值导入，必须仍被抓
    ["import type, { translate } from '../../../i18n/index.js'", 'import:i18n'],
    ["import type from '../../../i18n/index.js'", 'import:i18n'],
    ["import type\n, * as ns from '../../../i18n/index.js'", 'import:i18n'],
    ["import type { X } from '@capacitor/core'", 'import:@capacitor'],
    ["export * from '../../polyfills/legacy.js'", 'import:polyfills'],
    ["const m = await import('@capacitor/browser')", 'import:@capacitor'],
    ['const w = window.innerWidth', 'global:window.'],
    ["const el = document.createElement('canvas')", 'global:document.'],
    ["localStorage.getItem('k')", 'global:localStorage'],
    ["sessionStorage.setItem('k', 'v')", 'global:sessionStorage'],
    ["indexedDB.open('x')", 'global:indexedDB'],
    ['const online = navigator.onLine', 'global:navigator.'],
    ['const ok = Capacitor.isNativePlatform()', 'global:Capacitor'],
    // 评审指出的 3 个漏检写法
    ["const s = '/*'\nconst w = window.innerWidth\nconst e = '*/'", 'global:window.'],
    ["const s = '//'\nconst d = document.title", 'global:document.'],
    ['const w = globalThis.window', 'global:globalThis'],
    ['const d = self.document', 'global:self.'],
    ["const m = await import('@capacitor' + '/core')", 'global:dynamic-import:non-literal'],
    ['const m = await import(name)', 'global:dynamic-import:non-literal'],
    ["const r = require('@cap' + 'acitor/core')", 'global:require:non-literal'],
  ]
  for (const [source, expected] of dirty) {
    assert.ok(scanSource(source).includes(expected), `扫描器没报出 ${expected}：${source}`)
  }

  const clean = [
    "import { LIMITS } from '../../limits.js'\nexport const a = LIMITS.contextBudget",
    "// 注释里提到 window.kept 与 i18n 不算\n/* document.body 也不算 */\nexport const b = 1",
    "export const c = { type: 'document' }",
    // 字面量动态 import、字符串里含 // 或 /* 但不含违规，均不误报
    "const u = 'http://example.com/*'\nexport const d = () => import('./other.js')",
    "export const s = 'self-contained'\nexport const t = 'myself.'",
    // P2-8 唯一豁免：语句级 import type 从 i18n 取类型（含多行写法）
    "import type { TranslationKey } from '../../../i18n/index.js'\nexport const e = 1",
    "import type {\n  TranslationKey,\n  TranslationMessage,\n} from '../../../i18n/index.js'\nexport const f = 1",
  ]
  for (const source of clean) {
    assert.deepEqual(scanSource(source), [], `干净样本被误报：${source}`)
  }
})

test('[4] 负向自证：真实闭包里临时注入违规后会被抓到', () => {
  const [first] = pureFiles
  const injected = `${fs.readFileSync(first, 'utf8')}\nimport { Capacitor } from '@capacitor/core'\nconst x = window.location\n`
  const hits = scanSource(injected)
  assert.ok(hits.includes('import:@capacitor'))
  assert.ok(hits.includes('global:window.'))
  assert.ok(hits.includes('global:Capacitor'))
})
