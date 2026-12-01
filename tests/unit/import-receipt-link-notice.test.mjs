// [layer: unit | 依赖: 纯函数 + 静态读源码 | 耗时: <1s]
//
// 回归：「从链接导入」输入 http:// 点「下载并导入」后，界面上看不到任何提示（设备实测）。
//
// 核实结果：提示的 origin 取值本来就是 'link'，与「链接行」渲染处一致（见 LINK-1/2）。
// 真正会让用户看不到的是位置与操作：
//   · 提示画在卡片外面、说明小字的下面，而输入框的软键盘还开着，那一块被键盘盖住；
//   · 链接框为空时提交行没有 onPress（整行静默无反应）。
// 修法：提示画在输入框正下方（同一张卡片里、提交行之上）；点提交先收键盘；空链接也照常提交并给提示。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/import-receipt-link-notice.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const read = (file) => readFileSync(`${ROOT}/${file}`, 'utf8')
/** 去掉注释，免得注释里的字样干扰源码钉子 */
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')

const { NOTICE_SLOT_OF, buildNotice, noticeShownAt, decideLinkSubmit, linkDownloadFailedNotice } = await loadTsModule(`${DP}/noticePlacement.ts`)
const { COPY } = await loadTsModule(`${DP}/userMessages.ts`)

const SLOTS = ['export', 'import', 'link']
const shownSlots = (notice) => SLOTS.filter((slot) => noticeShownAt(notice, slot) !== null)

test('LINK-1 origin → 位置取值表：三个来源各自只出现在自己那一行', () => {
  assert.deepEqual({ ...NOTICE_SLOT_OF }, { export: 'export', import: 'import', link: 'link' })
  for (const origin of SLOTS) {
    assert.deepEqual(shownSlots(buildNotice(origin, 'error', 'x')), [origin])
  }
  assert.deepEqual(shownSlots(null), [])
})

test('LINK-2 http:// 链接：不发请求，立刻给「请使用以 https:// 开头的链接」，origin 是 link，只出现在链接区', () => {
  const decision = decideLinkSubmit('http://127.0.0.1:8765/history-with-attachments.zip')
  assert.equal(decision.kind, 'invalid')
  assert.equal(decision.notice.origin, 'link')
  assert.equal(decision.notice.tone, 'error')
  assert.equal(decision.notice.text, COPY.linkInvalid)
  assert.equal(decision.notice.text, '请使用以 https:// 开头的链接')
  assert.equal(decision.notice.viewChats, false)
  assert.deepEqual(shownSlots(decision.notice), ['link'])
})

test('LINK-3 空链接 / 空白 / 非 https 也一律给提示（不再静默）；https 才进入下载', () => {
  for (const bad of ['', '   ', 'ftp://x/a.zip', 'file:///sdcard/a.zip', 'example.com/a.zip', undefined]) {
    const decision = decideLinkSubmit(bad)
    assert.equal(decision.kind, 'invalid', `应当提示：${String(bad)}`)
    assert.deepEqual(shownSlots(decision.notice), ['link'])
  }
  const ok = decideLinkSubmit('  https://example.com/a.zip ')
  assert.deepEqual(ok, { kind: 'download', url: 'https://example.com/a.zip' })
})

test('LINK-4 下载失败提示：origin 是 link，文案是下载失败，只出现在链接区', () => {
  const notice = linkDownloadFailedNotice()
  assert.equal(notice.origin, 'link')
  assert.equal(notice.tone, 'error')
  assert.equal(notice.text, COPY.linkDownloadFailed)
  assert.deepEqual(shownSlots(notice), ['link'])
})

test('LINK-5 成功提示 + 「去查看」：链接导入成功挂在链接区；导出提示不带「去查看」', () => {
  const done = buildNotice('link', 'ok', COPY.importDone(3, 0), true)
  assert.equal(done.text, '导入完成，新增 3 个对话')
  assert.equal(done.viewChats, true)
  assert.deepEqual(shownSlots(done), ['link'])
  const exported = buildNotice('export', 'ok', COPY.exportDone)
  assert.equal(exported.viewChats, false)
  assert.deepEqual(shownSlots(exported), ['export'])
})

test('LINK-6 页面结构：链接提示在输入框与提交行之间；点提交先收键盘；提交不再被「空链接」卡死；位置判定走同一张表', () => {
  const screen = code(read(`${DP}/ProtectionScreen.tsx`))
  const input = screen.indexOf("'uxLinkUrl'")
  const submit = screen.indexOf("'uxLinkSubmit'")
  const inside = screen.indexOf("noticeFor('link')", input)
  assert.ok(input > 0 && submit > input, '应当找得到输入框与提交行')
  assert.ok(inside > input && inside < submit, "noticeFor('link') 必须在输入框之后、提交行之前（输入框正下方）")
  const submitBlock = screen.slice(submit, screen.indexOf('</>', submit))
  assert.match(submitBlock, /Keyboard\.dismiss\(\)/, '点提交先收键盘')
  assert.ok(submitBlock.indexOf('Keyboard.dismiss()') < submitBlock.indexOf('props.onImportFromLink'), '先收键盘，再提交')
  assert.equal(/linkUrl\.trim\(\)\s*!==\s*''/.test(screen), false, '提交不得因为链接为空就静默失效')
  assert.match(screen, /noticeShownAt\(transfer\.notice, origin\)/, '位置判定用 noticePlacement 的同一张表')
  assert.equal(/notice\.origin\s*!==\s*origin/.test(screen), false, '不再手写 origin 比较')
})

test('LINK-7 hook 接线：先把来源置为 link 再校验；无效链接直接放 decision.notice；提示一律经 buildNotice', () => {
  const hook = code(read(`${DP}/useProtectionArchive.ts`))
  const start = hook.indexOf('const onImportFromLink = useCallback(')
  const end = hook.indexOf('const onConfirmImport', start)
  const block = hook.slice(start, end)
  assert.ok(start > 0 && end > start)
  assert.ok(block.indexOf("originRef.current = 'link'") >= 0, '链接导入把动作来源置为 link')
  assert.ok(block.indexOf("originRef.current = 'link'") < block.indexOf('decideLinkSubmit('), '先置来源再校验')
  assert.match(block, /setNotice\(decision\.notice\)/, '无效链接的提示 origin 固定为 link')
  assert.equal((block.match(/setNotice\(linkDownloadFailedNotice\(\)\)/g) ?? []).length, 2, '两处下载失败都走 link 提示')
  assert.equal(/COPY\.linkInvalid|COPY\.linkDownloadFailed/.test(block), false, '文案不在 hook 里散落')
  assert.match(hook, /setNotice\(buildNotice\(originRef\.current, tone, text, viewChats\)\)/, 'showNotice 经唯一构造点')
  assert.match(hook, /originRef\.current = 'export'/)
  assert.match(hook, /originRef\.current = 'import'/)
})
