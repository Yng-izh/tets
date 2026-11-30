// [layer: unit | 依赖: 无（纯 Node + 读文件，不跑 RN/Expo） | 耗时: <2s]
//
// P6-B：`apps/mobile` 平台库直连收口切片。
//
// 为什么要有它：`MONO-PLATFORM-ISOLATION` 从 2 降到 0 只证明了「门禁现在数到 0」，
// 证明不了「以后不会悄悄长回来」，也证明不了「收口之后能力还在」——把两处 import 一删、
// 把函数体留空，门禁同样是绿的。所以这里补五条断言：
//   [1] 零断言 + 负向对照：`apps/mobile/src/**` 与 `apps/mobile/app/**` 里**没有任何**
//       `expo-file-system` / `expo-sqlite` / `expo-secure-store` 的 import 说明符，
//       并且同一个扫描器喂一条假违规必须变红（否则这条绿是空转）；
//   [2] 两处收口**真的接到了包里的函数**（不是删掉调用、不是留个本地空壳）：
//       安全存储 → `@jingluo/infrastructure/security/native` 的 `createNativeSecureStore`；
//       文件读写 → `@jingluo/infrastructure/filesystem/native` 的 `readUriBytes` / `writeCacheBytes`；
//   [3] 平台库在 `packages/infrastructure/**` 里**只有隔离文件**在 import：
//       `expo-secure-store` 的唯一 import 点是 `security/native.ts`，`expo-file-system` 的唯一
//       import 点是 `filesystem/native.ts`（"能力搬进包"不等于"包内可以到处摸平台库"）；
//   [4] 两条解析通道都在：`packages/infrastructure/package.json` 的 exports 声明 `./security/native`，
//       `apps/mobile/tsconfig.json` 的 paths 有对应映射，`resolveWorkspacePackage()` 也解析得到
//       —— 缺任何一条都是真机 ERR_MODULE_NOT_FOUND / tsc TS2307；
//   [5] `DEBT_BASELINE['MONO-PLATFORM-ISOLATION']` 必须等于门禁 `--json` 的**实测命中数**，且为 0
//       —— 防基线虚高（改好了却不降 = 台账失真）与虚低（漏登记 = 门禁空转）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, resolveWorkspacePackage } from '../helpers/dom-env.mjs'
import { DEBT_BASELINE, stripComments } from '../../scripts/check-mono-boundaries.mjs'

const MOBILE_TREES = ['apps/mobile/src', 'apps/mobile/app']
const PLATFORM_LIBS = ['expo-file-system', 'expo-sqlite', 'expo-secure-store']
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
// 与门禁 `check-mono-boundaries.mjs` 同一个说明符判据（含 `import('…')` 与 `require('…')`）
const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g

const toPosix = (p) => p.split(path.sep).join('/')

const walk = (relativeDir, out) => {
  const abs = path.join(ROOT, relativeDir)
  if (!existsSync(abs)) return out
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue
    const relative = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) walk(relative, out)
    else if (SOURCE_FILE.test(entry.name)) out.push(relative)
  }
  return out
}

/** 源码文本的全部 import 说明符（**去注释**：文件头讲历史的注释里会提到平台库名字） */
const specifiersOfSource = (source) => {
  const code = stripComments(source)
  IMPORT_SPECIFIER.lastIndex = 0
  return [...code.matchAll(IMPORT_SPECIFIER)].map((match) => match[1])
}

/** 一个文件的全部 import 说明符 */
const specifiersOfFile = (relativePath) =>
  specifiersOfSource(readFileSync(path.join(ROOT, relativePath), 'utf8'))

/** 平台库说明符判定：`expo-file-system` 与 `expo-file-system/legacy` 同属一条 */
const isPlatformLib = (spec) => PLATFORM_LIBS.some((lib) => spec === lib || spec.startsWith(`${lib}/`))

/** 给定一批「文件 → 说明符」，返回命中的平台库引用（`文件: 说明符`） */
const platformHits = (entries) =>
  entries
    .map(([file, specs]) => ({ file, specs: specs.filter(isPlatformLib) }))
    .filter((row) => row.specs.length > 0)
    .flatMap((row) => row.specs.map((spec) => `${row.file}: ${spec}`))
    .sort()

const mobileSources = () => MOBILE_TREES.flatMap((dir) => walk(dir, []))
const mobileEntries = () => mobileSources().map((file) => [file, specifiersOfFile(file)])

test('[1] apps/mobile 的 src/** 与 app/** 零平台库直连（含负向对照）', () => {
  const files = mobileSources()
  assert.ok(files.length > 0, 'apps/mobile 应当扫得到源码文件（否则这条断言是空转）')

  assert.deepEqual(
    platformHits(mobileEntries()),
    [],
    'apps/mobile 里不许直接 import expo-file-system / expo-sqlite / expo-secure-store：' +
      '平台能力只能经 @jingluo/infrastructure 的 isolation 文件转出来',
  )

  // 负向对照：同一个扫描器 + 同一条判据，喂一条违规必须抓到（证明上面的空数组不是判据失效）
  const poisoned = [
    [
      'apps/mobile/src/presentation/settings/useDataManagement.ts',
      specifiersOfSource("import * as FileSystem from 'expo-file-system/legacy'"),
    ],
    [
      'apps/mobile/app/(main)/settings.tsx',
      specifiersOfSource("import { getItemAsync, setItemAsync } from 'expo-secure-store'"),
    ],
  ]
  assert.deepEqual(platformHits(poisoned), [
    'apps/mobile/app/(main)/settings.tsx: expo-secure-store',
    'apps/mobile/src/presentation/settings/useDataManagement.ts: expo-file-system/legacy',
  ])
})

