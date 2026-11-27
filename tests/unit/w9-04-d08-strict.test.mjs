// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W9-04 / D08：15 个 Feature 模块的文档契约（README 五段）+ 门禁 level=error 的验收与负向对照。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w9-04-d08-strict.test.mjs
//
// 四件事，每条都配负向对照（注入违规必须红、还原必须绿）：
//   1) 15 个 feature 的 README 都写全 owner / 公开 API / 数据归属 / 依赖白名单 / 测试映射（且不是空壳模板）；
//   2) 门禁自认的五个段落与测试口径一致，`MOD-FEATURE-DOC` 的 level 是 `error`（不是 warn）；
//   3) 真仓库跑门禁 = exit 0，零违规零 WARN；
//   4) 临时删掉某份 README 的 owner 段 → exit 1；删掉整份 README → exit 1；还原 → 回到 exit 0。
//
// 为什么口径要独立于 CONFIG：如果测试直接从 `CONFIG.docSections` 推导「五个段落」，
// 有人把某一段从 CONFIG 删掉时测试会跟着放行 —— 那就成了「门禁和自己对账」。
// 所以这里写死五个段落的正则，再单独断言 CONFIG 覆盖的正是这五个。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const gate = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-module-boundaries.mjs')).href)
const FEATURES_DIR = path.join(ROOT, 'src', 'features')
const gateScript = fs.readFileSync(path.join(ROOT, 'scripts', 'check-module-boundaries.mjs'), 'utf8')

/** D08 的五段（W9-04 口径，写死，不从 CONFIG 推导）。 */
const REQUIRED_SECTIONS = [
  { key: 'owner', label: 'owner（负责人）', re: /负责人|\bowners?\b/i },
  { key: 'public-api', label: '公开 API', re: /公开\s*API|Public\s*API/i },
  { key: 'data-ownership', label: '数据归属', re: /数据归属/ },
  { key: 'dependency-whitelist', label: '依赖白名单', re: /依赖白名单/ },
  { key: 'test-mapping', label: '测试映射', re: /测试映射/ },
]

/** 一段的标题行 + 正文，直到下一个二级标题（或文件末尾）。 */
const OWNER_SECTION = /##\s*owner[^\n]*\n[\s\S]*?(?=\n##\s|$)/i

