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
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const pureDir = path.join(root, 'src/services/chat/pure')
// 严格口径（裸全局 / 时钟 / 随机 / 定时器 / eval / 方括号 / 前缀）与 scripts/check-architecture.mjs 共用同一实现，保证两道守卫对齐
const arch = await import(pathToFileURL(path.join(root, 'scripts', 'check-architecture.mjs')).href)
// 带理由的存量豁免与 check-architecture 的 ALLOWLIST 同源（file → 被豁免的名字）
const PURITY_ALLOW = new Map()
for (const e of arch.ALLOWLIST) {
  if (e.rule === 'ARCH-PURE-NONDET' || e.rule === 'ARCH-PURE-GLOBAL') PURITY_ALLOW.set(e.file, [...(PURITY_ALLOW.get(e.file) ?? []), `global:${e.detail}`])
}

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

/** 扫一段源码，返回命中的违规名（去重）。closure=true 只用旧口径（闭包里的 utils/format 等合法使用 Date，不在纯度范围内） */
export const scanSource = (source, { closure = false } = {}) => {
  const code = stripI18nTypeImports(stripComments(source))
  // R5（全局标识符）先剥离字符串字面量 / 模板文本 / 注释，再判标识符：
  // 旧口径把文案里的 'window.' / 'globalThis.' 也当成违规（review-p2-unified-rereview 的误报），
  // 结果是后来的人为了让守卫绿去放宽规则。剥离只作用于「标识符」这一半 ——
  // import 说明符仍从带字符串的 code 里取；模板 `${…}` 里的表达式保留，所以 `${window.x}` 仍然红。
  const bare = arch.codeOnly(source)
  const hits = new Set()
  for (const specifier of specifiersOf(code)) {
    for (const rule of FORBIDDEN_SPECIFIER) {
      if (rule.test(specifier)) {
        hits.add(`import:${rule.name}`)
      }
    }
  }
  for (const rule of FORBIDDEN_GLOBAL) {
    if (rule.re.test(bare)) {
      hits.add(`global:${rule.name}`)
    }
  }
  if (!closure) {
    for (const hit of arch.pureStrictHits(arch.codeOnly(source))) {
      hits.add(`global:${hit.name}`)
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
const extraPureFiles = arch.CONFIG.pureFiles.map((file) => path.join(root, file))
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
    const allowed = PURITY_ALLOW.get(rel(file)) ?? []
    const hits = scanSource(fs.readFileSync(file, 'utf8')).filter((hit) => !allowed.includes(hit))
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
    const hits = scanSource(source, { closure: true })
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
    // C6-fix：非确定性 / 裸全局 / 方括号 / 可选链（与 check-architecture 同口径）
    ['const t = Date.now()', 'global:Date'],
    ['const t = new Date()', 'global:Date'],
    ['const r = Math.random()', 'global:Math.random'],
    ['const t = performance.now()', 'global:performance'],
    ['const u = crypto.randomUUID()', 'global:crypto'],
    ['setTimeout(() => 1, 0)', 'global:setTimeout'],
    ['setInterval(f, 1)', 'global:setInterval'],
    ['setImmediate(f)', 'global:setImmediate'],
    ["const w = window['x']", 'global:window'],
    ["const g = globalThis['Date']", 'global:globalThis'],
    ['const w = window?.x', 'global:window'],
    ['const w = typeof window', 'global:window'],
    ["const e = eval('1')", 'global:eval'],
    ["const f = new Function('return 1')", 'global:new Function'],
    ['const t = `${Date.now()}`', 'global:Date'],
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
    "// Date.now() window setTimeout\nexport const g = 'new Date() eval'\nexport const h = `Math.random window ${1}`",
    'export const k = { createdAt: 1 }\nexport const m = k.createdAt + obj.Date + obj.performance',
    // P2-8 唯一豁免：语句级 import type 从 i18n 取类型（含多行写法）
    "import type { TranslationKey } from '../../../i18n/index.js'\nexport const e = 1",
    "import type {\n  TranslationKey,\n  TranslationMessage,\n} from '../../../i18n/index.js'\nexport const f = 1",
  ]
  for (const source of clean) {
    assert.deepEqual(scanSource(source), [], `干净样本被误报：${source}`)
  }
})

