// [layer: unit | 依赖: fake-indexeddb | 耗时: <20s]
// W7-2：06-evolution-assets.md §4.3.2 第 44 行「最小演进证明」的可执行用例（E01–E12 逐条）。
//
// 被测实现：src/services/chat/pure/evolutionProof.ts（纯层）。读/写/归档/加密/恢复走**真实端口**：
//   tests/helpers/p3h-env.mjs（真实 db.ts + history/{exportArchive,importArchive,zipReader,toArchive,toLocal}
//   + fake-indexeddb）、src/services/chat/history/encryptedArchive.ts（真加解密）。
// 合成 fixture（不是生产 schema）：会话 S 含根消息 M1、两个候选回复 M2a/M2b、附件 A1、用户指令 P1。
//
// 每条用例标题以 E01…E12 开头，便于验收时逐项核对；E01 拆两段（包装 + 导出/加密/导入往返）。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w7-evolution-e01-e12.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { importInto, setupP3hEnv, unpack } from '../helpers/p3h-env.mjs'
import { png } from '../fixtures/domain05/archive.mjs'

const env = await setupP3hEnv()
const proof = await import('../../src/services/chat/pure/evolutionProof.ts')
const enc = await import('../../src/services/chat/history/encryptedArchive.ts')

/** 注入的哈希端口（纯层不碰 crypto）：与测试侧的期望值用同一实现，可复算。 */
const port = { sha256Hex: (text) => createHash('sha256').update(text, 'utf8').digest('hex') }

const T = 1_761_000_000_000
const S = 's-evo'
// 消息 id 用数字串：归档的 ChatMessage.id 是「会话内自增」的编号，导出按父先子后排号，
// 数字串能原样往返（toArchive 的 originalNumber），这样「ID 不变」才是真的经端口比出来的。
const M1 = '1'
const M2a = '2'
const M2b = '3'
const A1 = 'A1'
const P1 = 'P1'

const TEXT_M1 = '第一章：雪原上的信号'
const TEXT_M2a = 'A 版：往北走。'
const TEXT_M2b = 'B 版：往南走。'

/** 附件 A1：图片（原件进 ZIP，导入时图片 MIME 由原件字节补回，所以这里直接写 image/png）。
 *  归档的 FILE 片段没有 MIME 字段，非图片导入侧会置空 —— 这一条已知边界写进 ADR-011。 */
const fileA1 = () => ({
  id: A1,
  serverId: null,
  name: 'A1.png',
  size: 128,
  isImage: true,
  mimeType: 'image/png',
  // 归档片段上当前版本不认识的附件字段：E10 的原样往返样本
  archiveExtras: { futureAttachmentField: { sampleRate: 44100 } },
})

const sessionS = () => ({
  id: S,
  title: '演进证明 S',
  createdAt: T,
  updatedAt: T + 2000,
  rootMessageId: M1,
  messages: [
    {
      id: M1,
      role: 'user',
      content: TEXT_M1,
      createdAt: T,
      parentId: null,
      selectedChildId: M2a,
      files: [fileA1()],
    },
    {
      id: M2a,
      role: 'assistant',
      createdAt: T + 500,
      model: null,
      prefix: true,
      status: 'done',
      parentId: M1,
      blocks: [{ type: 'text', text: TEXT_M2a }],
    },
    {
      id: M2b,
      role: 'assistant',
      createdAt: T + 1000,
      model: null,
      prefix: true,
      status: 'done',
      parentId: M1,
      blocks: [{ type: 'text', text: TEXT_M2b }],
    },
  ],
})

const instructionsP1 = () => [
  {
    id: P1,
    scope: 'session',
    sessionId: S,
    ownerId: 'owner-1',
    text: '始终用第三人称叙述',
    createdAt: T,
  },
]

/** 快照：会话 + 附件记录（能读到原件就把字节数带上）+ 用户设定。 */
const snapshotOf = async (session, instructions = instructionsP1()) => {
  const attachments = []
  for (const message of session.messages) {
    if (message.role !== 'user') continue
    for (const file of message.files) {
      const blob = await env.db.loadFile(file.id)
      attachments.push({
        id: file.id,
        sessionId: session.id,
        messageId: message.id,
        name: file.name,
        size: file.size,
        mimeType: file.mimeType,
        isImage: file.isImage,
        ...(blob === undefined ? {} : { byteLength: blob.size }),
        ...(file.archiveExtras === undefined ? {} : { archiveExtras: file.archiveExtras }),
      })
    }
  }
  return {
    session,
    attachments,
    instructions,
    reader: { port: 'history/exportArchive+importArchive', version: 3, takenAt: T },
  }
}

const lineage = (over = {}) => ({
  sourceWorkId: null,
  parentRevision: null,
  authorId: 'author-1',
  ownerId: 'owner-1',
  license: 'private',
  ...over,
})

