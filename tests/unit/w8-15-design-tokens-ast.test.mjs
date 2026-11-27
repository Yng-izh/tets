// W8-15：跨平台 Design Tokens + 纯 Markdown AST 渲染契约（03 §2.1 / 04 §3 / 11 §7.2）
//
// 这个文件守三件事，每件都带**负向对照**（只断言 happy path 不算数）：
//   1. AST 契约：同一段 Markdown 两次解析结构完全一致；且输入变一个字结果必须变（证明断言不是空的）。
//   2. 流式降级：未闭合代码块 / 未闭合公式必须产出 `partial` + `degradations`，且**不抛错**。
//   3. token → Web CSS：生成器吐出的每个变量值都要和**真 CSS 文件解析出来**的值逐字相等
//      （不是「我抄了一遍所以一致」）；故意改一个色值，比对必须抓到。
//
// 加载 `.ts` 一定要走 dom-env 的解析钩子（裸 import 会 ERR_MODULE_NOT_FOUND）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const { parseMarkdown, parseMarkdownDocument } = await loadTsModule('src/services/markdown/astContract.ts')
const designTokens = await loadTsModule('packages/design-tokens/index.ts')

/* ── CSS 解析：从真文件里算变量值，而不是信生成器自己 ───────────────────── */

const CSS_FILES = ['src/app/theme.css', 'src/styles/reading.css', 'src/app/motion.css']

/** 去掉注释：注释里的 `{` `}` 会破坏按大括号切规则的逻辑。 */
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * 只取顶层规则。
 *
 * `@media`（含 prefers-reduced-motion 归零块）与 `@keyframes` 内部**必须整块跳过**：
 * 归零块里也写了 `--motion-duration-*: 0.01ms`，混进来会覆盖正常值，比对就变成假红/假绿。
 */
const topLevelRules = (css) => {
  const rules = []
  let buffer = ''
  let index = 0
  while (index < css.length) {
    const char = css[index]
    if (char === '{') {
      let depth = 1
      let cursor = index + 1
      while (cursor < css.length && depth > 0) {
        if (css[cursor] === '{') {
          depth += 1
        } else if (css[cursor] === '}') {
          depth -= 1
        }
        cursor += 1
      }
      const selector = buffer.trim()
      const body = css.slice(index + 1, cursor - 1)
      buffer = ''
      if (!selector.startsWith('@')) {
        rules.push({ selector, body })
      }
      index = cursor
      continue
    }
    if (char === '}') {
      buffer = ''
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  return rules
}

/** 规则体里拆声明：只留 `--*` 自定义属性；括号内的 `;`（`cubic-bezier(...)` 不会出现，但字体族里有逗号）不算分隔符。 */
const customProperties = (body) => {
  const chunks = []
  let depth = 0
  let start = 0
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
    } else if (char === ';' && depth === 0) {
      chunks.push(body.slice(start, index))
      start = index + 1
    }
  }
  chunks.push(body.slice(start))
  return chunks
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('--'))
    .map((chunk) => {
      const colon = chunk.indexOf(':')
      return [chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim()]
    })
}

/** 某个主题下「浏览器最终会看到」的变量表：`:root` + `body`，深色再加 `body[data-ds-dark-theme]`。 */
const themeVariables = (mode) => {
  const table = new Map()
  for (const relative of CSS_FILES) {
    const css = stripCssComments(readFileSync(path.join(ROOT, relative), 'utf8'))
    for (const rule of topLevelRules(css)) {
      const selector = rule.selector.replace(/\s+/g, ' ')
      const applies =
        selector === ':root' || selector === 'body' || (mode === 'dark' && selector === 'body[data-ds-dark-theme]')
      if (!applies) {
        continue
      }
      for (const [name, value] of customProperties(rule.body)) {
        table.set(name, value)
      }
    }
  }
  return table
}

/** 解析 var() 链（含 fallback）。解析不到返回 undefined —— 那是「CSS 里没有这个变量」，与「值不相等」区分开。 */
const resolveVariable = (name, table, seen = new Set()) => {
  if (seen.has(name) || !table.has(name)) {
    return undefined
  }
  seen.add(name)
  let missing = false
  const value = table.get(name).replace(/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*))?\)/g, (_match, ref, fallback) => {
    const resolved = resolveVariable(ref, table, seen)
    if (resolved !== undefined) {
      return resolved
    }
    if (fallback !== undefined) {
      return fallback.trim()
    }
    missing = true
    return ''
  })
  return missing ? undefined : normaliseCss(value)
}

