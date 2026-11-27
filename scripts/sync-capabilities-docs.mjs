/** `node scripts/sync-capabilities-docs.mjs` —— 把 `docs/capabilities/{api,css,host}.md` 里**算得出来的部分**重算一遍。
 *
 * 为什么需要它：三份文档的表格是手写的，`W8` 合进来一百多个 `.ts/.tsx` 之后，扫描范围、命中总数、
 * 分类计数和每一条 `文件:行` 全线过期，而 `tests/unit/capabilities-docs-sync.test.mjs` 只负责报警，
 * 不负责改。改的人只能对着报错一条条手搓数字 —— 那正是「文档落后于代码」反复发生的原因。
 * 这个脚本把「手搓」这一步也变成可执行代码：**数字只有一份真源**（`scripts/lib/*Audit.mjs`）。
 *
 * ## 单一真源
 *
 * 本文件**不判定任何东西**，也不重复任何口径：扫描范围、命中、结论、风险、处置全部来自
 *   - `scripts/lib/apiAssumptionAudit.mjs`（类别 1）
 *   - `scripts/lib/cssAssumptionAudit.mjs`（类别 2）
 *   - `scripts/lib/hostCapabilityAudit.mjs`（类别 3）
 * 与 `scripts/check-capabilities.mjs`、`tests/unit/capabilities-docs-sync.test.mjs` 是同一套入口，
 * 所以「门禁怎么算」「文档怎么写」「测试怎么比」永远是同一个数。这里唯一写死的是**表格的行文格式**，
 * 不是数字：本文件里没有任何一个计数常量（`--self-check` 会把这条也钉成机器可查）。
 *
 * ## 改什么、不改什么
 *
 * 改：§0 的扫描范围、§一 分类统计、§二/§三 逐条与按 API 汇总、host 的盘点表与各能力计数表、
 *    以及少数几句「把表格总数又复述了一遍」的正文（`类别 1 命中总数 N 处：…`、`总计 N 条命中…`）。
 * 不改：判定口径、已知边界、拆单结论、历史复核记录 —— 那些是人的判断或当时的事实，重算器无从生成。
 *
 * ## 两张「只能验、不能生成」的表
 *
 * css.md §2.x 的明细表按特性分组，每一行都带人工核对过的一句（「`@supports` 收回块，兜底在 `:13`」），
 * 机器生成不了这种句子。对它们本脚本反过来做：**把第一列引用的每一个 `文件:行` 拿去和实时命中对**，
 * 对不上就失败关闭（`--check` 同样 exit 1），而不是猜一个新行号把人工结论挂到别的行上。
 *
 * ## 用法与退出码
 *
 *   node scripts/sync-capabilities-docs.mjs            # 重写三份文档（幂等：再跑一次不会产生 diff）
 *   node scripts/sync-capabilities-docs.mjs --check    # 只比对：文档与实时复算不一致 → exit 1
 *   node scripts/sync-capabilities-docs.mjs --root <dir>   # 换仓库根（测试注入 fixture 用）
 *
 *   0 = 一致（或已重写）
 *   1 = 不一致（只发生在 `--check`）
 *   2 = 用法 / 环境错误，或文档结构与预期不符（表头找不到、出现未登记的行 —— 一律失败关闭，
 *       绝不「猜到就写」，否则下一次就会静默写出一份半对的文档）
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { BASELINE_CHROME, auditApiAssumptions, summarize as summarizeApi } from './lib/apiAssumptionAudit.mjs'
import { auditCssAssumptions, collectSources } from './lib/cssAssumptionAudit.mjs'
import { auditHostCapabilities } from './lib/hostCapabilityAudit.mjs'
import { isVendored } from './lib/vendoredPaths.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')

const DOCS = {
  api: 'docs/capabilities/api.md',
  css: 'docs/capabilities/css.md',
  host: 'docs/capabilities/host.md',
}

/** host.md 的口径只覆盖 `.ts / .tsx / .html`（与文档 §0 的「扫描范围」一行一致） */
const HOST_SCOPE = /\.(ts|tsx|html)$/u

