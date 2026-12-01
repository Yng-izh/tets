// [layer: unit | 依赖: 内存 SQLite 真仓储 + 真 listSessions 用例 + 真 history 用例 + 真 fflate/WebCrypto | 耗时: <10s]
//
// 回归：「重复导入同一份文件，界面仍提示『新增 3 个对话』」（设备实测，commit 989c691）。
//
// 真因：`features.sessions.list()` 返回 `SessionResult`（`{ ok: true, value: [{ id, ... }] }`），
// 旧 `sessionIdsOf` 只认「数组 / `{ sessions }`」，于是 `existing.sessionIds` 恒为空，
// 已在本机的会话全被计划成 `insert`，回执谎报「新增 N 个」。数据本身没重复（按 id upsert）。
//
// 本文件把回执三句话在 Node 里**端到端**钉住（ZIP 与 JLPK 两条分支各一遍）：
//   ① 空库首次导入   → 「导入完成，新增 N 个对话」
//   ② 同文件再导入   → 「这些对话已经在手机里了，没有重复导入」
//   ③ 部分已存在+部分新 → 「导入完成，新增 X 个，合并 Y 个已有对话」
// 计划的 `existing` 一律来自真 `listSessions({ store })`（与 assembleFeatures.ts 同一个调用），不是手写数组。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/import-receipt-existing.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { unzipSync, zipSync } from 'fflate'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { buildFixtureArchive, createEnv, history, rows, sha256Hex } from './attach-import-harness.mjs'

installTsResolve()

const DP = 'apps/mobile/src/presentation/data-protection'
const { sessionIdsOf, existingTargetOf, receiptCountsOf } = await loadTsModule(`${DP}/existingSessions.ts`)
const { COPY } = await loadTsModule(`${DP}/userMessages.ts`)
const portable = await loadTsModule(`${DP}/portableArchive.ts`)
const { listSessions } = await loadTsModule('src/features/sessions/application/listSessions.ts')
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')

const PASSPHRASE = 'import-receipt 口令'
const fixture = await buildFixtureArchive()

const SAME_ALL = '这些对话已经在手机里了，没有重复导入'

// ───────────── 装配：与生产同一条路径 ─────────────

/** 与 assembleFeatures.ts 的 `sessions.list` 同一个调用：真返回形状 = SessionResult<SessionSummary[]>。 */
const realList = (env) => () => listSessions({ store: env.sessionStore })

const packEntries = (entries) => {
  const zipped = zipSync(Object.fromEntries(entries.map((e) => [e.path, e.bytes])), { level: 6 })
  const back = unzipSync(zipped)
  return entries.map((e) => ({ path: e.path, bytes: back[e.path] }))
}

/** 只含给定会话的归档条目（附件原件按引用裁剪）。 */
const archiveOf = (sessionIds, extraSessions = []) => {
  const picked = [...fixture.sessions.filter((s) => sessionIds.includes(s.id)), ...extraSessions]
  const used = new Set(picked.flatMap((s) => s.messages.flatMap((m) => m.attachments.map((a) => a.id))))
  const originals = new Map(fixture.atts.filter((a) => used.has(a.id)).map((a) => [a.id, a.bytes]))
  const doc = { formatVersion: 1, requiredFeatures: ['sessions', 'message-tree', 'attachments'], sessions: picked }
  return packEntries(history.encodeArchive(doc, originals))
}

const newSession = (id) => ({
  id,
  title: `新会话 ${id}`,
  rootMessageId: `${id}-m1`,
  createdAt: 9_000,
  updatedAt: 9_100,
  messages: [{ id: `${id}-m1`, role: 'user', parentId: null, content: '只有新会话才有的内容', createdAt: 9_050, attachments: [] }],
})

