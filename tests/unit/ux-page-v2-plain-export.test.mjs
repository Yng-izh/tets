// [layer: unit | 依赖: 内存 SQLite + 真附件仓储 + 内容寻址仓 + 真 fflate（浏览器构建，与设备同形）| 耗时: <10s]
//
// 「聊天记录与备份」页 v2：「导出所有聊天记录」不设密码，走明文打包路径（history.export + zipArchive），
// 产出 `jingluo-chats-YYYYMMDD-HHmm.zip`（MIME application/zip）。
//
//   PLAIN-1 文件名 / MIME / ZIP 魔数（不是 JLPK）
//   PLAIN-2 导入 fixture → 明文导出 → 空库导入：数量、附件 sha256 一致，同一张 PNG 只存一份
//   PLAIN-3 没有聊天记录 → empty-export，且不会拉起分享
//   PLAIN-4 分享不可用 / 打包失败 / 取数失败 → 失败码，文案不含技术词
//   PLAIN-5 导出缓存清扫认新文件名（未加密的 ZIP 不能永远留在缓存里）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-page-v2-plain-export.test.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule, moduleUrl } from '../helpers/dom-env.mjs'
import { buildFixtureArchive, createEnv, history, rows, runImport, sha256Hex, tableCounts } from './attach-import-harness.mjs'

// archiveZip.ts 里的 fflate → 浏览器构建（Hermes 同形：没有 Worker）
const browserFflate = moduleUrl('node_modules/fflate/esm/browser.js')
assert.ok(existsSync(path.join(ROOT, 'node_modules/fflate/esm/browser.js')))
installTsResolve({
  onResolve: (specifier, context) =>
    specifier === 'fflate' && String(context.parentURL).endsWith('/presentation/settings/archiveZip.ts')
      ? browserFflate
      : undefined,
})

const DP = 'apps/mobile/src/presentation/data-protection'
const archiveZip = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const plain = await loadTsModule(`${DP}/plainExport.ts`)
const detect = await loadTsModule(`${DP}/importDetect.ts`)
const sweep = await loadTsModule(`${DP}/exportCacheSweep.ts`)
const { toUserMessage } = await loadTsModule(`${DP}/userMessages.ts`)

const fixture = await buildFixtureArchive()
const COUNTS = { sessions: 3, messages: 8, message_attachments: 4, attachment_meta: 3, file_objects: 3 }
// 本地时间 2026-11-30 14:55（文件名按本地时间）
const AT = new Date(2026, 10, 30, 14, 55, 7).getTime()

const portsOf = (env, capture = {}, overrides = {}) => ({
  history: { export: (options) => history.exportHistory(env.deps.export, options) },
  pack: async (entries) => {
    const zipped = await archiveZip.zipArchive(entries)
    capture.packed = zipped
    return zipped
  },
  now: () => AT,
  deliver: async (bytes, fileName) => {
    capture.delivered = (capture.delivered ?? 0) + 1
    capture.bytes = bytes
    capture.fileName = fileName
    return { ok: true, uri: `file:///cache/${fileName}` }
  },
  ...overrides,
})

const importedEnv = async () => {
  const env = await createEnv()
  assert.ok(await runImport(env, fixture.entries), '前置：fixture 必须能导入真仓储')
  assert.deepEqual(await tableCounts(env.driver), COUNTS)
  return env
}

