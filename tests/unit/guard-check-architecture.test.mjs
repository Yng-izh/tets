// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// guard WP：scripts/check-architecture.mjs 的负控。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/guard-check-architecture.test.mjs
//
// 每条规则用临时目录里构造的违规样例证明会变红（exit 1，输出 `file:line  RULE-ID`），
// 干净样例变绿；allowlist 的「超限 / 过期 / 缺理由 / 通配」各有一条负控；
// 扫描范围异常（pure 文件过少、相对 import 解析不到、缺 src）按工具故障 exit 2；
// 最后对真实仓库跑一次，要求 exit 0。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { main } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-architecture.mjs')).href)

const CLEAN = {
  'src/services/limits.ts': 'export const LIMITS = { a: 1 }\n',
  'src/services/svc.ts': "import { LIMITS } from './limits.js'\nexport const s = LIMITS.a\n",
  'src/services/chat/db.ts': 'export const loadFile = () => 1\n',
  'src/services/chat/pure/a.ts': "import { LIMITS } from '../../limits.js'\nexport const a = LIMITS.a\n",
  'src/services/chat/pure/b.ts': 'export const b = 1\n',
  'src/services/chat/pure/c.ts': "export const c = 'window. in a string is text, import (x) too'\n",
  'src/services/chat/pure/d.ts': "import type { K } from '../../../i18n/index.js'\nexport const d: K = 'k'\n",
  'src/services/contracts/api.ts': 'export type Api = { id: string }\n',
  'src/services/contracts/chat.ts': "import type { Api } from './api.js'\nexport type Chat = Api\n",
  'src/i18n/index.ts': "export type K = string\nexport const translate = (k: K) => k\n",
  'src/components/Ok.tsx': "import { s } from '../services/svc.js'\nexport const Ok = s\n",
  'src/app/App.tsx': "import { Ok } from '../components/Ok.js'\nexport const App = Ok\n",
}

const fixtures = []
/** 在临时目录里建树：CLEAN + overrides（值为 null 表示删除该文件） */
const makeTree = (overrides = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-guard-'))
  fixtures.push(dir)
  for (const [file, text] of Object.entries({ ...CLEAN, ...overrides })) {
    if (text === null) continue
    const abs = path.join(dir, file)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}

// 进程内调用 main（沙箱/CI 里不依赖 child_process）；out 汇总 stdout+stderr
const exec = (args) => {
  const lines = []
  const code = main(args, { out: (l) => lines.push(l), err: (l) => lines.push(l) })
  return { code, out: lines.join('\n') }
}
const run = (dir, extra = []) => exec(['--root', dir, ...extra])

const allowFile = (dir, entries, caps) => {
  const file = path.join(dir, 'allowlist.json')
  fs.writeFileSync(file, JSON.stringify({ entries, caps }))
  return ['--allowlist', file]
}

/** 断言：exit 1，且输出里有 `<file>:<line>  <rule>` */
const assertRed = (dir, rule, where, extra = []) => {
  const { code, out } = run(dir, extra)
  assert.equal(code, 1, `应为 exit 1：\n${out}`)
  assert.ok(out.includes(`${where}  ${rule}`), `缺少 "${where}  ${rule}"：\n${out}`)
}

process.on('exit', () => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true })
})

const A = 'src/services/chat/pure/a.ts'

test('[0] 干净样例（含 i18n 类型导入豁免、字符串里的 window./import (）→ exit 0', () => {
  const { code, out } = run(makeTree())
  assert.equal(code, 0, out)
  assert.match(out, /check:architecture PASS/)
  assert.match(out, /i18n 类型导入豁免 1 条/)
})

test('[1] ARCH-PURE-IMPORT：pure/ 里的平台/框架/上层 import 逐个变红', () => {
  const bad = [
    ["import React from 'react'", 'react'],
    ["import { openDB } from 'idb'", 'idb'],
    ["import { Capacitor } from '@capacitor/core'", '@capacitor'],
    ["import { useS } from '../store.js'", 'store'],
    ["import { translate } from '../../../i18n/index.js'", 'i18n 值导入'],
    ["import type from '../../../i18n/index.js'", 'import type 默认绑定绕过'],
    ["export * from '../../../polyfills/legacy.js'", 'polyfills'],
    ["import { x } from './impl.web.js'", '平台适配后缀'],
    ["import { App } from '../../../app/App.js'", '上层 app'],
    ["import type { P } from 'react-native'", 'type-only 也算'],
  ]
  for (const [line, label] of bad) {
    const dir = makeTree({
      [A]: `${line}\nexport const a = 1\n`,
      'src/polyfills/legacy.ts': 'export const p = 1\n',
      'src/services/chat/pure/impl.web.ts': 'export const x = 1\n',
      'src/services/chat/store.ts': 'export const useS = 1\n',
    })
    assertRed(dir, 'ARCH-PURE-IMPORT', `${A}:1`)
    assert.ok(label)
  }
})