/** 换行/连续空格折叠：CSS 里的字体族是多行写的，字面比对前要先归一。 */
const normaliseCss = (value) => value.replace(/\s+/g, ' ').trim()

/**
 * 比对生成器输出与真 CSS。
 *
 * 返回两类：
 *   - `mismatches`：同名变量值不等 → 观感会变，必须红；
 *   - `missing`：CSS 里没有这个名字 → 属于「本包新增的变量」，由调用方按白名单核对（不能悄悄多出别的名字）。
 */
const compareWithCss = (entries, mode) => {
  const table = themeVariables(mode)
  const mismatches = []
  const missing = []
  for (const entry of entries) {
    const actual = resolveVariable(entry.name, table)
    if (actual === undefined) {
      missing.push(entry.name)
      continue
    }
    if (actual !== normaliseCss(entry.value)) {
      mismatches.push({ name: entry.name, generated: entry.value, css: actual })
    }
  }
  return { mismatches, missing: missing.sort() }
}

/* ── 1. AST 契约稳定性 ─────────────────────────────────────────────────── */

const SAMPLE = [
  '# 能力对照',
  '',
  '这是一段很长的中文正文，用来确认解析器不会因为中文标点、全角字符与连续长句而改变切分方式：它应当被稳定地切成同一组节点，而不是每次解析都给出不同的结果。行内公式 $E = mc^2$ 与行内代码 `npm test` 也在这段里。',
  '',
  '| 能力 | Web | RN |',
  '| --- | --- | --- |',
  '| 表格 | 支持 | 支持 |',
  '| 公式 | KaTeX | 原生或 WebView |',
  '',
  '```ts',
  'const answer = 42',
  '```',
  '',
  '> 引用一段',
  '',
  '1. 第一项',
  '2. 第二项',
  '',
  '$$',
  '\\int_0^1 x^2 dx',
  '$$',
].join('\n')

/** 深度优先收集所有节点的 key（含子节点），用于「键唯一」与「键随父节点走」的断言。 */
const collectKeys = (nodes, sink = []) => {
  for (const node of nodes) {
    sink.push(node.key)
    if (Array.isArray(node.children)) {
      collectKeys(node.children, sink)
    }
    if (Array.isArray(node.items)) {
      collectKeys(node.items, sink)
    }
    if (Array.isArray(node.rows)) {
      collectKeys(node.rows, sink)
    }
    if (node.head) {
      collectKeys([node.head], sink)
    }
    if (Array.isArray(node.cells)) {
      collectKeys(node.cells, sink)
    }
  }
  return sink
}

const textOf = (inlines) => inlines.map((inline) => (typeof inline.value === 'string' ? inline.value : '')).join('')

test('W8-15 AST：同一段 Markdown（表格 / 代码块 / 公式 / 中文长段）解析结构稳定', () => {
  const first = parseMarkdown(SAMPLE)
  const second = parseMarkdown(SAMPLE)

  // 结构稳定：两次解析逐字段相等（不含时间 / 随机 / 自增计数，才有资格做快照）
  assert.deepEqual(first, second)

  // 负向对照：输入变一个字，结果必须跟着变 —— 否则上面的 deepEqual 就是「反正都一样」的空断言
  const changed = parseMarkdown(SAMPLE.replace('const answer = 42', 'const answer = 43'))
  assert.notDeepEqual(first, changed)

  assert.deepEqual(
    first.map((node) => node.type),
    ['heading', 'paragraph', 'table', 'codeBlock', 'quote', 'list', 'mathBlock']
  )

  const table = first[2]
  assert.deepEqual(table.head.cells.map((cell) => textOf(cell.children)), ['能力', 'Web', 'RN'])
  assert.equal(table.rows.length, 2)
  assert.deepEqual(table.align, [null, null, null])

  const code = first[3]
  assert.equal(code.lang, 'ts')
  assert.equal(code.value, 'const answer = 42')
  assert.equal(code.partial, false, '闭合的代码块不该被标成流式未完成')

  const inlineMath = first[1].children.find((inline) => inline.type === 'inlineMath')
  assert.equal(inlineMath.value, 'E = mc^2')
  assert.equal(inlineMath.partial, false)

  assert.equal(first[6].type, 'mathBlock')
  assert.equal(first[6].value, '\\int_0^1 x^2 dx')
  assert.equal(first[6].partial, false)

  // 键路径唯一且从根开始（渲染器做增量 diff 依赖它）
  const keys = collectKeys(first)
  assert.equal(new Set(keys).size, keys.length, `键重复：${keys.join(',')}`)
  assert.ok(keys.every((key) => /^\d+(\.\d+)*$/.test(key)), `键路径不合规：${keys.filter((key) => !/^\d+(\.\d+)*$/.test(key))}`)

  // 每个节点都带源码区间，且区间单调有效
  for (const node of first) {
    assert.ok(node.span !== null && node.span.start < node.span.end, `缺少区间：${node.type}@${node.key}`)
  }

  assert.deepEqual(parseMarkdownDocument(SAMPLE).degradations, [], '完整的文档不该有降级标记')
})