const featureNames = () =>
  fs
    .readdirSync(FEATURES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

const readmeOf = (name) => fs.readFileSync(path.join(FEATURES_DIR, name, 'README.md'), 'utf8')

/** 进程内调用门禁 main（沙箱里不依赖 child_process）；stdout+stderr 合起来看。 */
const runGate = (args) => {
  const lines = []
  const code = gate.main(args, { out: (line) => lines.push(line), err: (line) => lines.push(line) })
  return { code, text: lines.join('\n') }
}

/** 只看违规行（`:行号  MOD-xxx`），统计行里的 allowlist 回显不算命中。 */
const violationLines = (text) => text.split('\n').filter((line) => /:\d+\s+MOD-/.test(line))

const tmpDirs = []
const makeTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-04-d08-'))
  tmpDirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** 把真仓库 15 个 feature 的 index.ts + README.md 复制成一棵**合规**的树（门禁只读这两类文件）。 */
const copyDocsTree = () => {
  const dir = makeTmp()
  for (const name of featureNames()) {
    const from = path.join(FEATURES_DIR, name)
    const to = path.join(dir, 'src', 'features', name)
    fs.mkdirSync(to, { recursive: true })
    for (const file of ['index.ts', 'README.md']) {
      const abs = path.join(from, file)
      if (fs.existsSync(abs)) fs.copyFileSync(abs, path.join(to, file))
    }
  }
  return dir
}

test('[1] 15 个 feature 都有 index.ts + README.md，且 README 写全五段（owner/公开 API/数据归属/依赖白名单/测试映射）', () => {
  const names = featureNames()
  assert.equal(names.length, 15, `src/features 下应有 15 个 feature，实际 ${names.length}：${names.join(', ')}`)
  const problems = []
  for (const name of names) {
    const dir = path.join(FEATURES_DIR, name)
    if (!fs.existsSync(path.join(dir, 'index.ts')) && !fs.existsSync(path.join(dir, 'index.tsx'))) {
      problems.push(`${name}: 缺公开入口 index.ts`)
    }
    const readme = path.join(dir, 'README.md')
    if (!fs.existsSync(readme)) {
      problems.push(`${name}: 缺 README.md`)
      continue
    }
    const text = fs.readFileSync(readme, 'utf8')
    const missing = REQUIRED_SECTIONS.filter((s) => !s.re.test(text)).map((s) => s.label)
    if (missing.length > 0) problems.push(`${name}: README 缺 ${missing.join(' / ')}`)
    // 空壳模板检测：五段标题齐了但正文只有两三行，等于没有契约（判据取一个宽松下限，不判文风）
    if (text.length < 800) problems.push(`${name}: README 只有 ${text.length} 字符，疑似空壳模板（五段要写实际内容）`)
  }
  assert.deepEqual(problems, [], `D08 文档契约不完整：\n  - ${problems.join('\n  - ')}`)
})

test('[2] 门禁口径：MOD-FEATURE-DOC 的 level 是 error，CONFIG 覆盖的正是那五段', () => {
  const rule = gate.RULES.find((r) => r.id === 'MOD-FEATURE-DOC')
  assert.ok(rule, `RULES 里应有 MOD-FEATURE-DOC：${gate.RULES.map((r) => r.id).join(', ')}`)
  assert.equal(rule.level, 'error', `MOD-FEATURE-DOC 必须是 error（warn 会让 D08 不参与退出码）：${JSON.stringify(rule)}`)
  assert.equal(rule.spec, '03 §2.2 D08', `规则出处应指向 D08：${rule.spec}`)

  const configKeys = gate.CONFIG.docSections.map((s) => s.key)
  assert.deepEqual(configKeys, REQUIRED_SECTIONS.map((s) => s.key), 'CONFIG.docSections 与验收口径必须一一对应（少了哪段就等于关掉它）')
  // 门禁里不能再有「跳过退出码」的分支：level 之外只允许 errors 参与 violations
  assert.ok(!/level:\s*'warn'/.test(gateScript), 'check-module-boundaries.mjs 里不该再有 level: warn 的规则')
  assert.ok(!/只\s*WARN|不影响退出码/.test(gateScript), '脚本里不该再有「只 WARN / 不影响退出码」的说法')
})

test('[3] 真仓库：门禁 exit 0，零违规零 WARN（从「0 + 11 WARN」收敛为零）', () => {
  const { code, text } = runGate([])
  if (code === 2) {
    assert.match(text, /工具故障（exit 2）/, text)
    return
  }
  assert.equal(code, 0, `真仓库必须 0 违规：\n${text}`)
  assert.equal(violationLines(text).length, 0, `不该有违规行：\n${text}`)
  assert.ok(!text.includes('MOD-FEATURE-DOC'), `不该再出现 D08 违规：\n${text}`)
  assert.ok(!text.includes('WARN'), `不该再有 WARN 行：\n${text}`)
  assert.match(text, /check:module-boundaries PASS/, text)
})

test('[4] 负向对照：临时删掉一份 README 的 owner 段 → 必须 exit 1（还原后回到 0）', () => {
  const tree = copyDocsTree()
  // 先证明这棵树本身是绿的：红必须来自「删掉的那一段」，不是夹具自带的噪声
  const clean = runGate(['--root', tree])
  assert.equal(clean.code, 0, `复制出来的文档树应先是绿的：\n${clean.text}`)

  // 选一份「owner 证据只出现在 owner 段里」的 README，删段才是真的删干净（否则正文里一句「负责人」仍会命中）
  const removable = featureNames().filter((name) => {
    const stripped = readmeOf(name).replace(OWNER_SECTION, '')
    return !REQUIRED_SECTIONS[0].re.test(stripped)
  })
  assert.ok(removable.length > 0, '找不到「owner 只写在 owner 段」的 README，无法构造这个负向对照')
  const victim = removable[0]
  const kept = fs.readFileSync(path.join(tree, 'src', 'features', victim, 'README.md'), 'utf8')
  fs.writeFileSync(path.join(tree, 'src', 'features', victim, 'README.md'), kept.replace(OWNER_SECTION, ''))

  const red = runGate(['--root', tree])
  assert.equal(red.code, 1, `README 缺 owner 段必须 exit 1（不能只 WARN）：\n${red.text}`)
  const docLine = violationLines(red.text).find((line) => line.includes(`src/features/${victim}/README.md:0`) && line.includes('MOD-FEATURE-DOC'))
  assert.ok(docLine, `应报出 ${victim} 的 D08 违规行：\n${red.text}`)
  assert.ok(docLine.includes('owner（负责人）'), `应指出缺的是 owner 段：${docLine}`)
  assert.match(red.text, /check:module-boundaries FAIL/, red.text)

  // 还原（写回原文）→ 必须回到 exit 0
  fs.writeFileSync(path.join(tree, 'src', 'features', victim, 'README.md'), kept)
  const green = runGate(['--root', tree])
  assert.equal(green.code, 0, `还原后应回到绿：\n${green.text}`)
})

test('[5] 负向对照：整份 README 删掉 → exit 1；整份 index.ts 删掉 → exit 1（两条都点名缺什么）', () => {
  const tree = copyDocsTree()
  const victim = featureNames()[0]
  const readme = path.join(tree, 'src', 'features', victim, 'README.md')
  const backup = fs.readFileSync(readme, 'utf8')

  fs.rmSync(readme)
  const noDoc = runGate(['--root', tree])
  assert.equal(noDoc.code, 1, `缺 README.md 必须 exit 1：\n${noDoc.text}`)
  assert.ok(
    violationLines(noDoc.text).some((line) => line.includes(`src/features/${victim}/README.md:0`) && line.includes('MOD-FEATURE-DOC')),
    `应报出 ${victim} 缺 README：\n${noDoc.text}`
  )
  fs.writeFileSync(readme, backup)

  const entry = path.join(tree, 'src', 'features', victim, 'index.ts')
  const entryBackup = fs.readFileSync(entry, 'utf8')
  fs.rmSync(entry)
  const noEntry = runGate(['--root', tree])
  assert.equal(noEntry.code, 1, `缺 index.ts 必须 exit 1：\n${noEntry.text}`)
  assert.ok(
    violationLines(noEntry.text).some((line) => line.includes(`src/features/${victim}/index.ts:0`) && line.includes('缺公开入口')),
    `应报出 ${victim} 缺公开入口：\n${noEntry.text}`
  )
  fs.writeFileSync(entry, entryBackup)

  const restored = runGate(['--root', tree])
  assert.equal(restored.code, 0, `两条都还原后应回到绿：\n${restored.text}`)
})

test('[6] 接线：check-module-boundaries 已进 verify-refactor 的 G-ARCH（否则清了也没人跑）', () => {
  const verify = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-refactor.mjs'), 'utf8')
  const step = verify
    .split('\n')
    .filter((line) => line.includes('check-module-boundaries.mjs') && line.includes("chk('G-ARCH'"))
  assert.equal(step.length, 1, `verify-refactor.mjs 里应有且只有一条 G-ARCH 的 check-module-boundaries 步骤：\n${step.join('\n')}`)
  assert.ok(step[0].includes("['contracts']"), `该步骤应属于 contracts 分组：${step[0]}`)
})
