// [layer: unit | 依赖: 内存 SQLite 驱动 + 内存 DurableFilePort + 内容寻址仓（全是真实现，外键默认 OFF）| 耗时: <5s]
//
// 带附件的导入（设备实测：「识别到 3 个对话、3 个附件」→ 确认导入 → historyTransactionFailed，journal 停在 applying）。
//
// 真因（本文件第 1 条钉住，撤销修复即转红）：
//   导入顺序是 元数据（附件仓储 writeMeta，payload 含 sha256）→ 会话（saveSession → writeMessage →
//   writeAttachmentMeta **整份覆盖** payload，消息里的附件形状没有 sha256）→ 原件（writeOriginal 读 payload.sha256）。
//   会话保存抹掉了元数据登记的摘要，writeOriginal 抛「payload 里没有 sha256，无法登记原件摘要」。
//   与外键 / 冒号路径 / 大文件 / mime 无关（见下面各条：同一份 fixture 在 外键 OFF/ON × 绑仓/不绑仓 四个配置下都通过）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/attach-import-flow.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { loadTsModule } from '../helpers/dom-env.mjs'
import {
  buildFixtureArchive,
  createEnv,
  exportAll,
  history,
  readJournal,
  rows,
  runImport,
  sameBytes,
  sha256Hex,
  tableCounts,
} from './attach-import-harness.mjs'

const userMessages = await loadTsModule('apps/mobile/src/presentation/data-protection/userMessages.ts')
const portable = await loadTsModule('apps/mobile/src/presentation/data-protection/portableArchive.ts')

const fixture = await buildFixtureArchive()

const EXPECTED_COUNTS = { sessions: 3, messages: 8, message_attachments: 4, attachment_meta: 3, file_objects: 3 }

/** 把库里的原件按 sha256 列出来：[{ id, sha256, bytes }]，bytes 经仓储的读口读回（真读路径）。 */
const storedOriginals = async (env) => {
  const out = []
  for (const row of await rows(env.driver, 'SELECT attachment_id, sha256, byte_length FROM file_objects ORDER BY attachment_id')) {
    const bytes = await env.attachmentPorts.readOriginal(row.attachment_id)
    out.push({ id: row.attachment_id, sha256: row.sha256, byteLength: row.byte_length, bytes })
  }
  return out
}

const assertImportedCorrectly = async (env) => {
  assert.deepEqual(await tableCounts(env.driver), EXPECTED_COUNTS)
  const stored = await storedOriginals(env)
  assert.equal(stored.length, 3)
  for (const att of fixture.atts) {
    const row = stored.find((item) => item.id === att.id)
    assert.ok(row, `file_objects 缺 ${att.name}`)
    assert.equal(row.sha256, att.sha256, `${att.name} 的 file_objects.sha256 与 expected 不符`)
    assert.equal(row.byteLength, att.size)
    assert.ok(sameBytes(row.bytes, att.bytes), `${att.name} 读回字节与源不同`)
    assert.equal(await sha256Hex(row.bytes), att.sha256, `${att.name} 读回字节的 sha256 不符`)
  }
  // 会话 1 与会话 2 引用同一张 PNG：4 条引用、3 份元数据、3 份原件（同 id 只存一份）
  const png = fixture.atts[0]
  const refs = await rows(env.driver, 'SELECT session_id FROM message_attachments WHERE attachment_id = ?', [png.id])
  assert.deepEqual(refs.map((row) => row.session_id).sort(), ['fx-s1', 'fx-s2'])
  assert.equal((await rows(env.driver, 'SELECT attachment_id FROM file_objects WHERE attachment_id = ?', [png.id])).length, 1)
}

