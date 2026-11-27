// [layer: unit | dependencies: none | no build, browser, network or Android]
/**
 * P2-3：contracts 模块必须是纯 TS 契约。
 *
 *  1. src/services/contracts 下不得依赖平台 / 框架（react、idb、@capacitor、window、document 等）；
 *  2. contracts 内部只能互相 import，不得 import 契约目录之外的任何东西（i18n、api/client 等）；
 *  3. 旧路径 api/types.ts、chat/types.ts 只是 re-export，导出名与搬迁前逐一对得上；
 *  4. 负向自证：同一套扫描规则对「带平台依赖」的样本必须报错，防止守卫空跑。
 *
 * 注意：api.ts 里有 `type: 'document'` 这类 **协议字面量**（Files API 的内容块类型），
 * 不是 DOM。所以扫描先剥掉注释与字符串，再找标识符；裸 `rg document` 会有 4 处误报。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.js') && context.parentURL?.includes('/src/')) {
      const url = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (existsSync(fileURLToPath(url))) return next(url.href, context)
    }
    return next(specifier, context)
  },
})

const root = path.resolve(fileURLToPath(import.meta.url), '../../..')
const contractsDir = path.join(root, 'src/services/contracts')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

/** 剥掉块注释、行注释、字符串 / 模板字面量，只留代码标识符 */
const stripNonCode = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')

const PLATFORM_IDENTIFIERS =
  /\b(?:react|idb|openDB|indexedDB|Capacitor|CapacitorHttp|registerPlugin|window|document|navigator|localStorage|sessionStorage|FileReader)\b/

/** 所有 import / export-from 的模块说明符 */
const moduleSpecifiers = (source) => {
  const specs = []
  const re = /(?:^|\n)\s*(?:import|export)\b[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of source.matchAll(re)) specs.push(match[1] ?? match[2] ?? match[3] ?? match[4])
  return specs
}

/** 返回违规列表；空数组 = 干净 */
const scanContract = (name, source) => {
  const problems = []
  for (const spec of moduleSpecifiers(source)) {
    // 只允许 contracts 目录内的同级相对导入，且不得往上走一层
    if (!/^\.\/[A-Za-z0-9_-]+\.js$/.test(spec)) problems.push(`${name}: 越界/外部 import '${spec}'`)
  }
  const code = stripNonCode(source)
  const hit = code.match(PLATFORM_IDENTIFIERS)
  if (hit) problems.push(`${name}: 平台/框架标识符 ${hit[0]}`)
  return problems
}

const contractFiles = readdirSync(contractsDir).filter((file) => file.endsWith('.ts')).sort()

test('contracts 目录只有 api.ts 与 chat.ts', () => {
  assert.deepEqual(contractFiles, ['api.ts', 'chat.ts'])
})

test('contracts 无平台 / 框架依赖，也不 import 目录之外的模块', () => {
  for (const file of contractFiles) {
    const problems = scanContract(file, readFileSync(path.join(contractsDir, file), 'utf8'))
    assert.deepEqual(problems, [], problems.join('\n'))
  }
})

test('剥注释/字符串后，api.ts 里的 document 只是协议字面量（裸 rg 的误报不会漏过真实 DOM 引用）', () => {
  const raw = read('src/services/contracts/api.ts')
  assert.match(raw, /'document'/, '协议字面量 document 仍在（Files API 块类型）')
  assert.equal(PLATFORM_IDENTIFIERS.test(stripNonCode(raw)), false)
})

test('负向自证：扫描规则能抓到平台依赖与越界 import', () => {
  const bad = [
    ["import { Capacitor } from '@capacitor/core'\nexport const a = 1", /越界|Capacitor/],
    ["import React from 'react'\nexport type A = 1", /越界/],
    ["import { openDB } from 'idb'\nexport type A = 1", /越界|openDB/],
    ["import type { TranslationMessage } from '../../i18n/index.js'\nexport type A = 1", /越界/],
    ["import type { ApiErrorKind } from '../api/client.js'\nexport type A = 1", /越界/],
    ["export const a = window.innerWidth", /window/],
    ["export const a = document.createElement('div')", /document/],
    ["export const a = localStorage.getItem('k')", /localStorage/],
    ["export const a = await import('@capacitor/core')", /越界/],
  ]
  for (const [source, expected] of bad) {
    const problems = scanContract('neg.ts', source)
    assert.ok(problems.length > 0, `应报错却放行：${source}`)
    assert.match(problems.join('\n'), expected, source)
  }
  // 干净样本放行：注释 / 字符串里提到 window、document 不算依赖
  const clean = [
    "// window document\nexport type A = { type: 'document' }",
    "/** 用 window 判断 */\nexport const b = 'document'",
    "import type { X } from './api.js'\nexport type Y = X",
  ]
  for (const source of clean) assert.deepEqual(scanContract('ok.ts', source), [], source)
})

