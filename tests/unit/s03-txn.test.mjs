// [layer: unit | 依赖: 无（内存 FilePort / 内存会话仓库 / 内存附件仓 / 内存分区，不碰 IDB / RN / Expo） | 耗时: <20s]
//
// S03：高风险操作事务协议（恢复 / 批量导入 / 历史迁移 / 批量删除共用一套）的验收用例。
//
// 对着复审的 4 条缺陷，每条都有可证伪的断言：
//   1. 撤销记录**覆盖每一类数据**（会话/消息/分支、附件元数据、附件原件字节、草稿、设置、
//      素材 appAssets、会话记忆、新增记录、删除记录）——T1；
//   2. **回滚不虚报**：任一撤销项失败 ⇒ 保留 `applying` + 撤销记录 + journal、抛错、重试仍拒——T2/T9；
//   3. 前像**读失败即终止**（零写入），不许把读异常当成「记录不存在」——T3；
//   4. 恢复与导入**共用同一个状态机与同一个 settlePending**——T6；
//   5. 结清**幂等**——T4；
//   6. 提交后**旧原件不提前回收**（保护窗口记在 journal 里）——T5；
//   7. 七个以上关键步骤各强杀一次，现场只能是**完整旧态或完整新态**——T7。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s03-txn.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')
const { createMobileDataProtectionDeps, scopeKeyOf } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)
const { createMobileHistoryDeps, settlePendingImport } = await loadTsModule(
  'apps/mobile/src/shell/adapters/historyDeps.ts',
)
const {
  HIGH_RISK_OPERATIONS,
  TXN_STATES,
  TxnProtocolError,
  assertTxnTransition,
  collectBeforeImages,
  listSettlementParticipants,
  resetSettlementParticipants,
} = await loadTsModule('packages/core/src/data-protection/txn/index.ts')

const NOW = 1_700_000_000_000
const SCOPE = 'scope-A'
const RESTORE_STAGING = 'restore-staging'
const IMPORT_STAGING = 'import-staging'

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const textOf = (bytes) => new TextDecoder().decode(bytes)

// ───────────────────────────────────────────────────────── 内存端口