test('ATTACH-IMPORT-1 | fixture 完整导入成功：3 会话 / 8 消息 / 4 引用 / 3 唯一附件，原件 sha256 逐一等于 expected，同一张 PNG 只存一份', async () => {
  const env = await createEnv()
  const result = await runImport(env, fixture.entries)
  assert.equal(result.writtenAttachments.length, 3)
  assert.equal(result.written.length, 3)
  await assertImportedCorrectly(env)
  const journal = await readJournal(env)
  assert.equal(journal.state, 'committed')
  // 仓里同一 sha256 只有一个对象文件（内容寻址去重）
  const objectFiles = (await env.memory.port.list('objects')).filter((path) => !path.includes('staging'))
  assert.equal(objectFiles.length, 3, `内容寻址仓里应有 3 个对象，实际 ${objectFiles.length}`)
})

test('ATTACH-IMPORT-2 | 导入 → 再导出 → 再导入（往返）：数量与内容一致，含附件字节 sha256', async () => {
  const first = await createEnv()
  await runImport(first, fixture.entries)
  const exported = await exportAll(first)
  assert.equal(exported.warnings.length, 0, `导出不应有降级：${JSON.stringify(exported.warnings)}`)
  const inspection = history.inspectArchive(exported.entries)
  assert.equal(inspection.stats.sessions, 3)
  assert.equal(inspection.stats.messages, 8)
  assert.equal(inspection.stats.attachments, 3)
  assert.equal(inspection.stats.originals, 3)
  assert.equal(inspection.stats.missingOriginals, 0)

  const second = await createEnv()
  await runImport(second, exported.entries)
  await assertImportedCorrectly(second)
  // 内容也一致：两库的会话标题与消息正文逐条相同
  const dump = async (env) =>
    (await rows(env.driver, 'SELECT id, title FROM sessions ORDER BY id')).map((row) => `${row.id}:${row.title}`).join('|') +
    '#' +
    (await rows(env.driver, 'SELECT message_key, content FROM messages ORDER BY message_key'))
      .map((row) => `${row.message_key}:${row.content}`)
      .join('|')
  assert.equal(await dump(second), await dump(first))
})

test('ATTACH-IMPORT-3 | 同一份归档重复导入同一个库：不重复、不撞唯一约束，数量不变', async () => {
  const env = await createEnv()
  await runImport(env, fixture.entries)
  await runImport(env, fixture.entries)
  await assertImportedCorrectly(env)
})

test('ATTACH-IMPORT-4 | 外键 OFF（真机默认）与 ON 两种驱动配置、绑仓与不绑仓：导入结果一致', async () => {
  const signatures = []
  for (const foreignKeys of ['off', 'on']) {
    for (const bind of [true, false]) {
      const env = await createEnv({ foreignKeys, bind })
      await runImport(env, fixture.entries)
      await assertImportedCorrectly(env)
      const metas = (await rows(env.driver, 'SELECT id, name, size, mime_type FROM attachment_meta ORDER BY id')).map(
        (row) => `${row.id}|${row.name}|${row.size}|${row.mime_type}`,
      )
      signatures.push(JSON.stringify({ counts: await tableCounts(env.driver), metas }))
    }
  }
  assert.equal(new Set(signatures).size, 1, `四个配置的结果不一致：\n${signatures.join('\n')}`)
})

test('ATTACH-IMPORT-5 | 回归 A：会话保存不得抹掉元数据登记的 sha256（writeMeta → saveSession → writeOriginal 必须成功）', async () => {
  const env = await createEnv()
  const att = fixture.atts[1]
  await env.attachmentPorts.writeMeta({ id: att.id, name: att.name, mimeType: att.mimeType, size: att.size, sha256: att.sha256 })
  await env.sessionStore.saveSession({
    id: 's-a',
    title: 'A',
    createdAt: 1,
    updatedAt: 1,
    rootMessageId: 'm1',
    messages: [
      {
        id: 'm1',
        role: 'user',
        content: 'x',
        createdAt: 1,
        files: [{ id: att.id, serverId: null, name: att.name, mimeType: att.mimeType, size: att.size, isImage: false }],
      },
    ],
  })
  const [row] = await rows(env.driver, 'SELECT payload FROM attachment_meta WHERE id = ?', [att.id])
  assert.equal(JSON.parse(row.payload).sha256, att.sha256, '会话保存把 payload.sha256 抹掉了')
  await env.attachmentPorts.writeOriginal(att.id, att.bytes)
  assert.ok(sameBytes(await env.attachmentPorts.readOriginal(att.id), att.bytes))
})

