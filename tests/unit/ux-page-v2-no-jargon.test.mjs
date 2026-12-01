// [layer: unit | 依赖: 无（静态读源码 + 纯函数）| 耗时: <1s]
//
// 「聊天记录与备份」页 v2：默认可见字符串不得含「口令 / 加密 / 密钥 / 恢复点 / 快照 / 备份集 / 本机保护」
// （在规格 §6 禁用词之外新增；旧的 ux-page-no-jargon 继续扫 §6 那一批）。
// 折叠区内部（DiagnosticsPanel / diagnosticsReport / backupCopy）展开后才出现，允许技术词。
// 能证伪：把任一新增词注入真实屏幕 / 文案源码的副本，必须被扫出来。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-v2-no-jargon.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8')

/** 本次新增的默认可见禁用词。 */
const NEW_BANNED = ['口令', '加密', '密钥', '恢复点', '快照', '备份集', '本机保护']

const stripComments = (source) => {
  let out = ''
  let index = 0
  let quote = null
  while (index < source.length) {
    const ch = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += ch
      if (ch === '\\') {
        out += next ?? ''
        index += 2
        continue
      }
      if (ch === quote) quote = null
      index += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    out += ch
    index += 1
  }
  return out
}

const stripConsoleCalls = (source) => {
  let out = ''
  let index = 0
  while (index < source.length) {
    const hit = /^console\.(warn|log|error|info|debug)\s*\(/.exec(source.slice(index))
    if (hit === null) {
      out += source[index]
      index += 1
      continue
    }
    index += hit[0].length
    let depth = 1
    let quote = null
    while (index < source.length && depth > 0) {
      const ch = source[index]
      if (quote !== null) {
        if (ch === '\\') index += 1
        else if (ch === quote) quote = null
      } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      index += 1
    }
  }
  return out
}

const visibleTexts = (source, { jsx = true } = {}) => {
  const body = stripConsoleCalls(stripComments(source))
    .split('\n')
    .filter((line) => !/^\s*(import\b|export\s+(type\s+)?\{[^}]*\}\s+from\b|\}\s+from\b)/.test(line))
    .join('\n')
  const texts = []
  const literal = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g
  for (let match = literal.exec(body); match !== null; match = literal.exec(body)) {
    texts.push((match[1] ?? match[2] ?? match[3] ?? '').replace(/\$\{[^}]*\}/g, ''))
  }
  if (jsx) {
    const jsxText = /[>}]([^<>{}=;\n][^<>{}]*)</g
    for (let match = jsxText.exec(body); match !== null; match = jsxText.exec(body)) texts.push(match[1] ?? '')
  }
  return texts
}

const scan = (source, options) => {
  const hits = []
  for (const text of visibleTexts(source, options)) {
    for (const word of NEW_BANNED) if (text.includes(word)) hits.push({ word, text })
  }
  return hits
}

/** 默认可见的源码（折叠区内部 DiagnosticsPanel / diagnosticsReport / backupCopy 不在其中）。 */
const VISIBLE_FILES = [
  `${DP}/ProtectionScreen.tsx`,
  `${DP}/userMessages.ts`,
  `${DP}/storageCardView.ts`,
  `${DP}/linkImport.ts`,
  `${DP}/plainExport.ts`,
  'apps/mobile/app/(screen)/data-protection.tsx',
]

test('V2-JARGON-1 默认可见的字符串字面量不含新增禁用词', () => {
  for (const file of VISIBLE_FILES) {
    const jsx = file.endsWith('.tsx')
    assert.deepEqual(scan(read(file), { jsx }), [], `${file} 默认可见文案里有禁用词`)
  }
  // 扫描器不是空转：屏幕与文案表都读到了大量字面量
  assert.ok(visibleTexts(read(`${DP}/userMessages.ts`), { jsx: false }).length >= 60)
  assert.ok(visibleTexts(read(`${DP}/ProtectionScreen.tsx`)).length >= 15)
})

