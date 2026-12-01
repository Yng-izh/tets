// [layer: unit | 依赖: 内存 SQLite（只用 planImport 的真计划）+ 静态读源码 | 耗时: <5s]
//
// 「聊天记录与备份」页 v2 的导入 / 链接导入规则：
//   IMPORT-1 按文件头识别：只有 JLPK（鲸落旧加密文件）才问密码，普通 ZIP 不问，改名不影响
//   IMPORT-2 只收 https://：http:// 在发请求之前就被拒，文案是新句；https 通过
//   IMPORT-3 导入回执如实：全部已存在 / 新增 / 合并 三种句子，数字来自真实导入计划
//   IMPORT-4 「去查看」只挂在导入成功上，导出提示没有
//   IMPORT-5 界面一律叫「密码」，不叫「口令」
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-v2-import-link.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { buildFixtureArchive, history } from './attach-import-harness.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8')
const detect = await loadTsModule(`${DP}/importDetect.ts`)
const link = await loadTsModule(`${DP}/linkImport.ts`)
const { COPY, IMPORT_MESSAGES, toUserMessage } = await loadTsModule(`${DP}/userMessages.ts`)
const fixture = await buildFixtureArchive()

/** 去掉注释，免得注释里的字样干扰源码钉子 */
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')

test('IMPORT-1 加密文件才问密码、ZIP 不问：识别只看文件头，不看扩展名', () => {
  const jlpk = new Uint8Array([0x4a, 0x4c, 0x50, 0x4b, 0x31, 0, 0, 0, 0])
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])
  assert.equal(detect.detectImportFormat(jlpk), 'jlpk')
  assert.equal(detect.detectImportFormat(zip), 'zip')
  assert.equal(detect.detectImportFormat(new Uint8Array([1, 2, 3, 4, 5])), 'unknown')

  // 源码钉：识别出 jlpk 才会 setPrompt；ZIP 分支（直接解包预览）里没有任何 setPrompt
  const hook = code(read(`${DP}/useProtectionArchive.ts`))
  const start = hook.indexOf("if (format === 'jlpk') {")
  const zipStart = hook.indexOf('// DeepSeek 导出的 ZIP', start) === -1 ? hook.indexOf("const history = ports.history", start) : hook.indexOf('// DeepSeek 导出的 ZIP', start)
  const end = hook.indexOf('const onImport = useCallback', start)
  assert.ok(start > 0 && end > start, '应当找得到 importBytes 的两个分支')
  const jlpkBranch = hook.slice(start, hook.indexOf('const history = ports.history', start))
  const zipBranch = hook.slice(hook.indexOf('const history = ports.history', start), end)
  assert.match(jlpkBranch, /setPrompt\(\{ purpose: 'import'/, 'jlpk 分支要问密码')
  assert.equal(/setPrompt\(/.test(zipBranch), false, 'ZIP 分支不得问密码')
  assert.match(zipBranch, /unzipArchive\(bytes\)/, 'ZIP 分支直接解包')
  assert.ok(zipStart >= 0)
  // 提示框只有「导入」一种用途（导出不再设密码）
  assert.equal(/purpose: 'export'/.test(hook), false, '导出不再弹密码框')
})

test('IMPORT-2 只收 https://：http:// 被拒并给新句，https 通过', () => {
  for (const bad of ['http://example.com/a.zip', 'HTTP://example.com/a.zip', ' http://example.com ', 'ftp://example.com/a.zip', 'file:///sdcard/a.zip', 'javascript:alert(1)', 'example.com/a.zip', 'https://', 'https:///a.zip']) {
    assert.equal(link.checkImportLink(bad).ok, false, `应当拒绝：${bad}`)
  }
  assert.equal(link.checkImportLink('http://example.com/a.zip').reason, 'not-https')
  for (const empty of ['', '   ', null, undefined, 42]) {
    assert.deepEqual(link.checkImportLink(empty), { ok: false, reason: 'empty' })
  }
  assert.deepEqual(link.checkImportLink('https://example.com/a.zip'), { ok: true, url: 'https://example.com/a.zip' })
  assert.deepEqual(link.checkImportLink('  HTTPS://Example.com/a.zip  '), { ok: true, url: 'HTTPS://Example.com/a.zip' }, '前后空白去掉、大小写不敏感')

  assert.equal(COPY.linkInvalid, '请使用以 https:// 开头的链接')
  assert.equal(COPY.linkInvalid.includes('http://'), false, '提示里不再把 http:// 当成可用选项')
  assert.equal(COPY.linkDownloadFailed, '下载没有成功，请检查网络和链接后重试', '下载失败文案保持原样')

  // 源码钉：先检查再发请求；旧的 http(s) 放行正则不得回来
  const hook = code(read(`${DP}/useProtectionArchive.ts`))
  assert.ok(hook.indexOf('decideLinkSubmit(url)') > 0)
  assert.ok(hook.indexOf('decideLinkSubmit(url)') < hook.indexOf('fetch(trimmed)'), '先检查链接再 fetch')
  assert.match(code(read(`${DP}/noticePlacement.ts`)), /checkImportLink\(input\)/, 'decideLinkSubmit 仍然走 checkImportLink')
  assert.equal(/https\?:/.test(hook), false, '不得再放行 http://')
})

test('IMPORT-3 导入回执如实：三种句子，数字来自真实导入计划', () => {
  const inspection = history.inspectArchive(fixture.entries)
  const counts = (existingIds) => {
    const plan = history.planImport(inspection, { sessionIds: existingIds, attachments: [] }, { strategy: 'merge' })
    return {
      added: plan.sessions.filter((session) => session.action === 'insert').length,
      merged: plan.sessions.filter((session) => session.action === 'merge').length,
    }
  }
  // 空库：全是新增
  const fresh = counts([])
  assert.deepEqual(fresh, { added: 3, merged: 0 })
  assert.equal(COPY.importDone(fresh.added, fresh.merged), '导入完成，新增 3 个对话')
  // 全部已存在：新增 0，不得说「导入完成」
  const dup = counts(['fx-s1', 'fx-s2', 'fx-s3'])
  assert.deepEqual(dup, { added: 0, merged: 3 })
  assert.equal(COPY.importDone(dup.added, dup.merged), '这些对话已经在手机里了，没有重复导入')
  assert.equal(COPY.importDone(dup.added, dup.merged).includes('导入完成'), false)
  // 一部分已存在：新增 + 合并
  const mixed = counts(['fx-s1'])
  assert.deepEqual(mixed, { added: 2, merged: 1 })
  assert.equal(COPY.importDone(mixed.added, mixed.merged), '导入完成，新增 2 个，合并 1 个已有对话')
  // 三句互不相同
  assert.equal(new Set([COPY.importDone(3, 0), COPY.importDone(0, 3), COPY.importDone(2, 1)]).size, 3)
  // 确认弹窗那句不变
  assert.equal(COPY.confirmImportBody(3, 3), '识别到 3 个对话、3 个附件。导入后将与现有记录合并，不会覆盖当前对话。')
  // 源码钉：回执的数字来自 plan / preview，不写死
  const hook = code(read(`${DP}/useProtectionArchive.ts`))
  assert.match(hook, /receiptCountsOf\(plan\)/, 'ZIP 回执计数来自计划')
  const counting = code(read(`${DP}/existingSessions.ts`))
  assert.match(counting, /plan\.sessions\.filter\(\(session\) => session\.action === 'insert'\)\.length/)
  assert.match(counting, /plan\.sessions\.filter\(\(session\) => session\.action === 'merge'\)\.length/)
  assert.match(hook, /showNotice\('ok', COPY\.importDone\(added, merged\), true\)/)
})

test('IMPORT-4 「去查看」只跟着导入成功，导出与失败提示没有；点它回聊天页', () => {
  const hook = code(read(`${DP}/useProtectionArchive.ts`))
  assert.equal((hook.match(/showNotice\('[a-z]+', .*, true\)/g) ?? []).length, 1, '只有一处成功提示带 viewChats')
  assert.match(hook, /showNotice\('ok', COPY\.exportDone\)/, '导出完成提示不带「去查看」')
  assert.match(hook, /const showNotice = useCallback\(\(tone: 'ok' \| 'error', text: string, viewChats = false\)/, '默认不带')
  const screen = code(read(`${DP}/ProtectionScreen.tsx`))
  assert.match(screen, /notice\.viewChats \?/)
  assert.match(screen, /COPY\.viewChats/)
  assert.equal(COPY.viewChats, '去查看')
  const route = code(read('apps/mobile/app/(screen)/data-protection.tsx'))
  assert.match(route, /router\.dismissTo\('\/'\)/, '与 SettingsPageFrame 的关闭行为一致')
  assert.match(route, /onViewChats=\{onViewChats\}/)
})

test('IMPORT-5 界面一律叫「密码」，不叫「口令」', () => {
  const texts = [
    COPY.importPassphraseTitle, COPY.importPassphraseLabel, COPY.importPassphrasePlaceholder, COPY.importPassphraseRequired,
    COPY.importPassphraseNote('a.jlpk'), IMPORT_MESSAGES.wrongPassphrase, IMPORT_MESSAGES.cannotOpenProtected,
    toUserMessage('passphrase-or-tamper', 'import').text, toUserMessage('passphrase-required', 'import').text,
  ]
  for (const text of texts) {
    assert.equal(text.includes('口令'), false, `「${text}」`)
    assert.ok(text.length > 0)
  }
  assert.equal(IMPORT_MESSAGES.wrongPassphrase, '密码不正确，请重试')
  assert.equal(COPY.importPassphraseRequired, '请输入密码')
  assert.match(COPY.importPassphraseNote('a.jlpk'), /密码/)
})
