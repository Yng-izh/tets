// [layer: unit | 依赖: fake-indexeddb | 耗时: <10s]
// P3-h：演进兼容矩阵 · 导入侧（E02/E07/E09/E10）。真实 importArchive + 真实 db.ts(IDB, fake-indexeddb)。
// 规范：E10「原始数据完整保存或拒绝不安全编辑；不崩溃、不静默丢失、现有文本可读」。
// 现状：导入按 schema 白名单重建对象，未知内容被静默丢弃（KD-H1~H4）。这些用例断言「现状」，
//   修好（未知内容被保留）后会变红，提醒把 known-defect 转成正式断言。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3h-import-matrix.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importInto, rawDump, rejectsWithKey, setupP3hEnv } from '../helpers/p3h-env.mjs'
import { archiveOf, jsonBytes, unknownRichSession } from '../fixtures/p3h/archive.mjs'
import { message, sessionFile } from '../fixtures/domain05/archive.mjs'

const env = await setupP3hEnv()
const dump = (value) => JSON.stringify(value)
const importOne = async (session) => {
  await env.resetStores()
  const result = await importInto(env, archiveOf([session]))
  return { result, local: await env.db.loadSession(session.id) }
}

test('基线：已知字段无损（未知内容之外的正文/树/思考时长正确）', async () => {
  const { result, local } = await importOne(unknownRichSession())
  assert.deepEqual(result.skipped, [])
  assert.equal(local.messages[0].content, '你好')
  assert.equal(local.messages[1].blocks.at(-1).text, '答案：你好 🙂')
  assert.equal(local.messages[1].blocks[0].elapsedSeconds, 1.5)
  assert.equal(local.messages[0].selectedChildId, '2')
})

test('KD-H1 未知会话顶层字段：导入后丢失，且 skipped 为空（静默）', async () => {
  const { result, local } = await importOne(unknownRichSession())
  assert.ok(!dump(local).includes('future_session_field'))
  assert.ok(!dump(local).includes('futureSessionField'))
  assert.deepEqual(result.skipped, [])
})

test('KD-H2 未知消息字段 / 已知片段上的未知字段：导入后丢失（静默）', async () => {
  const { local } = await importOne(unknownRichSession())
  for (const needle of ['future_msg_field', 'future_think_field', 'future_resp_field', 'futureMsgField']) {
    assert.ok(!dump(local).includes(needle), `${needle} 现状应已丢失`)
  }
})

test('KD-H3 未知 fragment 类型（FUTURE_AUDIO）：整个片段被静默丢弃，不进 skipped', async () => {
  const { result, local } = await importOne(unknownRichSession())
  assert.ok(!dump(local).includes('FUTURE_AUDIO') && !dump(local).includes('blob:audio-1'))
  assert.deepEqual(result.skipped, [])
  assert.equal(local.messages[1].blocks.length, 2, '只剩 thinking + text，现有文本仍可读')
})

test('KD-H4 未知附件字段（kind / 采样率等）：FILE 条目上的未知字段丢失；已知元数据保留', async () => {
  const file = unknownRichSession('unk-file')
  file.messages[0].fragments = [
    { type: 'FILE', files: [{
      id: 'af1', file_name: 'a.ogg', file_size: 9, token_usage: null, inserted_at: '2026-11-01T00:00:00.000Z',
      export_path: null, is_image: false, width: null, height: null, kind: 'audio', sample_rate: 44100,
    }] },
    { type: 'REQUEST', content: '听' },
  ]
  const { local } = await importOne(file)
  const att = local.messages[0].files[0]
  assert.deepEqual({ id: att.id, name: att.name, size: att.size, isImage: att.isImage }, { id: 'af1', name: 'a.ogg', size: 9, isImage: false })
  assert.ok(!dump(att).includes('audio') && !dump(att).includes('44100'))
})

test('未来 formatVersion（4）：结构化拒绝 backupNewerVersion，正式库与暂存均不被污染', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([sessionFile({ id: 'keep-me' })]))
  const before = dump(await rawDump())
  await rejectsWithKey(assert, env, () => importInto(env, archiveOf([unknownRichSession()], { version: 4 })), 'backupNewerVersion')
  await rejectsWithKey(assert, env, () => importInto(env, archiveOf([unknownRichSession()], { version: 3.5 })), 'backupNewerVersion')
  assert.equal(dump(await rawDump()), before)
})

test('非当前的数字版本（2 / 1 / 0 / "3" / null）与非数字版本：结构化拒绝 backupInvalidVersion，不污染', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([sessionFile({ id: 'keep-me' })]))
  const before = dump(await rawDump())
  for (const version of [2, 1, 0, '3', null]) {
    await rejectsWithKey(assert, env, () => importInto(env, archiveOf([unknownRichSession()], { version })), 'backupInvalidVersion')
  }
  assert.equal(dump(await rawDump()), before)
})

test('manifest 带未知字段：导入通过（只认版本号），未知字段不带入本地数据', async () => {
  await env.resetStores()
  const result = await importInto(env, archiveOf([sessionFile({ id: 'm1' })], { manifestExtra: { future_manifest: { x: 1 } } }))
  assert.deepEqual(result.skipped, [])
  assert.ok(!dump(await rawDump()).includes('future_manifest'))
})

test('中途坏会话（第二个会话缺必填字段）：整包 backupIncomplete，清暂存后正式库不变', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([sessionFile({ id: 'keep-me' })]))
  const before = dump(await rawDump())
  const bad = { ...sessionFile({ id: 'bad' }), updated_at: 'not-a-time' }
  await rejectsWithKey(assert, env, () => importInto(env, archiveOf([unknownRichSession(), bad])), 'backupIncomplete')
  assert.equal(dump(await rawDump()), before)
})

test('E10 现有文本可读：未知 fragment 不影响同消息里的已知文本，消息树完整', async () => {
  const file = sessionFile({
    id: 'readable',
    messages: [
      message(1, null, 'USER', 'Q'),
      message(2, 1, 'ASSISTANT', 'A', { fragments: [{ type: 'FUTURE_VIDEO', uri: 'x' }, { type: 'RESPONSE', content: 'A' }] }),
      message(3, 2, 'USER', 'Q2'),
      message(4, 3, 'ASSISTANT', 'A2'),
    ],
  })
  const { local } = await importOne(file)
  assert.deepEqual(local.messages.map((m) => m.id), ['1', '2', '3', '4'])
  assert.equal(local.messages[1].blocks[0].text, 'A')
})

test('E09 不伪造来源：无来源/作者字段的归档导入后本地数据没有任何 lineage/author/owner 字段', async () => {
  const { local } = await importOne(sessionFile({ id: 'plain' }))
  assert.ok(!/origin|lineage|author|owner|parentWork|forkOf/i.test(dump(local)))
})

test('E09 未来来源关系字段（origin / author）：现状丢失但不被改写成别的字段（KD-H1 同源）', async () => {
  const file = { ...unknownRichSession('lin'), origin: { work_id: 'w1', version: 7 }, author: 'someone-else' }
  const { local } = await importOne(file)
  assert.ok(!dump(local).includes('w1') && !dump(local).includes('someone-else'))
  assert.ok(!/author|owner/i.test(dump(local)))
})