test('[2] ARCH-PURE-IMPORT：kernel/ 目录同样受约束', () => {
  const dir = makeTree({ 'src/services/kernel/k.ts': "import React from 'react'\nexport const k = 1\n" })
  assertRed(dir, 'ARCH-PURE-IMPORT', 'src/services/kernel/k.ts:1')
})

test('[3] ARCH-PURE-GLOBAL：pure/ 里的全局平台 API 变红', () => {
  for (const code of ['const w = window.innerWidth', "localStorage.getItem('k')", 'const g = globalThis.x', 'const n = navigator.onLine']) {
    assertRed(makeTree({ [A]: `export const a = 1\n${code}\n` }), 'ARCH-PURE-GLOBAL', `${A}:2`)
  }
})

test('[4] ARCH-PURE-CLOSURE：pure/ 的传递依赖里出现违规同样变红', () => {
  assertRed(makeTree({ 'src/services/limits.ts': "import React from 'react'\nexport const LIMITS = { a: 1 }\n" }), 'ARCH-PURE-CLOSURE', 'src/services/limits.ts:1')
  assertRed(makeTree({ 'src/services/limits.ts': 'export const LIMITS = { a: document.title }\n' }), 'ARCH-PURE-CLOSURE', 'src/services/limits.ts:1')
})

test('[5] ARCH-CYCLE：普通 import / type-only / re-export / 动态字面量 / 自环都算环', () => {
  const cases = {
    plain: ["import { t } from './svc2.js'\nexport const s = t\n", "import { s } from './svc.js'\nexport const t = s\n"],
    typeOnly: ["import type { T } from './svc2.js'\nexport const s = 1\n", "import type { S } from './svc.js'\nexport type T = S\n"],
    reexport: ["export * from './svc2.js'\n", "export { s } from './svc.js'\n"],
    dynamic: ["export const s = () => import('./svc2.js')\n", "import './svc.js'\nexport const t = 1\n"],
  }
  for (const [name, [one, two]] of Object.entries(cases)) {
    const dir = makeTree({ 'src/services/svc.ts': one, 'src/services/svc2.ts': two })
    assertRed(dir, 'ARCH-CYCLE', 'src/services/svc.ts:1')
    assert.ok(name)
  }
  assertRed(makeTree({ 'src/services/svc.ts': "import './svc.js'\nexport const s = 1\n" }), 'ARCH-CYCLE', 'src/services/svc.ts:1')
})

test('[6] ARCH-DYNAMIC：非字面量 import()/require() 变红；字面量与字符串文案不误报', () => {
  assertRed(makeTree({ 'src/services/svc.ts': 'export const s = (n: string) => import(n)\n' }), 'ARCH-DYNAMIC', 'src/services/svc.ts:1')
  assertRed(makeTree({ 'src/services/svc.ts': "export const s = () => import('./a' + 'b')\n" }), 'ARCH-DYNAMIC', 'src/services/svc.ts:1')
  assertRed(makeTree({ 'src/services/svc.ts': 'const r = require(name)\nexport const s = r\n' }), 'ARCH-DYNAMIC', 'src/services/svc.ts:1')
  const ok = makeTree({ 'src/services/svc.ts': "export const s = 'Choose how to import (merge)'\nexport const l = () => import('./limits.js')\n" })
  assert.equal(run(ok).code, 0)
})

test('[7] ARCH-CONTRACTS-INBOUND：contracts 反向依赖上层 / 平台库变红', () => {
  assertRed(makeTree({ 'src/services/contracts/chat.ts': "import { LIMITS } from '../limits.js'\nexport const c = LIMITS\n" }), 'ARCH-CONTRACTS-INBOUND', 'src/services/contracts/chat.ts:1')
  assertRed(makeTree({ 'src/services/contracts/chat.ts': "import React from 'react'\nexport const c = React\n" }), 'ARCH-CONTRACTS-INBOUND', 'src/services/contracts/chat.ts:1')
  assertRed(makeTree({ 'src/services/contracts/api.ts': "export type { Chat } from '../../components/Ok.js'\n" }), 'ARCH-CONTRACTS-INBOUND', 'src/services/contracts/api.ts:1')
})

test('[8] ARCH-SVC-NO-UI：services 依赖 app / components / styles 变红', () => {
  for (const target of ['../components/Ok.js', '../app/App.js']) {
    assertRed(makeTree({ 'src/services/svc.ts': `import { x } from '${target}'\nexport const s = x\n` }), 'ARCH-SVC-NO-UI', 'src/services/svc.ts:1')
  }
})

