// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-02 · D03「UI 不得直连基础设施」商业化 / API 探测这 6 条豁免的清除。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-02-ui-no-infra-commerce.test.mjs
//
// 断言口径（不是自己另写一套扫描器，而是直接调用 scripts/check-architecture.mjs 的 scan/runCheck，
// 门禁怎么判这里就怎么判）：
//   1. 四个组件在真实依赖图里不再命中 CONFIG.uiForbiddenTargets / uiForbiddenExternal；
//   2. 基础设施没被删掉，只是搬到了用例层（useCases.ts / probeUseCase.ts 仍依赖它们）——
//      否则「规则变绿」可能只是把能力删了；
//   3. allowlist 里属于本包的 6 条确实删了、ALLOW_MAX 同步下调，整仓仍然 PASS。
//
// 负控（每条都必须变红，否则这门禁等于摆设）：
//   · 把违规 import 注回真实文件的**副本** → 必须报 ARCH-UI-NO-INFRA（含 @capacitor/browser 直连）；
//   · 把已删的 allowlist 条目加回去 → 必须报 ARCH-ALLOWLIST（过期条目 / 条目数超上限）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const arch = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-architecture.mjs')).href)
const { CONFIG, ALLOWLIST, ALLOW_MAX, runCheck, scan } = arch

const UI_RULE = 'ARCH-UI-NO-INFRA'
/** 本包清掉的 6 条豁免涉及的 4 个文件（都在 W8-02 的 write scope 内） */
const COMPONENTS = [
  'src/components/settings/OursServicesDialog.tsx',
  'src/components/settings/PaymentRecordsDialog.tsx',
  'src/components/settings/ApiConfigFields.tsx',
  'src/components/settings/useApiKeyForm.ts',
]
/** 组件现在应该调用的用例模块（属 services 层，不在 uiForbiddenTargets 里） */
const COMPONENT_USE_CASE = {
  'src/components/settings/OursServicesDialog.tsx': 'src/services/ours/useCases.ts',
  'src/components/settings/PaymentRecordsDialog.tsx': 'src/services/ours/useCases.ts',
  'src/components/settings/ApiConfigFields.tsx': 'src/services/api/probeUseCase.ts',
  'src/components/settings/useApiKeyForm.ts': 'src/services/api/probeUseCase.ts',
}

/** 与 layerRules 同一个判据：外部包按 uiForbiddenExternal 的前缀测试、相对依赖按解析后的目标路径 */
const forbiddenDeps = (deps) =>
  deps.filter((dep) =>
    dep.external
      ? CONFIG.uiForbiddenExternal.some(([, test]) => test(dep.spec)) ||
        CONFIG.uiForbiddenTargets.includes(dep.spec)
      : CONFIG.uiForbiddenTargets.includes(dep.target)
  )

const uiHitsOf = (violations, file) =>
  violations.filter((x) => x.rule === UI_RULE && x.file === file)

/**
 * 目录复制：这里不用 `fs.cpSync` —— 本机 Node 在 Windows 上对它整棵 `src/` 会直接把进程打死
 * （exit 0xC0000409，连 TAP 头都来不及输出），所以用一个显式的 readdir 递归，行为可预期。
 */
const copyTree = (from, to, { skip = [] } = {}) => {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.includes(entry.name)) continue
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    if (entry.isDirectory()) copyTree(src, dst, { skip })
    else if (entry.isFile()) fs.copyFileSync(src, dst)
  }
}

test('四个组件在真实依赖图里不再直连基础设施 / @capacitor', () => {
  const { files } = scan(ROOT)
  for (const file of COMPONENTS) {
    const info = files.get(file)
    assert.ok(info, `${file} 不在扫描范围内（改名或删除必须同步本用例）`)
    const hits = forbiddenDeps(info.deps)
    assert.deepEqual(
      hits.map((dep) => `${file}:${dep.line} ${dep.spec}`),
      [],
      `${file} 仍有 UI→基础设施 直连`
    )
  }
})

test('基础设施只是搬进用例层，不是被删掉（组件 → 用例 → 端口）', () => {
  const { files } = scan(ROOT)
  const deps = (file) => {
    const info = files.get(file)
    assert.ok(info, `${file} 不存在：用例层不能只为「让门禁变绿」而改名`)
    return info.deps
  }
  // 组件只认用例模块
  for (const [component, useCase] of Object.entries(COMPONENT_USE_CASE)) {
    assert.ok(
      deps(component).some((dep) => dep.target === useCase),
      `${component} 应当只通过 ${useCase} 触达 ours/api/client`
    )
  }
  // 用例层承担原组件那两条依赖：传输层（含 @capacitor/*）与网络客户端
  assert.ok(
    deps('src/services/ours/useCases.ts').some((dep) => dep.target === 'src/services/ours/transport.ts'),
    'useCases.ts 应通过端口注入 ours 传输层（原生 CapacitorHttp / fetch）'
  )
  assert.ok(
    deps('src/services/ours/useCases.ts').some((dep) => dep.target === 'src/services/ours/api.ts'),
    'useCases.ts 应向 ours 业务契约层取数'
  )
  assert.ok(
    deps('src/services/api/probeUseCase.ts').some((dep) => dep.target === 'src/services/api/client.ts'),
    'probeUseCase.ts 应承接 api/client.ts 的探测与校验'
  )
})