/** ZIP 分支：与 `useProtectionArchive.importBytes` + `onConfirmImport` 同序（inspect → plan(existing=真 list) → commit → 回执）。 */
const zipImport = async (env, entries) => {
  const inspection = history.inspectArchive(entries)
  const existing = await existingTargetOf(realList(env))
  const plan = history.planImport(inspection, existing, { strategy: 'merge' })
  await history.commitImport({ plan, document: inspection.document, originals: inspection.originals }, env.deps.commit, env.deps.protection)
  const counts = receiptCountsOf(plan)
  return { plan, existing, ...counts, text: COPY.importDone(counts.added, counts.merged) }
}

const portablePortsOf = (env) => ({
  crypto: createBackupCrypto({ iterations: 100_000 }),
  history: {
    export: (options) => history.exportHistory(env.deps.export, options),
    inspect: (entries) => history.inspectArchive(entries),
    plan: (inspection, existing, options) => history.planImport(inspection, existing, options),
    commit: (input) => history.commitImport(input, env.deps.commit, env.deps.protection),
  },
  pack: async (entries) => zipSync(Object.fromEntries(entries.map((e) => [e.path, e.bytes])), { level: 6 }),
  unpack: async (bytes) => {
    const files = unzipSync(bytes)
    return Object.keys(files).filter((p) => !p.endsWith('/')).map((p) => ({ path: p, bytes: files[p] }))
  },
  sha256: async (bytes) => sha256Hex(bytes),
  newSalt: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
  // 生产写法：existing 来自 features.sessions.list()
  existing: () => existingTargetOf(realList(env)),
  now: () => 1_764_500_000_000,
  deliver: async () => ({ ok: true, uri: 'file:///x' }),
})

/** 把 sourceEnv 的库导出成 JLPK 字节。 */
const exportJlpk = async (sourceEnv) => {
  const captured = {}
  const ports = portablePortsOf(sourceEnv)
  ports.deliver = async (bytes) => {
    captured.bytes = bytes
    return { ok: true, uri: 'file:///x' }
  }
  const result = await portable.exportPortableArchive({ ports, passphrase: PASSPHRASE })
  assert.equal(result.ok, true, `导出必须成功：${JSON.stringify(result.failure ?? null)}`)
  return captured.bytes
}

/** JLPK 分支：prepare（inspect+plan，existing=真 list）→ confirm → commit → 回执。 */
const jlpkImport = async (env, bytes) => {
  const ports = portablePortsOf(env)
  const prepared = await portable.preparePortableImport({ ports, bytes, passphrase: PASSPHRASE, strategy: 'merge' })
  assert.equal(prepared.ok, true, `JLPK 预览必须成功：${JSON.stringify(prepared.failure ?? null)}`)
  const result = await portable.commitPortableImport({ ports, prepared: prepared.prepared, confirm: { confirmed: true } })
  assert.equal(result.ok, true, 'JLPK 提交必须成功')
  return { preview: prepared.prepared.preview, result, text: COPY.importDone(result.added, result.merged) }
}

const dataHash = async (env) => {
  const out = {}
  for (const table of ['sessions', 'messages', 'message_attachments', 'attachment_meta', 'file_objects']) {
    const all = await rows(env.driver, `SELECT * FROM ${table}`)
    const text = JSON.stringify(all, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v))
    out[table] = createHash('sha256').update(text).digest('hex')
  }
  return out
}
const sessionCount = async (env) => (await rows(env.driver, 'SELECT id FROM sessions')).length

// ───────────── sessionIdsOf：每一种形状都钉死 ─────────────

test('SHAPE-1 真形状 SessionResult：{ ok: true, value: [{ id }] } 取得到 id（这是真机上 list() 的返回）', async () => {
  const env = await createEnv()
  await zipImport(env, fixture.entries)
  const real = await realList(env)()
  assert.equal(real.ok, true, '前提：真 listSessions 返回 SessionResult 成功形')
  assert.ok(Array.isArray(real.value), '前提：value 是摘要数组')
  assert.deepEqual([...sessionIdsOf(real)].sort(), ['fx-s1', 'fx-s2', 'fx-s3'])
})