export const USAGE = `用法：node scripts/sync-capabilities-docs.mjs [选项]

  --check         只比对不改：文档与实时复算不一致就 exit 1
  --root <dir>    换一个仓库根（默认本仓；测试用它注入 fixture）
  --help          就是这段
`

class UsageError extends Error {}

// ---------------------------------------------------------------- 实时复算

const toPosix = (file) => file.split('\\').join('/')

/** 递归收集 `src/**`（绝对路径），跳过 vendored 第三方目录（口径见 scripts/lib/vendoredPaths.mjs） */
const walkSrc = (dir) => {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (isVendored(full)) continue
    if (entry.isDirectory()) out.push(...walkSrc(full))
    else out.push(full)
  }
  return out
}

/**
 * 跑一遍三个判定模块，返回三份文档需要的全部数字与命中清单。
 *
 * 口径与 `tests/unit/capabilities-docs-sync.test.mjs` 逐字一致（同一份 `src/**`、同一个 vendored 过滤、
 * 同一组 audit 入口）—— 两边不一致就等于给自己造了第二个真源。
 *
 * @param {string} root 仓库根（绝对路径）
 */
export const computeLive = (root = REPO_ROOT) => {
  const srcDir = path.join(root, 'src')
  if (!fs.existsSync(srcDir)) throw new Error(`${srcDir} 不存在，无法复算`)

  const files = walkSrc(srcDir).map((full) => toPosix(path.relative(root, full)))
  if (files.length === 0) throw new Error(`${srcDir} 下一个文件都没扫到，不谎报「通过」`)
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

  const scope = { total: files.length }
  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase().slice(1)
    scope[ext] = (scope[ext] ?? 0) + 1
  }

  const apiRaw = auditApiAssumptions(files.map((rel) => ({ path: rel, text: read(rel) })))
  const api = summarizeApi(apiRaw)

  const cssSources = collectSources(srcDir)
  const cssResult = auditCssAssumptions(cssSources)
  const cssFiles = cssSources.filter((item) => item.path.endsWith('.css'))
  const css = cssResult.summary

  const hostFiles = files.filter((rel) => HOST_SCOPE.test(rel))
  const hostResult = auditHostCapabilities(hostFiles.map((rel) => ({ file: rel, text: read(rel) })))

  return {
    scope,
    api: { ...api, hits: apiRaw.hits },
    css: {
      ...css,
      hitList: cssResult.hits,
      hitLines: new Set(cssResult.hits.map((hit) => `${hit.file}:${hit.line}`)),
      cssFileCount: cssFiles.length,
      moduleCssCount: cssFiles.filter((item) => item.path.endsWith('.module.css')).length,
    },
    host: { ...hostResult.summary, hits: hostResult.hits },
  }
}

// ---------------------------------------------------------------- markdown 工具

const splitLines = (text) => text.split(text.includes('\r\n') ? '\r\n' : '\n')
const joinLines = (lines, text) => lines.join(text.includes('\r\n') ? '\r\n' : '\n')

/** 拆表格行。转义竖线 `\|`（`overflow: auto\|scroll` 这类）不当作分隔符。 */
const cells = (line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.replace(/\\\|/g, '|').trim())

