// [layer: unit | 纯 Node（读三份真 CSS + 加载 .ts 生成器），无浏览器无网络 | 耗时: <1s]
// W10-07 任务 1：Design Tokens ↔ Web CSS 的**单一真源守卫**。
//
// 现状问题：`packages/design-tokens`（W8-15 建）是设计令牌真源，`src/app/theme.css` /
// `src/styles/reading.css` / `src/app/motion.css` 是 Web 端实际生效的 CSS 变量，两边靠人肉同步。
// W8-15 的测试只做了「生成值 → CSS 值」单向比对，**键集是两个方向都不闭合的**：
//   · token 多出一个名字，而 CSS 没声明 → 生成器吐出来的变量在浏览器里根本不存在（静默失效）；
//   · CSS 多出一个名字，而 token 没有 → 下次抽 token 一定漏掉它（这就是「两个真源」）。
// 本文件把两个方向都用**显式登记册**钉死，任何一侧新增/改名/删名都必须改登记册，否则红。
//
// 三条纪律（每条都有负向对照，只断言 happy path 不算数）：
//   1. 键集完全一致：CSS 的每个变量要么被某个 token 解释，要么在 `CSS_NON_TOKEN` 登记册里；
//      token 的每个变量要么在 CSS 里声明，要么在 `TOKEN_PENDING_CSS` 登记册里 —— 不留暗门。
//   2. 值逐条一致，且**先把单位归一**（`0.2s` ≡ `200ms`、`16px` ≡ `16 px`），
//      否则「同值不同写法」会被误判成红，红一多就会被注释掉。
//   3. 值本身来自**真 CSS 文件**（含 `var()` 链解析），不信生成器自报家门。
//
// 为什么没有直接「把缺的 17 个变量补进 CSS」：那是 `src/app/theme.css` 的改动，会让
// tests/unit/w8-15-design-tokens-ast.test.mjs 的 `EXPECTED_NEW_VARIABLES` 期望变空而变红，
// 那个文件不在本单写入范围。本单用登记册把差异锁成「17 条已知、逐条可数」，
// 落地后这里会**主动变红**提醒把登记册删掉（见 TOKEN_PENDING_CSS 的注释）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const webVars = await loadTsModule('packages/design-tokens/webVars.ts')
const tokens = await loadTsModule('packages/design-tokens/tokens.ts')
const barrel = await loadTsModule('packages/design-tokens/index.ts')

/* ── 三份真 CSS ────────────────────────────────────────────────────────── */

/** Web 端实际生效的变量全部来自这三份文件（与 w8-15 同一份清单，不许各写一套）。 */
const CSS_FILES = ['src/app/theme.css', 'src/styles/reading.css', 'src/app/motion.css']

const READ_CSS = () =>
  Object.fromEntries(CSS_FILES.map((file) => [file, readFileSync(path.join(ROOT, file), 'utf8')]))

const CSS_SOURCES = READ_CSS()

/* ── CSS 解析 ──────────────────────────────────────────────────────────── */

/** 去掉注释：注释里的 `{` `}` 会破坏按大括号切规则的逻辑。 */
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * 只取顶层规则。
 *
 * `@media`（含 `prefers-reduced-motion` 归零块）与 `@keyframes` 必须整块跳过：归零块里也写了
 * `--motion-duration-*: 0.01ms`，混进来会把正常值盖掉，比对就变成假红/假绿。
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

