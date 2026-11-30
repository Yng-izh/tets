// [layer: unit | 依赖: 无（纯 Node + 读文件，不跑 RN/Expo） | 耗时: <1s]
//
// P5-A：移动端「相对 import 归零」切片。
//
// 为什么要有它：`MONO-CROSS-PKG-REL` 的基线从 282 降到 229 是一次**人肉批量替换**的结果 ——
// 换错一个说明符（少了 `/index.ts`、写成 `@jingluo/core` 而少了子路径）不会让门禁变红（门禁只看
// 「相对路径有没有逃出包根」，改坏了的包名照样「不逃出」），只会在真机/打包时才炸。所以这里补三条
// 断言，把「批量替换的结果」钉住：
//   [1] apps/mobile 里**指向 packages/ 的相对 import** 只能是冻结的 10 条「目标包没声明该子路径」
//       的历史遗留（外加白名单为空：不允许按模式放行，多一条就红）；
//   [2] 更硬的零断言：这 10 条的目标子路径，在其包的 `exports` 表里**确实没有**——
//       也就是说「凡是包已经声明的子路径，apps/mobile 一律已改成包名」，真有漏改的立刻红；
//   [3] `DEBT_BASELINE['MONO-CROSS-PKG-REL']` 必须等于门禁 `scan()` 的实测命中数
//       —— 防基线虚高（有人改好了却不降基线，债务台账失真）与虚低（漏登记，门禁空转）。
// 另外两条守「换引用方式」的副作用面：
//   [4] apps/mobile 里每个 `@jingluo/*` 说明符都能被运行期映射（`resolveWorkspacePackage`）解析，
//       且 tsconfig `paths` 里有对应映射 —— 两条通道任一缺就是 ERR_MODULE_NOT_FOUND / TS2307；
//   [5] `apps/mobile/package.json` 没有新增 `"./*"` 之类的通配依赖（通配会把包边界退化成目录穿透）。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, resolveWorkspacePackage } from '../helpers/dom-env.mjs'
import { DEBT_BASELINE, scan, stripComments } from '../../scripts/check-mono-boundaries.mjs'

const MOBILE = 'apps/mobile'
const toPosix = (p) => p.split(path.sep).join('/')
const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g

const walk = (dir, out) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(abs, out)
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(abs)
  }
  return out
}

/** apps/mobile 下每个「相对说明符 → 规范化目标（仓库相对 posix）」的实际引用。 */
const mobileRelativeImports = () => {
  const rows = []
  for (const abs of walk(path.join(ROOT, MOBILE), [])) {
    const rel = toPosix(path.relative(ROOT, abs))
    const code = stripComments(readFileSync(abs, 'utf8'))
    IMPORT_SPECIFIER.lastIndex = 0
    let match
    while ((match = IMPORT_SPECIFIER.exec(code)) !== null) {
      const spec = match[1]
      if (!spec.startsWith('.')) continue
      rows.push({ file: rel, spec, target: toPosix(path.normalize(path.join(path.dirname(rel), spec))) })
    }
  }
  return rows
}

/**
 * 冻结清单：目标**已搬进 packages/**、但该包的 `exports` 表还没开放这条子路径（或该目录根本没有
 * package.json）的相对 import。这两类都只能改 `packages/**` 才能收口 —— 不在本切片的写域里，
 * 所以逐条登记、只减不增（**不是**按模式放行的白名单：多一条就红）。
 */
const BLOCKED = [
  // ui-native 的 `exports` 只开放 ./theme、./theme/useTokens、./components、./chat、./icons、./testIDs：
  // SettingsDialogShell / update / themePreference 三个子路径都没声明（补 exports 属 ui-native 那一刀）。
  ['apps/mobile/app/(main)/settings.tsx', 'packages/ui-native/src/settings/SettingsDialogShell.js', 'ui-native 未声明 ./settings'],
  ['apps/mobile/src/presentation/settings/SettingsPageFrame.tsx', 'packages/ui-native/src/settings/SettingsDialogShell.js', 'ui-native 未声明 ./settings'],
  ['apps/mobile/src/presentation/settings/SettingsScreen.tsx', 'packages/ui-native/src/settings/SettingsDialogShell.js', 'ui-native 未声明 ./settings'],
  ['apps/mobile/src/presentation/settings/SettingsScreen.tsx', 'packages/ui-native/src/update/index.js', 'ui-native 未声明 ./update'],
  ['apps/mobile/src/shell/ForcedUpdateDialog.tsx', 'packages/ui-native/src/update/UpdateDialog.js', 'ui-native 未声明 ./update/UpdateDialog'],
  ['apps/mobile/src/presentation/settings/settingsStore.ts', 'packages/ui-native/src/theme/themePreference.js', 'ui-native 未声明 ./theme/themePreference'],
  // design-tokens 整包还没有 package.json（源码在 packages/design-tokens/*.ts，不是 src/），
  // 没有包名可走 —— 与 packages/ui-native 自己那 5 条 `../../../design-tokens/*.js` 是同一次收口。
  ['apps/mobile/src/presentation/accounts/PasswordField.tsx', 'packages/design-tokens/presentation.js', 'design-tokens 没有 package.json'],
  ['apps/mobile/src/presentation/models/ModelsScreen.tsx', 'packages/design-tokens/presentation.js', 'design-tokens 没有 package.json'],
  ['apps/mobile/src/presentation/settings/SettingsScreen.tsx', 'packages/design-tokens/presentation.js', 'design-tokens 没有 package.json'],
  ['apps/mobile/src/presentation/wallet/WalletScreen.tsx', 'packages/design-tokens/presentation.js', 'design-tokens 没有 package.json'],
]