test('PLAIN-1 文件名 jingluo-chats-YYYYMMDD-HHmm.zip / MIME application/zip / 是普通 ZIP 不是 JLPK', async () => {
  const env = await importedEnv()
  const capture = {}
  const result = await plain.exportPlainArchive(portsOf(env, capture))
  assert.equal(result.ok, true)
  assert.equal(result.fileName, 'jingluo-chats-20261130-1455.zip')
  assert.equal(capture.fileName, result.fileName, '交给分享的就是这个文件名')
  assert.equal(plain.PLAIN_ARCHIVE_MIME, 'application/zip')
  assert.equal(plain.plainArchiveFileName(new Date(2026, 0, 2, 3, 4).getTime()), 'jingluo-chats-20260102-0304.zip', '月日时分补零')
  // 交付的字节：ZIP 本地文件头 PK\x03\x04，识别为 zip（导入侧据此不问密码），绝不是 JLPK1
  assert.deepEqual([...capture.bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  assert.equal(detect.detectImportFormat(capture.bytes), 'zip')
  assert.notEqual(detect.detectImportFormat(capture.bytes), 'jlpk')
  assert.equal(result.sessions, 3)
  assert.equal(result.bytes, capture.bytes.length)
  assert.equal(capture.delivered, 1, '只交付一次')
})

test('PLAIN-2 往返：导入 fixture → 明文导出 → 空库导入，数量与附件 sha256 一致，同一张 PNG 只存一份', async () => {
  const source = await importedEnv()
  const capture = {}
  const exported = await plain.exportPlainArchive(portsOf(source, capture))
  assert.equal(exported.ok, true)

  // 空库按现有导入链路读回（与 useProtectionArchive 的 ZIP 分支同路径：unzip → inspect → plan(merge) → commit）
  const target = await createEnv()
  assert.deepEqual(await tableCounts(target.driver), { sessions: 0, messages: 0, message_attachments: 0, attachment_meta: 0, file_objects: 0 })
  const entries = await archiveZip.unzipArchive(capture.bytes)
  const inspection = history.inspectArchive(entries)
  const planned = history.planImport(inspection, { sessionIds: [], attachments: [] }, { strategy: 'merge' })
  await history.commitImport({ plan: planned, document: inspection.document, originals: inspection.originals }, target.deps.commit, target.deps.protection)

  assert.deepEqual(await tableCounts(target.driver), COUNTS, '空库里的数量与源库一致')
  const objects = await rows(target.driver, 'SELECT attachment_id, sha256, byte_length FROM file_objects ORDER BY attachment_id')
  assert.equal(objects.length, 3)
  for (const att of fixture.atts) {
    const row = objects.find((item) => item.sha256 === att.sha256)
    assert.ok(row, `file_objects 缺 ${att.name}`)
    assert.equal(row.byte_length, att.size)
    const bytes = await target.attachmentPorts.readOriginal(row.attachment_id)
    assert.equal(await sha256Hex(bytes), att.sha256, `${att.name} 读回字节的 sha256 与原件不符`)
  }
  const png = fixture.atts[0]
  const refs = await rows(target.driver, 'SELECT session_id FROM message_attachments WHERE attachment_id = ?', [`att:${png.sha256}`])
  assert.equal(refs.length, 2, '两个会话引用同一张 PNG')
  assert.equal(objects.filter((item) => item.sha256 === png.sha256).length, 1, '同一张 PNG 只存一份')
})

test('PLAIN-3 没有聊天记录：empty-export，不拉起分享、不交付任何字节', async () => {
  const env = await createEnv()
  const capture = {}
  const result = await plain.exportPlainArchive(portsOf(env, capture, { history: { export: async () => ({ entries: [] }) } }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'empty-export')
  assert.equal(capture.delivered, undefined, '没有内容就不能走到分享')
  assert.equal(toUserMessage(result.code, 'export').text, '现在还没有可以导出的聊天记录')
})

test('PLAIN-4 失败各有结论码，用户文案不含技术词、不含口令', async () => {
  const env = await importedEnv()
  const shareFail = await plain.exportPlainArchive(
    portsOf(env, {}, { deliver: async () => ({ ok: false, reason: '本机没有系统分享面板' }) }),
  )
  assert.deepEqual([shareFail.ok, shareFail.code], [false, 'share-unavailable'])
  const shareThrow = await plain.exportPlainArchive(portsOf(env, {}, { deliver: async () => { throw new Error('Sharing boom') } }))
  assert.deepEqual([shareThrow.ok, shareThrow.code], [false, 'share-unavailable'])
  const packFail = await plain.exportPlainArchive(portsOf(env, {}, { pack: async () => { throw new Error('archive zip error: corrupt') } }))
  assert.deepEqual([packFail.ok, packFail.code], [false, 'invalid-input'])
  const readFail = await plain.exportPlainArchive(portsOf(env, {}, { history: { export: async () => { throw new Error('store busy') } } }))
  assert.deepEqual([readFail.ok, readFail.code], [false, 'invalid-input'])
  for (const result of [shareFail, shareThrow, packFail, readFail]) {
    assert.ok(result.raw.length > 0, '原始原因进 raw（诊断区）')
    const text = toUserMessage(result.code, 'export').text
    for (const word of ['口令', '加密', 'Error', 'zip error']) {
      assert.equal(text.includes(word), false, `「${text}」不应含「${word}」`)
    }
    assert.equal(text.includes(result.raw), false, '原始原因不进用户文案')
  }
})

test('PLAIN-5 导出缓存清扫认 jingluo-chats-*.zip（旧 .jlpk 仍认），其它文件不动', () => {
  const name = plain.plainArchiveFileName(AT)
  assert.equal(sweep.isExportCacheName(name), true, '新文件名必须被清扫认得，否则明文 ZIP 会一直留在缓存里')
  assert.equal(sweep.isExportCacheName('jingluo-archive-20261130-1455.jlpk'), true)
  for (const other of ['jingluo-chats-2026.zip', 'jingluo-chats-20261130-1455.zip.bak', 'other.zip', 'jingluo-chats-20261130-1455.jlpk', 'x-jingluo-chats-20261130-1455.zip']) {
    assert.equal(sweep.isExportCacheName(other), false, other)
  }
  const NOW = 1_764_500_000_000
  const MIN = 60_000
  const stale = sweep.selectStaleExportFiles(
    [
      { name: 'jingluo-chats-20261130-0900.zip', byteLength: 10, mtimeMs: NOW - 90 * MIN },
      { name: 'jingluo-chats-20261130-1455.zip', byteLength: 10, mtimeMs: NOW - 5 * MIN },
      { name: 'other.zip', byteLength: 10, mtimeMs: NOW - 900 * MIN },
    ],
    NOW,
  )
  assert.deepEqual(stale.map((entry) => entry.name), ['jingluo-chats-20261130-0900.zip'], '过期的 ZIP 回收，刚生成的和别的文件不动')
})