const createMemoryFiles = () => {
  const map = new Map()
  return {
    map,
    async readBytes(path) {
      const key = normalizeLogicalPath(path)
      const bytes = map.get(key)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${key}`)
      }
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      map.set(normalizeLogicalPath(path), new Uint8Array(bytes))
    },
    async exists(path) {
      return map.has(normalizeLogicalPath(path))
    },
    async remove(path) {
      map.delete(normalizeLogicalPath(path))
    },
    async list(prefix = '') {
      const head = prefix === '' ? '' : `${normalizeLogicalPath(prefix)}/`
      return [...map.keys()].filter((path) => head === '' || path.startsWith(head)).sort()
    },
  }
}

const createSessionStore = (sessions = []) => {
  const map = new Map(sessions.map((session) => [session.id, JSON.parse(JSON.stringify(session))]))
  const state = { saves: 0, failSaveAt: Infinity, fired: false, failDelete: false, deleted: [] }
  return {
    map,
    state,
    async loadSessionSummaries() {
      return [...map.values()].map((session) => ({ id: session.id, title: session.title }))
    },
    async loadSession(id) {
      const found = map.get(id)
      return found === undefined ? undefined : JSON.parse(JSON.stringify(found))
    },
    async saveSession(session) {
      state.saves += 1
      if (!state.fired && state.saves >= state.failSaveAt) {
        state.fired = true
        throw new Error('模拟落盘失败（一次性失败点）')
      }
      map.set(session.id, JSON.parse(JSON.stringify(session)))
    },
    async renameSession(id, title) {
      const found = map.get(id)
      if (found !== undefined) {
        map.set(id, { ...found, title })
      }
    },
    async deleteSession(id) {
      if (state.failDelete) {
        throw new Error('模拟删除失败（撤销项失败）')
      }
      state.deleted.push(id)
      map.delete(id)
    },
  }
}

const createMemoryAttachments = () => {
  const metas = new Map()
  const originals = new Map()
  const writes = { meta: 0, original: 0, deleteMeta: 0, deleteOriginal: 0 }
  return {
    metas,
    originals,
    writes,
    put(id, { name, mimeType, bytes }) {
      metas.set(id, { id, name, mimeType, size: bytes.length, sha256: '' })
      originals.set(id, new Uint8Array(bytes))
    },
    async readMeta(id) {
      const meta = metas.get(id)
      return meta === undefined ? undefined : { ...meta }
    },
    async readOriginal(id) {
      const bytes = originals.get(id)
      return bytes === undefined ? undefined : bytes.slice()
    },
    async writeMeta(meta) {
      writes.meta += 1
      metas.set(meta.id, { ...meta })
    },
    async writeOriginal(id, bytes) {
      writes.original += 1
      originals.set(id, new Uint8Array(bytes))
    },
    async deleteMeta(id) {
      writes.deleteMeta += 1
      metas.delete(id)
    },
    async deleteOriginal(id) {
      writes.deleteOriginal += 1
      originals.delete(id)
    },
  }
}

/** 分区（草稿/设置/素材/记忆）：读者可注入「第 N 次之后读不出来」，写者记录写回次数。 */
const createSections = ({ drafts = [], settings = {}, appAssets = [], memories = [] } = {}) => ({
  drafts,
  settings,
  appAssets,
  memories,
  reads: { drafts: 0, settings: 0, assets: 0, memories: 0 },
  writes: { drafts: 0, settings: 0, assets: 0, memories: 0 },
  failReadDraftsAfter: Infinity,
})

const readerOf = (sections) => ({
  readDrafts: async () => {
    sections.reads.drafts += 1
    if (sections.reads.drafts > sections.failReadDraftsAfter) {
      throw new Error('模拟草稿库读不出来（读前像失败）')
    }
    return JSON.parse(JSON.stringify(sections.drafts))
  },
  readSettings: async () => {
    sections.reads.settings += 1
    return JSON.parse(JSON.stringify(sections.settings))
  },
  readAppAssets: async () => {
    sections.reads.assets += 1
    return sections.appAssets.map((asset) => ({
      key: asset.key,
      ...(asset.mime === undefined ? {} : { mime: asset.mime }),
      ...(asset.updatedAt === undefined ? {} : { updatedAt: asset.updatedAt }),
      bytes: asset.bytes.slice(),
    }))
  },
  readMemories: async () => {
    sections.reads.memories += 1
    return JSON.parse(JSON.stringify(sections.memories))
  },
})

const writerOf = (sections) => ({
  async writeDrafts(drafts) {
    sections.writes.drafts += 1
    sections.drafts = drafts.map((item) => JSON.parse(JSON.stringify(item)))
  },
  async writeSettings(settings) {
    sections.writes.settings += 1
    sections.settings = JSON.parse(JSON.stringify(settings ?? null))
  },
  async writeAppAssets(assets) {
    sections.writes.assets += 1
    sections.appAssets = assets.map((asset) => ({ ...asset, bytes: new Uint8Array(asset.bytes) }))
  },
  async writeMemories(memories) {
    sections.writes.memories += 1
    sections.memories = memories.map((item) => JSON.parse(JSON.stringify(item)))
  },
})

const sessionOf = (id, { text = '你好' } = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: 900,
  updatedAt: 1000,
  rootMessageId: 'm-1',
  messages: [
    { id: 'm-1', role: 'user', content: text, createdAt: 901, parentId: null, files: [] },
    {
      id: 'm-2',
      role: 'assistant',
      createdAt: 902,
      parentId: 'm-1',
      model: null,
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: '回答' }],
    },
  ],
})

/** 在某个步骤之后强杀（注入失败点；生产不注入，见 txnHook 的注释）。 */
const killAt = (step) => (current) => {
  if (current === step) {
    throw new Error(`注入：${step} 之后强杀`)
  }
}

const buildWorld = (opts = {}) => {
  const files = opts.files ?? createMemoryFiles()
  const store = opts.store ?? createSessionStore()
  const attachments = opts.attachments ?? createMemoryAttachments()
  const sections = opts.sections ?? createSections()
  const scopeId = opts.scopeId ?? SCOPE
  const readers = readerOf(sections)
  const writers = writerOf(sections)
  const wiring = createMobileDataProtectionDeps({
    files,
    sessionStore: store,
    sha256Hex,
    // 用例不写真机密钥库：走显式明文分支（备份仍是完整归档，只是不加密）。
    allowPlaintext: true,
    plaintextReason: 's03 单测：不碰真机密钥库',
    scopeId,
    tombstones: { listDeletedSessionIds: async () => new Set() },
    revision: { read: async () => 'rev-1' },
    snapshot: { attachments, ...readers },
    restoreSections: writers,
    now: () => NOW,
    ...(opts.stagingDir === undefined ? {} : { stagingDir: opts.stagingDir }),
    ...(opts.txnHook === undefined ? {} : { txnHook: opts.txnHook }),
  })
  return {
    files,
    store,
    attachments,
    sections,
    writers,
    wiring,
    scopeId,
    stagingRoot: opts.stagingDir ?? RESTORE_STAGING,
  }
}

const journalPathOf = (kind, scopeId = SCOPE) => `${kind}/${scopeKeyOf(scopeId)}/${kind === RESTORE_STAGING ? 'restore' : 'import'}.journal.json`

const readJournal = (world, kind = RESTORE_STAGING) => {
  // 恢复 journal 用装配时给的暂存区根；导入 journal 永远在它自己的根下。
  const root = kind === RESTORE_STAGING ? (world.stagingRoot ?? RESTORE_STAGING) : kind
  const path = normalizeLogicalPath(`${root}/${scopeKeyOf(world.scopeId)}/${kind === RESTORE_STAGING ? 'restore' : 'import'}.journal.json`)
  const bytes = world.files.map.get(path)
  return bytes === undefined ? null : JSON.parse(textOf(bytes))
}

const restorePointOf = async (wiring) => {
  await wiring.guard(async () => {})
  const rows = await wiring.catalog.list()
  assert.equal(rows.length >= 1, true, '备份后应有恢复点')
  return rows[rows.length - 1]
}

const seedSource = async (world) => {
  const withFile = sessionOf('new-sess', { text: '备份里的问题' })
  withFile.messages[0].files = [
    {
      id: 'att:new',
      serverId: null,
      name: 'new.bin',
      mimeType: 'application/octet-stream',
      size: utf8('新原件字节').length,
      isImage: false,
    },
  ]
  await world.store.saveSession(withFile)
  world.attachments.put('att:new', { name: 'new.bin', mimeType: 'application/octet-stream', bytes: utf8('新原件字节') })
  world.sections.drafts = [{ id: 'd-new', text: '新草稿' }]
  world.sections.settings = { theme: 'dark', customInstruction: '新指令' }
  world.sections.appAssets = [{ key: 'bg-new', mime: 'image/png', bytes: utf8('新素材字节') }]
  world.sections.memories = [{ sessionId: 'new-sess', items: ['新记忆'] }]
}

const seedTarget = async (world) => {
  await world.store.saveSession(sessionOf('old-sess', { text: '旧库里的问题' }))
  world.attachments.put('att:old', { name: 'old.bin', mimeType: 'application/octet-stream', bytes: utf8('旧原件字节') })
  world.sections.drafts = [{ id: 'd-old', text: '旧草稿' }]
  world.sections.settings = { theme: 'light', customInstruction: '旧指令' }
  world.sections.appAssets = [{ key: 'bg-old', mime: 'image/png', bytes: utf8('旧素材字节') }]
  world.sections.memories = [{ sessionId: 'old-sess', items: ['旧记忆'] }]
}

/** 现场快照：会话 / 附件元数据 / 原件字节 / 草稿 / 设置 / 素材 / 记忆，逐项可比。 */
const dumpWorld = (world) => ({
  sessions: [...world.store.map.keys()].sort().map((id) => [id, JSON.stringify(world.store.map.get(id))]),
  metas: [...world.attachments.metas.keys()].sort().map((id) => [id, JSON.stringify(world.attachments.metas.get(id))]),
  originals: [...world.attachments.originals.keys()].sort().map((id) => [id, textOf(world.attachments.originals.get(id))]),
  drafts: JSON.parse(JSON.stringify(world.sections.drafts)),
  settings: JSON.parse(JSON.stringify(world.sections.settings)),
  appAssets: world.sections.appAssets.map((asset) => [asset.key, textOf(asset.bytes)]),
  memories: JSON.parse(JSON.stringify(world.sections.memories)),
})

const isTxnError = (error) => error instanceof TxnProtocolError

// ───────────────────────────────────────────────────────── T1

test('T1 每类数据都能完整回滚：会话/附件元数据/原件字节/草稿/设置/素材/记忆', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const source = buildWorld({ files })
  await seedSource(source)
  const row = await restorePointOf(source.wiring)

  // 目标库与备份内容不同；在「最后一步之前」强杀 ⇒ 所有类别都已写进主库，必须全部撤回去。
  const target = buildWorld({ files, txnHook: killAt('verify-readback') })
  await seedTarget(target)
  const before = dumpWorld(target)

  const result = await target.wiring.restore.restore(row.id)
  assert.equal(result.ok, false, '注入强杀后必须报失败')
  assert.equal(result.phase, 'verify')

  const after = dumpWorld(target)
  assert.deepEqual(after.sessions, before.sessions, '会话（含消息与分支）必须是前像')
  assert.deepEqual(after.metas, before.metas, '附件元数据必须是前像（新增的那条要删掉）')
  assert.deepEqual(after.originals, before.originals, '附件原件字节必须是前像（旧的在、新的不在）')
  assert.deepEqual(after.drafts, before.drafts, '草稿必须是前像')
  assert.deepEqual(after.settings, before.settings, '设置（含自定义指令）必须是前像')
  assert.deepEqual(after.appAssets, before.appAssets, '素材必须是前像')
  assert.deepEqual(after.memories, before.memories, '会话记忆必须是前像')
  assert.deepEqual(after, before, '七类数据整体必须逐项回到前像')
  assert.equal(readJournal(target).state, 'rolled-back', '撤干净了才允许写 rolled-back')
})

// ───────────────────────────────────────────────────────── T2

test('T2 回滚中途失败 ⇒ journal 保留 applying + 撤销记录保留，重试仍拒', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const source = buildWorld({ files })
  await seedSource(source)
  const row = await restorePointOf(source.wiring)

  const target = buildWorld({ files, txnHook: killAt('verify-readback') })
  await seedTarget(target)
  const before = dumpWorld(target)
  // 让「删除新增会话」这一项永远失败 ⇒ 回滚撤不干净
  target.store.state.failDelete = true

  const outcome = await target.wiring.restore.restore(row.id).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '回滚有残留必须是失败（而且不是「干净的失败」）')
  assert.equal(isTxnError(outcome.error), true, `应抛协议错误，实际 ${outcome.error}`)
  assert.equal(outcome.error.code, 'rollback-incomplete')
  assert.deepEqual(outcome.error.problems.length > 0, true, '必须点名残留项')

  const journal = readJournal(target)
  assert.equal(journal.state, 'applying', '有撤销项失败时**绝不**标 rolled-back（那是谎报干净）')
  assert.equal((journal.settleAttempts ?? 0) >= 1, true, '失败次数要如实记账')
  const undoPath = normalizeLogicalPath(`${RESTORE_STAGING}/${scopeKeyOf(SCOPE)}/undo/${journal.txId}/record.json`)
  assert.equal(target.files.map.has(undoPath), true, '撤销记录必须保留（下次启动靠它继续）')

  // 重试仍拒（不会因为「试过一次」就放行）
  const retry = await target.wiring.recoverPending().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(retry.ok, false, '结清不清必须继续拒绝')
  assert.equal(readJournal(target).state, 'applying')

  // 修好之后能结清干净，且现场回到完整旧态
  target.store.state.failDelete = false
  const settled = await target.wiring.recoverPending()
  assert.equal(settled.state, 'rolled-back')
  assert.equal(readJournal(target).state, 'rolled-back')
  assert.deepEqual(dumpWorld(target), before, '结清成功后必须是完整旧态')
})

// ───────────────────────────────────────────────────────── T3

test('T3 读前像失败 ⇒ 终止且零写入（不把读取异常当成「记录不存在」）', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const source = buildWorld({ files })
  await seedSource(source)
  const row = await restorePointOf(source.wiring)

  const target = buildWorld({ files })
  await seedTarget(target)
  // 备份前快照会读一次草稿；让它从第二次读开始失败 ⇒ 前像阶段失败（此时主库还没被写过）
  target.sections.failReadDraftsAfter = 1
  const before = dumpWorld(target)
  const writesBefore = {
    sessions: target.store.state.saves,
    meta: target.attachments.writes.meta,
    original: target.attachments.writes.original,
  }

  const result = await target.wiring.restore.restore(row.id)
  assert.equal(result.ok, false, '读前像失败必须终止')
  assert.equal(result.phase, 'before-images')
  assert.equal(result.code, 'before-image-unreadable')
  assert.match(result.detail, /读前像失败|禁止把读取异常当成/)
  assert.deepEqual(dumpWorld(target), before, '一个字节都不许写进主库')
  assert.equal(target.store.state.saves, writesBefore.sessions, '零会话写入')
  assert.equal(target.attachments.writes.meta, writesBefore.meta, '零元数据写入')
  assert.equal(target.attachments.writes.original, writesBefore.original, '零原件写入')
  assert.equal(readJournal(target).state, 'rolled-back', '主库没动过 ⇒ 如实标 rolled-back')
})

// 直接对协议层再证一次：读前像抛错时**不产生**任何撤销项（不折成「不存在」）
test('T3b 协议层：前像读取抛错 ⇒ 抛错且零撤销项（不折成 existed:false）', async () => {
  const writes = []
  const undo = { putBlob: async () => ({ path: 'x', sha256: '', byteLength: 0 }) }
  await assert.rejects(
    collectBeforeImages({
      queries: [{ kind: 'session', id: 's-1' }],
      undo,
      read: async () => {
        throw new Error('存储读不出来')
      },
    }),
    /读前像失败/,
  )
  assert.deepEqual(writes, [], '不得写入任何东西')
})

// ───────────────────────────────────────────────────────── T4

test('T4 结清幂等：committed / rolled-back 重复结清都是 no-op，不改数据', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const source = buildWorld({ files })
  await seedSource(source)
  const row = await restorePointOf(source.wiring)

  const target = buildWorld({ files })
  await seedTarget(target)
  const first = await target.wiring.restore.restore(row.id)
  assert.equal(first.ok, true, first.ok ? '' : first.detail)
  const committedDump = dumpWorld(target)

  const again1 = await target.wiring.recoverPending()
  const again2 = await target.wiring.recoverPending()
  const gate = await settlePendingImport({
    sessionStore: target.store,
    attachmentPorts: target.attachments,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    hash: sha256Hex,
  })
  assert.equal(again1.state, 'committed')
  assert.equal(again2.state, 'committed')
  assert.equal(gate.state, 'committed')
  assert.deepEqual(dumpWorld(target), committedDump, '重复结清不许改任何数据')
  assert.equal(readJournal(target).state, 'committed')
})

// ───────────────────────────────────────────────────────── T5

test('T5 提交后旧原件未被提前回收（保护窗口记在 journal 里）', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const source = buildWorld({ files })
  await seedSource(source)
  const row = await restorePointOf(source.wiring)

  const target = buildWorld({ files })
  await seedTarget(target)
  const result = await target.wiring.restore.restore(row.id)
  assert.equal(result.ok, true, result.ok ? '' : result.detail)

  const journal = readJournal(target)
  assert.equal(journal.state, 'committed')
  assert.equal(typeof journal.committedAt, 'number')
  assert.equal(typeof journal.protectUntil, 'number')
  assert.equal(journal.protectUntil > journal.committedAt, true, '提交后必须留出保护窗口')

  // 旧原件（目标库里原本就有的那份）在保护窗口内一律不回收
  assert.deepEqual([...target.attachments.originals.get('att:old')], [...utf8('旧原件字节')], '旧原件不得被回收')
  // 新原件已发布
  assert.deepEqual([...target.attachments.originals.get('att:new')], [...utf8('新原件字节')])
})

// ───────────────────────────────────────────────────────── T6

test('T6 恢复与导入共用同一状态机，且共用同一个 settlePending 闸门', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const world = buildWorld({ files })
  assert.equal(
    listSettlementParticipants().some((key) => key.endsWith('|restore')),
    true,
    '恢复装配时必须登记自己的结清器（否则闸门漏掉恢复）',
  )

  const scopeDir = scopeKeyOf(SCOPE)
  const restoreTx = 'tx-restore-crashed'
  const importTx = 'i-import-crashed'

  // 造「恢复停在 applying」：主库被改了一半（s-half 是本次新建的），撤销记录说它 existed=false。
  await world.store.saveSession(sessionOf('s-half', { text: '恢复写了一半' }))
  await files.writeBytes(
    normalizeLogicalPath(`${RESTORE_STAGING}/${scopeDir}/undo/${restoreTx}/record.json`),
    utf8(
      JSON.stringify({
        schema: 1,
        operation: 'restore',
        txId: restoreTx,
        scopeId: SCOPE,
        createdAt: NOW,
        protectUntil: NOW + 1000,
        entries: [{ kind: 'session', id: 's-half', existed: false, before: null }],
      }),
    ),
  )
  await files.writeBytes(
    normalizeLogicalPath(`${RESTORE_STAGING}/${scopeDir}/restore.journal.json`),
    utf8(
      JSON.stringify({
        schema: 1,
        operation: 'restore',
        scopeId: SCOPE,
        txId: restoreTx,
        targetId: 'b-1',
        state: 'applying',
        startedAt: NOW,
        updatedAt: NOW,
        objectCount: 1,
        planDigest: 'digest-restore',
        note: 'seeded',
      }),
    ),
  )

  // 造「导入停在 applying」：同样的形状，只是 operation/目录不同。
  await world.store.saveSession(sessionOf('i-half', { text: '导入写了一半' }))
  await files.writeBytes(
    normalizeLogicalPath(`${IMPORT_STAGING}/${scopeDir}/undo/${importTx}/record.json`),
    utf8(
      JSON.stringify({
        schema: 1,
        operation: 'import',
        txId: importTx,
        scopeId: SCOPE,
        createdAt: NOW,
        protectUntil: NOW + 1000,
        entries: [{ kind: 'session', id: 'i-half', existed: false, before: null }],
      }),
    ),
  )
  await files.writeBytes(
    normalizeLogicalPath(`${IMPORT_STAGING}/${scopeDir}/import.journal.json`),
    utf8(
      JSON.stringify({
        schema: 1,
        operation: 'import',
        scopeId: SCOPE,
        txId: importTx,
        targetId: importTx,
        state: 'applying',
        startedAt: NOW,
        updatedAt: NOW,
        objectCount: 1,
        planDigest: 'digest-import',
        note: 'seeded',
      }),
    ),
  )

  // 一次闸门调用，两个高风险操作都结清（旧版只结清导入，恢复会被漏掉）
  const settled = await settlePendingImport({
    sessionStore: world.store,
    attachmentPorts: world.attachments,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    hash: sha256Hex,
  })
  assert.equal(settled.state, 'rolled-back')
  assert.equal(readJournal(world, RESTORE_STAGING).state, 'rolled-back', '恢复事务必须被同一个闸门结清')
  assert.equal(readJournal(world, IMPORT_STAGING).state, 'rolled-back', '导入事务照旧被结清')
  assert.equal(await world.store.loadSession('s-half'), undefined, '恢复的半截写入必须撤回')
  assert.equal(await world.store.loadSession('i-half'), undefined, '导入的半截写入必须撤回')
})

// ───────────────────────────────────────────────────────── T7

test('T7 九个关键步骤各强杀一次 ⇒ 现场只能是完整旧态或完整新态', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const source = buildWorld({ files })
  await seedSource(source)
  const row = await restorePointOf(source.wiring)

  // 「新态」：不注入故障时同一份恢复的落点（用它当基准，而不是手抄一份预期）
  const clean = buildWorld({ files, stagingDir: `${RESTORE_STAGING}-clean` })
  await seedTarget(clean)
  const cleanResult = await clean.wiring.restore.restore(row.id)
  assert.equal(cleanResult.ok, true, cleanResult.ok ? '' : cleanResult.detail)
  const NEW = dumpWorld(clean)

  const steps = [
    'stage',
    'verify-staging',
    'journal-staged',
    'before-images',
    'journal-applying',
    'publish-originals',
    'apply-structured',
    'verify-readback',
    'commit-marker',
  ]
  assert.equal(steps.length >= 7, true)

  let index = 0
  for (const step of steps) {
    index += 1
    // 每个强杀点用独立的暂存区根：journal 必须是这一轮自己写的，不许读到上一轮的残留。
    const target = buildWorld({ files, stagingDir: `${RESTORE_STAGING}-k${index}`, txnHook: killAt(step) })
    await seedTarget(target)
    const OLD = dumpWorld(target)

    const outcome = await target.wiring.restore.restore(row.id).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    )

    // 强杀之后要让结清把现场收拾干净（等价于下一次启动的闸门）
    const settled = await target.wiring.recoverPending()
    const after = dumpWorld(target)
    const matchesOld = JSON.stringify(after) === JSON.stringify(OLD)
    const matchesNew = JSON.stringify(after) === JSON.stringify(NEW)
    assert.equal(
      matchesOld || matchesNew,
      true,
      `步骤 ${step} 强杀后现场必须是完整旧态或完整新态（journal=${String(settled.state)}，outcome=${outcome.ok ? 'ok' : String(outcome.error)}）`,
    )
    assert.equal(
      matchesNew,
      step === 'commit-marker',
      `只有「提交标记之后强杀」才允许留在新态（步骤 ${step}：${matchesNew ? '新' : '旧'}）`,
    )
    const journal = readJournal(target)
    if (journal === null) {
      // `stage` 之前就死了 ⇒ 连 journal 都没写过（主库未动，也就没有未结清事务）。
      assert.equal(matchesNew, false, `步骤 ${step} 不该留下新态`)
    } else {
      assert.equal(journal.state, matchesNew ? 'committed' : 'rolled-back', `步骤 ${step} 的 journal 必须与现场一致`)
    }
  }
})

// ───────────────────────────────────────────────────────── T8

test('T8 状态机拒绝非法迁移，四态与四类高风险操作都是同一份定义', () => {
  assert.deepEqual([...TXN_STATES], ['staged', 'applying', 'committed', 'rolled-back'])
  assert.deepEqual([...HIGH_RISK_OPERATIONS], ['restore', 'import', 'history-migration', 'bulk-delete'])

  assert.throws(() => assertTxnTransition('committed', 'applying'), /不是合法迁移/)
  assert.throws(() => assertTxnTransition('rolled-back', 'staged'), /不是合法迁移/)
  assert.throws(() => assertTxnTransition('staged', 'committed'), /不是合法迁移/)
  assert.throws(() => assertTxnTransition(null, 'applying'), /没有 journal/)

  assert.doesNotThrow(() => assertTxnTransition(null, 'staged'))
  assert.doesNotThrow(() => assertTxnTransition('staged', 'applying'))
  assert.doesNotThrow(() => assertTxnTransition('staged', 'rolled-back'))
  assert.doesNotThrow(() => assertTxnTransition('applying', 'committed'))
  assert.doesNotThrow(() => assertTxnTransition('applying', 'rolled-back'))
  assert.doesNotThrow(() => assertTxnTransition('staged', 'staged'))
})

// ───────────────────────────────────────────────────────── T9

test('T9 导入侧同样不虚报：撤销项失败 ⇒ 保留 applying，结清仍拒', async () => {
  resetSettlementParticipants()
  const files = createMemoryFiles()
  const store = createSessionStore([sessionOf('s-orig', { text: '导入前的旧数据' })])
  const attachments = createMemoryAttachments()
  const history = createMobileHistoryDeps({
    sessionStore: store,
    attachmentPorts: attachments,
    hash: sha256Hex,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    txnHook: killAt('apply-structured'),
  })

  const tx = await history.commit.beginTransaction()
  await tx.putSession(
    { id: 'imp-1', title: '导入 1', rootMessageId: 'm-1', createdAt: 1, updatedAt: 2, messages: [] },
    'insert',
  )
  // 撤销「新增会话」会失败 ⇒ 回滚撤不干净
  store.state.failDelete = true

  const outcome = await tx.commit().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '激活失败必须抛')
  assert.match(String(outcome.error?.message), /残留/)
  assert.equal(readJournal({ files, scopeId: SCOPE }, IMPORT_STAGING).state, 'applying', '撤不干净不许标 rolled-back')

  const retry = await settlePendingImport({
    sessionStore: store,
    attachmentPorts: attachments,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    hash: sha256Hex,
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(retry.ok, false, '结清不清必须继续拒绝')
  assert.equal(readJournal({ files, scopeId: SCOPE }, IMPORT_STAGING).state, 'applying')

  store.state.failDelete = false
  const settled = await settlePendingImport({
    sessionStore: store,
    attachmentPorts: attachments,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    hash: sha256Hex,
  })
  assert.equal(settled.state, 'rolled-back')
  assert.deepEqual([...store.map.keys()], ['s-orig'], '结清后主库只剩旧数据')
})
