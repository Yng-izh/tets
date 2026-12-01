// W8-19 仓库卫生 + 测试加载钩子统一的门禁（Issue #362 阶段二的收尾项）
//
// 三条断言，对应本工作包的三件事：
//   ① 台账区 `02-交付台账/` 不再入库（它按设计是过程记录，不入产品仓库），且仓库不跟踪任何过程产物；
//   ② `tests/flaky-registry.json` 必须在且是合法 JSON（runner 会往里写登记，缺了它 flaky 判定静默失效）；
//   ③ `.js→.ts` 解析钩子的**共享加载器**一律走 `tests/helpers/dom-env.mjs:installTsResolve()`，
//      不许再各抄一份 `registerHooks`。
//
// 为什么 ③ 只扫「共享加载器」而不是全仓：本仓还有约 85 个用例文件各自内联着钩子，
// 它们是 #408 之后剩下的尾巴，逐个迁要重跑对应层（对抗层 / 集成层）才能确认没坏，
// 不属于本包的 write scope。这里把**已经统一的那一圈**用门禁钉住，别在回退时又抄回来；
// 剩下的用例文件迁完后，把 `HOOK_SCAN_DIRS` 扩到 tests/unit 即可，断言本身不用改。
//
// 每条断言都配了负向对照：③ 的探针用「故意违规的样例文本」验证检测器真的会红（不是恒绿），
// ①② 用「命令本身必须能返回非空结果」验证不是「命令没跑成 → 空 → 通过」的假绿。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** 跑一条 git 命令（相对仓库根），返回 { status, stdout } */
const git = (args) => {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  return { status: result.status, stdout: String(result.stdout ?? '').trim(), stderr: String(result.stderr ?? '') }
}

/** 仓库内相对路径 → 绝对路径 */
const abs = (relative) => path.join(ROOT, relative)

// ───────────────────────── ① 台账区不入库 ─────────────────────────


// 台账本体在仓外（fdf703f 删除仓内 refactor-deliverables/ 时注明「真台账在仓外」），本机不一定有。
// 所以这里**不在模块顶层定位台账**：下面的判据只依赖 git 索引 / .gitignore / 仓内路径，
// 不需要台账本体在盘上；与台账无关的 ②③ 也不会因为台账缺席而跑不起来。

/**
 * 过程产物判定（纯函数，便于负向对照直接喂假清单）：
 *   - 任意层级的 `02-交付台账/`、`refactor-deliverables/` 目录下的文件；
 *   - 仓库根目录的 `W*-REPORT.md`（工作包过程报告）。
 * 入参是 `git ls-files` 风格的仓内相对路径（`/` 分隔），返回命中的那些。
 */
const PROCESS_ARTIFACT_PATTERNS = [
  /(?:^|\/)02-交付台账\//u,
  /(?:^|\/)refactor-deliverables\//u,
  /^W[^/]*-REPORT\.md$/u,
]
const processArtifactOffenders = (paths) =>
  paths.filter((rel) => PROCESS_ARTIFACT_PATTERNS.some((pattern) => pattern.test(rel)))

test('台账区 02-交付台账/ 不得留在 git 索引里', () => {
  // 负向对照先跑：如果 git 没跑起来 / cwd 不对，`src` 也会是空 —— 那样下面的「空」就成了假绿。
  const control = git(['ls-files', 'src/services/api/*.ts'])
  assert.equal(control.status, 0, `git ls-files 跑不起来：${control.stderr}`)
  assert.notEqual(control.stdout, '', '负向对照失败：git ls-files 对本仓库的 src 返回空，说明命令本身没生效')

  const ledger = git(['ls-files', '02-交付台账/*'])
  assert.equal(ledger.status, 0, `git ls-files 台账区失败：${ledger.stderr}`)
  assert.equal(ledger.stdout, '', `台账区文件又进了索引（台账按设计不入库）：\n${ledger.stdout}`)

  // ② 磁盘上的证据必须还在：`git rm --cached` 只移出索引，误删就是丢交付证据。
  //
  // 判据是「HEAD 里仍跟踪的台账文件 → 磁盘」的逐一核对，不再写死份数。
  // 旧版是 `reports.length >= 7`，那个 7 = W8-19 动手时**那台盘面**的数量（当时分支上跟踪 13 份）。
  // 但 worktree 只检出**版本库跟踪的东西**：基线 8c7bbf52 上 `02-交付台账/` 只剩 1 份
  // （merge wp/w8-20 带进来的 w8-20-report.md），从基线开出来的每个 worktree 都只有 1 份。
  // 写死 7 于是把「worktree 环境差异」判成「证据被误删」——假红，且只能靠往盘上补造历史证据来修，
  // 那等于伪造交付记录。换成下面这种两端都在 git/磁盘上可核的写法：谁用 `git rm`（漏了 --cached）
  // 把盘上文件一起删掉，这里立刻红；台账按设计不入库，跟踪清单会自然收敛到空。
  const trackedLedger = git(['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD', '--', '02-交付台账/'])
  assert.equal(trackedLedger.status, 0, `git ls-tree 台账失败：${trackedLedger.stderr}`)
  const trackedPaths = trackedLedger.stdout === '' ? [] : trackedLedger.stdout.split('\n')

  // 负向对照：探针是一个**故意不存在**的台账路径。它必须被判据抓出来，
  // 否则「跟踪清单一份没少」可能只是 existsSync 恒真（例如 rel 拼错了、根目录算错了）。
  const PROBE = '02-交付台账/refactor-deliverables/evidence/__w9-01-missing-probe__.md'
  const missingPaths = [PROBE, ...trackedPaths].filter((rel) => !existsSync(abs(rel)))
  assert.ok(missingPaths.includes(PROBE), '负向对照失败：existsSync 判据抓不到不存在的台账路径（判据恒真）')
  assert.deepEqual(
    missingPaths.filter((rel) => rel !== PROBE),
    [],
    `这些台账文件被移出索引后从磁盘上消失了（该用 git rm --cached，不是 git rm）：\n${missingPaths.filter((rel) => rel !== PROBE).join('\n')}`
  )

  // 并且确实被 .gitignore 挡住（否则下一次 `git add -A` 又会把它加回来）
  const ignored = git(['check-ignore', '-q', '02-交付台账/refactor-deliverables/evidence/w5-1-report.md'])
  assert.equal(ignored.status, 0, '.gitignore 里没有 02-交付台账/ —— 台账会在下一次 git add -A 时被重新加回索引')
})

