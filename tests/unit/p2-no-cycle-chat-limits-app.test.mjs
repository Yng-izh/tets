// [layer: unit | dependencies: none | no build, browser, network or Android] 说明见 tests/README.md
//
// P2-2 解环守卫（Refs P2）：用静态 import 解析（不执行任何源码）钉住两个模块级环不再出现：
//   [1] chat ↔ limits：`services/limits.ts` 不得 import（含传递）`services/chat/**`；
//       limits.ts 也不能处在任何文件级环里。
//   [2] chat ↔ app：`src/services/**` 下任何文件都不得 import `src/app/**`。
//   [3] 行为保持：原导出路径仍在，值不变（importLimit 再导出 limits 的同一个常量；
//       app/errorReport 再导出 services/diagnostics/redact 里下沉的同一批函数）。
//   [4] 负向自证：用构造的小图证明检测器真的会发现「环 / 反向 import / 传递到达」，
//       并证明 import 解析器能识别 import / export…from / 多行 / 动态 import / 副作用 import，
//       且不会被注释里的 import 字样误导。
//
// 解析规则：只读 src 下 .ts/.tsx；相对路径解析；`.js` → `.ts`/`.tsx`；目录取 index。
// type-only 的 import 同样计入（03 卷 D01：type-only 也须符合边界）。仓库没有路径别名，非相对路径视为外部包。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (specifier.startsWith('.') && specifier.endsWith('.js')) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
      }
      throw error
    }
  },
})

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SRC = path.join(ROOT, 'src')

// ───────────────────────── 检测器（纯函数，下面既用于真实源码也用于构造图） ─────────────────────────

/** 去掉块注释与整行/行尾 `//` 注释（`//` 前必须是行首或空白，避免误伤字符串里的 URL） */
export const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')

/** 从源码文本里取出所有 import / export…from / 动态 import('字面量') 的说明符 */
export const parseSpecifiers = (text) => {
  const code = stripComments(text)
  const found = []
  const statement = /(?:^|[\n;{}])\s*(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/g
  for (const match of code.matchAll(statement)) {
    found.push(match[1])
  }
  const dynamic = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of code.matchAll(dynamic)) {
    found.push(match[1])
  }
  return found
}

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