/** 两个未来分支的基点：M2a / M2b 都从根消息 M1 分叉。 */
const branchPoints = (kind = 'message') => [
  { kind, baseMessageId: M1, headMessageId: M2a, branchId: 'b-m2a' },
  { kind, baseMessageId: M1, headMessageId: M2b, branchId: 'b-m2b' },
]

const wrap = (snapshot, over = {}) =>
  proof.wrapSessionAsWork(snapshot, {
    workId: 'W',
    branchPoints: branchPoints(),
    lineage: lineage(),
    ...over,
  })

const versionedBlock = (over = {}) => ({
  type: 'versioned',
  blockId: 'B1',
  revision: 1,
  contentType: 'text/markdown',
  content: 'A 版第二段（未来版本化块）',
  parentRevision: null,
  ...over,
})

const withFuture = (session) =>
  proof.applyFutureContent(session, [
    { messageId: M2a, blocks: [versionedBlock()] },
    { messageId: M2b, blocks: [versionedBlock({ content: 'B 版第二段' })] },
  ])

const fingerprintById = (fingerprints, id) => fingerprints.find((item) => item.id === id)
const zeroDiffs = (diffs) => assert.deepEqual(diffs.filter((item) => item.fields.length > 0), [])
const refusalReason = (fn) => {
  try {
    fn()
  } catch (error) {
    assert.equal(error.name, 'EvolutionRefusal')
    return error.reason
  }
  return assert.fail('期望抛 EvolutionRefusal，但成功了')
}

// ── E01 ────────────────────────────────────────────────────────────────────────────────
test('E01 旧会话 S 包装成测试作品 W：S/M1/M2a/M2b/A1/P1 的 ID、正文、关系、归属、哈希全都不变', async () => {
  await env.resetStores()
  const session = sessionS()
  const wrapped = wrap(await snapshotOf(session))

  // 包装后的会话就是原来那一份：id / 消息树 / 正文 / 附件引用一个都没改
  assert.deepEqual(wrapped.session, session)
  assert.equal(wrapped.work.id, 'W')
  assert.deepEqual(wrapped.work.members, [{ sessionId: S, role: 'primary' }])
  assert.equal(wrapped.reused, false)
  // 作品 W 里没有第二份正文：只引用会话与基点
  const workJson = JSON.stringify(wrapped.work)
  for (const body of [TEXT_M1, TEXT_M2a, TEXT_M2b]) assert.ok(!workJson.includes(body), '作品里不许复制正文')

  const fingerprints = proof.fingerprintWrappedWork(wrapped, port)
  for (const id of [S, M1, M2a, M2b, A1, P1, 'W']) assert.ok(fingerprintById(fingerprints, id), `缺 ${id} 的指纹`)

  // 正文
  assert.equal(fingerprintById(fingerprints, M1).text, TEXT_M1)
  assert.equal(fingerprintById(fingerprints, M2a).text, TEXT_M2a)
  assert.equal(fingerprintById(fingerprints, M2b).text, TEXT_M2b)
  assert.equal(fingerprintById(fingerprints, P1).text, '始终用第三人称叙述')
  assert.equal(fingerprintById(fingerprints, A1).text, 'A1.png')
  // 关系：M2a/M2b 都是 M1 的候选，M1 当前选中 M2a
  assert.equal(fingerprintById(fingerprints, M2a).relation, '{"attachments":[],"parentId":"1","selectedChildId":null,"sessionId":"s-evo"}')
  assert.match(fingerprintById(fingerprints, M1).relation, /"selectedChildId":"2"/)
  // 归属：作品 W 引用会话，作者与所有者分开
  assert.equal(fingerprintById(fingerprints, M2a).ownership, '{"sessionId":"s-evo","workId":"W"}')
  assert.equal(fingerprintById(fingerprints, P1).ownership, '{"ownerId":"owner-1"}')
  // 哈希：同输入同输出；指纹自比对零差异
  const again = proof.fingerprintWrappedWork(wrap(await snapshotOf(session)), port)
  zeroDiffs(proof.compareFingerprints(fingerprints, again))
  assert.equal(proof.compareFingerprints(fingerprints, fingerprints).length, 0)
})