/** 去掉强调与行内代码，方便按文字定位 */
const plain = (cell) => cell.replace(/\*\*/g, '').replace(/`/g, '').trim()

const row = (values) => `| ${values.join(' | ')} |`

/** 表格分隔行（`| --- | --- |`）；表头下一行必须是它，否则说明结构变了 */
const isSeparator = (line) => /^\|[\s:|-]+\|$/u.test(line)

const fail = (what) => {
  throw new Error(`${what}：找不到表头，或表头下一行不是分隔行（文档结构变了，重算器拒绝猜）`)
}

/** 定位「表头 + 分隔行 + 数据行」这一段，返回数据行的行区间 */
const tableBounds = (lines, match, what) => {
  const start = lines.findIndex((line) => line.startsWith('|') && match(line))
  if (start < 0 || !isSeparator(lines[start + 1] ?? '')) fail(what)
  let end = start + 2
  while (end < lines.length && lines[end].startsWith('|')) end += 1
  return { head: start + 2, end }
}

/** 整表重写：表头与分隔行原样留下，数据行整体换掉 */
const replaceRows = (lines, match, rows, what) => {
  const { head, end } = tableBounds(lines, match, what)
  return [...lines.slice(0, head), ...rows, ...lines.slice(end)]
}

/** 原位改单元格：逐行交给 `patch`，返回改造后的整行文本。排版没变就原样返回（不制造纯空格 diff）。 */
const patchRows = (lines, match, patch, what) => {
  const { head, end } = tableBounds(lines, match, what)
  const rows = lines.slice(head, end).map((line, index) => {
    const next = patch(cells(line), index)
    return next.replace(/\s+/gu, ' ') === line.replace(/\s+/gu, ' ') ? line : next
  })
  return [...lines.slice(0, head), ...rows, ...lines.slice(end)]
}

const firstLineIndex = (lines, test, what) => {
  const index = lines.findIndex(test)
  if (index < 0) throw new Error(`${what}：文档里找不到这一行`)
  return index
}

/** 整篇替换：必须真的命中，否则报错（避免正则写错时静默不改） */
const replaceOrFail = (text, pattern, replacement, what) => {
  if (!pattern.test(text)) throw new Error(`${what}：正文里的那句话找不到（文档结构变了）`)
  return text.replace(pattern, replacement)
}

const byFileLine = (left, right) =>
  left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1

/**
 * 重写一个计数格：**只换数字，不换排版**。
 *
 * 两个细节是为了不给 diff 添噪音：原格写着 `—`（「未使用 / 不适用」，与「复算为 0」不是一回事）
 * 就留着 `—`；原格加粗就继续加粗。这样 `--check` 里剩下的每一行都是数字真的变了。
 */
const setCount = (current, value) => {
  const existing = (current ?? '').trim()
  if (value === 0 && existing === '—') return '—'
  return /^\*\*.+\*\*$/u.test(existing) ? `**${value}**` : `${value}`
}

// ---------------------------------------------------------------- api.md

/** 类别 1 命中按判定的处置（与文档 §二 第五列同一口径） */
const API_DISPOSITION = {
  baseline: { risk: '低', text: '—（基线内，无需处置）' },
  'entry-polyfill': { risk: '中', text: '已有兜底' },
  uncovered: { risk: '高', text: '需探测' },
}

/** §二「假设内容」列：名字要与其在规则表里的写法一致，`Error` 那条是带反引号的拆词 */
const apiAssumptionText = (hit) => {
  const label = hit.api === 'Error 的 cause 选项' ? '`Error` 的 `cause` 选项' : `\`${hit.api}\``
  if (hit.api === 'Array.prototype.at / String.prototype.at') {
    return `${label} 存在（Chromium ${hit.firstSupported}；` +
      '`at` 在数组与字符串上同名同版本，接收者类型文本层分不出，见模块「已知边界」d）'
  }
  const below = hit.firstSupported <= BASELINE_CHROME ? '，低于基线' : ''
  return `${label} 存在（Chromium ${hit.firstSupported}${below}）`
}