/** 规则体里拆声明：只留 `--*` 自定义属性；括号里的 `;` 不算分隔符。 */
const declarations = (body) => {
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

/**
 * 某个主题下「浏览器最终会看到」的变量表：`:root` + `body`，深色再加 `body[data-ds-dark-theme]`。
 *
 * 后写覆盖先写（与层叠一致）：theme.css 里 `body` 出现多次，后面的块就是覆盖点。
 */
const themeTable = (sources, mode) => {
  const table = new Map()
  for (const file of Object.keys(sources)) {
    for (const rule of topLevelRules(stripCssComments(sources[file]))) {
      const selector = rule.selector.replace(/\s+/g, ' ')
      const applies =
        selector === ':root' ||
        selector === 'body' ||
        (mode === 'dark' && selector === 'body[data-ds-dark-theme]')
      if (!applies) {
        continue
      }
      for (const [name, value] of declarations(rule.body)) {
        table.set(name, value)
      }
    }
  }
  return table
}

/**
 * 值归一：**先统一到同一单位，再比字面**。
 *
 * 为什么必须有这一步：token 侧时长是 `0.2s`（webVars 的 `seconds()`），motion.css 里是 `240ms`；
 * 一旦有人把某处改写成另一种等价写法，裸字符串比对会报「不一致」——那不是真不一致，
 * 而是一条会被人手动注释掉的红。颜色/字体族的差别只是空白，也在这里折叠。
 */
const normaliseValue = (raw) => {
  const value = String(raw).replace(/\s+/g, ' ').trim()
  const dimension = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(px|ms|s|%)?$/.exec(value)
  if (dimension) {
    const number = Number(dimension[1])
    const unit = dimension[2] ?? ''
    // 0.2 * 1000 在 IEEE754 下是 200.00000000000003，所以秒→毫秒必须 round
    if (unit === 's') return `${Math.round(number * 1000)}ms`
    if (unit === 'ms') return `${Math.round(number * 1000) / 1000}ms`
    if (unit === 'px') return `${Math.round(number * 1000) / 1000}px`
    return `${number}${unit}`
  }
  return value.replace(/\s*,\s*/g, ', ')
}

/** 解析 `var()` 链（含 fallback）。解析不到返回 undefined —— 「CSS 里没有这个变量」与「值不相等」要分开。 */
const resolveVariable = (name, table, seen = new Set()) => {
  if (seen.has(name) || !table.has(name)) {
    return undefined
  }
  seen.add(name)
  let missing = false
  const value = table
    .get(name)
    .replace(/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*))?\)/g, (_match, ref, fallback) => {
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
  return missing ? undefined : normaliseValue(value)
}

/* ── 登记册：两侧的已知差集 ─────────────────────────────────────────────── */

/**
 * CSS 里存在、但**故意不是 token** 的变量（91 条，深浅两套同一份）。
 *
 * 分三类，都不是「漏抽」：
 *   · `--dsw-static-*`（42 条）：调色板原始刻度。token 侧用的已经是解析后的语义色，
 *     把调色板搬进 token 等于把「色相」写进跨端契约，RN 侧还得再翻译一次。
 *   · `--dsw-alias-*` / `--dsw-specific-*` 的其余条目（28 条）：纯 Web 的层叠辅助
 *     （`-inverted` / `-fill` / `-hover` / `-skeleton` / 侧边栏），RN 侧没有对应概念。
 *   · 复合字体简写 `--dsw-font-markdown-*` / `--dsw-font-s-strong-*` / `--dsw-font-xs-*`
 *     （14 条）+ `--dsw-shadow-lv3` + `--ds-reading-line-scale`：前两类是 `var()` 拼出来的
 *     简写（拆成 token 会丢掉「改一档阅读设置」的单点入口），后两个是倍的乘数与阴影。
 *
 * 这份清单**必须逐条枚举**，不许写成前缀通配：写成 `--dsw-alias-*` 就等于给以后新加的
 * alias 变量开了一张永久免检通行证，键集守卫会当场空转。
 */