test('E01 第二段：导出 → 加密 → 解密 → 导入 → 读回，S/M1/M2a/M2b/A1/P1 六项逐一比对', async () => {
  await env.resetStores()
  const session = sessionS()
  const sessionFiles = [{ id: A1, blob: new File([png()], 'A1.png', { type: 'image/png' }) }]
  // 先落原件再取快照：这样「往返前」的附件记录也带上了原件字节数，才能和导入后逐字比
  await env.db.saveSession(session, sessionFiles)
  const snapshot = await snapshotOf(session)
  const wrapped = wrap(snapshot)
  // 未来版本化块 + 来源关系挂上去（模拟未来内容块），信封随后按**导出态**算指纹
  const future = withFuture(wrapped.session)
  const envelope = proof.createWorkEnvelope({ ...wrapped, session: future }, port)
  // 作品信封塞进归档旁路槽（旧读取器不认识 → 原样往返）
  const carried = proof.attachWorkEnvelope(future, envelope)
  await env.db.saveSession(carried, sessionFiles)

  const before = proof.fingerprintWrappedWork({ ...wrapped, session: carried }, port)
  assert.deepEqual(
    before.filter((item) => item.subject === 'attachment').map((item) => item.sha256).length,
    1
  )

  const zip = await env.exportArchive([carried])
  const entries = await unpack(env, zip)
  const sessionJson = entries[`chat_sessions/${S}.json`]
  assert.ok(sessionJson.includes(proof.WORK_ENVELOPE_KEY), '信封必须写进归档（未知会话字段）')

  const bytes = new Uint8Array(await zip.arrayBuffer())
  const sealed = await enc.encryptArchive(bytes, 'w7-2-passphrase', createNodePort(), {
    iterations: enc.MIN_PBKDF2_ITERATIONS,
  })
  const opened = await enc.decryptArchive(sealed, 'w7-2-passphrase', createNodePort())

  await env.resetStores()
  await importInto(env, new File([opened], 'w7-evolution.zip', { type: 'application/zip' }))

  const restored = await env.db.loadSession(S)
  assert.ok(restored, '导入后必须能读回会话 S')
  const restoredRead = proof.readWorkEnvelope(restored)
  assert.ok(restoredRead.envelope, '导入后必须能读回作品信封')
  const after = proof.fingerprintWrappedWork(
    {
      work: restoredRead.envelope.work,
      session: restored,
      attachments: (await snapshotOf(restored, restoredRead.envelope.instructions)).attachments,
      instructions: restoredRead.envelope.instructions,
      reused: false,
    },
    port
  )

  // 六项 + 作品，逐项比对；顺带核对信封里存的 sha256
  zeroDiffs(proof.compareFingerprints(before, after))
  const verified = proof.verifyWorkEnvelope(restoredRead.envelope, { ...wrapped, session: restored, attachments: (await snapshotOf(restored, restoredRead.envelope.instructions)).attachments, instructions: restoredRead.envelope.instructions, reused: false }, port)
  zeroDiffs(verified)

  // 逐项点名：ID / 正文 / 关系 / 归属 / 哈希
  for (const id of [S, M1, M2a, M2b, A1, P1]) {
    const left = fingerprintById(before, id)
    const right = fingerprintById(after, id)
    assert.equal(right.id, left.id, `${id} 的 ID 变了`)
    assert.equal(right.text, left.text, `${id} 的正文变了`)
    assert.equal(right.relation, left.relation, `${id} 的关系变了`)
    assert.equal(right.ownership, left.ownership, `${id} 的归属变了`)
    assert.equal(right.sha256, left.sha256, `${id} 的指纹变了`)
  }
  // 未来版本化块也回来了，且原件字节数没变
  const restoredFuture = proof.readVersionedBlocks(restored)
  assert.deepEqual(
    restoredFuture.map((item) => `${item.messageId}:${item.block.blockId}@${item.block.revision}`),
    [`${M2a}:B1@1`, `${M2b}:B1@1`]
  )
  assert.equal(fingerprintById(after, A1).sha256, fingerprintById(before, A1).sha256)
})

// ── E02 ────────────────────────────────────────────────────────────────────────────────
test('E02 同一归档重复迁移：映射稳定、同标题不串号、作品 id 冲突显式拒绝', async () => {
  await env.resetStores()
  const session = sessionS()
  const sessionSnapshot = await snapshotOf(session)
  const first = wrap(sessionSnapshot)
  const second = wrap(sessionSnapshot, { existing: [first.work] })

  // 幂等：同一个作品、同一套指纹
  assert.equal(second.reused, true)
  assert.deepEqual(second.work, first.work)
  zeroDiffs(
    proof.compareFingerprints(
      proof.fingerprintWrappedWork(first, port),
      proof.fingerprintWrappedWork(second, port)
    )
  )

  // 标题相同 ≠ 同一个会话：id 不同就各自成作品，不按标题合并
  const twin = { ...sessionS(), id: 's-evo-twin', messages: sessionS().messages.map((item) => ({ ...item })) }
  const twinSnapshot = await snapshotOf(twin)
  const twinWrapped = wrap(twinSnapshot, { workId: 'W2' })
  assert.notEqual(twinWrapped.work.id, first.work.id)
  assert.deepEqual(twinWrapped.work.members, [{ sessionId: 's-evo-twin', role: 'primary' }])
  assert.equal(fingerprintById(proof.fingerprintWrappedWork(twinWrapped, port), M2a).ownership, '{"sessionId":"s-evo-twin","workId":"W2"}')

  // 冲突 1：同一 work id 指向别的会话 → 拒绝（不静默覆盖）
  assert.equal(
    refusalReason(() => wrap(twinSnapshot, { workId: 'W', existing: [first.work] })),
    'work-id-conflict'
  )
  // 冲突 2：同一会话被挂到第二个作品下 → 拒绝（防串号）
  assert.equal(
    refusalReason(() => wrap(sessionSnapshot, { workId: 'W2', existing: [first.work] })),
    'session-already-in-another-work'
  )
  // 冲突 3：同一 work id 但基点不一致 → 拒绝
  assert.equal(
    refusalReason(() =>
      wrap(sessionSnapshot, {
        existing: [first.work],
        branchPoints: [{ kind: 'message', baseMessageId: M1, headMessageId: M2b, branchId: 'b-m2b' }],
      })
    ),
    'work-id-conflict'
  )
})