export const renderApiDoc = (text, live) => {
  const { api, scope } = live
  let lines = splitLines(text)

  const scopeIndex = firstLineIndex(lines, (line) => line.includes('扫描范围'), 'api.md 扫描范围')
  lines[scopeIndex] =
    `| 扫描范围 | \`src/**\` 共 **${scope.total}** 个文件（` +
    `**${scope.ts ?? 0}** \`.ts\` / ${scope.tsx ?? 0} \`.tsx\` / ${scope.css ?? 0} \`.css\` / ` +
    `${scope.html ?? 0} \`.html\` / ${scope.md ?? 0} \`.md\`） |`

  // §一：只改「命中数」那一列，类别名与含义照原文留着
  const seen = new Set()
  lines = patchRows(
    lines,
    (line) => line.includes('含义') && line.includes('命中数'),
    (rowCells, index) => {
      const label = plain(rowCells[0])
      let value
      if (label.includes('entry-polyfill')) value = api.byVerdict['entry-polyfill']
      else if (label.includes('baseline')) value = api.byVerdict.baseline
      else if (label.includes('uncovered')) value = api.byVerdict.uncovered
      else if (label.includes('合计')) value = api.total
      else throw new Error(`api.md §一 出现了未登记的类别行：${label}（新增类别时先改重算器）`)
      seen.add(label.includes('合计') ? '合计' : label)
      const nextCells = [...rowCells]
      nextCells[2] = setCount(nextCells[2], value)
      return row(nextCells)
    },
    'api.md §一 统计表',
  )
  if (seen.size !== 4) throw new Error('api.md §一 的四个类别行没有全都对上（entry-polyfill / baseline / uncovered / 合计）')

  // §二：整表按实时命中重生成（行数必须等于命中总数）
  lines = replaceRows(
    lines,
    (line) => line.startsWith('|') && line.includes('假设内容') && line.includes('类别'),
    [...api.hits].sort(byFileLine).map((hit) => {
      const disposition = API_DISPOSITION[hit.verdict]
      if (!disposition) throw new Error(`api.md §二 没有登记判定 ${hit.verdict} 的处置文案`)
      return row([
        `\`${hit.file}:${hit.line}\``,
        apiAssumptionText(hit),
        '1',
        disposition.risk,
        disposition.text,
      ])
    }),
    'api.md §二 明细表',
  )

  // §三：按 API 汇总，全表重生成
  lines = replaceRows(
    lines,
    (line) => line.includes('首次支持') && line.includes('命中'),
    api.byApi.map((bucket) =>
      row([
        `\`${bucket.api}\``,
        `${bucket.firstSupported}`,
        `${bucket.count}`,
        `${bucket.files.length}`,
        `\`${bucket.verdict}\``,
        bucket.covered ? '是' : '否',
      ])),
    'api.md §三 API 表',
  )

  let body = joinLines(lines, text)
  body = replaceOrFail(
    body,
    /## 二、逐条命中（\d+ 处）/u,
    `## 二、逐条命中（${api.total} 处）`,
    'api.md §二 标题',
  )
  body = replaceOrFail(
    body,
    /类别 1 命中总数 \*\*\d+ 处\*\*：\d+ 处依赖入口 polyfill、\d+ 处落在基线内、\*\*\d+ 处裸调用无兜底\*\*。/u,
    `类别 1 命中总数 **${api.total} 处**：${api.byVerdict['entry-polyfill']} 处依赖入口 polyfill、` +
      `${api.byVerdict.baseline} 处落在基线内、**${api.byVerdict.uncovered} 处裸调用无兜底**。`,
    'api.md「类别 1 命中总数」',
  )
  body = replaceOrFail(
    body,
    /其余 \d+ 处（\d+ 处入口兜底 \+ \d+ 处基线内）/u,
    `其余 ${api.total - api.byVerdict.uncovered} 处（${api.byVerdict['entry-polyfill']} 处入口兜底 + ` +
      `${api.byVerdict.baseline} 处基线内）`,
    'api.md「其余 N 处」',
  )
  body = replaceOrFail(
    body,
    /### 依赖入口 polyfill 的 \d+ 处是否可接受/u,
    `### 依赖入口 polyfill 的 ${api.byVerdict['entry-polyfill']} 处是否可接受`,
    'api.md「依赖入口 polyfill 的 N 处」小标题',
  )
  return body
}

// ---------------------------------------------------------------- css.md