const CSS_NON_TOKEN = [
  '--ds-reading-line-scale',
  '--dsw-alias-bg-skeleton',
  '--dsw-alias-border-inverted',
  '--dsw-alias-border-l2-darkmode-thin',
  '--dsw-alias-brand-primary-invert',
  '--dsw-alias-button-contrast-fill',
  '--dsw-alias-button-elevated-fill',
  '--dsw-alias-button-ghost-active-border',
  '--dsw-alias-button-ghost-active-fill',
  '--dsw-alias-button-ghost-active-hover',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-button-primary-hover',
  '--dsw-alias-interactive-bg-active',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-hover-accent',
  '--dsw-alias-interactive-bg-hover-danger',
  '--dsw-alias-label-dimmed',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-primary-inverted',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-markdown-citation',
  '--dsw-alias-markdown-code-block-banner',
  '--dsw-alias-markdown-placeholder',
  '--dsw-alias-markdown-tag',
  '--dsw-alias-state-error-secondary',
  '--dsw-alias-toast-bg',
  '--dsw-alias-tooltip-bg',
  '--dsw-font-markdown-base',
  '--dsw-font-markdown-base-strong',
  '--dsw-font-markdown-code',
  '--dsw-font-markdown-code-block',
  '--dsw-font-markdown-h1',
  '--dsw-font-markdown-h2',
  '--dsw-font-markdown-h3',
  '--dsw-font-markdown-h4',
  '--dsw-font-markdown-small',
  '--dsw-font-markdown-small-strong',
  '--dsw-font-markdown-table',
  '--dsw-font-markdown-table-head',
  '--dsw-font-s-strong-14',
  '--dsw-font-xs-13',
  '--dsw-shadow-lv3',
  '--dsw-specific-input-major',
  '--dsw-specific-login-input',
  '--dsw-specific-menu',
  '--dsw-specific-selector',
  '--dsw-specific-sidebar-fill',
  '--dsw-specific-sidebar-nav-item-active-accent',
  '--dsw-specific-sidebar-nav-item-hover',
  '--dsw-static-amber-100',
  '--dsw-static-amber-400',
  '--dsw-static-amber-500',
  '--dsw-static-amber-600',
  '--dsw-static-amber-900',
  '--dsw-static-blue-100',
  '--dsw-static-blue-200',
  '--dsw-static-blue-300',
  '--dsw-static-blue-400',
  '--dsw-static-blue-450',
  '--dsw-static-blue-50',
  '--dsw-static-blue-500',
  '--dsw-static-blue-600',
  '--dsw-static-blue-800',
  '--dsw-static-blue-900',
  '--dsw-static-green-100',
  '--dsw-static-green-400',
  '--dsw-static-green-500',
  '--dsw-static-green-900',
  '--dsw-static-neutral-100',
  '--dsw-static-neutral-300',
  '--dsw-static-neutral-550',
  '--dsw-static-neutral-850',
  '--dsw-static-neutral-bluish-00',
  '--dsw-static-neutral-bluish-100',
  '--dsw-static-neutral-bluish-1000',
  '--dsw-static-neutral-bluish-150',
  '--dsw-static-neutral-bluish-200',
  '--dsw-static-neutral-bluish-300',
  '--dsw-static-neutral-bluish-400',
  '--dsw-static-neutral-bluish-50',
  '--dsw-static-neutral-bluish-60',
  '--dsw-static-neutral-bluish-600',
  '--dsw-static-neutral-bluish-700',
  '--dsw-static-neutral-bluish-75',
  '--dsw-static-neutral-bluish-750',
  '--dsw-static-neutral-bluish-800',
  '--dsw-static-neutral-bluish-850',
  '--dsw-static-neutral-bluish-900',
  '--dsw-static-neutral-bluish-950',
  '--dsw-static-red-400',
  '--dsw-static-red-600',
]