// ── E03 ────────────────────────────────────────────────────────────────────────────────
test('E03 双分支基点可定位：切换分支只改 selectedChildId，另一条分支一条消息都不删', async () => {
  await env.resetStores()
  const session = sessionS()
  const sessionSnapshot = await snapshotOf(session)
  const wrapped = wrap(sessionSnapshot)
  assert.deepEqual(
    wrapped.work.branchPoints.map((point) => `${point.branchId}@${point.kind}:${point.baseMessageId}->${point.headMessageId}`),
    ['b-m2a@message:1->2', 'b-m2b@message:1->3']
  )
  assert.deepEqual(wrapped.work.branchPoints.map((point) => point.memberMessageIds), [[M2a], [M2b]])

  const before = proof.fingerprintWrappedWork(wrapped, port)
  const switched = proof.selectBranch(wrapped.session, M1, M2b)
  assert.equal(switched.messages.length, 3, '切换分支不许删消息')
  assert.equal(switched.messages.find((item) => item.id === M1).selectedChildId, M2b)
  assert.deepEqual(switched.messages.find((item) => item.id === M2a).blocks, [{ type: 'text', text: TEXT_M2a }])

  const afterSwitch = proof.fingerprintWrappedWork({ ...wrapped, session: switched }, port)
  // 只有 M1 的选中项变了，两条分支本身的正文/关系/归属/哈希都没变
  assert.equal(fingerprintById(afterSwitch, M2a).sha256, fingerprintById(before, M2a).sha256)
  assert.equal(fingerprintById(afterSwitch, M2b).sha256, fingerprintById(before, M2b).sha256)
  assert.match(fingerprintById(afterSwitch, M1).relation, /"selectedChildId":"3"/)

  // 再切回来，恢复原状
  const restored = proof.selectBranch(switched, M1, M2a)
  assert.deepEqual(restored, session)

  // 不是子消息就不能当分支头
  assert.equal(refusalReason(() => proof.selectBranch(session, M1, 'nope')), 'branch-head-not-descendant-of-base')
  // 基点必须在会话里；分叉头必须是它的后代
  assert.equal(
    refusalReason(() => wrap(sessionSnapshot, { branchPoints: [{ kind: 'message', baseMessageId: 'ghost', headMessageId: M2a }] })),
    'branch-base-not-in-session'
  )
  assert.equal(
    refusalReason(() => wrap(sessionSnapshot, { branchPoints: [{ kind: 'message', baseMessageId: M2b, headMessageId: M2a }] })),
    'branch-head-not-descendant-of-base'
  )
})

// ── E04 ────────────────────────────────────────────────────────────────────────────────
test('E04 版本基点可定位：新 revision 不覆盖旧版、parentRevision 指向上一版、原文仍可读', async () => {
  await env.resetStores()
  const v1 = versionedBlock()
  const v2 = versionedBlock({ revision: 2, content: 'A 版第二段（改稿）', parentRevision: proof.revisionPointer('B1', 1) })
  const blocks = proof.addRevision([v1], v2)

  assert.equal(proof.revisionPointer('B1', 1), 'B1@1')
  assert.equal(proof.locateRevision(blocks, 'B1', 1).content, v1.content)
  assert.equal(proof.locateRevision(blocks, 'B1', 2).content, v2.content)
  assert.equal(proof.locateRevision(blocks, 'B1', 2).parentRevision, 'B1@1')
  assert.equal(blocks.length, 2, '旧版本不许被覆盖')

  // 链断了 / 版本号跳号 → 拒绝
  assert.equal(
    refusalReason(() => proof.addRevision(blocks, versionedBlock({ revision: 4, parentRevision: 'B1@2' }))),
    'revision-chain-broken'
  )
  assert.equal(
    refusalReason(() => proof.addRevision(blocks, versionedBlock({ revision: 3, parentRevision: 'B1@1' }))),
    'revision-chain-broken'
  )
  assert.equal(refusalReason(() => proof.addRevision([], v1)), 'revision-chain-broken')

  // 版本块挂到消息上之后：原文（既有 text 块）仍读得出来，新版本块单独可定位
  const session = proof.applyFutureContent(sessionS(), [{ messageId: M2a, blocks: blocks }])
  const wrapped = wrap(await snapshotOf(session))
  const fingerprints = proof.fingerprintWrappedWork(wrapped, port)
  assert.equal(fingerprintById(fingerprints, M2a).text, TEXT_M2a)
  assert.deepEqual(
    proof.readVersionedBlocks(session).map((item) => `${item.block.blockId}@${item.block.revision}`),
    ['B1@1', 'B1@2']
  )
})