test('[9] ARCH-UI-NO-INFRA：components/app 直接依赖 DB / 网络 / 原生桥变红', () => {
  const infra = {
    'src/services/api/client.ts': 'export const probe = 1\n',
    'src/services/ours/transport.ts': 'export const httpTransport = 1\n',
  }
  const lines = ["import { loadFile } from '../services/chat/db.js'", "import { probe } from '../services/api/client.js'", "import { httpTransport } from '../services/ours/transport.js'", "import { Capacitor } from '@capacitor/core'", "import { openDB } from 'idb'"]
  for (const line of lines) {
    assertRed(makeTree({ ...infra, 'src/components/Ok.tsx': `${line}\nexport const Ok = 1\n` }), 'ARCH-UI-NO-INFRA', 'src/components/Ok.tsx:1')
  }
  assertRed(makeTree({ 'src/app/App.tsx': "import { loadFile } from '../services/chat/db.js'\nexport const App = loadFile\n" }), 'ARCH-UI-NO-INFRA', 'src/app/App.tsx:1')
})

const DB_IMPORT = { 'src/components/Ok.tsx': "import { loadFile } from '../services/chat/db.js'\nexport const Ok = loadFile\n" }
const ENTRY = { rule: 'ARCH-UI-NO-INFRA', file: 'src/components/Ok.tsx', detail: 'src/services/chat/db.ts', reason: '旧代码存量，迁移后删除' }
const GOV = 'scripts/check-architecture.mjs:0'

test('[10] allowlist：登记的存量放行并计数；新增违规 / 超上限 / 过期 / 缺理由 / 通配 都变红', () => {
  const dir = makeTree(DB_IMPORT)
  const ok = run(dir, allowFile(dir, [ENTRY], { 'ARCH-UI-NO-INFRA': 1 }))
  assert.equal(ok.code, 0, ok.out)
  assert.match(ok.out, /allowlist 放行 1 处/)

  // 新增一处未登记的违规：不能靠已有条目放行
  const more = makeTree({ 'src/components/Ok.tsx': `${DB_IMPORT['src/components/Ok.tsx']}import { openDB } from 'idb'\n` })
  assertRed(more, 'ARCH-UI-NO-INFRA', 'src/components/Ok.tsx:3', allowFile(more, [ENTRY], { 'ARCH-UI-NO-INFRA': 1 }))

  // 条目数超过上限（上限只能减）
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [ENTRY], { 'ARCH-UI-NO-INFRA': 0 }))
  // 过期条目：违规已修，条目必须删
  const fixed = makeTree()
  assertRed(fixed, 'ARCH-ALLOWLIST', GOV, allowFile(fixed, [ENTRY], { 'ARCH-UI-NO-INFRA': 1 }))
  // 缺理由 / 通配 / 重复
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [{ ...ENTRY, reason: '' }], { 'ARCH-UI-NO-INFRA': 1 }))
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [{ ...ENTRY, file: 'src/components/**' }], { 'ARCH-UI-NO-INFRA': 1 }))
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [ENTRY, ENTRY], { 'ARCH-UI-NO-INFRA': 2 }))
})

test('[11] 失败关闭：扫描范围异常 / 解析不到 / 缺 src → exit 2（不是静默通过）', () => {
  const fewPure = makeTree({ 'src/services/chat/pure/c.ts': null, 'src/services/chat/pure/d.ts': null })
  assert.equal(run(fewPure).code, 2)
  const noContracts = makeTree({ 'src/services/contracts/chat.ts': null })
  assert.equal(run(noContracts).code, 2)
  const unresolved = makeTree({ 'src/services/svc.ts': "import { x } from './nope.js'\nexport const s = x\n" })
  const r = run(unresolved)
  assert.equal(r.code, 2)
  assert.match(r.out, /nope\.js/)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-guard-'))
  fixtures.push(empty)
  assert.equal(run(empty).code, 2)
})

test('[12] 修复违规样例后恢复通过（负控可逆，证明红不是样例本身坏了）', () => {
  const dir = makeTree({ [A]: "import React from 'react'\nexport const a = 1\n" })
  assert.equal(run(dir).code, 1)
  fs.writeFileSync(path.join(dir, A), 'export const a = 1\n')
  assert.equal(run(dir).code, 0)
})

test('[13] 真实仓库：check:architecture exit 0，且 allowlist 数量与上限一致', () => {
  const r = exec([])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /check:architecture PASS/)
  assert.match(r.out, /规则 9 条/)
})
