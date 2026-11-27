// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// `scripts/sync-capabilities-docs.mjs`（W9-07 能力台账自动复算器）的行为测试。
//
// 要钉住的是「重算器真的在算」，不是「文档现在好看」：
//   1. 现行仓跑 `--check` 必须是 0（门禁能挂在 CI 上的前提）；
//   2. 手改一个计数 → `--check` 必须 1，还原 → 必须 0（负向对照）；
//   3. 在临时仓里**新增一个源文件**（带 1 条类别 1 + 1 条类别 3 命中）→ 重算结果与文档
//      都必须跟着变，`--check` 先红后（重写后）绿 —— 这条是「没有硬编码数字」的行为证明；
//   4. 明细表里出现一个实时复算里不存在的 `文件:行` → 必须失败关闭（exit 2），不许猜新行号；
//   5. 源码层面再钉一次：`scripts/sync-capabilities-docs.mjs` 的代码里不许有 3 位以上的
//      数字字面量（有就说明某个计数被写死了），也不许自带规则表（规则只能来自 `scripts/lib/*`）。
//
// 临时仓 = `os.tmpdir()` 下的一份 `src/` + `docs/capabilities/*.md` 拷贝：不改本仓任何文件。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeLive, main } from '../../scripts/sync-capabilities-docs.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const DOC_PATHS = [
  'docs/capabilities/api.md',
  'docs/capabilities/css.md',
  'docs/capabilities/host.md',
]

/** 临时仓：拷一份 src + 三份文档。`fs.cpSync` 在这台机器的 Windows 上会崩（0xC0000409），逐文件拷。 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-07-caps-'))
const walkFiles = (dir) => {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}
const copies = []
const copyIn = (relative) => {
  const target = path.join(TMP, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(path.join(ROOT, relative), target)
  copies.push(target)
  return target
}
for (const full of walkFiles(path.join(ROOT, 'src'))) {
  const target = path.join(TMP, 'src', path.relative(path.join(ROOT, 'src'), full))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(full, target)
}
for (const relative of DOC_PATHS) copyIn(relative)

after(() => fs.rmSync(TMP, { recursive: true, force: true }))

const read = (root, relative) => fs.readFileSync(path.join(root, relative), 'utf8')
const write = (root, relative, text) => fs.writeFileSync(path.join(root, relative), text, 'utf8')

/** 只关心退出码：把工具自己的日志压掉，免得测试输出里全是「重写了 N 行」 */
const run = (argv) => {
  const log = console.log
  const error = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    return main(argv)
  } finally {
    console.log = log
    console.error = error
  }
}

/** 临时仓上的调用必须显式 --root，否则会去比对真仓（负向对照就会假绿） */
const runIn = (argv) => run([...argv, '--root', TMP])

/** 从 `| 合计 | … **66** |` 这种行里取第一个数字 */
const firstNumber = (line) => Number(/\d+/u.exec(line.replace(/^[^|]*\|/u, ''))?.[0] ?? Number.NaN)

const summaryRowNumber = (text, label) => {
  const line = text.split('\n').find((item) => item.startsWith(`| ${label} |`) || item.startsWith(`| **${label}** |`))
  assert.ok(line, `文档里找不到「${label}」行`)
  return firstNumber(line)
}

test('现行仓与临时仓的实时复算是同一套数字（重算器与 tests/unit/capabilities-docs-sync.test.mjs 同源）', () => {
  const live = computeLive(ROOT)
  const shadow = computeLive(TMP)

  assert.ok(live.api.total > 0 && live.css.hits > 0 && live.host.total > 0, '三份复算都必须有命中，否则「通过」没有意义')
  assert.deepEqual(
    { api: shadow.api.total, css: shadow.css.hits, host: shadow.host.total },
    { api: live.api.total, css: live.css.hits, host: live.host.total },
    '临时仓只是拷贝，复算结果必须与本仓一致（说明重算器不依赖写死的路径或数字）',
  )
  assert.equal(live.api.filesScanned, live.scope.total, '类别 1 的扫描文件数必须等于 src/** 的文件数')
})

test('现行仓的三份盘点文档与实时复算一致（--check 退出码 0）', () => {
  assert.equal(run(['--check']), 0, '仓库里的文档落后于复算了；跑 node scripts/sync-capabilities-docs.mjs 重写')
})

test('负向对照：手改一个计数 → --check 必须 1，还原 → 必须 0', () => {
  const file = path.join(TMP, DOC_PATHS[0])
  const original = fs.readFileSync(file, 'utf8')
  try {
    const tampered = original.replace(/(\n\| 合计 \|[^\n]*?\*\*)(\d+)(\*\*)/u, (_, head, value, tail) => {
      return `${head}${Number(value) + 1}${tail}`
    })
    assert.notEqual(tampered, original, '没能在 api.md §一 的合计行上动手，负向对照失效')
    fs.writeFileSync(file, tampered, 'utf8')
    assert.equal(runIn(['--check']), 1, '文档与复算不一致时 --check 必须 exit 1')
  } finally {
    fs.writeFileSync(file, original, 'utf8')
  }
  assert.equal(runIn(['--check']), 0, '还原之后必须重新变绿')
})

test('--check 是只读的（跑完不改任何文件）', () => {
  const before = DOC_PATHS.map((relative) => read(TMP, relative))
  assert.equal(runIn(['--check']), 0)
  assert.deepEqual(DOC_PATHS.map((relative) => read(TMP, relative)), before, '--check 不许写盘')
})