// ── E05 ────────────────────────────────────────────────────────────────────────────────
test('E05 两个冲突分支的上下文不互相污染；共享设定按范围给，不复制', async () => {
  await env.resetStores()
  const wrapped = wrap(await snapshotOf(sessionS()), { branchPoints: branchPoints('story') })

  const contextA = proof.branchContext(wrapped, 'b-m2a')
  const contextB = proof.branchContext(wrapped, 'b-m2b')
  assert.equal(contextA.kind, 'story')
  assert.deepEqual(contextA.messages.map((item) => item.id), [M1, M2a])
  assert.deepEqual(contextB.messages.map((item) => item.id), [M1, M2b])
  assert.ok(contextA.messages.some((item) => item.text === TEXT_M2a))
  assert.ok(!contextA.messages.some((item) => item.text === TEXT_M2b), '另一条分支的正文不许混进来')
  assert.ok(!contextB.messages.some((item) => item.text === TEXT_M2a))
  // 共享设定只有明确共享的那一份（会话级用户指令 P1），且是按 id 共享不是复制
  assert.deepEqual(contextA.sharedInstructionIds, [P1])
  assert.deepEqual(contextB.sharedInstructionIds, [P1])
  assert.equal(proof.branchContext(wrapped, 'b-m2a').messages.length, wrapped.session.messages.length - 1)

  // 三条分支不许混同：同一棵树用 message / story 两种语义各自成立，字段不打架
  const asMessage = wrap(await snapshotOf(sessionS()), { branchPoints: branchPoints('message') })
  assert.notEqual(asMessage.work.branchPoints[0].kind, contextA.kind)
  assert.equal(asMessage.work.branchPoints[0].branchId, contextA.branchId)
  assert.equal(refusalReason(() => proof.branchContext(wrapped, 'b-nope')), 'branch-base-not-in-session')
})

// ── E06 ────────────────────────────────────────────────────────────────────────────────
test('E06 三种授权 fixture：私有默认、导出不等于发布、来源不等于许可', async () => {
  await env.resetStores()
  const snapshot = await snapshotOf(sessionS())
  const privateWork = wrap(snapshot)
  const privateProjection = proof.projectForPublication(privateWork)
  assert.equal(privateProjection.license, 'private')
  assert.equal(privateProjection.publishable, false, '默认私有，不能发布')
  assert.equal(privateProjection.derivativeAllowed, false)
  assert.ok(privateProjection.reasons.includes('private-is-default'))
  assert.equal(privateProjection.serverVerification, 'pending', '客户端只能给预览，不能自报授权')

  const publicNoDerivative = proof.projectForPublication(wrap(snapshot, { lineage: lineage({ license: 'public-no-derivative' }) }))
  assert.equal(publicNoDerivative.publishable, true)
  assert.equal(publicNoDerivative.derivativeAllowed, false, '公开但禁止改编')

  const forkAllowed = proof.projectForPublication(wrap(snapshot, { lineage: lineage({ license: 'fork-allowed' }) }))
  assert.equal(forkAllowed.publishable, true)
  assert.equal(forkAllowed.derivativeAllowed, true, 'Only fork-allowed 才允许衍生')

  // 来源 ≠ 许可：有来源但许可仍是私有 → 仍然不能发布
  const derived = proof.projectForPublication(
    wrap(snapshot, { lineage: lineage({ sourceWorkId: 'W-origin', parentRevision: 'W-origin@3' }) })
  )
  assert.equal(derived.publishable, false)
  assert.ok(derived.reasons.includes('source-does-not-grant-license'))

  // 凭证/诊断字段一律不能进发布投影
  const dirty = proof.projectForPublication(
    wrap(snapshot, {
      lineage: lineage({ license: 'fork-allowed' }),
      archiveExtras: { apiKey: 'sk-should-never-ship', diagnostics: { log: 'x' } },
    })
  )
  assert.equal(dirty.publishable, false)
  assert.deepEqual(dirty.sensitiveKeys, ['archiveExtras.apiKey', 'archiveExtras.diagnostics'])
  assert.ok(dirty.reasons.includes('contains-credentials-or-diagnostics'))
  assert.deepEqual(proof.findSensitiveKeys(wrap(snapshot).work), [], '干净的作品包装没有敏感键')
})