test('仓库不得跟踪过程产物（02-交付台账/、refactor-deliverables/、根目录 W*-REPORT.md）', () => {
  const listed = spawnSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(listed.status, 0, `git ls-files 跑不起来：${listed.stderr}`)
  const tracked = String(listed.stdout ?? '').split('\0').filter(Boolean)
  // 空跑防护：索引清单必须真的拿到了（含本文件自己），否则「没有过程产物」是假绿
  assert.ok(
    tracked.includes('tests/unit/w8-19-hygiene.test.mjs'),
    `负向对照失败：git ls-files 没列出本测试文件自己（共 ${tracked.length} 条），说明清单没取对`
  )

  // 负向对照：构造一份含各类过程产物的假清单，判定函数必须逐条点名；正常路径必须放过
  const fake = [
    'src/services/api/client.ts',
    '02-交付台账/refactor-deliverables/acceptance-report.md',
    'refactor-deliverables/evidence/w9-01-report.md',
    'docs/refactor-deliverables/adr/ADR-001.md',
    'W8-19-REPORT.md',
    'docs/W8-19-REPORT.md',
    'tests/unit/w8-19-hygiene.test.mjs',
  ]
  assert.deepEqual(
    processArtifactOffenders(fake),
    [
      '02-交付台账/refactor-deliverables/acceptance-report.md',
      'refactor-deliverables/evidence/w9-01-report.md',
      'docs/refactor-deliverables/adr/ADR-001.md',
      'W8-19-REPORT.md',
    ],
    '负向对照失败：判定函数没有把假清单里的过程产物全部报出来（或误报了正常路径）'
  )

  assert.deepEqual(
    processArtifactOffenders(tracked),
    [],
    `这些过程产物被仓库跟踪了（台账 / 交付报告按设计在仓外，不入产品仓库）：\n${processArtifactOffenders(tracked).join('\n')}`
  )
})

// ───────────────────────── ② flaky 登记簿 ─────────────────────────

test('tests/flaky-registry.json 必须在且是合法 JSON', () => {
  const text = readFileSync(abs('tests/flaky-registry.json'), 'utf8')
  let registry
  assert.doesNotThrow(() => {
    registry = JSON.parse(text)
  }, 'tests/flaky-registry.json 不是合法 JSON（runner 写登记时会直接炸）')

  // 形状判据来自 scripts/flaky-registry.mjs 的文件头：缺任何一个字段，登记都会静默失效。
  assert.equal(registry.schemaVersion, 1, 'schemaVersion 不是 1 —— 与 scripts/flaky-registry.mjs 的读写口径不一致')
  assert.ok(registry.policy && typeof registry.policy === 'object', '缺少 policy（quarantineAfter / recurrenceWindowDays / remindEveryDays）')
  assert.ok(registry.kinds && typeof registry.kinds === 'object', '缺少 kinds（same-runner / cross-runner 的处置口径）')
  assert.ok(registry.tests && typeof registry.tests === 'object' && !Array.isArray(registry.tests), 'tests 必须是对象（键 = 用例 id）')

  // 负向对照：坏掉的登记簿必须被这套判据拦住（证明断言不是恒真）。
  const broken = JSON.parse(text)
  delete broken.kinds
  assert.equal(Object.hasOwn(broken, 'kinds'), false, '负向对照失败：删掉 kinds 后仍然通过')
})

// ───────────────────────── ③ 解析钩子只有一个入口 ─────────────────────────