/** 文档 §1 的「特性」列 → 审计模块的 `feature` 键。`@supports 块` 那一行按前缀识别，见下方。 */
const CSS_LABEL_TO_FEATURE = new Map([
  ['嵌套 &', 'nesting &'],
  ['flex gap', 'flex-gap'],
  ['min() / max()', 'min()/max()'],
  [':has()', ':has()'],
  [':focus-visible', ':focus-visible'],
  ['overscroll-behavior', 'overscroll-behavior'],
  ['env(safe-area-inset-*)', 'env(safe-area-inset-*)'],
  ['getComputedStyle 声明回读', 'getComputedStyle'],
  ['touch-action', 'touch-action'],
  ['backdrop-filter', 'backdrop-filter'],
  ['scrollbar-gutter', 'scrollbar-gutter'],
  ['inset', 'inset'],
  [':where() / :is()', ':where()/:is()'],
  ['@container', '@container'],
  ['container-type', 'container-type'],
])

/** §2.x 里明确「验、不生成」的表格：第一列的每个 `文件:行` 都必须在实时命中里 */
const CSS_DETAIL_SECTIONS = ['2.1', '2.3', '2.4', '2.5', '2.6', '2.7', '2.8']

/** §2.x 小节标题里括号开头的处数也归属某个特性（`### 2.6 flex \`gap\`（126 处…`） */
const CSS_HEADING_COUNTS = [
  ['2.1 `@supports` 块', '@supports'],
  ['2.3 `:focus-visible`', ':focus-visible'],
  ['2.6 flex `gap`', 'flex-gap'],
  ['2.7 `inset`', 'inset'],
]

const sectionOf = (lines, heading) => {
  const start = lines.findIndex((line) => line.startsWith('### ') && line.includes(heading))
  if (start < 0) throw new Error(`css.md 找不到小节 ${heading}`)
  let end = start + 1
  while (end < lines.length && !lines[end].startsWith('### ') && !lines[end].startsWith('## ')) end += 1
  return { start, end }
}

/**
 * 校验 §2.x 明细表第一列引用的每一个 `文件:行`（支持 `a.css:28,100` 这种行列表）。
 * 表头里写明「修前 / 修复前 / 修后」的历史快照按设计跳过 —— 保留旧行号是为了让人看见当年长什么样。
 */
export const cssDetailRefs = (lines, heading) => {
  const { start, end } = sectionOf(lines, heading)
  const block = lines.slice(start, end)
  const refs = []
  for (let index = 0; index + 1 < block.length; index += 1) {
    if (!block[index].startsWith('|') || !block[index + 1].startsWith('|')) continue
    if (!block[index].includes('文件:行') && !block[index].includes('位置')) continue
    const historical = /修前|修复前|修后/u.test(plain(cells(block[index])[0]))
    let cursor = index + 2
    for (; cursor < block.length && block[cursor].startsWith('|'); cursor += 1) {
      if (historical) continue
      const cell = plain(cells(block[cursor])[0])
      for (const match of cell.matchAll(/([A-Za-z0-9_@./-]+\.(?:css|ts|tsx|html)):([\d,\s]+)/gu)) {
        for (const line of match[2].split(',').map((part) => part.trim()).filter(Boolean)) {
          refs.push(`${match[1]}:${line}`)
        }
      }
    }
    index = cursor - 1
  }
  return refs
}