// ── E07 ────────────────────────────────────────────────────────────────────────────────
test('E07 选择性导出只带选中会话；作品信封里没有凭证/诊断字段，也没有新增自动上传路径', async () => {
  await env.resetStores()
  const session = sessionS()
  const wrapped = wrap(await snapshotOf(session))
  const envelope = proof.createWorkEnvelope(wrapped, port)
  const carried = proof.attachWorkEnvelope(withFuture(wrapped.session), envelope)
  const notSelected = {
    id: 's-not-selected',
    title: '没勾选的会话',
    createdAt: T,
    updatedAt: T,
    rootMessageId: '1',
    messages: [{ id: '1', role: 'user', content: '未经授权不得导出的正文', createdAt: T, parentId: null, files: [] }],
  }
  await env.db.saveSession(carried, [{ id: A1, blob: new File([png()], 'A1.png', { type: 'image/png' }) }])
  await env.db.saveSession(notSelected)

  const zip = await env.exportArchive([carried, notSelected], { sessionIds: [S] })
  const entries = await unpack(env, zip)
  assert.deepEqual(
    Object.keys(entries).filter((name) => /^chat_sessions\/[^/]+\.json$/.test(name)),
    [`chat_sessions/${S}.json`],
    '勾选范围外的会话不许进包'
  )
  assert.deepEqual(
    Object.keys(entries).filter((name) => name.includes('_files/')),
    [`chat_sessions/${S}_files/A1_A1.png`],
    '附件原件只属于选中会话'
  )
  const dump = JSON.stringify(entries)
  assert.ok(!dump.includes('s-not-selected'), '未勾选的会话 id 也不许出现')
  assert.ok(!dump.includes('未经授权不得导出的正文'))
  for (const marker of ['sk-', 'apiKey', 'diagnostics', 'logcat', 'user.json']) {
    assert.ok(!dump.includes(marker), `导出里不许出现 ${marker}`)
  }

  // 信封本身也过一遍敏感键扫描（它是唯一新增的承载物）
  assert.deepEqual(proof.findSensitiveKeys(envelope), [])
  const envelopeJson = JSON.stringify(envelope)
  assert.ok(!envelopeJson.includes(TEXT_M1), '信封里不许有正文副本')
  assert.ok(!envelopeJson.includes(TEXT_M2a), '信封里不许有正文副本')
  assert.deepEqual(
    envelope.digests.map((item) => item.subject),
    ['session', 'message', 'message', 'message', 'attachment', 'instruction', 'work']
  )
})

// ── E08 ────────────────────────────────────────────────────────────────────────────────
test('E08 派生记忆过期可拒绝、不同分支同名内容不串；原文与用户设定不受损', async () => {
  await env.resetStores()
  const session = sessionS()
  const wrapped = wrap(await snapshotOf(session))
  const memory = {
    id: 'mem-1',
    workId: 'W',
    branchId: 'b-m2a',
    sourceMessageIds: [M2a],
    sourceDigest: proof.memorySourceDigest([M2a], wrapped, port),
    text: '（派生摘要）主角决定往北',
    derivedAt: T + 9000,
  }
  assert.equal(proof.isMemoryFresh(memory, wrapped, port), true)

  // 用户改了 A 版正文（未来局部编辑 → 新 revision）：派生记忆立刻过期，不许拿来覆盖正文
  const edited = proof.applyFutureContent(session, [
    { messageId: M2a, blocks: [versionedBlock({ revision: 2, content: 'A 版第二段（改稿）', parentRevision: 'B1@1' })] },
  ])
  const afterEdit = wrap(await snapshotOf(edited))
  assert.equal(proof.isMemoryFresh(memory, afterEdit, port), false, '来源变了就必须拒绝陈旧结果')
  assert.equal(fingerprintById(proof.fingerprintWrappedWork(afterEdit, port), M2a).text, TEXT_M2a, '原文不许被派生数据覆盖')
  assert.equal(fingerprintById(proof.fingerprintWrappedWork(afterEdit, port), P1).text, '始终用第三人称叙述', '用户设定不许被覆盖')

  // 同名内容换了分支：范围不匹配，不串
  assert.equal(proof.memoryScopeMatches(memory, wrapped, 'b-m2a'), true)
  assert.equal(proof.memoryScopeMatches(memory, wrapped, 'b-m2b'), false)
  assert.equal(proof.memoryScopeMatches(memory, wrap(await snapshotOf(session), { workId: 'W-other' }), 'b-m2a'), false)

  // 来源消息不存在 → 不许伪造新鲜度
  assert.equal(proof.isMemoryFresh({ ...memory, sourceMessageIds: ['ghost'] }, wrapped, port), false)
  assert.equal(refusalReason(() => proof.memorySourceDigest(['ghost'], wrapped, port)), 'future-content-target-not-found')
})