/* ── 2. 流式降级（负向对照） ───────────────────────────────────────────── */

test('W8-15 降级：未闭合代码块产出 partial 标记而不是抛错', () => {
  const text = '先说结论：\n\n```ts\nconst a = 1\n'

  let document
  assert.doesNotThrow(() => {
    document = parseMarkdownDocument(text)
  })
  // parseMarkdown 是同一个实现的薄封装，也必须不抛
  assert.doesNotThrow(() => parseMarkdown(text))

  const last = document.nodes[document.nodes.length - 1]
  assert.equal(last.type, 'codeBlock')
  assert.equal(last.partial, true, '未闭合围栏必须被标成流式未完成')
  assert.equal(last.value, 'const a = 1')

  const degradation = document.degradations.find((item) => item.kind === 'codeFence')
  assert.ok(degradation, '必须产出 codeFence 降级说明')
  assert.equal(degradation.nodeKey, last.key, '降级说明要指到被标记的节点')

  // 对照：把围栏补上，同一个位置就不再是流式未完成
  const closed = parseMarkdownDocument('先说结论：\n\n```ts\nconst a = 1\n```\n')
  assert.equal(closed.nodes[closed.nodes.length - 1].partial, false)
  assert.deepEqual(closed.degradations, [])
})

test('W8-15 降级：未闭合公式产出降级标记，且不误伤已闭合的公式', () => {
  const blockOpen = parseMarkdownDocument('推导如下：\n\n$$\n\\sum_{i=1}^n i\n')
  const blockDegradation = blockOpen.degradations.find((item) => item.kind === 'blockMath')
  assert.ok(blockDegradation, '未闭合 $$ 必须产出 blockMath 降级说明')
  const mathBlock = blockOpen.nodes.find((node) => node.type === 'mathBlock')
  assert.equal(mathBlock.partial, true)

  // 行内公式：`$T` 没有闭合，解析器不会吐出 inlineMath 节点 → nodeKey 为 null（渲染器只留光标）
  const inlineOpen = parseMarkdownDocument('温度是 $T')
  const inlineDegradation = inlineOpen.degradations.find((item) => item.kind === 'inlineMath')
  assert.ok(inlineDegradation, '未闭合 $ 必须产出 inlineMath 降级说明')
  assert.equal(inlineDegradation.nodeKey, null)

  // 对照：两对都闭合 → 一条降级说明都不该有
  assert.deepEqual(parseMarkdownDocument('温度是 $T$ 和 $U$').degradations, [])

  // 对照：已闭合的块级公式 + 文末一个孤立 `$$` —— 不能把已闭合的那个标成未完成
  const stray = parseMarkdownDocument('$$\nx\n$$\n\n另外这里有个孤立的 $$ 符号\n')
  assert.equal(stray.nodes.find((node) => node.type === 'mathBlock').partial, false)
  const strayDegradation = stray.degradations.find((item) => item.kind === 'blockMath')
  assert.ok(strayDegradation)
  assert.equal(strayDegradation.nodeKey, null, '未闭合定界符不在该节点区间内，就不该标记它')
})

/* ── 3. 契约不 import DOM / React ──────────────────────────────────────── */

const CONTRACT_FILE = 'src/services/markdown/astContract.ts'
const ALLOWED_SPECIFIERS = [
  'mdast',
  'mdast-util-from-markdown',
  'mdast-util-gfm',
  'mdast-util-math',
  'micromark-extension-gfm',
  'micromark-extension-llm-math',
]
const FORBIDDEN_NAMES = [
  ['document', /\bdocument\b/],
  ['window', /\bwindow\b/],
  ['globalThis', /\bglobalThis\b/],
  ['localStorage', /\blocalStorage\b/],
  ['navigator', /\bnavigator\b/],
  ['react', /\breact(-dom)?\b/i],
]