const API_EXPORTS = [
  'ChatModel', 'TextCitation', 'TextBlock', 'ThinkingBlock', 'ServerToolKind', 'ServerToolInput',
  'ServerToolUseBlock', 'WebSearchResult', 'WebSearchToolResultError', 'WebSearchToolResultBlock',
  'WebFetchResult', 'WebFetchToolResultError', 'WebFetchToolResultBlock', 'ServerToolBlock',
  'ToolUseBlock', 'TextBlockParam', 'FileBlockParam', 'ServerToolUseBlockParam',
  'WebSearchToolResultBlockParam', 'WebFetchToolResultBlockParam', 'AssistantBlockParam',
  'MessageParam', 'DeepseekWebSearchTool', 'DeepseekReadUrlTool', 'CreateMessageRequest',
  'StopReason', 'StopDetails', 'MessageUsage', 'OutputBlockStart', 'ContentBlockDelta',
  'MessageStreamEvent', 'FilePurpose', 'FileObject', 'ApiErrorBody',
]
const CHAT_EXPORTS = [
  'FileAttachment', 'UserMessage', 'ThinkingPart', 'TextPart', 'ReplyBlock', 'ReplyStatus',
  'AssistantMessage', 'Message', 'Session', 'SessionSummary', 'toSessionSummary',
]
const CHAT_NEW_EXPORTS = [
  'API_ERROR_KINDS', 'ApiErrorKind', 'KEY_FAILURE_KINDS', 'KeyFailureKind',
  'KEY_FAILURE_SOURCES', 'KeyFailureSource', 'TranslationMessage', 'KeyFailure',
]

const exportedNames = (source) =>
  [...stripNonCode(source).matchAll(/^export\s+(?:type|const|function|interface)\s+([A-Za-z0-9_]+)/gm)].map(
    (match) => match[1]
  )

test('contracts 导出完整：搬迁前的每个导出名都在，且不多不少', () => {
  assert.deepEqual([...exportedNames(read('src/services/contracts/api.ts'))].sort(), [...API_EXPORTS].sort())
  assert.deepEqual(
    [...exportedNames(read('src/services/contracts/chat.ts'))].sort(),
    [...CHAT_EXPORTS, ...CHAT_NEW_EXPORTS].sort()
  )
})

test('旧路径只是 re-export：api/types.ts、chat/types.ts 不再自带定义', () => {
  assert.equal(read('src/services/api/types.ts').trim(), "export * from '../contracts/api.js'")
  assert.equal(read('src/services/chat/types.ts').trim(), "export * from '../contracts/chat.js'")
})

test('运行时导出：旧路径与新路径是同一份实现，toSessionSummary 行为不变', async () => {
  const contract = await import('../../src/services/contracts/chat.ts')
  const legacy = await import('../../src/services/chat/types.ts')
  assert.equal(legacy.toSessionSummary, contract.toSessionSummary)
  assert.deepEqual(
    legacy.toSessionSummary({ id: 'a', title: 't', createdAt: 1, updatedAt: 2 }),
    { id: 'a', title: 't', createdAt: 1, updatedAt: 2 }
  )
  assert.deepEqual(
    legacy.toSessionSummary({ id: 'a', title: 't', createdAt: 1, updatedAt: 2, pinnedAt: 3, extra: 1 }),
    { id: 'a', title: 't', createdAt: 1, updatedAt: 2, pinnedAt: 3 }
  )
  // api 侧只有类型，运行时模块必须能被 import 且没有意外的运行时导出
  const api = await import('../../src/services/api/types.ts')
  assert.deepEqual(Object.keys(api), [])
})

test('错误字面量常量与原定义同步（防止抄过来之后两边漂移）', async () => {
  const { API_ERROR_KINDS, KEY_FAILURE_KINDS, KEY_FAILURE_SOURCES } = await import(
    '../../src/services/contracts/chat.ts'
  )
  const literalsOf = (source, typeName) => {
    const block = source.match(new RegExp(`export type ${typeName} =([\\s\\S]*?)\\n\\n`))?.[1] ?? ''
    return [...stripComments(block).matchAll(/'([^']+)'/g)].map((match) => match[1])
  }
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.deepEqual([...API_ERROR_KINDS].sort(), literalsOf(read('src/services/api/client.ts'), 'ApiErrorKind').sort())
  assert.deepEqual([...KEY_FAILURE_KINDS].sort(), literalsOf(read('src/services/api/keyFailure.ts'), 'KeyFailureKind').sort())
  assert.deepEqual(
    [...KEY_FAILURE_SOURCES].sort(),
    literalsOf(read('src/services/api/keyFailure.ts'), 'KeyFailureSource').sort()
  )
})