// ── E09 ────────────────────────────────────────────────────────────────────────────────
test('E09 外部来源/版本关系：原作者与当前归属分开保存；旧归档没有来源时不伪造', async () => {
  await env.resetStores()
  const session = sessionS()
  const fork = wrap(await snapshotOf(session), {
    lineage: lineage({
      sourceWorkId: 'W-origin',
      parentRevision: 'W-origin@3',
      authorId: 'author-original',
      ownerId: 'owner-current',
      license: 'fork-allowed',
    }),
  })
  const fingerprints = proof.fingerprintWrappedWork(fork, port)
  const workPrint = fingerprintById(fingerprints, 'W')
  assert.match(workPrint.ownership, /"authorId":"author-original"/)
  assert.match(workPrint.ownership, /"ownerId":"owner-current"/)
  assert.match(workPrint.ownership, /"license":"fork-allowed"/)
  assert.match(workPrint.relation, /"sourceWorkId":"W-origin"/)
  assert.match(workPrint.relation, /"parentRevision":"W-origin@3"/)

  // 版本化块的来源关系也一起带着走
  const sourced = proof.applyFutureContent(session, [
    {
      messageId: M2a,
      blocks: [
        versionedBlock({
          source: { sourceWorkId: 'W-origin', parentRevision: 'W-origin@3', license: 'fork-allowed' },
        }),
      ],
    },
  ])
  const envelope = proof.createWorkEnvelope(wrap(await snapshotOf(sourced), { lineage: fork.work.lineage }), port)
  assert.equal(envelope.work.lineage.sourceWorkId, 'W-origin')
  assert.deepEqual(
    proof.readVersionedBlocks(sourced)[0].block.source,
    { sourceWorkId: 'W-origin', parentRevision: 'W-origin@3', license: 'fork-allowed' }
  )

  // 旧归档（会话上没有信封）→ 不伪造作品/来源
  const legacy = { ...sessionS(), archiveExtras: { future_session_field: { nested: ['k', null] } } }
  const legacyRead = proof.readWorkEnvelope(legacy)
  assert.equal(legacyRead.envelope, null)
  assert.deepEqual(legacyRead.carried, { future_session_field: { nested: ['k', null] } }, '旧未知字段原样保留')
  // 原创作品不写来源：null 就是 null，不编一个出来
  const original = wrap(await snapshotOf(session))
  assert.equal(original.work.lineage.sourceWorkId, null)
  assert.equal(original.work.lineage.parentRevision, null)

  // 信封版本不认识 → 拒绝（不猜）
  const broken = proof.attachWorkEnvelope(session, { ...envelope, formatVersion: 99 })
  assert.equal(refusalReason(() => proof.readWorkEnvelope(broken)), 'envelope-format-invalid')
})

// ── E10 ────────────────────────────────────────────────────────────────────────────────
test('E10 未知媒体类型/未知字段：非关键原样保住，关键字段拒绝不安全写入（两种行为都断言）', async () => {
  await env.resetStores()

  // 1) 读路径：不认识的版本化块整份留在 opaque.payload，一个键都不丢
  const payload = { type: 'versioned', blockId: 'B9', revision: 1, contentType: 'image/avif', content: 'data:avif', parentRevision: null, futureMediaField: { codec: 'av1' } }
  const read = proof.legacyReadBlock(payload)
  assert.equal(read.status, 'opaque')
  assert.deepEqual(read.block, { type: 'opaque', payload })
  assert.deepEqual(read.carried, {})

  // 2) 读路径：认识的块 + 不认识的**非关键**字段 → 收进 archiveExtras，原样写回
  const textRaw = { type: 'text', text: '答案', futureAnnotation: { score: 0.5 } }
  const known = proof.legacyReadBlock(textRaw)
  assert.equal(known.status, 'known')
  assert.deepEqual(known.block, { type: 'text', text: '答案', archiveExtras: { futureAnnotation: { score: 0.5 } } })
  assert.deepEqual(known.carried, { futureAnnotation: { score: 0.5 } })

  // 3) 写路径：不认识的关键字段 → 拒绝（返回 ok:false，什么都没写）
  const snapshotBefore = JSON.stringify(payload)
  const refused = proof.legacyEditBlock(payload, { text: '改一改' })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'unknown-critical-field')
  assert.equal(refused.field, 'revision')
  assert.equal(JSON.stringify(payload), snapshotBefore, '被拒绝的写入不许改动原对象')

  const refusedText = proof.legacyEditBlock({ type: 'text', text: '答案', revision: 2 }, { text: '改' })
  assert.equal(refusedText.ok, false)
  assert.equal(refusedText.reason, 'unknown-critical-field')
  assert.equal(refusedText.field, 'revision')
  assert.equal(proof.legacyEditBlock({ type: 'bogus', text: 'x' }, { text: 'y' }).reason, 'unknown-block-type')

  // 4) 写路径：只有非关键扩展 → 允许编辑，扩展键原样带着走
  const edited = proof.legacyEditBlock(textRaw, { text: '改后的答案' })
  assert.equal(edited.ok, true)
  assert.deepEqual(edited.value, { type: 'text', text: '改后的答案', archiveExtras: { futureAnnotation: { score: 0.5 } } })

  // 5) 真端口：未知媒体块 + 未知附件字段导出后导入，内容还在、现有文本仍可读
  const session = proof.applyFutureContent(sessionS(), [
    { messageId: M2a, blocks: [versionedBlock({ contentType: 'image/avif', content: '', assetId: 'asset-9', archiveExtras: { futureMediaField: { codec: 'av1' } } })] },
  ])
  const wrapped = wrap(await snapshotOf(session))
  await env.db.saveSession(wrapped.session, [{ id: A1, blob: new File([png()], 'A1.png', { type: 'image/png' }) }])
  await importInto(env, await env.exportArchive([wrapped.session]))
  const restored = await env.db.loadSession(S)
  const blocks = proof.readVersionedBlocks(restored)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].block.contentType, 'image/avif')
  assert.equal(blocks[0].block.assetId, 'asset-9')
  assert.deepEqual(blocks[0].block.archiveExtras, { futureMediaField: { codec: 'av1' } })
  assert.equal(proof.fingerprintWrappedWork(wrap(await snapshotOf(restored)), port).find((item) => item.id === M2a).text, TEXT_M2a)
})