/** 相对说明符 → 仓库内已存在文件的 posix 相对路径；找不到（外部包 / 资源）返回 null */
const resolveSpecifier = (fromFile, specifier, exists) => {
  if (!specifier.startsWith('.')) {
    return null
  }
  const base = path.posix.join(path.posix.dirname(fromFile), specifier)
  const stem = base.replace(/\.(js|jsx|mjs)$/, '')
  const candidates = [`${stem}.ts`, `${stem}.tsx`, base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
  return candidates.find((candidate) => exists(candidate)) ?? null
}

/** 由 { 相对路径: 源码文本 } 构建依赖图 { 相对路径: Set<相对路径> } */
export const buildGraph = (files) => {
  const exists = (candidate) => Object.hasOwn(files, candidate)
  const graph = {}
  for (const [file, text] of Object.entries(files)) {
    const deps = new Set()
    for (const specifier of parseSpecifiers(text)) {
      const target = resolveSpecifier(file, specifier, exists)
      if (target) {
        deps.add(target)
      }
    }
    graph[file] = deps
  }
  return graph
}

/** 从 start 出发能传递到达的所有文件（不含 start 自身，除非回到自己） */
export const reachable = (graph, start) => {
  const seen = new Set()
  const stack = [...(graph[start] ?? [])]
  while (stack.length > 0) {
    const current = stack.pop()
    if (seen.has(current)) {
      continue
    }
    seen.add(current)
    for (const next of graph[current] ?? []) {
      stack.push(next)
    }
  }
  return seen
}

/** 文件是否处在某个文件级环里（能经依赖回到自己） */
export const isInCycle = (graph, file) => reachable(graph, file).has(file)

/** 直接违规：`fromPrefix` 下的文件 import 了 `toPrefix` 下的文件 */
export const directViolations = (graph, fromPrefix, toPrefix) => {
  const out = []
  for (const [file, deps] of Object.entries(graph)) {
    if (!file.startsWith(fromPrefix)) {
      continue
    }
    for (const dep of deps) {
      if (dep.startsWith(toPrefix)) {
        out.push(`${file} -> ${dep}`)
      }
    }
  }
  return out.sort()
}

// ───────────────────────── 真实源码图 ─────────────────────────

const loadRealGraph = () => {
  const files = {}
  for (const abs of walk(SRC)) {
    files[path.relative(ROOT, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8')
  }
  return buildGraph(files)
}

const LIMITS = 'src/services/limits.ts'
const CHAT = 'src/services/chat/'
const SERVICES = 'src/services/'
const APP = 'src/app/'

test('[1] chat ↔ limits：limits.ts 不依赖 chat/**（含传递），也不处在任何文件级环里', () => {
  const graph = loadRealGraph()
  assert.ok(graph[LIMITS], '没读到 src/services/limits.ts（路径变了？同步改本守卫）')
  assert.deepEqual(directViolations(graph, LIMITS, CHAT), [], 'limits.ts 直接 import 了 chat/**')
  const reached = [...reachable(graph, LIMITS)].filter((file) => file.startsWith(CHAT))
  assert.deepEqual(reached, [], `limits.ts 传递依赖了 chat/**：${reached.join(', ')}`)
  assert.equal(isInCycle(graph, LIMITS), false, 'limits.ts 仍处在文件级环里')
})

test('[1b] chat 这一侧仍然正常依赖 limits（方向只剩 chat → limits，证明检测器扫到了真实边）', () => {
  const graph = loadRealGraph()
  const consumers = [
    'src/services/chat/store.ts',
    // P2-6 把 contextBudget.ts 搬到 pure/，原位只剩 re-export；真实依赖边在 pure/ 下（集成时同步）
    'src/services/chat/pure/contextBudget.ts',
    'src/services/chat/autoTitle.ts',
    'src/services/chat/autoTitleQueue.ts',
    'src/services/chat/history/urlImport.ts',
  ]
  for (const file of consumers) {
    assert.ok(graph[file]?.has(LIMITS), `${file} 应当 import limits.ts（解析器漏边或调用方改了）`)
  }
  assert.ok(
    graph['src/services/chat/history/importLimit.ts']?.has(LIMITS),
    'importLimit.ts 应当从 limits.ts 再导出常量'
  )
})

test('[2] chat ↔ app：src/services/** 下没有任何文件 import src/app/**', () => {
  const graph = loadRealGraph()
  assert.deepEqual(directViolations(graph, SERVICES, APP), [])
  // 点名钉住当初的两处
  assert.equal(
    [...(graph['src/services/chat/replyErrorReport.ts'] ?? [])].some((dep) => dep.startsWith(APP)),
    false
  )
  assert.equal(
    [...(graph['src/services/updateReport.ts'] ?? [])].some((dep) => dep.startsWith(APP)),
    false
  )
})

test('[2b] 服务层不再经传递依赖到达 app/**（从 replyErrorReport / updateReport / limits 出发）', () => {
  const graph = loadRealGraph()
  for (const start of ['src/services/chat/replyErrorReport.ts', 'src/services/updateReport.ts', LIMITS]) {
    const reached = [...reachable(graph, start)].filter((file) => file.startsWith(APP))
    assert.deepEqual(reached, [], `${start} 传递依赖了 app/**：${reached.join(', ')}`)
  }
})

test('[3] 行为保持：原导出路径仍在，值与函数是同一份', async () => {
  const limits = await import('../../src/services/limits.ts')
  const importLimit = await import('../../src/services/chat/history/importLimit.ts')
  assert.equal(limits.DEFAULT_MAX_IMPORT_BYTES, 200 * 1024 * 1024)
  assert.equal(importLimit.DEFAULT_MAX_IMPORT_BYTES, limits.DEFAULT_MAX_IMPORT_BYTES)
  assert.equal(limits.LIMITS.importMaxBytes, 200 * 1024 * 1024)

  const appReport = await import('../../src/app/errorReport.ts')
  const redact = await import('../../src/services/diagnostics/redact.ts')
  // 下沉的纯函数必须是同一份引用（re-export，不是拷贝）
  assert.equal(appReport.scrubReportText, redact.scrubReportText)
  // app 层原有导出一个不少
  for (const name of [
    'buildErrorReport',
    'errorBoundaryMeta',
    'scrubReportText',
    'MAX_REPORT_CHARS',
    'MAX_REPORT_STACK_LINES',
    'MAX_REPORT_LINE_CHARS',
  ]) {
    assert.ok(name in appReport, `app/errorReport 丢了导出 ${name}`)
  }
  // 行为：URL 收敛成「协议//host/***」，密钥打码
  const sample = 'see https://cdn.example.com/a?token=SECRET&x=1 and sk-abcdefghijklmnop'
  const scrubbed = redact.scrubReportText(sample)
  assert.equal(scrubbed.includes('token=SECRET'), false)
  assert.equal(scrubbed.includes('https://cdn.example.com/***'), true)
})

// ───────────────────────── 负向自证：检测器必须能抓到构造的违规 ─────────────────────────

test('[4a] 解析器：识别 import / export…from / 多行 / 动态 / 副作用 / type，忽略注释里的字样', () => {
  const text = [
    "import { a } from './a.js'",
    "import type { T } from '../t.js'",
    'import {',
    '  b,',
    '  c,',
    "} from './multi.js'",
    "export { d } from './d.js'",
    "export * from './star.js'",
    "import './side-effect.js'",
    "const lazy = () => import('./lazy.js')",
    "import React from 'react'",
    "// import { z } from './commented-line.js'",
    "/* import { y } from './commented-block.js' */",
    "const url = 'http://example.com/x'",
  ].join('\n')
  assert.deepEqual(
    parseSpecifiers(text).sort(),
    ['./a.js', '../t.js', './multi.js', './d.js', './star.js', './side-effect.js', './lazy.js', 'react'].sort()
  )
})

test('[4b] 检测器：构造 limits ↔ chat 环，必须被发现；断开后必须通过', () => {
  const broken = buildGraph({
    'src/services/limits.ts': "import { X } from './chat/history/importLimit.js'\nexport const LIMITS = {}",
    'src/services/chat/history/importLimit.ts': 'export const X = 1',
    'src/services/chat/store.ts': "import { LIMITS } from '../limits.js'",
  })
  assert.equal(directViolations(broken, LIMITS, CHAT).length, 1, '直接 import chat 必须被报告')
  assert.ok(reachable(broken, LIMITS).has('src/services/chat/history/importLimit.ts'))

  const cyclic = buildGraph({
    'src/services/limits.ts': "import { X } from './chat/history/importLimit.js'",
    'src/services/chat/history/importLimit.ts': "import { LIMITS } from '../../limits.js'\nexport const X = 1",
  })
  assert.equal(isInCycle(cyclic, LIMITS), true, '真正的环必须被 isInCycle 发现')

  const fixed = buildGraph({
    'src/services/limits.ts': 'export const DEFAULT_MAX_IMPORT_BYTES = 1',
    'src/services/chat/history/importLimit.ts':
      "import { DEFAULT_MAX_IMPORT_BYTES } from '../../limits.js'\nexport { DEFAULT_MAX_IMPORT_BYTES }",
    'src/services/chat/store.ts': "import { LIMITS } from '../limits.js'",
  })
  assert.deepEqual(directViolations(fixed, LIMITS, CHAT), [])
  assert.equal(isInCycle(fixed, LIMITS), false)
})

test('[4c] 检测器：构造 services → app 反向依赖（含传递、re-export、动态 import），必须被发现', () => {
  const direct = buildGraph({
    'src/services/chat/replyErrorReport.ts': "import { scrub } from '../../app/errorReport.js'",
    'src/app/errorReport.ts': 'export const scrub = 1',
  })
  assert.deepEqual(directViolations(direct, SERVICES, APP), [
    'src/services/chat/replyErrorReport.ts -> src/app/errorReport.ts',
  ])

  const viaReexport = buildGraph({
    'src/services/a.ts': "export { scrub } from '../app/errorReport.js'",
    'src/app/errorReport.ts': 'export const scrub = 1',
  })
  assert.equal(directViolations(viaReexport, SERVICES, APP).length, 1)

  const viaDynamic = buildGraph({
    'src/services/a.ts': "export const load = () => import('../app/errorReport.js')",
    'src/app/errorReport.ts': 'export const scrub = 1',
  })
  assert.equal(directViolations(viaDynamic, SERVICES, APP).length, 1)

  const transitive = buildGraph({
    'src/services/a.ts': "import './b.js'",
    'src/services/b.ts': "import '../app/errorReport.js'",
    'src/app/errorReport.ts': 'export const scrub = 1',
  })
  assert.ok(reachable(transitive, 'src/services/a.ts').has('src/app/errorReport.ts'))

  const clean = buildGraph({
    'src/services/chat/replyErrorReport.ts': "import { scrub } from '../diagnostics/redact.js'",
    'src/services/diagnostics/redact.ts': 'export const scrub = 1',
    'src/app/errorReport.ts': "export { scrub } from '../services/diagnostics/redact.js'",
  })
  assert.deepEqual(directViolations(clean, SERVICES, APP), [], 'app → services 方向是允许的')
})
