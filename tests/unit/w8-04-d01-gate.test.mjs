// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-04 / D01+D08：scripts/check-module-boundaries.mjs 的负控与正向对照。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-04-d01-gate.test.mjs
//
// 每条规则都用**故意违规的夹具**证明会变红（exit 1，输出 `file:line  RULE-ID`）：
//   tests/gates/d01-deep-import            已声明依赖但绕过公开入口 → 只命中 MOD-DEEP-IMPORT
//   tests/gates/d01-cross-feature-internal 未声明依赖 + 直取内部 + 别名绕过 → MOD-DEEP-IMPORT + MOD-CROSS-FEATURE
//   tests/gates/d01-cycle                  双方声明过、都走 index，但互相依赖 → 只命中 MOD-CYCLE
// 干净树变绿；`src/features/` 缺失 / 空 / 无源码一律 exit 2（没扫到 ≠ 没违规）；
// D08 的 index.ts + README.md 检查只 WARN，不参与退出码；allowlist 的虚高/过期各有一条负控。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const gate = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-module-boundaries.mjs')).href)
const { main } = gate
const FIXTURES = path.join(ROOT, 'tests', 'gates')

// 进程内调用 main（沙箱/CI 里不依赖 child_process）；out 汇总 stdout+stderr
const exec = (args) => {
  const lines = []
  const code = main(args, { out: (l) => lines.push(l), err: (l) => lines.push(l) })
  return { code, out: lines.join('\n') }
}
const runFixture = (name, extra = []) => exec(['--root', path.join(FIXTURES, name), ...extra])

// 只看违规行 / WARN 行：统计行里会打印 allowlist 上限 JSON（含规则名），拿整段输出做「不该出现」
// 判断会被它误伤 —— 那不是命中，是配置回显。
const violationText = (out) => out.split('\n').filter((l) => /:\d+  MOD-/.test(l) && !l.startsWith('WARN ')).join('\n')
const warnLines = (out) => out.split('\n').filter((l) => l.startsWith('WARN '))