test('SHAPE-2 兼容形状：裸数组 / { sessions } / { ok:true, value:{ sessions } } / 空表', () => {
  assert.deepEqual(sessionIdsOf([{ id: 'a' }, { id: 'b' }]), ['a', 'b'])
  assert.deepEqual(sessionIdsOf({ sessions: [{ id: 'a' }] }), ['a'])
  assert.deepEqual(sessionIdsOf({ ok: true, value: { sessions: [{ id: 'a' }] } }), ['a'])
  assert.deepEqual(sessionIdsOf({ ok: true, value: [] }), [])
  assert.deepEqual(sessionIdsOf([]), [])
})

test('SHAPE-3 失败关闭：list 失败 / 形状认不出 / 行没有 id → 抛错，不回退成空表', () => {
  assert.throws(() => sessionIdsOf({ ok: false, error: { code: 'session-store-failed', message: 'x' } }), /无法识别|无法判断/)
  for (const bad of [undefined, null, 'x', 42, {}, { ok: true }, { ok: true, value: 'x' }]) {
    assert.throws(() => sessionIdsOf(bad), /无法识别|无法判断/, `应当拒绝：${JSON.stringify(bad)}`)
  }
  assert.throws(() => sessionIdsOf({ ok: true, value: [{ title: '没有 id' }] }), /没有字符串 id/)
  assert.throws(() => sessionIdsOf([{ id: 7 }]), /没有字符串 id/)
})

// ───────────── ZIP 分支：回执三句话 ─────────────

test('ZIP-1 ① 空库首次导入：3 个全是 insert，回执「新增 3 个对话」，库里 3 会话', async () => {
  const env = await createEnv()
  const first = await zipImport(env, fixture.entries)
  assert.deepEqual([...first.existing.sessionIds], [])
  assert.deepEqual(first.plan.sessions.map((s) => s.action), ['insert', 'insert', 'insert'])
  assert.equal(first.text, '导入完成，新增 3 个对话')
  assert.equal(await sessionCount(env), 3)
})

test('ZIP-2 ② 同一份 ZIP 再导入：existing 认得出 3 个本机会话，全是 merge，回执「已经在手机里了」，库里仍 3 会话', async () => {
  const env = await createEnv()
  await zipImport(env, fixture.entries)
  const second = await zipImport(env, fixture.entries)
  assert.deepEqual([...second.existing.sessionIds].sort(), ['fx-s1', 'fx-s2', 'fx-s3'], 'existing.sessionIds 必须反映本机已有会话')
  assert.deepEqual(second.plan.sessions.map((s) => s.action), ['merge', 'merge', 'merge'])
  assert.equal(second.added, 0)
  assert.equal(second.merged, 3)
  assert.equal(second.text, SAME_ALL)
  assert.equal(await sessionCount(env), 3, '没有产生重复对话')
})

test('ZIP-3 ③ 部分已存在 + 部分新：回执「新增 2 个，合并 2 个已有对话」，库里 4 会话，原有会话没被删', async () => {
  const env = await createEnv()
  await zipImport(env, archiveOf(['fx-s1', 'fx-s2']))
  assert.equal(await sessionCount(env), 2)
  const third = await zipImport(env, archiveOf(['fx-s1', 'fx-s2', 'fx-s3'], [newSession('fx-s4')]))
  assert.deepEqual(third.plan.sessions.map((s) => `${s.id}:${s.action}`).sort(), ['fx-s1:merge', 'fx-s2:merge', 'fx-s3:insert', 'fx-s4:insert'])
  assert.equal(third.text, '导入完成，新增 2 个，合并 2 个已有对话')
  const ids = (await rows(env.driver, 'SELECT id FROM sessions')).map((r) => r.id).sort()
  assert.deepEqual(ids, ['fx-s1', 'fx-s2', 'fx-s3', 'fx-s4'])
})

