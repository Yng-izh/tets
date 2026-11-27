// [layer: unit | 依赖: 无（纯 Node，零浏览器；组件只做源码扫描） | 耗时: <1s]
//
// W10-05：`copyText()` 在 W9-05 之后**拒绝即抛**（`ClipboardAudioError('denied')`），
// 但 12 处调用点还按旧契约写 —— 两种旧写法都坏得很安静：
//
//   1. `if (!(await copyText(x))) { 失败提示 }` —— 失败分支是**死代码**（永远拿不到 false），
//      剪贴板被拒时 UI 什么都不说，用户以为复制好了；
//   2. `void copyText(x)` / `.then((ok) => !ok && ...)` —— 抛出的 rejection 没人接，
//      变成未处理的 Promise rejection（WebView 里就是一条 `Uncaught (in promise)`）。
//
// 五组断言（每组都配负向对照：注入违规必须红、还原必须绿）：
//   [A] 真源码树（`src/components/**` + `src/app/**`）里两种旧写法**一处都不许有**；
//   [B] 每个 `copyText(...)` 调用点都在 `try { ... } catch { ... }` 内（或 `.catch(...)` 链上），
//       且 catch 体里真的调了提示（`showToast` / `douyinCopyToast` / `setCopyState('failed')` / `setCopied(null)`）
//       —— 这是「组件路径走失败提示而不是崩」的可静态证伪部分（.tsx 需要 JSX 变换，Node 侧拿不到组件实例，
//       所以按 WP 文本允许的退化形态：调用点被 try/catch 包裹 + 提示函数被调用）；
//   [C] 行为：注入「拒绝即抛」的假剪贴板端口，`copyText` 必须抛 `ClipboardAudioError('denied')` 而**不是**返回 false；
//       成功端口恒 true —— 对外契约（拒绝即抛、不返回 boolean）不许被改回去；
//   [D] 真实组件逻辑（`douyinCopyToast`）：失败映射到 `copyFailed` 失败文案而不是「已复制」；
//   [E] 负向对照：把某处改回 `void copyText(x)` / 去掉 try 的 `const ok = await copyText(x)`，[A][B] 必须变红。

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

// ───────────────────────── 源码扫描（可复用于负向对照） ─────────────────────────

const SRC_ROOTS = ['src/components', 'src/app']
const CODE_EXT = /\.(ts|tsx)$/

/**
 * 逐字符分类：`code` / `comment` / `string`。
 *
 * 为什么要自己判：「旧写法」的字符串会出现在注释里（本仓的注释习惯就是引用旧代码），
 * 而裸字符串里的 `{` `}` `(` 会让括号配对崩掉。所以扫描只认 `code` 字符，
 * 注释里的引用不算违规 —— 但代码里只要真出现一次就红。
 */
const classify = (source) => {
  const mask = new Array(source.length).fill('code')
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') {
        mask[i] = 'comment'
        i += 1
      }
    } else if (ch === '/' && source[i + 1] === '*') {
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        mask[i] = 'comment'
        i += 1
      }
      // 收尾的 `*/`（共 2 字符；文件被截断时下标越界写入无害）
      mask[i] = 'comment'
      mask[i + 1] = 'comment'
      i += 2
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      mask[i] = 'string'
      i += 1
      while (i < source.length) {
        if (source[i] === '\\') {
          mask[i] = 'string'
          mask[i + 1] = 'string'
          i += 2
        } else if (source[i] === quote) {
          mask[i] = 'string'
          i += 1
          break
        } else {
          mask[i] = 'string'
          i += 1
        }
      }
    } else {
      i += 1
    }
  }
  return mask
}

/**
 * 把某些类别的字符抹成空格（保留换行 → 下标、行号与原文一一对应）。两种用途：
 *   - `keepStrings: false` —— 旧写法扫描 / 括号配对：字符串里的 `void copyText(`、`{` 都不算数；
 *   - `keepStrings: true`  —— 「catch 里有没有调提示」：`showToast({ key: 'copyFailed' })` 的
 *     **字符串参数就是证据**，抹掉就查不出来了（注释仍然不算数）。
 */