test('ATTACH-IMPORT-6 | 用户主动删除被引用的附件元数据仍被拒绝（引用保护没被放宽），元数据与引用原样保留', async () => {
  const env = await createEnv()
  await runImport(env, fixture.entries)
  const png = fixture.atts[0]
  await assert.rejects(() => env.attachmentPorts.deleteMeta(png.id), /仍被 2 条消息引用，拒绝删除元数据/)
  assert.equal((await rows(env.driver, 'SELECT id FROM attachment_meta WHERE id = ?', [png.id])).length, 1)
  assert.deepEqual(await tableCounts(env.driver), EXPECTED_COUNTS)
})

test('ATTACH-IMPORT-7 | 回归：附件仓储 writeMeta 对已被引用的行不再 REPLACE（外键 ON 下也不抛），server_id 保留', async () => {
  const env = await createEnv({ foreignKeys: 'on' })
  await runImport(env, fixture.entries)
  const png = fixture.atts[0]
  await env.attachmentPorts.saveServerId(png.id, 'file-server-1')
  await env.attachmentPorts.writeMeta({ id: png.id, name: 'renamed.png', mimeType: png.mimeType, size: png.size, sha256: png.sha256 })
  assert.equal(await env.attachmentPorts.readServerId(png.id), 'file-server-1')
  assert.equal((await env.attachmentPorts.readMeta(png.id)).name, 'renamed.png')
  assert.equal((await tableCounts(env.driver)).message_attachments, 4)
})

test('ATTACH-IMPORT-8 | 原始失败原因不被吞：rawReasonOf 带出 HistoryError 的 reason / rollback，可见文案归类不变', async () => {
  const env = await createEnv({
    attachmentWrap: (ports) => ({
      ...ports,
      writeOriginal: async () => {
        throw new Error('注入：磁盘写满 ENOSPC')
      },
    }),
  })
  let caught
  try {
    await runImport(env, fixture.entries)
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '注入失败后导入应当抛错')
  assert.equal(caught.name, 'HistoryError')
  assert.equal(caught.message, 'historyTransactionFailed')

  const raw = userMessages.rawReasonOf(caught)
  assert.match(raw, /HistoryError: historyTransactionFailed/)
  assert.match(raw, /reason=注入：磁盘写满 ENOSPC/, `完整原因没进诊断文本：${raw}`)
  assert.match(raw, /rollback=ok/)

  // 可见文案：归类仍按旧口径（简短原因），与修复前对同一个错误的结论相同
  const brief = userMessages.briefReasonOf(caught)
  assert.equal(brief, 'HistoryError: historyTransactionFailed')
  const visible = userMessages.toUserMessage({ code: 'commit-failed', reason: brief }, 'import')
  assert.equal(visible.text, userMessages.toUserMessage({ code: 'commit-failed', reason: 'HistoryError: historyTransactionFailed' }, 'import').text)
  assert.ok(!visible.text.includes('ENOSPC'), '原始原因不得进默认可见文案')

  // 便携归档入口：commit-failed 的 failure 带 rawDetail（只进诊断），detail 与可见字段保持旧形状
  const outcome = await portable.commitPortableImport({
    ports: { history: { commit: async () => { throw caught } } },
    prepared: { plan: {}, document: {}, originals: new Map() },
    confirm: { confirmed: true },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failure.code, 'commit-failed')
  assert.equal(outcome.failure.detail, 'HistoryError:historyTransactionFailed')
  assert.match(outcome.failure.rawDetail, /reason=注入：磁盘写满 ENOSPC/)
})