test('新增一个源文件后，重算结果与文档一起变：先红，重写后绿（无硬编码数字的行为证明）', () => {
  const fixture = path.join(TMP, 'src/zz-w9707-fixture/probe.ts')
  fs.mkdirSync(path.dirname(fixture), { recursive: true })
  fs.writeFileSync(
    fixture,
    [
      '// W9-07 测试夹具：故意引入 1 条类别 1 命中与 1 条类别 3 命中',
      "export const has = (value: object) => Object.hasOwn(value, 'w9-07')",
      "export const remember = () => localStorage.setItem('w9-07', 'x')",
      '',
    ].join('\n'),
    'utf8',
  )

  try {
    const live = computeLive(TMP)
    const baseline = computeLive(ROOT)
    assert.equal(live.api.total, baseline.api.total + 1, '夹具里的 Object.hasOwn 必须让类别 1 命中 +1')
    assert.equal(live.host.total, baseline.host.total + 1, '夹具里的 localStorage.setItem 必须让类别 3 命中 +1')
    assert.equal(live.scope.total, baseline.scope.total + 1, '夹具文件必须进入扫描范围')

    // 文档还停在旧数字 → 必须红
    assert.equal(runIn(['--check']), 1, '代码变了而文档没变，--check 必须红')

    // 重写 → 文档必须落到新数字上，并且自洽
    assert.equal(runIn([]), 0, '重写模式必须成功')
    assert.equal(runIn(['--check']), 0, '重写之后必须立刻自洽（否则 --check 无法挂 CI）')

    const apiText = read(TMP, DOC_PATHS[0])
    const hostText = read(TMP, DOC_PATHS[2])
    assert.equal(summaryRowNumber(apiText, '合计'), live.api.total, 'api.md §一 合计没有跟着重算')
    const hostTotalLine = hostText.split('\n').find((line) => line.includes('总计') && line.includes('条命中'))
    assert.ok(hostTotalLine, 'host.md 缺「总计 … 条命中」行')
    assert.equal(Number(/\d+/u.exec(hostTotalLine)?.[0] ?? Number.NaN), live.host.total, 'host.md 总计没有跟着重算')
    assert.ok(
      apiText.includes('src/zz-w9707-fixture/probe.ts:2'),
      'api.md 逐条命中表里必须出现夹具文件的新行',
    )
  } finally {
    fs.rmSync(path.dirname(fixture), { recursive: true, force: true })
    for (const relative of DOC_PATHS) copyIn(relative)
  }

  assert.equal(runIn(['--check']), 0, '夹具删掉、文档还原之后必须重新变绿')
})

test('明细表里出现复算里不存在的 文件:行 → 失败关闭（exit 2，不猜新行号）', () => {
  const relative = DOC_PATHS[1]
  const file = path.join(TMP, relative)
  const original = fs.readFileSync(file, 'utf8')
  try {
    const tampered = original.replace('`app/App.module.css:3,28,77`', '`app/App.module.css:3,28,999`')
    assert.notEqual(tampered, original, '没能在 css.md §2.7 的第一列上动手，负向对照失效')
    fs.writeFileSync(file, tampered, 'utf8')
    assert.equal(runIn(['--check']), 2, '§2 明细引用了不存在的行号时必须失败关闭，不能静默通过')
    assert.equal(runIn([]), 2, '重写模式同样不许把人工结论挂到别的行号上')
    assert.equal(fs.readFileSync(file, 'utf8'), tampered, '失败关闭时不许写盘')
  } finally {
    fs.writeFileSync(file, original, 'utf8')
  }
  assert.equal(runIn(['--check']), 0, '还原之后必须重新变绿')
})

test('参数错误 / 不存在的根目录一律失败关闭（exit 2）', () => {
  assert.equal(run(['--nope']), 2, '未知参数必须 exit 2')
  assert.equal(run(['--root', path.join(TMP, 'not-a-repo')]), 2, '根目录没有 src 时必须 exit 2，不许当 0')
  assert.equal(run(['--help']), 0, '--help 是正常用法')
})

test('重算器源码里没有任何写死的计数（3 位以上数字字面量、自带规则表都算）', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/sync-capabilities-docs.mjs'), 'utf8')
  // 注释与文档字符串里写数字是为了解释口径，不算硬编码，先抹掉
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|\s)\/\/[^\n]*/gu, '$1')

  const bigNumbers = [...code.matchAll(/(?<![\w.$])\d{3,}(?![\w.])/gu)].map((match) => match[0])
  assert.deepEqual(bigNumbers, [], `重算器里出现了 3 位以上的数字字面量：${bigNumbers.join('、')}`)

  for (const forbidden of ['CAPABILITY_RULES', 'firstSupported:', 'chrome:', 'pattern:', 'guardTokens']) {
    assert.ok(!code.includes(forbidden), `重算器自带了口径字段 ${forbidden}，规则必须只来自 scripts/lib/*`)
  }

  // 单一真源：三个 audit 模块都必须真的被 import
  for (const module of ['apiAssumptionAudit.mjs', 'cssAssumptionAudit.mjs', 'hostCapabilityAudit.mjs']) {
    assert.ok(source.includes(`./lib/${module}`), `重算器没有从 ${module} 取数（那就会变成第二份口径）`)
  }
})