test('allowlist 删掉这 6 条并下调 ALLOW_MAX，整仓仍然 PASS', () => {
  const uiEntries = ALLOWLIST.filter((entry) => entry.rule === UI_RULE)
  // W8-03 同时删掉另外 3 条平台/DB 豁免，合并后一条不剩（上限只能减不能增）。
  assert.equal(uiEntries.length, 0, '合并 W8-03 后 UI 豁免必须归零')
  assert.equal(ALLOW_MAX[UI_RULE], 0, 'ALLOW_MAX 必须与条目数同步（只能减不能增）')
  for (const entry of uiEntries) {
    assert.ok(!COMPONENTS.includes(entry.file), `allowlist 里还留着本包文件 ${entry.file}`)
  }
  const { violations } = runCheck(ROOT)
  assert.deepEqual(
    violations.map((x) => `${x.file}:${x.line} ${x.rule} ${x.msg}`),
    [],
    '删掉 6 条豁免后整仓必须仍然通过（代码已改造，不靠放行）'
  )
})

test('负控：注回违规 import（含 @capacitor/browser 直连）必须报 ARCH-UI-NO-INFRA', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8-02-arch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  // 整棵 src 复制一份：相对 import 全部能解析，扫出来的是真实依赖图（不是玩具样例）。
  // `shared/` 也要带上：src 里有 `../../shared/build-types.mjs` 这类逃出 src 的相对 import，
  // 缺了它扫描器会按「解析不到 = 工具故障」报错（那是另一回事，会盖住本用例要看的红）。
  // `packages/` 同理（Phase 2 起，a905d62）：src 下的门面是 `export * from '../../../packages/core/src/…'`，
  // 真源在包里。只带源码，不带包内 node_modules（扫描器只认相对 import，外部包不落盘解析）。
  copyTree(path.join(ROOT, 'src'), path.join(dir, 'src'))
  copyTree(path.join(ROOT, 'shared'), path.join(dir, 'shared'))
  copyTree(path.join(ROOT, 'packages'), path.join(dir, 'packages'), { skip: ['node_modules'] })
  const file = 'src/components/settings/OursServicesDialog.tsx'
  const target = path.join(dir, file)
  const original = fs.readFileSync(target, 'utf8')
  // 复原 W8-02 之前的两条直连：ours 传输层 + @capacitor/browser 内嵌浏览器
  fs.writeFileSync(
    target,
    `import { httpTransport, openPayLinkInApp } from '../../services/ours/transport.js'\n` +
      `import { Browser } from '@capacitor/browser'\n${original}`
  )
  const { violations } = runCheck(dir, ALLOWLIST, ALLOW_MAX)
  const hits = uiHitsOf(violations, file)
  assert.equal(hits.length, 2, `注回两处违规应各报一条，实际：${JSON.stringify(hits)}`)
  const msgs = hits.map((x) => x.msg).join('\n')
  assert.match(msgs, /src\/services\/ours\/transport\.ts/, '相对 import 的传输层必须被抓到')
  assert.match(msgs, /@capacitor\/browser/, '外部包直连必须被抓到')
})

test('负控：把已删的 allowlist 条目加回去必须变红（过期条目 / 条目数超上限）', () => {
  const stale = {
    rule: UI_RULE,
    file: 'src/components/settings/ApiConfigFields.tsx',
    detail: 'src/services/api/client.ts',
    max: 1,
    reason: '负控专用：故意把 W8-02 删掉的条目加回来，证明这条豁免不能再被复用',
  }
  const { violations } = runCheck(ROOT, [...ALLOWLIST, stale], ALLOW_MAX)
  const gov = violations.filter((x) => x.rule === 'ARCH-ALLOWLIST')
  assert.ok(gov.length > 0, '加回已删条目必须触发 ARCH-ALLOWLIST 治理违规')
  const msgs = gov.map((x) => x.msg).join('\n')
  assert.match(msgs, /过期条目/, `应报过期条目，实际：${msgs}`)
  assert.match(msgs, /超过上限/, `应报条目数超上限，实际：${msgs}`)
})