test('V2-JARGON-2 运行时再扫一遍：COPY（除折叠区文案）与导入 / 导出 / 清理场景的所有翻译句都不含新增禁用词', async () => {
  const { COPY, IMPORT_MESSAGES, MESSAGES, toUserMessage, joinUserMessage } = await loadTsModule(`${DP}/userMessages.ts`)
  const { BACKUP_COPY } = await loadTsModule(`${DP}/backupCopy.ts`)
  const hasBanned = (text) => NEW_BANNED.filter((word) => String(text).includes(word))

  const samples = []
  for (const [key, value] of Object.entries(COPY)) {
    if (key in BACKUP_COPY) continue // 折叠区文案
    samples.push([key, typeof value === 'function' ? value('测试文件.zip', 3) : value])
  }
  samples.push(['confirmImportBody', COPY.confirmImportBody(2, 5)], ['importDone', COPY.importDone(0, 0)], ['importDone2', COPY.importDone(2, 1)])
  for (const [key, value] of Object.entries(IMPORT_MESSAGES)) samples.push([`IMPORT_MESSAGES.${key}`, value])
  const codes = [
    'passphrase-or-tamper', 'passphrase-required', 'unsupported-version', 'not-archive', 'not-zip', 'corrupt-container', 'empty',
    'too-large', 'hash-mismatch', 'invalid-input', 'unrecognized', 'commit-failed', 'read-only', 'empty-export', 'share-unavailable',
    'not-confirmed', 'crypto-unavailable', 'key-slot-unreadable', 'export-failed', 'import-failed', 'clear-failed', 'whatever',
  ]
  for (const context of ['import', 'export', 'storage']) {
    for (const code of codes) samples.push([`${context}/${code}`, joinUserMessage(toUserMessage(code, context))])
  }
  assert.ok(samples.length > 60)
  for (const [key, text] of samples) assert.deepEqual(hasBanned(text), [], `${key}「${text}」`)

  // 折叠区文案里确实有技术词（证明「排除」排除的是真东西）；且默认可见文案没有把它们并回来
  assert.ok(hasBanned(BACKUP_COPY.protectedTitle).length > 0 && hasBanned(MESSAGES.cryptoUnavailable).length > 0)
  assert.ok(hasBanned(BACKUP_COPY.noBackupSubtitle).includes('本机保护'))
  const screen = read(`${DP}/ProtectionScreen.tsx`)
  assert.equal(/backupCopy/.test(screen), false, '屏幕默认可见部分不得 import 折叠区文案')
  for (const key of ['backupButton', 'backupDone', 'protectedTitle', 'noBackupSubtitle']) {
    assert.equal(screen.includes(`COPY.${key}`), false, `屏幕默认可见部分不得引用 COPY.${key}`)
  }
})

test('V2-JARGON-3 证伪：每个新增禁用词注入真实源码副本都能被扫出来', () => {
  for (const word of NEW_BANNED) {
    assert.ok(scan(`const a = '这里有${word}'`).some((hit) => hit.word === word), `没扫出「${word}」`)
    assert.ok(scan('const a = `这里有' + word + ' ${x}`').some((hit) => hit.word === word))
    assert.ok(scan(`<Text>这里有${word}</Text>`).some((hit) => hit.word === word))
  }
  const screen = read(`${DP}/ProtectionScreen.tsx`)
  const injectedScreen = screen.replace('label={COPY.exportButton}', "label={'导出（文件已加密，口令见恢复点）'}")
  assert.notEqual(injectedScreen, screen)
  assert.deepEqual(scan(injectedScreen).map((hit) => hit.word).sort(), ['加密', '恢复点', '口令'].sort())
  const copySource = read(`${DP}/userMessages.ts`)
  const injectedCopy = copySource.replace("exportDone: '聊天记录文件已生成'", "exportDone: '备份集已生成，快照代数 3'")
  assert.notEqual(injectedCopy, copySource)
  assert.deepEqual(scan(injectedCopy, { jsx: false }).map((hit) => hit.word).sort(), ['备份集', '快照'].sort())
  // 注释与 console 日志不算界面
  assert.deepEqual(scan(`// 口令 加密\nconsole.warn('密钥槽读不出来')\nconst a = '正常'`), [])
})

test('V2-JARGON-4 用户提出的文案逐字钉住：导出行下小字没有技术词，且不再有「卸载应用会清除本机数据」那句', async () => {
  const { COPY } = await loadTsModule(`${DP}/userMessages.ts`)
  assert.equal(COPY.exportHint, '换手机或卸载应用前，请先导出。文件没有设置密码，请只发给你信任的人。')
  assert.equal(COPY.exportButton, '导出所有聊天记录')
  assert.equal(COPY.importButton, '导入聊天记录')
  assert.equal(COPY.linkImportButton, '从链接导入')
  assert.equal(COPY.clearCacheButton, '清理缓存')
  assert.equal(COPY.clearCachePromise, '只清理缓存，不会删除聊天记录和附件')
  assert.equal(COPY.diagnosticsToggleOpen, '遇到问题？查看诊断信息')
  assert.equal(COPY.storageUnreadable, '暂时无法读取占用情况')
  for (const gone of ['卸载应用会清除本机数据', '聊天记录已加密保护', '本机自动保护']) {
    for (const file of [`${DP}/userMessages.ts`, `${DP}/ProtectionScreen.tsx`]) {
      assert.equal(read(file).includes(gone), false, `${file} 不得再含「${gone}」`)
    }
  }
})