test('[2] 两处收口接到包里的函数，而不是删掉调用', () => {
  const kv = specifiersOfFile('apps/mobile/src/presentation/accounts/expoSecureStoreKv.ts')
  assert.ok(
    kv.includes('@jingluo/infrastructure/security/native'),
    '安全存储必须经 @jingluo/infrastructure/security/native 取端口',
  )
  const kvSource = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/accounts/expoSecureStoreKv.ts'),
    'utf8',
  )
  assert.match(kvSource, /createNativeSecureStore\s*\(/, 'expoSecureStoreKv 必须真的调用 createNativeSecureStore()')

  const data = specifiersOfFile('apps/mobile/src/presentation/settings/useDataManagement.ts')
  assert.ok(
    data.includes('@jingluo/infrastructure/filesystem/native'),
    '文件读写必须经 @jingluo/infrastructure/filesystem/native',
  )
  const dataSource = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/settings/useDataManagement.ts'),
    'utf8',
  )
  // 两个方向都要在：导入（读选中文件 → 字节）与导出（字节 → 缓存副本 uri）
  assert.match(dataSource, /\breadUriBytes\s*\(\s*asset\.uri\s*\)/, '导入方向必须调用 readUriBytes(asset.uri)')
  assert.match(dataSource, /\bwriteCacheBytes\s*\(\s*name\s*,\s*zipBytes\s*\)/, '导出方向必须调用 writeCacheBytes(name, zipBytes)')
  // 反向：legacy 的 base64 往返不该再出现在这个屏幕里（能力已下沉，屏幕只搬字节）
  assert.equal(/base64ToBytes|bytesToBase64/.test(dataSource), false, '屏幕不该再做 base64 编解码')
})

test('[3] packages/infrastructure 里只有 isolation 文件 import 平台库', () => {
  const entries = walk('packages/infrastructure/src', []).map((file) => [file, specifiersOfFile(file)])
  const hitsOf = (lib) =>
    entries
      .filter(([, specs]) => specs.some((spec) => isPlatformLib(spec) && (spec === lib || spec.startsWith(`${lib}/`))))
      .map(([file]) => file)
      .sort()

  assert.deepEqual(hitsOf('expo-secure-store'), ['packages/infrastructure/src/security/native.ts'])
  assert.deepEqual(hitsOf('expo-file-system'), ['packages/infrastructure/src/filesystem/native.ts'])
})

test('[4] 新增子路径的两条解析通道都在（exports / tsconfig paths / 运行期映射）', () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'packages/infrastructure/package.json'), 'utf8'))
  assert.equal(
    manifest.exports['./security/native'],
    './src/security/native.ts',
    'packages/infrastructure/package.json 必须声明 "./security/native"（否则包边界只能靠深层相对穿透）',
  )
  assert.equal(existsSync(path.join(ROOT, 'packages/infrastructure/src/security/native.ts')), true)

  // 通道 ①：node --test 侧
  assert.notEqual(
    resolveWorkspacePackage('@jingluo/infrastructure/security/native'),
    null,
    'resolveWorkspacePackage() 解析不到 @jingluo/infrastructure/security/native（运行期会 ERR_MODULE_NOT_FOUND）',
  )

  // 通道 ②：tsc 侧
  const tsconfig = readFileSync(path.join(ROOT, 'apps/mobile/tsconfig.json'), 'utf8')
  assert.match(
    tsconfig,
    /"@jingluo\/infrastructure\/security\/native":\s*\[/,
    'apps/mobile/tsconfig.json 的 paths 缺 @jingluo/infrastructure/security/native 映射（tsc 会 TS2307）',
  )
})

test('[5] DEBT_BASELINE 与门禁 --json 实测一致，且 MONO-PLATFORM-ISOLATION 已归零', () => {
  // 用 spawnSync 而不是 execFileSync：退出码由**所有**规则共同决定（别的切片改动会让别的规则短暂超标），
  // 这条断言只认 MONO-PLATFORM-ISOLATION 的命中数，所以只要 stdout 里的 JSON 可解析就继续。
  const run = spawnSync(process.execPath, ['scripts/check-mono-boundaries.mjs', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.ok(typeof run.stdout === 'string' && run.stdout.trim() !== '', `门禁 --json 没有输出：${run.stderr}`)
  // 门禁在 JSON 之后还会打印「债务下降 / 超标」提示行（`console.log`），所以只取到最后一个顶格 `}`：
  // JSON 是 `JSON.stringify(…, null, 2)` 打的，末尾的顶格 `}` 就是它的结尾。
  const end = run.stdout.lastIndexOf('\n}')
  assert.notEqual(end, -1, `门禁 --json 输出里找不到 JSON 结尾：${run.stdout.slice(0, 200)}`)
  const report = JSON.parse(run.stdout.slice(0, end + 2))
  const measured = report.debt.counts['MONO-PLATFORM-ISOLATION'] ?? 0

  assert.equal(
    DEBT_BASELINE['MONO-PLATFORM-ISOLATION'],
    measured,
    `MONO-PLATFORM-ISOLATION 基线 ${DEBT_BASELINE['MONO-PLATFORM-ISOLATION']} 与实测 ${measured} 不一致：` +
      '改好了就把基线下调，漏登记就补，不要留空转的余量',
  )
  assert.equal(measured, 0, '本切片的目标就是这条债务归零：实测必须是 0')
  assert.deepEqual(
    report.debt.hardFail.filter((violation) => violation.rule === 'MONO-PLATFORM-ISOLATION'),
    [],
    '门禁不应把任何 MONO-PLATFORM-ISOLATION 命中判为硬失败',
  )
})