/**
 * token 侧已生成、但三份 CSS **还没声明**的变量（17 条，深浅两套同一份）。
 *
 * 全部是 `--ds-space-*` / `--ds-radius-*` / `--ds-code-*` / `--ds-inline-code-*` 这批新刻度：
 * Web 侧现状没有间距 / 圆角 / 代码字号变量，生成它们不覆盖任何既有声明，也就不改观感。
 *
 * **把 CSS 补上是更好的终局**，但那要改 `src/app/theme.css`，并同步改
 * tests/unit/w8-15-design-tokens-ast.test.mjs 里「新增变量清单 == 这 17 条」的期望 ——
 * 那个文件不在本单写入范围。所以这里把差异登记成**可数的 17 条**：
 * 谁哪天把 CSS 补上，这条断言会立刻红，提示把登记册删空（红，而不是悄悄放过）。
 */
const TOKEN_PENDING_CSS = [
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

/* ── 比对器 ────────────────────────────────────────────────────────────── */

/**
 * 一次完整审计。返回的每一项都能被单独断言，也能被负向对照复现：
 *
 *   · `mismatches`：同名变量两侧值不等（观感会变）——必须空；
 *   · `unresolved`：CSS 里某个变量的 `var()` 链断了（引用了一个表里没有的名字）——必须空，
 *     这条顺手把「改名只改了一半」也拦住了；
 *   · `pending`：token 有、CSS 没有的名字（排序）——必须等于登记册；
 *   · `undeclared`：CSS 有、token 没有的名字（排序）——必须等于登记册；
 *   · `coveredKeys`：CSS 这一主题下全部变量名（排序），键集一致性的左侧。
 */
const auditParity = (sources, mode) => {
  const entries = webVars.cssVariableEntries(tokens.tokensByMode[mode])
  const tokenKeys = entries.map((entry) => entry.name)
  const tokenSet = new Set(tokenKeys)
  assert.equal(tokenSet.size, tokenKeys.length, `生成器吐了重名变量：${tokenKeys.join(',')}`)

  const table = themeTable(sources, mode)
  const mismatches = []
  const unresolved = []
  for (const name of [...table.keys()].sort()) {
    if (resolveVariable(name, table) === undefined) {
      unresolved.push(name)
    }
  }
  for (const entry of entries) {
    if (!table.has(entry.name)) {
      continue
    }
    const cssValue = resolveVariable(entry.name, table)
    if (cssValue === undefined) {
      continue
    }
    if (cssValue !== normaliseValue(entry.value)) {
      mismatches.push({ name: entry.name, token: normaliseValue(entry.value), css: cssValue })
    }
  }

  return {
    mismatches,
    unresolved,
    tokenKeys: [...tokenKeys].sort(),
    coveredKeys: [...table.keys()].sort(),
    pending: tokenKeys.filter((name) => !table.has(name)).sort(),
    undeclared: [...table.keys()].filter((name) => !tokenSet.has(name)).sort(),
  }
}

/** 只改一份 CSS 的内容，其余不变（负向对照用；真文件一个字都不动）。 */
const withCssEdit = (file, from, to) => {
  const sources = { ...CSS_SOURCES }
  assert.ok(sources[file].includes(from), `注入点没命中（CSS 被改过结构？）：${file} :: ${from}`)
  sources[file] = sources[file].replace(from, to)
  return sources
}

/* ── 1. 主守卫：键集 + 值 ───────────────────────────────────────────────── */

test('W10-07 单一真源：token 与三份真 CSS 的键集完全一致、值逐条一致（深浅各一遍）', () => {
  for (const mode of ['light', 'dark']) {
    const report = auditParity(CSS_SOURCES, mode)

    assert.deepEqual(
      report.mismatches,
      [],
      `${mode} 主题下 token 与 CSS 值不一致（Web 观感会变）：${JSON.stringify(report.mismatches)}`
    )
    assert.deepEqual(report.unresolved, [], `${mode} 主题下 CSS 里有断掉的 var() 引用：${report.unresolved.join(', ')}`)

    // 键集完全一致 = CSS 的每个名字都被「token」或「登记册」解释，且各自不重叠
    assert.deepEqual(
      report.undeclared,
      [...CSS_NON_TOKEN].sort(),
      `${mode} 主题下 CSS 出现未登记的变量（要么补 token，要么写进 CSS_NON_TOKEN 并说明理由）：` +
        JSON.stringify(report.undeclared.filter((name) => !CSS_NON_TOKEN.includes(name)))
    )
    assert.deepEqual(
      report.pending,
      [...TOKEN_PENDING_CSS].sort(),
      `${mode} 主题下 token 与 CSS 的新增变量差集变了：` +
        JSON.stringify(report.pending.filter((name) => !TOKEN_PENDING_CSS.includes(name)))
    )

    const declaredTokenKeys = report.tokenKeys.filter((name) => !TOKEN_PENDING_CSS.includes(name))
    assert.deepEqual(
      report.coveredKeys,
      [...declaredTokenKeys, ...CSS_NON_TOKEN].sort(),
      `${mode} 主题下的键集不等于「已声明的 token + 登记的非 token 变量」`
    )
    // 两条登记册不许互相渗透：一个名字不能既当 token 又当「故意不是 token」
    assert.deepEqual(declaredTokenKeys.filter((name) => CSS_NON_TOKEN.includes(name)), [])
    assert.deepEqual(
      TOKEN_PENDING_CSS.filter((name) => report.coveredKeys.includes(name)),
      [],
      'TOKEN_PENDING_CSS 里有名字其实已在 CSS 中声明 —— 登记册过期了，应当删掉'
    )
  }
})

test('W10-07 单位归一：同值不同写法（0.2s / 200ms）不算不一致，真不同才算', () => {
  // 归一器自己先自证：等价写法归一后相同，不等价必须不同
  assert.equal(normaliseValue('0.2s'), normaliseValue('200ms'))
  assert.equal(normaliseValue('0.3s'), '300ms')
  assert.equal(normaliseValue('  240ms '), '240ms')
  assert.equal(normaliseValue('16px'), '16px')
  assert.equal(normaliseValue('rgba(0,0,0,0.04)'), normaliseValue('rgba(0, 0, 0, 0.04)'))
  assert.notEqual(normaliseValue('0.3s'), normaliseValue('200ms'))
  assert.notEqual(normaliseValue('16px'), normaliseValue('17px'))
  // 浮点陷阱：0.2 * 1000 === 200.00000000000003，不做 round 就会假红
  assert.equal(normaliseValue('0.2s'), '200ms')

  // 真实场景：token 侧写 0.2s，把 CSS 改写成等价的 200ms，比对必须仍然绿
  const equivalent = withCssEdit('src/app/theme.css', '  --ds-transition-duration: 0.2s;', '  --ds-transition-duration: 200ms;')
  assert.deepEqual(auditParity(equivalent, 'light').mismatches, [], '等价单位写法不该被判成不一致')
  // 对照：换成 201ms 就必须红（证明上一条不是因为「什么都不比」）
  const changed = withCssEdit('src/app/theme.css', '  --ds-transition-duration: 0.2s;', '  --ds-transition-duration: 201ms;')
  assert.equal(auditParity(changed, 'light').mismatches.length, 1)
  assert.equal(auditParity(changed, 'light').mismatches[0].name, '--ds-transition-duration')
})

/* ── 2. 负向对照：改值 / 删键 / 多键 / 只脏深色 ─────────────────────────── */

test('W10-07 负向对照：改一个 CSS 变量值 → 恰好一条不一致，且点出变量名与两侧值', () => {
  assert.deepEqual(auditParity(CSS_SOURCES, 'light').mismatches, [], '真文件本来是绿的，注入前先确认')

  const sources = withCssEdit('src/app/theme.css', '  --ds-control-height-m: 36px;', '  --ds-control-height-m: 40px;')
  const report = auditParity(sources, 'light')
  assert.equal(report.mismatches.length, 1, `改一个值应当恰好报一条：${JSON.stringify(report.mismatches)}`)
  assert.deepEqual(report.mismatches[0], { name: '--ds-control-height-m', token: '36px', css: '40px' })

  // 还原（同一个比对器、未注入的源）必须回到绿 —— 证明红来自注入而不是别的噪声
  assert.deepEqual(auditParity(CSS_SOURCES, 'light').mismatches, [])
})

test('W10-07 负向对照：删一个 CSS 键 → 差集登记册对不上，键集守卫必须红', () => {
  const sources = withCssEdit('src/app/theme.css', '  --ds-ease-in-out: cubic-bezier(0.4, 0, 0.2, 1);\n', '')
  const report = auditParity(sources, 'light')
  assert.ok(report.pending.includes('--ds-ease-in-out'), `删掉的键必须落进「token 有 / CSS 没有」：${report.pending.join(',')}`)
  assert.notDeepEqual(report.pending, [...TOKEN_PENDING_CSS].sort(), '登记册必须因此对不上（这正是红点）')
  assert.notDeepEqual(
    report.coveredKeys,
    [...report.tokenKeys.filter((name) => !TOKEN_PENDING_CSS.includes(name)), ...CSS_NON_TOKEN].sort(),
    '键集也必须因此对不上'
  )
})

test('W10-07 负向对照：CSS 多出一个未登记的变量（含新前缀）→ 键集守卫必须红', () => {
  const sources = { ...CSS_SOURCES }
  sources['src/app/motion.css'] = `${sources['src/app/motion.css']}\n:root {\n  --ds-space-huge: 64px;\n}\n`
  const report = auditParity(sources, 'light')
  assert.ok(report.undeclared.includes('--ds-space-huge'), '新变量必须出现在「CSS 有 / token 没有」里')
  assert.notDeepEqual(report.undeclared, [...CSS_NON_TOKEN].sort())
  assert.equal(report.mismatches.length, 0, '新增变量本身不该被报成值不一致（两类问题要分清）')
})

test('W10-07 负向对照：只脏深色块时，浅色必须不红（两张表不许混用）', () => {
  const sources = withCssEdit(
    'src/app/theme.css',
    '  --dsw-alias-bg-base: var(--dsw-static-neutral-bluish-950);',
    '  --dsw-alias-bg-base: var(--dsw-static-neutral-bluish-900);'
  )
  const dark = auditParity(sources, 'dark')
  assert.equal(dark.mismatches.length, 1, JSON.stringify(dark.mismatches))
  assert.deepEqual(dark.mismatches[0], {
    name: '--dsw-alias-bg-base',
    token: 'rgb(21, 21, 23)',
    css: 'rgb(27, 27, 28)',
  })
  assert.deepEqual(auditParity(sources, 'light').mismatches, [], '浅色块没被改，不该跟着红')
})

/* ── 3. 往返：生成器产物过一遍本测试的解析器 ────────────────────────────── */

test('W10-07 往返：生成器吐的样式表被本解析器读回后，键集与值仍然逐条相等', () => {
  const generated = { 'generated.css': webVars.generateWebStylesheet() }

  for (const mode of ['light', 'dark']) {
    const report = auditParity(generated, mode)
    const tokenKeys = webVars.cssVariableEntries(tokens.tokensByMode[mode]).map((entry) => entry.name).sort()
    assert.deepEqual(report.coveredKeys, tokenKeys, `${mode}：生成器应当声明自己吐出的每个变量`)
    assert.deepEqual(report.pending, [], `${mode}：往返之后不该还有「没进 CSS」的 token`)
    assert.deepEqual(report.mismatches, [], `${mode}：往返值必须相等`)
    assert.deepEqual(report.unresolved, [], `${mode}：生成器不该产出断链的 var()`)
  }

  // 桶文件（index.ts）与 webVars.ts 必须是同一份实现：两个入口各给一套值 = 又造了一个真源
  assert.equal(barrel.generateWebStylesheet(), webVars.generateWebStylesheet())
})