const rebuild = (source, mask, keepStrings) => {
  let out = ''
  for (let i = 0; i < source.length; i += 1) {
    const kind = mask[i]
    const drop = kind === 'comment' || (kind === 'string' && !keepStrings)
    out += !drop ? source[i] : source[i] === '\n' ? '\n' : ' '
  }
  return out
}

const codeOnly = (source, mask) => rebuild(source, mask, false)
const withoutComments = (source, mask) => rebuild(source, mask, true)

const lineOf = (source, index) => source.slice(0, index).split('\n').length

/** `{ ... }` 配对 + 块类型（`try` / `catch` / `other`），用于回答「这个调用点在 try 里吗」 */
const blockSpans = (code) => {
  const spans = []
  const stack = []
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]
    if (ch === '{') {
      const before = code.slice(Math.max(0, i - 60), i)
      const kind = /\btry\s*$/.test(before)
        ? 'try'
        : /\bcatch\s*(\([^()]*\))?\s*$/.test(before)
          ? 'catch'
          : 'other'
      const node = { open: i, close: -1, kind, parent: stack[stack.length - 1] ?? null }
      spans.push(node)
      stack.push(node)
    } else if (ch === '}') {
      const node = stack.pop()
      if (node !== undefined) {
        node.close = i
      }
    }
  }
  return spans
}

/** 提示的最小可证伪集合：catch 体里必须出现其中之一（`type: 'error'` 之类的细节不在这里钉） */
const PROMPT = /showToast|douyinCopyToast|setCopyState\(\s*'failed'\s*\)|setCopied\(\s*null\s*\)/