test('ZIP-4 只多一个新会话时：新增 1 个，合并 3 个已有对话（计数来自计划，不另算）', async () => {
  const env = await createEnv()
  await zipImport(env, fixture.entries)
  const next = await zipImport(env, archiveOf(['fx-s1', 'fx-s2', 'fx-s3'], [newSession('fx-s9')]))
  assert.equal(next.text, '导入完成，新增 1 个，合并 3 个已有对话')
})

test('ZIP-5 重复导入前后五类数据哈希全部不变（sessions / messages / refs / meta / objects）', async () => {
  const env = await createEnv()
  await zipImport(env, fixture.entries)
  const before = await dataHash(env)
  const again = await zipImport(env, fixture.entries)
  assert.equal(again.text, SAME_ALL)
  assert.deepEqual(await dataHash(env), before)
})

// ───────────── JLPK 分支：回执三句话 + 预览 ─────────────

test('JLPK-1 ① 空库导入 JLPK：预览与回执都是「新增 3」，added/merged/replaced = 3/0/0', async () => {
  const source = await createEnv()
  await zipImport(source, fixture.entries)
  const bytes = await exportJlpk(source)
  const target = await createEnv()
  const first = await jlpkImport(target, bytes)
  assert.equal(first.preview.insert, 3)
  assert.equal(first.preview.merge, 0)
  assert.deepEqual([first.result.added, first.result.merged, first.result.replaced], [3, 0, 0])
  assert.equal(first.text, '导入完成，新增 3 个对话')
  assert.equal(await sessionCount(target), 3)
})

test('JLPK-2 ② 同一份 JLPK 再导入：预览 insert=0 / merge=3，回执「已经在手机里了」，库里仍 3 会话，数据哈希不变', async () => {
  const source = await createEnv()
  await zipImport(source, fixture.entries)
  const bytes = await exportJlpk(source)
  const target = await createEnv()
  await jlpkImport(target, bytes)
  const before = await dataHash(target)
  const second = await jlpkImport(target, bytes)
  assert.equal(second.preview.insert, 0, '预览（确认弹窗数字的来源）不得再说有新增')
  assert.equal(second.preview.merge, 3)
  assert.deepEqual([second.result.added, second.result.merged, second.result.replaced], [0, 3, 0])
  assert.equal(second.text, SAME_ALL)
  assert.equal(await sessionCount(target), 3)
  assert.deepEqual(await dataHash(target), before)
})

test('JLPK-3 ③ 部分已存在 + 部分新：回执「新增 2 个，合并 2 个已有对话」', async () => {
  const source = await createEnv()
  await zipImport(source, archiveOf(['fx-s1', 'fx-s2', 'fx-s3']))
  await zipImport(source, archiveOf([], [newSession('fx-s4')]))
  const bytes = await exportJlpk(source)
  const target = await createEnv()
  await zipImport(target, archiveOf(['fx-s1', 'fx-s2']))
  const third = await jlpkImport(target, bytes)
  assert.deepEqual([third.result.added, third.result.merged, third.result.replaced], [2, 2, 0])
  assert.equal(third.text, '导入完成，新增 2 个，合并 2 个已有对话')
  assert.equal(await sessionCount(target), 4)
})

// ───────────── 源码钉：接线不许退回手写解析 ─────────────

test('WIRE-1 useProtectionArchive 的 ZIP 与 JLPK 两条分支都走 existingTargetOf + receiptCountsOf，不再自带 sessionIdsOf', () => {
  const src = readFileSync(`${ROOT}/${DP}/useProtectionArchive.ts`, 'utf8')
  assert.match(src, /existing: \(\) => existingTargetOf\(listSessions\)/, 'JLPK 分支的 existing 走统一实现')
  assert.match(src, /await existingTargetOf\(ports\.listSessions\)/, 'ZIP 分支的 existing 走统一实现')
  assert.match(src, /receiptCountsOf\(plan\)/, 'ZIP 回执计数走统一实现')
  assert.equal(/const sessionIdsOf\b/.test(src), false, '不得在 hook 里再写一份手工解析')
})