export const renderCssDoc = (text, live) => {
  const { css } = live
  let lines = splitLines(text)

  const scopeIndex = firstLineIndex(lines, (line) => line.includes('扫描范围'), 'css.md 扫描范围')
  lines[scopeIndex] =
    `| 扫描范围 | \`src/**\` 全部源文件 **${css.files}** 个（\`.css\` **${css.cssFileCount}** 个，` +
    `其中 \`*.module.css\` **${css.moduleCssCount}** 个；其余 \`.ts / .tsx / .html\` 共 ` +
    `**${css.files - css.cssFileCount}** 个） |`

  const splitIndex = firstLineIndex(lines, (line) => line.includes('口径拆分'), 'css.md 口径拆分')
  lines[splitIndex] =
    `| 口径拆分 | ${css.cssFileCount} \`.css\` + ${live.scope.ts ?? 0} \`.ts\` + ${live.scope.tsx ?? 0} \`.tsx\` + ` +
    `${live.scope.html ?? 0} \`.html\` = ${css.files} |`

  const totalIndex = firstLineIndex(lines, (line) => line.includes('命中总数'), 'css.md 命中总数')
  lines[totalIndex] = `| 命中总数 | **${css.hits}** 处，分布在 **${css.filesWithHits}** 个文件 |`

  // §1：合计行与每个特性行的六个计数列（命中 / 兜底 / 无风险 / 可降级 / 缺陷 / 假阳性）重算，
  // 「特性」「首支持」「结论」三列是人的行文，原样留着。复算里出现文档没登记的特性 → 失败关闭。
  const documented = new Set()
  lines = patchRows(
    lines,
    (line) => line.includes('首支持 Chromium') && line.includes('命中'),
    (rowCells) => {
      const label = plain(rowCells[0])
      const nextCells = [...rowCells]
      if (label === '合计') {
        const totals = [
          css.hits,
          css.byVerdict.covered,
          css.byVerdict['no-risk'],
          css.byVerdict.degraded,
          css.byVerdict.defect,
          css.falsePositives.length,
        ]
        totals.forEach((value, offset) => {
          nextCells[offset + 2] = setCount(nextCells[offset + 2], value)
        })
        return row(nextCells)
      }
      const feature = label.startsWith('@supports 块') ? '@supports' : CSS_LABEL_TO_FEATURE.get(label)
      const stat = feature ? css.byFeature[feature] : undefined
      if (!stat) {
        // 文档登记了、复算没有：记 0（与测试同口径）；复算有、文档没登记：下面统一报错
        for (let offset = 2; offset < 8; offset += 1) nextCells[offset] = setCount(nextCells[offset], 0)
        return row(nextCells)
      }
      documented.add(feature)
      const values = [stat.count, stat.covered, stat.noRisk, stat.degraded, stat.defect, stat.falsePositive]
      values.forEach((value, offset) => {
        nextCells[offset + 2] = setCount(nextCells[offset + 2], value)
      })
      return row(nextCells)
    },
    'css.md §1 逐特性表',
  )

  const missing = Object.keys(css.byFeature).filter((feature) => !documented.has(feature))
  if (missing.length > 0) {
    throw new Error(
      `css.md §1 漏掉了复算里的这些特性：${missing.join('、')}（先在文档里补一行，再让重算器填数字）`,
    )
  }

  // §2.x 只能验：每个 `文件:行` 都必须是这一行上真有一条命中
  const stale = []
  for (const heading of CSS_DETAIL_SECTIONS) {
    for (const ref of cssDetailRefs(lines, heading)) {
      if (!css.hitLines.has(ref)) stale.push(`§${heading} ${ref}`)
    }
  }
  if (stale.length > 0) {
    throw new Error(
      `css.md §2 明细里有 ${stale.length} 处 文件:行 在实时复算里没有命中（重算器不猜新行号，按实跑清单逐条改）：\n  ` +
        stale.join('\n  '),
    )
  }

  // 附录 A：按实时复算重生成（逐文件行号，与 §2.8 的「已构建期展开」结论同源）
  const nesting = css.hitList.filter((hit) => hit.feature === 'nesting &')
  const byFile = new Map()
  for (const hit of nesting) {
    const list = byFile.get(hit.file) ?? []
    list.push(hit.line)
    byFile.set(hit.file, list)
  }
  const appendix = [...byFile.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : 1))
    .map(([file, list]) => `${file}: ${list.sort((a, b) => a - b).join(', ')}`)

  const fenceStart = lines.findIndex((line) => line.startsWith('## 附录 A'))
  if (fenceStart < 0) throw new Error('css.md 找不到「附录 A」')
  const open = lines.findIndex((line, index) => index > fenceStart && line.startsWith('```'))
  if (open < 0) throw new Error('css.md 附录 A 里没有代码块')
  let close = open + 1
  while (close < lines.length && !lines[close].startsWith('```')) close += 1
  if (close >= lines.length) throw new Error('css.md 附录 A 的代码块没有闭合')
  lines = [...lines.slice(0, open + 1), ...appendix, ...lines.slice(close)]

  let body = joinLines(lines, text)
  for (const [title, feature] of CSS_HEADING_COUNTS) {
    const literal = title.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    body = replaceOrFail(
      body,
      new RegExp(`(^### ${literal}[^\\n]*?（)\\d+( 处)`, 'mu'),
      `$1${css.byFeature[feature]?.count ?? 0}$2`,
      `css.md §${title} 小标题里的处数`,
    )
  }
  body = replaceOrFail(
    body,
    /## 附录 A：嵌套 `&` 命中位置（\d+ 行 \/ \d+ 文件/u,
    `## 附录 A：嵌套 \`&\` 命中位置（${nesting.length} 行 / ${byFile.size} 文件`,
    'css.md 附录 A 标题',
  )
  return body
}