/** 包 exports 表里声明的子路径 → 目标文件（`./files` → `./src/files.ts`），没有 package.json 返回空表。 */
const declaredExports = () => {
  const table = new Map()
  const packagesDir = path.join(ROOT, 'packages')
  for (const name of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue
    const manifest = path.join(packagesDir, name.name, 'package.json')
    if (!existsSync(manifest)) continue
    const { exports: exportsMap } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (exportsMap === undefined) continue
    table.set(`packages/${name.name}`, Object.values(exportsMap))
  }
  return table
}

test('[1] apps/mobile 指向 packages/ 的相对 import 只剩冻结的 10 条（白名单为空，多一条即红）', () => {
  const intoPackages = mobileRelativeImports().filter((r) => r.target.startsWith('packages/'))
  const actual = intoPackages.map((r) => `${r.file}\u0000${r.target}`).sort()
  const expected = BLOCKED.map(([file, target]) => `${file}\u0000${target}`).sort()
  assert.deepEqual(
    actual,
    expected,
    'apps/mobile 里指向 packages/ 的相对 import 与冻结清单不一致：多出来的说明符说明目标已被包导出、应改包名；' +
      '少了的请同步收紧 BLOCKED（只减不增）',
  )
  assert.equal(intoPackages.length, 10, '冻结清单条数必须与实测一致')
})

test('[2] 零断言：凡是包 exports 已声明的子路径，apps/mobile 一律不再用相对 import', () => {
  const declared = declaredExports()
  const offenders = []
  for (const row of mobileRelativeImports()) {
    if (!row.target.startsWith('packages/')) continue
    const [pkgRoot, ...rest] = row.target.split('/')
    const pkg = `${pkgRoot}/${rest[0]}`
    const target = `./${rest.slice(1).join('/')}`
    const values = declared.get(pkg) ?? []
    // 相对 import 写的是 NodeNext 的 `.js`，exports 指向 `.ts`：两侧换成同一口径再比。
    const asTs = target.replace(/\.js$/, '.ts')
    const asIndexTs = target.replace(/\.js$/, '/index.ts')
    if (values.includes(asTs) || values.includes(asIndexTs)) {
      offenders.push(`${row.file} → ${row.target}（${pkg} 已声明该子路径）`)
    }
  }
  assert.deepEqual(offenders, [], '这些相对 import 的目标子路径已在包 exports 里声明，必须改成包名')
})

test('[3] DEBT_BASELINE 与门禁实测一致（防基线虚高 / 虚低）', () => {
  const result = scan(ROOT)
  assert.equal(result.fault, undefined, '门禁扫描不应故障')
  const measured = result.violations.filter((v) => v.rule === 'MONO-CROSS-PKG-REL').length
  assert.equal(
    DEBT_BASELINE['MONO-CROSS-PKG-REL'],
    measured,
    `MONO-CROSS-PKG-REL 基线 ${DEBT_BASELINE['MONO-CROSS-PKG-REL']} 与实测 ${measured} 不一致：` +
      '改好了就把基线下调，漏登记就补，不要留空转的余量',
  )
})

test('[4] apps/mobile 每个 @jingluo/* 说明符都能被运行期与 tsc 两条通道解析', () => {
  const specifiers = new Set()
  for (const abs of walk(path.join(ROOT, MOBILE), [])) {
    const code = stripComments(readFileSync(abs, 'utf8'))
    IMPORT_SPECIFIER.lastIndex = 0
    let match
    while ((match = IMPORT_SPECIFIER.exec(code)) !== null) {
      if (match[1].startsWith('@jingluo/')) specifiers.add(match[1])
    }
  }
  assert.ok(specifiers.size > 0, 'apps/mobile 应当已经在用 @jingluo/* 包名')

  // 通道 ①：`node --test` 侧（tests/helpers/dom-env.mjs:resolveWorkspacePackage）
  const unresolved = [...specifiers].filter((spec) => resolveWorkspacePackage(spec) === null).sort()
  assert.deepEqual(unresolved, [], '这些包名 resolveWorkspacePackage() 解析不到（运行期会 ERR_MODULE_NOT_FOUND）')

  // 通道 ②：tsc 侧（apps/mobile/tsconfig.json 的 paths，含通配）
  const tsconfig = readFileSync(path.join(ROOT, MOBILE, 'tsconfig.json'), 'utf8')
  const keys = [...tsconfig.matchAll(/"(@jingluo\/[^"]+)":\s*\[/g)].map((m) => m[1])
  const coveredBy = (spec) =>
    keys.some((key) => {
      if (key === spec) return true
      const star = key.indexOf('*')
      return star !== -1 && spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1))
    })
  const uncovered = [...specifiers].filter((spec) => !coveredBy(spec)).sort()
  assert.deepEqual(uncovered, [], '这些包名在 apps/mobile/tsconfig.json 的 paths 里没有映射（tsc 会 TS2307）')
})

test('[5] apps/mobile/package.json 没有新增通配依赖（"./*" 之类）', () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, MOBILE, 'package.json'), 'utf8'))
  const names = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
  const wildcards = names.filter((name) => name.includes('*'))
  assert.deepEqual(wildcards, [], '包依赖里不许出现通配包名/子路径：它会把包边界退化成目录穿透')
  // 反向确认包名仍是「裸包名 + 显式子路径」，而不是把 packages/ 塞进依赖：仓库没有 workspace 链接，
  // 真加一条 file: 依赖会在 `pnpm install` 时引入第二份真源（本轮禁止 install）。
  const fileDeps = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([, v]) =>
    String(v).startsWith('file:'),
  )
  assert.deepEqual(fileDeps, [], 'apps/mobile 不许用 file: 依赖指向 packages/（会引入第二份真源）')
})