test('[3b] pure 文件集合含 pureMessages / pureSessions / waitHintController；存量豁免为 0（W8-01 已删 pureSessions 的 Date）', () => {
  const names = pureFiles.map(rel)
  for (const f of ['src/services/chat/pureMessages.ts', 'src/services/chat/pureSessions.ts', 'src/services/chat/waitHintController.ts']) {
    assert.ok(names.includes(f), `${f} 应在扫描集合里`)
  }
  // W8-01：日界改为注入（`StartOfDayPort`）后，pureSessions.ts 的 `Date` 豁免已删；
  // 现在纯层一条存量豁免都不许有 —— 再长回来就说明有人又往纯文件里直接读了时钟/时区。
  assert.deepEqual([...PURITY_ALLOW], [])
})

// review-p2-unified-rereview：R5 标识符扫描先把字符串字面量/模板文本/注释剥离，再判标识符。
// 剥离前，字符串里的 'window.' / 'globalThis.' 会被当成违规命中 → 误报 → 后来的人为了让守卫绿去放宽规则。
// 剥离后必须仍然抓住真违规（否则就是拿安静换漏检），所以下面两半都要断言。
const PLATFORM_NAMES = [
  ['const w = window.innerWidth', 'global:window.'],
  ['const d = document.title', 'global:document.'],
  ["const k = localStorage.getItem('k')", 'global:localStorage'],
  ["const o = indexedDB.open('x')", 'global:indexedDB'],
  ['const n = navigator.onLine', 'global:navigator.'],
  ['const g = globalThis.x', 'global:globalThis'],
  ['const s = self.document', 'global:self.'],
  ['const c = Capacitor.isNativePlatform()', 'global:Capacitor'],
]

test('[3c] R5 剥离：字符串/模板文本/注释里的平台名不误报，同样的名字出现在代码里仍然红', () => {
  // 只在文本里出现 → 零命中（旧口径会报 global:window./global:globalThis 等）
  const asText = [
    "export const a = 'window.innerWidth document.title localStorage globalThis indexedDB navigator.onLine'",
    'export const b = `document.body self.eval globalThis.x Capacitor`',
    "export const c = \"Capacitor.isNativePlatform() window['x']\"",
    '// window. globalThis. document.\n/* localStorage indexedDB navigator. */\nexport const d = 1',
  ]
  for (const source of asText) assert.deepEqual(scanSource(source), [], `文本里的平台名被误报：${source}`)
  // 负控：同样的名字出现在真实代码里（含模板 ${} 表达式）必须仍然红
  for (const [source, expected] of PLATFORM_NAMES) {
    assert.ok(scanSource(source).includes(expected), `剥离后漏掉了真违规 ${expected}：${source}`)
  }
  assert.ok(scanSource('const t = `${window.innerWidth}`').includes('global:window'), '模板 ${} 里的表达式不得被当成文本剥掉')
  // 同一文件里「文本 + 真代码」共存：真代码那条仍须报出（不做整文件放过）
  const mixed = scanSource("export const a = 'window.innerWidth'\nexport const b = window.innerHeight")
  assert.ok(mixed.includes('global:window.'), `共存时真代码仍须报出：${mixed.join(',')}`)
})

test('[4] 负向自证：真实闭包里临时注入违规后会被抓到', () => {
  const [first] = pureFiles
  const injected = `${fs.readFileSync(first, 'utf8')}\nimport { Capacitor } from '@capacitor/core'\nconst x = window.location\n`
  const hits = scanSource(injected)
  assert.ok(hits.includes('import:@capacitor'))
  assert.ok(hits.includes('global:window.'))
  assert.ok(hits.includes('global:Capacitor'))
})