// ---------------------------------------------------------------- host.md

const hostAssumptionText = (hit) =>
  hit.guard === 'index.html REQUIRED' ? `${hit.reason}（启动守卫也把它列进 REQUIRED）` : hit.reason

export const renderHostDoc = (text, live) => {
  const { host } = live
  let lines = splitLines(text)

  // 扫描范围一行只留一个数字（测试按 numbers() 逐位比对）
  const scopeIndex = firstLineIndex(lines, (line) => line.includes('扫描范围'), 'host.md 扫描范围')
  lines[scopeIndex] = `> **扫描范围**：\`src/**\` 的 **${host.files}** 个源文件。`

  const splitIndex = lines.findIndex((line) => line.includes('拆分：'))
  if (splitIndex < 0) throw new Error('host.md 找不到「拆分：」一行')
  lines[splitIndex] = lines[splitIndex]
    .replace(/\.ts` \*\*\d+\*\*/u, `.ts\` **${live.scope.ts ?? 0}**`)
    .replace(/\.tsx` \*\*\d+\*\*/u, `.tsx\` **${live.scope.tsx ?? 0}**`)
    .replace(/\.html` \*\*\d+\*\*/u, `.html\` **${live.scope.html ?? 0}**`)
    .replace(/= \*\*\d+\*\*/u, `= **${host.files}**`)

  // 盘点表：整表按实时命中重生成（行数必须等于命中总数）
  lines = replaceRows(
    lines,
    (line) => line.startsWith('|') && line.includes('假设内容') && line.includes('类别'),
    host.hits.map((hit) =>
      row([`\`${hit.file}:${hit.line}\``, hostAssumptionText(hit), '3', hit.risk, hit.disposition])),
    'host.md 盘点表',
  )

  // 各能力命中数：整表按实时分组重生成（文档漏记能力 → 测试会红，这里直接生成全量，不可能漏）
  lines = replaceRows(
    lines,
    (line) => line.includes('能力') && line.includes('需动态验证'),
    host.byCapability.map((bucket) =>
      row([
        `\`${bucket.capability}\``,
        `${bucket.total}`,
        `${bucket.verdicts['已有兜底']}`,
        `${bucket.verdicts['无风险']}`,
        `${bucket.verdicts['真实漏洞']}`,
        `${bucket.verdicts['需动态验证']}`,
      ])),
    'host.md 各能力命中数表',
  )

  let body = joinLines(lines, text)

  // 「总计 N 条命中（…）；风险分布：…」在 §盘点表 与 §各能力命中数 各出现一次，两处同源
  body = replaceOrFail(
    body,
    /\*\*总计 \d+ 条命中\*\*（`已有兜底` \d+ \/ `无风险` \d+ \/ `真实漏洞` \d+ \/ `需动态验证` \d+）；风险分布：高 \d+、中 \d+、低 \d+。/gu,
    `**总计 ${host.total} 条命中**（\`已有兜底\` ${host.byVerdict['已有兜底']} / \`无风险\` ` +
      `${host.byVerdict['无风险']} / \`真实漏洞\` ${host.byVerdict['真实漏洞']} / ` +
      `\`需动态验证\` ${host.byVerdict['需动态验证']}）；风险分布：高 ${host.byRisk['高']}、` +
      `中 ${host.byRisk['中']}、低 ${host.byRisk['低']}。`,
    'host.md「总计 … 条命中」',
  )

  // §需动态验证 的两处复述：registerPlugin 的处数与位置清单、「以上 N 条」
  const dynamicPlugins = host.needsDynamic.filter((hit) => hit.capability === 'Capacitor.registerPlugin')
  const pluginList = dynamicPlugins
    .map((hit) => `\`${hit.file}:${hit.line}\``)
    .join('、')
  body = replaceOrFail(
    body,
    /- `Capacitor\.registerPlugin`（\d+ 处：[^\n]*?）：/u,
    `- \`Capacitor.registerPlugin\`（${dynamicPlugins.length} 处：${pluginList}）：`,
    'host.md「registerPlugin 处数」',
  )
  body = replaceOrFail(
    body,
    /以上 \d+ 条\*\*一条都没有\*\*/u,
    `以上 ${host.byVerdict['需动态验证']} 条**一条都没有**`,
    'host.md「以上 N 条」',
  )
  return body
}