const tmpDirs = []
/** 在临时目录里建一棵树；值为 null 表示不写该文件（用来构造「缺目录 / 缺文件」） */
const makeTree = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-boundary-'))
  tmpDirs.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) continue
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}
process.on('exit', () => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

const readme = (name) => `# ${name}\n\n- owner（负责人）：w8-04 夹具\n- 公开 API：\`index.ts\`\n- 数据归属：${name} 自己的数据\n`

const CLEAN = {
  'src/features/alpha/index.ts': "// mod-deps: features/beta\nexport { beta } from '../beta/index.js'\nexport const alpha = 1\n",
  'src/features/alpha/README.md': readme('alpha'),
  // feature 内部自引用不受限（D01 管的是跨模块）
  'src/features/alpha/inner/impl.ts': "import { alpha } from '../index.js'\nexport const impl = alpha\n",
  'src/features/beta/index.ts': 'export const beta = 1\n',
  'src/features/beta/README.md': readme('beta'),
}

/** 断言：exit 1，且输出里有 `<file>:<line>  <rule>`，且不含 given 里列出的规则（证明没有误报） */
const assertRed = (target, rule, where, opts = {}) => {
  const { code, out } = target
  assert.equal(code, 1, `应为 exit 1：\n${out}`)
  const hits = violationText(out)
  assert.ok(hits.includes(`${where}  ${rule}`), `缺少 "${where}  ${rule}"：\n${out}`)
  for (const absent of opts.absent ?? []) assert.ok(!hits.includes(absent), `不该出现 ${absent}：\n${hits}`)
}

test('[0] 干净树（跨 feature 走 index + 头部声明依赖 + feature 内自引用）→ exit 0 且无 WARN', () => {
  const { code, out } = exec(['--root', makeTree(CLEAN)])
  assert.equal(code, 0, out)
  assert.match(out, /check:module-boundaries PASS/)
  assert.equal(warnLines(out).length, 0, `不该有 WARN：\n${out}`)
})

test('[1] 夹具 d01-deep-import：声明了依赖但取对方内部文件 → MOD-DEEP-IMPORT（不误报 CROSS-FEATURE）', () => {
  assertRed(runFixture('d01-deep-import'), 'MOD-DEEP-IMPORT', 'src/features/alpha/view.ts:3', { absent: ['MOD-CROSS-FEATURE', 'MOD-CYCLE'] })
})

test('[2] 夹具 d01-cross-feature-internal：未声明依赖 + 直取内部 + @/ 别名绕过 → 两条规则同时命中', () => {
  const result = runFixture('d01-cross-feature-internal')
  assertRed(result, 'MOD-DEEP-IMPORT', 'src/features/alpha/view.ts:2')
  assertRed(result, 'MOD-CROSS-FEATURE', 'src/features/alpha/view.ts:2')
  // 别名路径必须同样被解析出来：D01 明确「禁止绕过别名的深层导入」
  assertRed(result, 'MOD-DEEP-IMPORT', 'src/features/alpha/alias.ts:2')
  assert.ok(violationText(result.out).includes('@/features/beta/internal/secret'), `别名说明符应出现在违规输出里：\n${result.out}`)
})

test('[3] 夹具 d01-cycle：双方都声明过、都走 index，只该命中 MOD-CYCLE', () => {
  const result = runFixture('d01-cycle')
  assertRed(result, 'MOD-CYCLE', 'src/features/alpha/index.ts:3', { absent: ['MOD-DEEP-IMPORT', 'MOD-CROSS-FEATURE'] })
  assert.ok(violationText(result.out).includes('alpha -> beta -> alpha'), `应打印环的链路：\n${result.out}`)
})

test('[4] 工具故障（exit 2）：src/features 缺失 / features 目录为空 / 只有 README 没有源码', () => {
  const cases = {
    '缺 src/features（只有 src）': { 'src/index.ts': 'export const x = 1\n' },
    'src/features 空目录': { 'src/features/.keep': '' },
    'feature 目录里只有 README': { 'src/features/alpha/README.md': readme('alpha') },
  }
  for (const [label, files] of Object.entries(cases)) {
    const { code, out } = exec(['--root', makeTree(files)])
    assert.equal(code, 2, `${label} 应为 exit 2（没扫到 ≠ 没违规）：\n${out}`)
    assert.match(out, /工具故障（exit 2）/, `${label} 应说明是工具故障：\n${out}`)
  }
})

test('[5] D08 只 WARN 不 FAIL：缺 README / README 缺三节 / 缺 index.ts 都是 WARN，退出码仍为 0', () => {
  const dir = makeTree({
    ...CLEAN,
    'src/features/beta/README.md': '# beta\n\n随手写的说明，没有三节\n',
  })
  fs.rmSync(path.join(dir, 'src/features/alpha/README.md'))
  const { code, out } = exec(['--root', dir])
  assert.equal(code, 0, `WARN 不得影响退出码：\n${out}`)
  const warns = warnLines(out)
  assert.ok(warns.some((l) => l.includes('MOD-FEATURE-DOC')), `应报出 MOD-FEATURE-DOC：\n${out}`)
  assert.ok(warns.some((l) => l.includes('alpha/README.md')), `缺 README 应报 WARN：\n${out}`)
  assert.ok(warns.some((l) => l.includes('未写明：') && l.includes('owner（负责人）')), `README 缺 owner 一节应报 WARN：\n${out}`)
  assert.ok(!out.includes('缺公开入口'), `两个 feature 都有 index.ts，不该报缺入口：\n${out}`)
})

test('[6] 负向对照：把夹具改成合规后必须变绿（证明上面的红来自代码本身，不是恒红）', () => {
  const before = runFixture('d01-cross-feature-internal')
  assert.equal(before.code, 1, before.out)
  // 就地手写「同一份代码、只把跨模块引用改合规」的树（不用 fs.cpSync：Windows 上把目录拷进已存在目录会崩）
  const fixed = {
    'src/features/alpha/index.ts': 'export const alpha = 1\n',
    'src/features/alpha/view.ts': "// mod-deps: features/beta\nimport { beta } from '../beta/index.js'\nexport const view = beta\n",
    'src/features/alpha/alias.ts': "// mod-deps: features/beta\nimport { beta } from '@/features/beta/index'\nexport const alias = beta\n",
    'src/features/alpha/README.md': readme('alpha'),
    'src/features/beta/index.ts': 'export const beta = 1\n',
    'src/features/beta/internal/secret.ts': 'export const secret = 1\n',
    'src/features/beta/README.md': readme('beta'),
  }
  const after = exec(['--root', makeTree(fixed)])
  assert.equal(after.code, 0, `修好跨模块引用后应变绿：\n${after.out}`)
  assert.match(after.out, /check:module-boundaries PASS/)
})

test('[7] allowlist 治理：额度吻合才放行；虚高 / 过期一律红', () => {
  const fixture = path.join(FIXTURES, 'd01-deep-import')
  const alDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-boundary-al-'))
  tmpDirs.push(alDir)
  let seq = 0
  const allowFile = (entries, caps) => {
    seq += 1
    const file = path.join(alDir, `allowlist-${seq}.json`)
    fs.writeFileSync(file, JSON.stringify({ entries, caps }))
    return ['--allowlist', file, '--root', fixture]
  }
  const entry = { rule: 'MOD-DEEP-IMPORT', file: 'src/features/alpha/view.ts', detail: '../beta/internal/secret.js', max: 1, reason: '夹具：证明 allowlist 可精确放行' }

  const ok = exec(allowFile([entry], { 'MOD-DEEP-IMPORT': 1 }))
  assert.equal(ok.code, 0, `max=1 且实际 1 处应放行：\n${ok.out}`)

  const inflated = exec(allowFile([{ ...entry, max: 2 }], { 'MOD-DEEP-IMPORT': 1 }))
  assert.equal(inflated.code, 1, `max 虚高应红：\n${inflated.out}`)
  assert.ok(violationText(inflated.out).includes('MOD-ALLOWLIST') && inflated.out.includes('条目虚高'), inflated.out)

  const stale = exec(allowFile([{ ...entry, file: 'src/features/beta/index.ts' }], { 'MOD-DEEP-IMPORT': 1 }))
  assert.equal(stale.code, 1, `过期条目应红：\n${stale.out}`)
  assert.ok(stale.out.includes('过期条目'), stale.out)
})

test('[8] MOD-NONLITERAL：说明符不是字面量（拼接 / 模板）必须报出来', () => {
  const dir = makeTree({
    ...CLEAN,
    'src/features/beta/loader.ts': "export const load = async (n: string) => import('../' + n)\nexport const tpl = async (p: string) => import(`../${p}`)\n",
  })
  const { code, out } = exec(['--root', dir])
  assert.equal(code, 1, out)
  assert.ok(violationText(out).includes('src/features/beta/loader.ts:1  MOD-NONLITERAL'), out)
  assert.ok(violationText(out).includes('src/features/beta/loader.ts:2  MOD-NONLITERAL'), out)
})

test('[9] 真仓库：不得因基线未建完而假红（退出码只能是 0 或 2，且 2 要说明是工具故障）', () => {
  const { code, out } = exec([])
  assert.ok(code === 0 || code === 2, `真仓库不该 exit ${code}：\n${out}`)
  if (code === 2) assert.match(out, /工具故障（exit 2）/, out)
})