// ── E11 ────────────────────────────────────────────────────────────────────────────────
test('E11 未来社区/创作者模块只依赖公开合同：纯层不 import 内部实现，模块出错不影响已保存正文', async () => {
  const source = readFileSync(new URL('../../src/services/chat/pure/evolutionProof.ts', import.meta.url), 'utf8')
  const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line))
  assert.deepEqual(importLines, ["import type { Message, ReplyBlock, Session } from '../types.js'"], '纯层只允许一行类型导入')
  for (const forbidden of ['chat/db', 'history/', 'protection/', 'store.js', 'components/', 'app/']) {
    assert.ok(!source.includes(`from '../${forbidden}`), `不许直接依赖 ${forbidden}`)
  }
  // 公开合同：调用方只需要这几个名字
  for (const name of ['wrapSessionAsWork', 'branchContext', 'createWorkEnvelope', 'readWorkEnvelope', 'fingerprintWrappedWork', 'compareFingerprints', 'projectForPublication']) {
    assert.equal(typeof proof[name], 'function', `缺少公开合同 ${name}`)
  }
  // 没有渲染器/适配器注册表这类空生产模块（06 §4.3「不以空模块证明」）
  for (const name of ['registerRenderer', 'registerAdapter', 'startService']) {
    assert.equal(proof[name], undefined)
  }

  // 模块故障不影响已保存正文：包装被拒之后，库里的会话逐字不变
  await env.resetStores()
  const session = sessionS()
  await env.db.saveSession(session, [{ id: A1, blob: new File([png()], 'A1.png', { type: 'image/png' }) }])
  const before = await env.db.loadSession(S)
  const beforeSnapshot = await snapshotOf(before)
  assert.equal(refusalReason(() => wrap(beforeSnapshot, { workId: '' })), 'work-id-conflict')
  assert.deepEqual(await env.db.loadSession(S), before)
})

// ── E12 ────────────────────────────────────────────────────────────────────────────────
test('E12 未来新增内容类型/视角只需最小增量：旧 fixture 指纹不变，不新增生产模块或远端依赖', async () => {
  await env.resetStores()
  const session = sessionS()
  const wrapped = wrap(await snapshotOf(session))
  const baseline = proof.fingerprintWrappedWork(wrapped, port)

  // 新增一种内容类型（image/avif）：只加一条 block，内核不认识也能保住
  const withAvif = proof.applyFutureContent(session, [
    { messageId: M2b, blocks: [versionedBlock({ blockId: 'B2', contentType: 'image/avif', content: '', assetId: 'asset-avif' })] },
  ])
  const grown = wrap(await snapshotOf(withAvif))
  const afterGrow = proof.fingerprintWrappedWork(grown, port)

  // 没动过的对象指纹逐字不变
  for (const id of [M1, M2a, A1, P1, S].filter((id) => id !== S)) {
    assert.equal(fingerprintById(afterGrow, id).sha256, fingerprintById(baseline, id).sha256, `${id} 不该变`)
  }
  // 只有被加块的那条消息变了，且原正文仍在
  assert.notEqual(fingerprintById(afterGrow, M2b).sha256, fingerprintById(baseline, M2b).sha256)
  assert.equal(fingerprintById(afterGrow, M2b).text, TEXT_M2b)
  assert.deepEqual(
    proof.readVersionedBlocks(withAvif).map((item) => item.block.contentType),
    ['image/avif']
  )
  // 旧读取器不认识它 → 降级为 opaque，不崩、不丢
  assert.equal(proof.legacyReadBlock({ type: 'versioned', blockId: 'B2', revision: 1, contentType: 'image/avif', content: '' }).status, 'opaque')
  // 认识本地块类型的集合没有被「新增渲染器」污染：加新类型不需要改这个集合
  assert.deepEqual(proof.KNOWN_BLOCK_TYPES, ['text', 'thinking', 'opaque'])
  // 没有新增远端存储/网络调用（纯层连 fetch/XMLHttpRequest 都不该出现）
  const source = readFileSync(new URL('../../src/services/chat/pure/evolutionProof.ts', import.meta.url), 'utf8')
  for (const token of ['XMLHttpRequest', 'WebSocket', 'indexedDB', 'fetch(']) {
    assert.ok(!source.includes(token), `纯层不该出现 ${token}`)
  }
})