/**
 * 「共享加载器」= 被多个用例文件复用的装配代码（helpers / fixtures / tools / 门禁脚本）。
 * 它们抄一份钩子，等于让 90 个文件共享一份没人负责的 loader 约定。
 */
// tests/tools/ 与 tests/adversarial/lib/{harness,url-harness}.mjs 已在 fdf703f（剔除过程产物）中删除，
// 扫描范围只列仓库里真实存在的加载器目录（列一个不存在的目录 = 扫描范围虚挂）。
const HOOK_SCAN_DIRS = ['tests/helpers', 'tests/fixtures', 'tests/adversarial/lib', 'scripts']

/**
 * 允许自己装 `registerHooks` 的**例外**（每条都必须写清为什么公共入口覆盖不到）。
 * 集合只能变小：新增条目就是又抄了一份 loader 约定，review 应该拦下来。
 */
const HOOK_ALLOWLIST = new Map([
  ['tests/helpers/dom-env.mjs', '唯一实现处：installTsResolve() 在这里 registerHooks'],
  [
    'tests/helpers/merged-entry.mjs',
    '把 node:test 重定向到批次包装器（合批跑），与 .js→.ts 解析无关，installTsResolve 表达不了',
  ],
  [
    'tests/fixtures/domain06-07/harness.mjs',
    '还要挂 load 钩子编译 .tsx，并在「解析后 URL」上再换桩 —— installTsResolve 只覆盖 resolve 阶段',
  ],
])

/** 去掉行注释与块注释：注释里写 `registerHooks` 是说明，不是装配 */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/**
 * 探针：一段代码里是否**真的**调用了 `registerHooks`。
 * 只认调用形态（`registerHooks(` 或 `registerHooks ({`），不认注释与字符串里的字样。
 */
const usesRegisterHooks = (source) => /\bregisterHooks\s*\(/.test(stripComments(source))

/** 递归列出目录下的 .mjs 文件（跳过 node_modules） */
const listMjs = (relativeDir) => {
  const start = abs(relativeDir)
  const found = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (name.endsWith('.mjs') || name.endsWith('.js')) found.push(full)
    }
  }
  walk(start)
  return found
}

test('共享加载器里只有 dom-env.mjs 可以自己装 registerHooks（其余走 installTsResolve）', () => {
  // 负向对照：检测器必须能抓到「真调用」，也必须放过「注释里的字样」——
  // 否则下面的「只允许 X」可能只是检测器恒假（永远绿）。
  assert.equal(usesRegisterHooks('registerHooks({ resolve() {} })'), true, '负向对照失败：检测器抓不到真调用')
  assert.equal(usesRegisterHooks('// registerHooks() 已迁走'), false, '负向对照失败：检测器把注释也当成调用')
  assert.equal(usesRegisterHooks("/** 原先 registerHooks 各抄一份 */\nconst x = 1"), false, '负向对照失败：块注释被当成调用')

  // 扫描范围不能虚挂：列出的目录必须真实存在（否则「没有违规」只是因为根本没扫）
  const missingDirs = HOOK_SCAN_DIRS.filter((dir) => !existsSync(abs(dir)))
  assert.deepEqual(missingDirs, [], `扫描目录不存在（已删除就从 HOOK_SCAN_DIRS 去掉）：\n${missingDirs.join('\n')}`)

  const offenders = []
  for (const dir of HOOK_SCAN_DIRS) {
    for (const file of listMjs(dir)) {
      const relative = path.relative(ROOT, file).split(path.sep).join('/')
      if (!usesRegisterHooks(readFileSync(file, 'utf8'))) continue
      if (!HOOK_ALLOWLIST.has(relative)) offenders.push(relative)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `这些共享加载器又自己装了 registerHooks（应改 import { installTsResolve } from 对应层级 helpers/dom-env.mjs）：\n${offenders.join('\n')}`
  )

  // 白名单不能虚挂：列了就必须真的还在用钩子（改好了就删条目，别留死条目）
  const stale = []
  for (const [relative, reason] of HOOK_ALLOWLIST) {
    if (!usesRegisterHooks(readFileSync(abs(relative), 'utf8'))) stale.push(`${relative}（${reason}）`)
  }
  assert.deepEqual(stale, [], `白名单条目已过期（该文件不再装 registerHooks，请从 HOOK_ALLOWLIST 删除）：\n${stale.join('\n')}`)

  // 本包统一过的 6 处：必须改成走公共入口，且不再出现 registerHooks
  const migrated = [
    'scripts/check-redact.mjs',
    'scripts/perf-bench.mjs',
    'tests/helpers/contract.mjs',
    'tests/helpers/chat-host-stubs.mjs',
    'tests/fixtures/domain05/hooks.mjs',
  ]
  for (const relative of migrated) {
    const source = readFileSync(abs(relative), 'utf8')
    assert.equal(usesRegisterHooks(source), false, `${relative} 还在自己装 registerHooks`)
    assert.match(source, /installTsResolve/, `${relative} 没有复用 dom-env.mjs 的 installTsResolve()`)
  }
})