// ---------------------------------------------------------------- 入口

const parseArgs = (argv) => {
  const options = { check: false, help: false, root: REPO_ROOT }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check') options.check = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--root') {
      index += 1
      if (!argv[index]) throw new UsageError('--root 后面要跟一个目录')
      options.root = path.resolve(argv[index])
    } else throw new UsageError(`未知参数：${arg}`)
  }
  return options
}

/** 两份文本的差异行（只用于人读的提示，不做合并） */
const diffLines = (before, after) => {
  const left = splitLines(before)
  const right = splitLines(after)
  const out = []
  const max = Math.max(left.length, right.length)
  for (let index = 0; index < max; index += 1) {
    if (left[index] !== right[index]) out.push(index + 1)
  }
  return out
}

export const main = (argv) => {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`sync:capabilities 参数错误：${error.message}\n\n${USAGE}`)
      return 2
    }
    throw error
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }

  let live
  let rendered
  try {
    live = computeLive(options.root)
    rendered = {
      api: renderApiDoc(fs.readFileSync(path.join(options.root, DOCS.api), 'utf8'), live),
      css: renderCssDoc(fs.readFileSync(path.join(options.root, DOCS.css), 'utf8'), live),
      host: renderHostDoc(fs.readFileSync(path.join(options.root, DOCS.host), 'utf8'), live),
    }
  } catch (error) {
    console.error(`sync:capabilities 复算失败（失败关闭，不写半份文档）：${error.message}`)
    return 2
  }

  const stale = []
  for (const [name, target] of Object.entries(DOCS)) {
    const file = path.join(options.root, target)
    const current = fs.readFileSync(file, 'utf8')
    const next = rendered[name]
    if (current === next) continue
    const lines = diffLines(current, next)
    stale.push({ name, file, next, lines })
  }

  if (options.check) {
    if (stale.length === 0) {
      console.log(`sync:capabilities --check：三份盘点文档与实时复算一致（${live.api.total} 条类别 1 / ${live.css.hits} 条类别 2 / ${live.host.total} 条类别 3）。`)
      return 0
    }
    for (const item of stale) {
      console.error(`${DOCS[item.name]} 落后于实时复算：${item.lines.length} 行不一致（起始第 ${item.lines[0]} 行）`)
    }
    console.error('不一致。跑 `node scripts/sync-capabilities-docs.mjs` 重写，别手工改数字。')
    return 1
  }

  if (stale.length === 0) {
    console.log('sync:capabilities：三份盘点文档已是最新，无需改动。')
    return 0
  }
  for (const item of stale) {
    fs.writeFileSync(item.file, item.next, 'utf8')
    console.log(`${DOCS[item.name]}：重写了 ${item.lines.length} 行（表格数字与文件:行）`)
  }
  return 0
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2))
}