/** 旧写法的字面形态（只扫 code 字符，注释里的引用不算） */
const LEGACY_PATTERNS = [
  {
    rule: 'legacy-boolean-check',
    re: /!\s*\(\s*await\s+copyText\s*\(/g,
    detail: '把 copyText 的返回值当布尔判断 —— 失败分支是死代码（失败必然抛，不会回 false）',
  },
  {
    rule: 'legacy-not-await',
    re: /!\s*await\s+copyText\s*\(/g,
    detail: '同上（不带括号的 `!await` 写法）',
  },
  {
    rule: 'legacy-floating-promise',
    re: /\bvoid\s+copyText\s*\(/g,
    detail: '`void copyText(x)` 丢弃了 Promise —— 拒绝即抛时变成未处理的 rejection',
  },
  {
    rule: 'legacy-then-chain',
    re: /copyText\s*\([^;]*?\)\s*\.then\s*\(\s*\(\s*\w+\s*\)\s*=>\s*!\s*\w+/g,
    detail: '`.then((ok) => !ok && ...)` —— 失败分支是死代码，且 rejection 没人接',
  },
]

/**
 * 扫一段源码，返回违规清单 + 调用点清单（**纯函数**，负向对照直接喂改坏的文本）。
 *
 * `file` 只用于报错定位。
 */
const auditSource = (file, source) => {
  const mask = classify(source)
  const code = codeOnly(source, mask)
  const literal = withoutComments(source, mask)
  const violations = []
  const callSites = []

  for (const { rule, re, detail } of LEGACY_PATTERNS) {
    re.lastIndex = 0
    let match = re.exec(code)
    while (match !== null) {
      violations.push({ file, line: lineOf(source, match.index), rule, detail })
      match = re.exec(code)
    }
  }

  const spans = blockSpans(code)
  const callRe = /\bcopyText\s*\(/g
  let match = callRe.exec(code)
  while (match !== null) {
    const start = match.index
    const openParen = start + match[0].length - 1
    let depth = 0
    let closeParen = -1
    for (let i = openParen; i < code.length; i += 1) {
      if (code[i] === '(') depth += 1
      else if (code[i] === ')') {
        depth -= 1
        if (depth === 0) {
          closeParen = i
          break
        }
      }
    }
    const line = lineOf(source, start)
    const before = code.slice(Math.max(0, start - 24), start)
    const after = closeParen === -1 ? '' : code.slice(closeParen + 1, closeParen + 24)
    // 属性调用（`obj.copyText(`）与声明都不算调用点；本仓写法是裸导入，出现即视为调用
    const dotCall = /\.\s*$/.test(before)
    if (!dotCall) {
      const awaited = /await\s*$/.test(before)
      const chained = /^\s*\.\s*catch\s*\(/.test(after)
      const trySpan = spans
        .filter((span) => span.kind === 'try' && span.open < start && (span.close === -1 || closeParen < span.close))
        .sort((a, b) => b.open - a.open)[0]
      const catchSpan =
        trySpan === undefined
          ? undefined
          : spans
              .filter(
                (span) =>
                  span.kind === 'catch' &&
                  span.parent === trySpan.parent &&
                  span.open > trySpan.close &&
                  /^\s*catch\b/.test(code.slice(trySpan.close + 1, span.open))
              )
              .sort((a, b) => a.open - b.open)[0]
      const catchBody = catchSpan === undefined ? '' : literal.slice(catchSpan.open + 1, catchSpan.close)
      const prompts = PROMPT.test(catchBody)

      callSites.push({ file, line, awaited, chained, inTry: trySpan !== undefined, prompts })

      if (!awaited && !chained) {
        violations.push({
          file,
          line,
          rule: 'unhandled-promise',
          detail:
            '调用点既没有 await 也没有 .catch —— 拒绝即抛时是未处理的 Promise rejection（旧 `void copyText(x)` 一类写法）',
        })
      } else if (trySpan === undefined && !chained) {
        violations.push({
          file,
          line,
          rule: 'not-in-try',
          detail: '调用点不在 try 块内，也没有 .catch —— 剪贴板被拒时异常会浮出事件回调',
        })
      } else if (trySpan !== undefined && !prompts) {
        violations.push({
          file,
          line,
          rule: 'silent-catch',
          detail: 'catch 体里没有失败提示（showToast / douyinCopyToast / 失败态 setter）—— 失败会静默',
        })
      }
    }
    match = callRe.exec(code)
  }

  return { violations, callSites }
}

/** 递归收集 `src/components/**` + `src/app/**` 下的 `.ts/.tsx`（相对仓库根，POSIX 分隔符） */
const collectSources = () => {
  const files = []
  const walk = (relative) => {
    for (const entry of readdirSync(path.join(ROOT, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        walk(child)
      } else if (CODE_EXT.test(entry.name)) {
        files.push(child)
      }
    }
  }
  for (const root of SRC_ROOTS) {
    walk(root)
  }
  return files.sort()
}

const readSource = (file) => readFileSync(path.join(ROOT, file), 'utf8')

/** 本包点名的 9 个组件（12 处调用点）：少扫到一个文件就等于少保护一处，所以钉住名单 */
const EXPECTED_FILES = [
  'src/app/ErrorBoundary.tsx',
  'src/components/markdown/CodeBlock.tsx',
  'src/components/messages/CopyButton.tsx',
  'src/components/settings/AppUpdateField.tsx',
  'src/components/settings/FeedbackDialog.tsx',
  'src/components/settings/OursServicesDialog.tsx',
  'src/components/settings/PaymentRecordsDialog.tsx',
  'src/components/settings/PaymentTrailDialog.tsx',
  'src/components/settings/SettingsDialog.tsx',
]

// ───────────────────────── [A][B] 真源码树 ─────────────────────────

const audited = collectSources().map((file) => ({ file, ...auditSource(file, readSource(file)) }))
const allSites = audited.flatMap((entry) => entry.callSites)
const allViolations = audited.flatMap((entry) => entry.violations)

test('[A] 组件/应用层不再有 `!(await copyText(...))` / `void copyText(...)` 两种旧写法', () => {
  const legacy = allViolations.filter((violation) => violation.rule.startsWith('legacy-'))
  assert.deepEqual(
    legacy,
    [],
    `发现旧写法（行号见下）：\n${legacy.map((v) => `  ${v.file}:${v.line} ${v.rule} — ${v.detail}`).join('\n')}`
  )
  // 负向对照：扫描器不是「怎么都绿」——同样的文本里塞一处旧写法，必须红（见 [E]）
  assert.ok(audited.length >= 100, `扫描范围异常：只扫到 ${audited.length} 个文件`)
})

test('[B] 12 处调用点全部在 try 块内（或 .catch 链上），且 catch 里有失败提示', () => {
  assert.ok(
    allSites.length >= 12,
    `copyText 调用点只找到 ${allSites.length} 处，少于本包的 12 处 —— 扫描规则或源码结构变了`
  )
  const coveredFiles = new Set(allSites.map((site) => site.file))
  for (const file of EXPECTED_FILES) {
    assert.ok(coveredFiles.has(file), `名单里的 ${file} 没有扫到任何 copyText 调用点`)
  }
  assert.deepEqual(
    allViolations,
    [],
    `调用点违规：\n${allViolations.map((v) => `  ${v.file}:${v.line} ${v.rule} — ${v.detail}`).join('\n')}`
  )
  for (const site of allSites) {
    assert.ok(
      site.inTry ? site.prompts : site.chained,
      `${site.file}:${site.line} 既没有 try/catch 提示也没有 .catch`
    )
  }
  console.log(`    扫描 ${audited.length} 个文件 / ${allSites.length} 处 copyText 调用点（全部 try/catch + 失败提示）`)
})

// ───────────────────────── [E] 负向对照 ─────────────────────────

test('[E] 负向对照：把调用点改回 `void copyText(x)`，[A] 必须变红', () => {
  const file = 'src/components/messages/CopyButton.tsx'
  const original = readSource(file)
  const broken = original.replace(
    /try \{\n(\s*)await copyText\(text\)\n\s*\} catch \{[\s\S]*?\n(\s*)\}/,
    (block, _indent, _tail) => block.replace(/await copyText\(text\)/, 'void copyText(text)')
  )
  assert.notEqual(broken, original, '负向对照没生效：替换没命中（源码结构变了，检查用例）')

  const { violations, callSites } = auditSource(file, broken)
  assert.ok(callSites.length >= 1, '改坏之后仍然要能找到调用点（否则这条负向对照是假的）')
  assert.ok(
    violations.some((violation) => violation.rule === 'legacy-floating-promise' || violation.rule === 'unhandled-promise'),
    `改回 void 之后必须报 floating-promise/unhandled-promise，实际：${JSON.stringify(violations)}`
  )
  // 还原（内存里，不动文件）后必须重新变绿
  assert.deepEqual(auditSource(file, original).violations, [], '还原原文件后必须重新是 0 违规')
})

test('[E] 负向对照：去掉 try、改回「把返回值当布尔用」，[A][B] 必须变红', () => {
  const file = 'src/components/markdown/CodeBlock.tsx'
  const original = readSource(file)
  const broken = original.replace(
    /try \{\n\s*await copyText\(code\)\n\s*\} catch \{[\s\S]*?\n\s*\}/,
    "if (!(await copyText(code))) {\n            showToast({ key: 'copyFailed' })\n            return\n          }"
  )
  assert.notEqual(broken, original, '负向对照没生效：替换没命中（源码结构变了，检查用例）')

  const { violations } = auditSource(file, broken)
  const rules = violations.map((violation) => violation.rule)
  assert.ok(
    rules.includes('legacy-boolean-check') && rules.includes('not-in-try'),
    `旧布尔契约必须同时命中 legacy-boolean-check + not-in-try，实际：${JSON.stringify(rules)}`
  )
  assert.deepEqual(auditSource(file, original).violations, [], '还原原文件后必须重新是 0 违规')
})

// ───────────────────────── [C] 对外契约：拒绝即抛 ─────────────────────────

const clipboard = await loadTsModule('src/utils/clipboard.ts')
const { ClipboardAudioError } = await loadTsModule('src/infrastructure/platform/clipboardAudioPort.ts')

const probe = async (run) => {
  try {
    return { rejected: false, value: await run() }
  } catch (error) {
    return { rejected: true, error, value: undefined }
  }
}

const capability = { clipboard: { status: 'ok' }, audio: { status: 'ok' } }

/** 假剪贴板端口：`mode: 'denied'` 就是手机上「剪贴板被拒」的真实现场 */
const fakePort = (mode) => ({
  capability: () => capability,
  writeText: async () => {
    if (mode === 'denied') {
      throw new ClipboardAudioError('denied', 'clipboard write denied')
    }
  },
  readText: async () => '',
  playCue: async () => {},
})

test('[C] 剪贴板被拒时 copyText 抛 `ClipboardAudioError(denied)`，绝不返回 false', async () => {
  const denied = await probe(() => clipboard.copyText('hello', fakePort('denied')))
  assert.equal(denied.rejected, true, '拒绝必须抛，不能 resolve —— 返回 false 的旧契约就是假成功')
  assert.equal(denied.error.name, 'ClipboardAudioError')
  assert.equal(denied.error.kind, 'denied')
  assert.notEqual(denied.value, false, '绝不能把失败降级成 `false` 返回值')

  // 成功路径：恒 true（返回值类型没变，只是失败不再有这个分支）
  const okRun = await probe(() => clipboard.copyText('hello', fakePort('ok')))
  assert.equal(okRun.rejected, false)
  assert.equal(okRun.value, true)

  // 契约也钉在实现里：抄底 `return false` 就红（注释里提到旧写法不算 —— 只看代码）
  const source = readSource('src/utils/clipboard.ts')
  const code = withoutComments(source, classify(source))
  assert.ok(!/return\s+false/.test(code), 'clipboard.ts 里不许再出现 `return false`（假成功退路）')
  assert.ok(/await\s+port\.writeText\(text\)/.test(code), 'copyText 必须委托 ClipboardAudioPort.writeText')
})

// ───────────────────────── [D] 组件侧的失败映射 ─────────────────────────

test('[D] 真实组件逻辑：复制失败映射到 `copyFailed` 文案，不是「已复制」', async () => {
  const { douyinCopyToast } = await loadTsModule('src/components/settings/douyinAccount.ts')
  const failure = douyinCopyToast(false)
  const success = douyinCopyToast(true)

  assert.equal(failure.key, 'copyFailed', '失败必须落到通用「复制失败」文案')
  assert.equal(failure.type, 'error')
  assert.notEqual(success.key, 'copyFailed', '负向对照：成功路径不能被误报成失败')
  assert.equal(success.key, 'settingDouyinCopied')
})

// ───────────────────────── [F] 挂载真组件：拒绝即抛 → 失败提示而不是崩 ─────────────────────────
//
// [B] 只证明「调用点被 try/catch 包裹 + 提示函数被调用」是**文本**级别的。这一段把它变成行为：
// 用域 6/7 的组件夹具（真 `OursServicesDialog.tsx` + mini-react + 假传输）挂载真组件，
// 把 `src/utils/clipboard.ts` 换成一个**拒绝即抛**的替身（抛 `name = 'ClipboardAudioError'`,
// `kind = 'denied'`，等价于真端口在手机上被拒时的形状），然后点「复制设备码」：
//   · 必须出现 `copyFailed` 轻提示（而不是什么都没发生）；
//   · 按钮**不能**变成「设备码已复制」（那就是旧契约留下的假成功）；
//   · 点击本身不能抛 —— 组件路径不许因为一个剪贴板拒绝就炸。
//
// 为什么替身要自己写：夹具自带的剪贴板替身还是**旧契约**（失败 `return false`），
// 对着它跑只会验证到「false 被当成成功」这一条错答案 —— 已写进 W10-05 报告的越界发现。
const { createHarness, TRANSPORT } = await import('../fixtures/domain06-07/harness.mjs')
const { inlineModule, fixtureUrl } = await import('../helpers/dom-env.mjs')

const harness = createHarness()

/**
 * 拒绝即抛的剪贴板替身（+ 把轻提示记成 `key`，方便断言「提示的是哪一句」）。
 * `export *` 打底、本地导出覆盖：夹具里其余替身（Button / Modal / 传输…）照旧生效。
 */
const deniedClipboardStub = inlineModule(`
export * from '${fixtureUrl('domain06-07/stubs/app-stubs.mjs')}'
export const showToast = (message) => {
  const key = typeof message === 'string' ? message : String(message?.key ?? message)
  globalThis.__domain0607.toasts.push(key)
}
export const copyText = async (text) => {
  globalThis.__domain0607.copied.push(String(text))
  if (globalThis.__domain0607.copyFails === true) {
    const error = new Error('clipboard write denied')
    error.name = 'ClipboardAudioError'
    error.kind = 'denied'
    throw error
  }
  return true
}
`)

/**
 * 后装一个**只认这两条说明符**的 resolve 钩子（Node 的 resolve 链是后进先出，所以它跑在夹具那层之前）。
 *
 * 关键：这里**不能**再用 `installTsResolve()` —— 它自己会把 `.js` 解析成 `.ts` 并 short-circuit，
 * 于是夹具那层的替身映射根本看不到这个说明符（实测后果：真的 `toastState.ts` / `apiConfig.ts` 被加载，
 * 连带把真 `zustand` 拖进来，报 `react` 没有 default 导出）。所以这里只处理「组件 → 剪贴板 / 轻提示」，
 * 其余一律 `nextResolve` 交回夹具与基础 `.js→.ts` 解析。
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromComponent = String(context?.parentURL ?? '').includes('/src/components/')
    const isClipboard = specifier.endsWith('utils/clipboard.js')
    const isToast = specifier.endsWith('base/toastState.js')
    if (!fromComponent || (!isClipboard && !isToast)) {
      return nextResolve(specifier, context)
    }
    return { url: deniedClipboardStub, shortCircuit: true }
  },
})

const { OursServicesRow } = await harness.importSource('src/components/settings/OursServicesDialog.tsx')
const { DEVICE_ID_STORAGE_KEY } = await harness.importSource('src/services/invite/device.ts')
const { zh } = await harness.importSource('src/i18n/zh.ts')

const MOUNT_DEVICE = 'd-77777777777777777777777777777777'
const MOUNT_KEY = 'sk-ours-w10-05-0011223344556677'

/** 挂载前的最小现场：设备码已存本地、渠道是我们的、/me 回显同一个 device_id */
const prepareRow = ({ copyFails }) => {
  const ctx = harness.ctx
  ctx.reset()
  ctx.apiKey = MOUNT_KEY
  ctx.oursOpen = true
  ctx.copyFails = copyFails
  globalThis.localStorage.setItem(DEVICE_ID_STORAGE_KEY, MOUNT_DEVICE)
  ctx.reply((request) =>
    TRANSPORT.json(200, {
      invite_code: 'K3M9QW2P',
      invited_count: 0,
      max_invites: 3,
      bonus_points: 0,
      redeemed: false,
      quota_points: 300,
      used_points: 0,
      remaining_points: 300,
      key_status: 'active',
      device_id: new URL(request.url).searchParams.get('device_id') ?? MOUNT_DEVICE,
    })
  )
}

test('[F] 挂载真组件 + 拒绝即抛的剪贴板：走失败提示，不崩、不误报「已复制」', async () => {
  prepareRow({ copyFails: true })
  const view = await harness.mount(OursServicesRow, {})

  // 点击本身就是断言：copy() 若让 rejection 漏出来，handle.click 的 await 会抛 → 本用例红
  await view.click('ours-device-copy')

  assert.deepEqual(harness.ctx.toasts, ['copyFailed'], '剪贴板被拒必须给失败提示，不能静默')
  assert.equal(
    view.text('ours-device-copy'),
    zh.oursDeviceCopy,
    '失败时按钮不许切成「设备码已复制」（旧契约的假成功）'
  )
  assert.deepEqual(harness.ctx.copied, [MOUNT_DEVICE], '拒绝发生在端口层：组件确实递了完整设备码')
  view.unmount()
})

test('[F] 负向对照：同一组件、剪贴板正常 → 没有失败提示，按钮变「设备码已复制」', async () => {
  prepareRow({ copyFails: false })
  const view = await harness.mount(OursServicesRow, {})

  await view.click('ours-device-copy')

  assert.deepEqual(harness.ctx.toasts, [], '成功路径不许冒出失败提示（否则 [F] 的断言分不出对错）')
  assert.equal(view.text('ours-device-copy'), zh.oursDeviceCopied)
  view.unmount()
})