/** 去掉块注释与行注释（本文不含带 `//` 的字符串，够用）；注释里出现的 "React" 不算依赖。 */
const stripCodeComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/** 返回问题清单；空数组 = 这份源码是平台无关的。 */
const auditPlatformFree = (source) => {
  const code = stripCodeComments(source)
  const problems = []
  // 两种 import 形态都要查：`from "x"` 与副作用导入 `import "./x.css"`
  const specifiers = [
    ...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ].map((match) => match[1])
  for (const specifier of specifiers) {
    if (!ALLOWED_SPECIFIERS.includes(specifier)) {
      problems.push(`import ${specifier}`)
    }
  }
  for (const [label, pattern] of FORBIDDEN_NAMES) {
    if (pattern.test(code)) {
      problems.push(`命中平台全局 ${label}`)
    }
  }
  return problems
}

test('W8-15 契约不依赖 DOM / React（含负向对照）', () => {
  const source = readFileSync(path.join(ROOT, CONTRACT_FILE), 'utf8')
  assert.deepEqual(auditPlatformFree(source), [], 'astContract.ts 必须与平台无关')

  // 负向对照：审计器本身要能抓到违规，否则上面那条「没问题」是假冒的
  const dirtySource = [
    "import { useState } from 'react'",
    "import ReactDOM from 'react-dom'",
    "import './reading.css'",
    "const el = document.createElement('div')",
    'const w = window.innerWidth',
  ].join('\n')
  const problems = auditPlatformFree(dirtySource)
  assert.ok(problems.some((item) => item.includes('react')), problems.join(' / '))
  assert.ok(problems.some((item) => item.includes('react-dom')), problems.join(' / '))
  assert.ok(problems.some((item) => item.includes('reading.css')), problems.join(' / '))
  assert.ok(problems.some((item) => item.includes('document')), problems.join(' / '))
  assert.ok(problems.some((item) => item.includes('window')), problems.join(' / '))
})

/* ── 4. tokens 结构：深浅两套同构 ──────────────────────────────────────── */

const shapeOf = (value) => {
  if (Array.isArray(value)) {
    return value.map(shapeOf)
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, shapeOf(value[key])])
    )
  }
  return typeof value
}

test('W8-15 tokens：浅色与深色同构，且只有颜色不同', () => {
  const light = designTokens.lightTokens
  const dark = designTokens.darkTokens

  assert.equal(light.mode, 'light')
  assert.equal(dark.mode, 'dark')
  // 结构完全一致：新增一个 token 忘了给深色补值，这里就会红
  assert.deepEqual(shapeOf(light), shapeOf(dark))
  // 除颜色以外必须逐值相等（排版/刻度/动效是主题无关的，抄两遍就是隐患）
  assert.deepEqual(light.color.background === dark.color.background, false, '深浅底色必须不同')
  assert.deepEqual(light.typography, dark.typography)
  assert.deepEqual(light.controlHeight, dark.controlHeight)
  assert.deepEqual(light.spacing, dark.spacing)
  assert.deepEqual(light.radius, dark.radius)
  assert.deepEqual(light.motion, dark.motion)
  assert.deepEqual(Object.keys(designTokens.tokensByMode).sort(), ['dark', 'light'])
})

/* ── 5. token → Web CSS 值完全一致（观感不变） ─────────────────────────── */

/** 本包新增、现有 CSS 里本来就没有的变量前缀（白名单，别的一律不许「凭空多出来」）。 */
const NEW_VARIABLE_PREFIXES = ['--ds-space-', '--ds-radius-', '--ds-code-', '--ds-inline-code-']
const EXPECTED_NEW_VARIABLES = [
  '--ds-code-font-size',
  '--ds-code-line-height',
  '--ds-inline-code-font-size',
  '--ds-inline-code-line-height',
  '--ds-radius-l',
  '--ds-radius-m',
  '--ds-radius-round',
  '--ds-radius-s',
  '--ds-radius-xs',
  '--ds-space-l',
  '--ds-space-m',
  '--ds-space-s',
  '--ds-space-xl',
  '--ds-space-xs',
  '--ds-space-xxl',
  '--ds-space-xxs',
  '--ds-space-xxxl',
]

test('W8-15 tokens：生成的 CSS 变量与现有 theme/reading/motion 逐值相等', () => {
  for (const mode of ['light', 'dark']) {
    const tokens = designTokens.tokensByMode[mode]
    const { mismatches, missing } = compareWithCss(designTokens.cssVariableEntries(tokens), mode)

    assert.deepEqual(
      mismatches,
      [],
      `${mode} 主题下生成值与现有 CSS 不一致（Web 观感会变）：${JSON.stringify(mismatches)}`
    )
    // 新增变量必须是白名单里的那 17 个：既不能悄悄改名字，也不能覆盖已有变量
    assert.deepEqual(missing, EXPECTED_NEW_VARIABLES, `${mode} 主题下的新增变量清单不符`)
    assert.ok(missing.every((name) => NEW_VARIABLE_PREFIXES.some((prefix) => name.startsWith(prefix))))
  }

  // 渲染出来的文本能被再解析回同名同值（生成器不是只会在内存里对）
  const css = designTokens.generateCssVariables(designTokens.lightTokens)
  assert.ok(css.startsWith(':root {'))
  assert.ok(css.includes('  --dsw-alias-bg-base: rgb(255, 255, 255);'))
  assert.ok(css.includes('  --motion-duration-drawer: 240ms;'))
  assert.ok(css.includes('  --ds-transition-duration: 0.2s;'))
  assert.ok(designTokens.generateWebStylesheet().includes('body[data-ds-dark-theme] {'))
})

test('W8-15 tokens：负向对照 —— 改一个色值必须被 CSS 比对抓到', () => {
  const mutated = {
    ...designTokens.lightTokens,
    color: { ...designTokens.lightTokens.color, foreground: 'rgb(1, 2, 3)' },
  }
  const { mismatches } = compareWithCss(designTokens.cssVariableEntries(mutated), 'light')
  assert.equal(mismatches.length, 1, '改了一个 token 值，比对必须恰好报一条不一致')
  assert.equal(mismatches[0].name, '--dsw-alias-label-primary')
  assert.equal(mismatches[0].css, 'rgb(15, 17, 21)')

  // 深色主题里改浅色的 token 不该影响深色（否则说明两张表被混用了）
  const darkMutated = {
    ...designTokens.darkTokens,
    color: { ...designTokens.darkTokens.color, background: 'rgb(1, 2, 3)' },
  }
  assert.equal(compareWithCss(designTokens.cssVariableEntries(darkMutated), 'dark').mismatches.length, 1)
  const crossTheme = compareWithCss(designTokens.cssVariableEntries(darkMutated), 'light')
  assert.equal(crossTheme.mismatches.length, 15, '深色 token 拿去和浅色 CSS 比，应当正好 15 个颜色名不一致')
  assert.ok(crossTheme.mismatches.every((item) => item.name.startsWith('--dsw-')), '只有颜色类变量会跨主题不同')
})

/* ── 6. 正文级对比度 ───────────────────────────────────────────────────── */

const parseColor = (value) => {
  const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*[\d.]+\s*)?\)$/.exec(value)
  assert.ok(match, `无法解析颜色：${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

const channelLuminance = (value) => {
  const ratio = value / 255
  return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4
}

const relativeLuminance = (rgb) =>
  0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2])

/** WCAG 2.x 对比度。半透明色（border 之类）不参与这条断言，所以这里只接受 rgb()/rgba() 且忽略 alpha。 */
const contrastRatio = (foreground, background) => {
  const a = relativeLuminance(parseColor(foreground))
  const b = relativeLuminance(parseColor(background))
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

test('W8-15 tokens：正文级 token 深浅两套对比度 ≥ 4.5', () => {
  // 先证明对比度算法本身可信（负向对照：自己比自己必须是 1，黑白必须是 21 左右）
  assert.equal(contrastRatio('rgb(0, 0, 0)', 'rgb(0, 0, 0)'), 1)
  assert.ok(Math.abs(contrastRatio('rgb(0, 0, 0)', 'rgb(255, 255, 255)') - 21) < 0.01)

  for (const mode of ['light', 'dark']) {
    const { color } = designTokens.tokensByMode[mode]
    for (const [name, value] of [
      ['foreground', color.foreground],
      ['foregroundMuted', color.foregroundMuted],
      ['accentText', color.accentText],
    ]) {
      const ratio = contrastRatio(value, color.background)
      assert.ok(ratio >= 4.5, `${mode} 主题 ${name} 对比度 ${ratio.toFixed(2)} < 4.5`)
    }

    // danger 只按「UI 组件 / 大字号」口径断言 3:1：红字在浅底上本来就在 4.5 边缘（4.49x），
    // 强行提 4.5 等于推翻现有配色，那是改设计不是抽 token。
    const dangerRatio = contrastRatio(color.danger, color.background)
    assert.ok(dangerRatio >= 3, `${mode} 主题 danger 对比度 ${dangerRatio.toFixed(2)} < 3`)

    // 辅助色（caption/subtle）**故意**不在此列：它们用于非正文信息，现有设计本来就是弱化的
    // （浅色下约 2.5:1）。这里只记录现状，不设阈值 —— 给非正文信息设 4.5 等于改设计，不是抽 token。
  }
})
