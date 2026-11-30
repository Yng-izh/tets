// [layer: unit | 依赖: 无（内存 FilePort / 内存会话仓库 / 真实 AES-256-GCM 端口，不碰 IDB / RN / Expo） | 耗时: <15s]
//
// fixC：备份完整性（P0-03）、加密接入（P0-04）、恢复/导入原子性（P0-05）、账号隔离与墓碑（P0-07）。
//
// 覆盖的验收点（每条都对着一个可证伪的断言）：
//   1. 快照包含**附件原件字节**（构造会话 + 附件，断言备份集里能读出原件对象，且清单里有 sha256/byteLength）；
//   2. 少了一份原件 ⇒ 失败关闭，且**没有**生成任何恢复点（不是「自检通过但数据不全」）；
//   3. 生产装配缺 crypto / keyRef ⇒ 构造即抛错（不许静默明文）；明文只能是显式 opt-in 且状态如实报未加密；
//   4. 一致性读：采集期间 revision 变了就重采（重采次数进清单）；一直变 ⇒ stale 失败关闭；
//   5. 恢复中途失败（注入一次性失败点）⇒ 主库仍是旧数据（staging 未激活 / 已按撤销记录回滚）；
//   6. scope 不匹配 ⇒ 拒绝恢复（A 的备份不能被 B 恢复）；墓碑命中 ⇒ 整次拒绝复活；
//   7. 重复恢复不产生重复会话；含分区（设置/草稿）却没有写端口 ⇒ 拒绝恢复（不静默丢）；
//   8. 批量导入：激活中途失败 ⇒ 主库保持旧数据，`rollback()` 真的撤销（不是清内存 Map）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/fixC-backup-closure.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')
const { createMobileDataProtectionDeps, SnapshotCaptureError } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)
const { createMobileHistoryDeps } = await loadTsModule('apps/mobile/src/shell/adapters/historyDeps.ts')
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const textOf = (bytes) => new TextDecoder().decode(bytes)

/** 真实认证加密端口（只把 PBKDF2 迭代次数降到登记区间下限，仍然走 WebCrypto AES-256-GCM）。 */
const cryptoPort = createBackupCrypto({ iterations: 100_000 })
const keyRef = { keyVersion: 1, passphrase: 'fixC 测试口令', salt: new Uint8Array(16).fill(7) }

// ───────────────────────────────────────────────────────── 内存端口

const createMemoryFiles = () => {
  const map = new Map()
  const files = {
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
  return files
}

/**
 * 内存会话仓库。`failSaveAt(n)` 是**一次性**注入的失败点：第 n 次 saveSession 抛一次错，
 * 之后的写入照常成功 —— 用来模拟「激活写到一半崩」，而不是「仓库一直坏」（后者会把回滚也弄失败）。
 */
const createMemorySessionStore = (sessions = []) => {
  const map = new Map(sessions.map((session) => [session.id, JSON.parse(JSON.stringify(session))]))
  const state = { saves: 0, failAt: Infinity, fired: false }
  return {
    map,
    failSaveAt(n) {
      state.failAt = n
      state.saves = 0
      state.fired = false
    },
    async loadSessionSummaries() {
      return [...map.values()].map((session) => ({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      }))
    },
    async loadSession(id) {
      const found = map.get(id)
      return found === undefined ? undefined : JSON.parse(JSON.stringify(found))
    },
    async saveSession(session) {
      state.saves += 1
      if (!state.fired && state.saves >= state.failAt) {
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
      map.delete(id)
    },
  }
}

/** 附件仓：`originals` 是 id → 字节；`dropOriginal(id)` 用来造「原件缺失」的负向对照。 */
const createMemoryAttachments = () => {
  const metas = new Map()
  const originals = new Map()
  const dropped = new Set()
  return {
    metas,
    originals,
    put(id, { name, mimeType, bytes }) {
      metas.set(id, { id, name, mimeType, size: bytes.length, sha256: '' })
      originals.set(id, new Uint8Array(bytes))
    },
    async readMeta(id) {
      return metas.get(id)
    },
    async readOriginal(id) {
      if (dropped.has(id)) {
        return undefined
      }
      const bytes = originals.get(id)
      return bytes === undefined ? undefined : bytes.slice()
    },
    async writeMeta(meta) {
      metas.set(meta.id, { ...meta })
    },
    async writeOriginal(id, bytes) {
      originals.set(id, new Uint8Array(bytes))
    },
    dropOriginal(id) {
      dropped.add(id)
    },
    restoreOriginal(id) {
      dropped.delete(id)
    },
  }
}

const sessionOf = (id, { updatedAt = 1000, text = '你好' } = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: 900,
  updatedAt,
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

const sessionWithAttachment = (id, attachmentId) => {
  const session = sessionOf(id, { text: '带附件的提问' })
  session.messages[0].files = [
    { id: attachmentId, serverId: null, name: '原件.bin', mimeType: 'application/octet-stream', size: 5, isImage: false },
  ]
  return session
}

const workspaceOf = (overrides = {}) => {
  const files = overrides.files ?? createMemoryFiles()
  const store = overrides.store ?? createMemorySessionStore()
  const attachments = overrides.attachments ?? createMemoryAttachments()
  const sections = overrides.sections ?? {
    drafts: [],
    settings: { theme: 'dark', customInstruction: '你是严谨的助手' },
    appAssets: [],
    memories: [],
    wrote: [],
  }
  const tombstones = overrides.tombstones ?? { listDeletedSessionIds: async () => new Set() }
  const revision = overrides.revision ?? { read: async () => 'rev-1' }
  const writers = overrides.writers ?? {
    async writeDrafts(drafts) {
      sections.wrote.push(['drafts', drafts])
    },
    async writeSettings(settings) {
      sections.wrote.push(['settings', settings])
    },
    async writeAppAssets(assets) {
      sections.wrote.push(['appAssets', assets])
    },
    async writeMemories(memories) {
      sections.wrote.push(['memories', memories])
    },
  }
  const wiring = createMobileDataProtectionDeps({
    files,
    sessionStore: store,
    sha256Hex,
    crypto: cryptoPort,
    keyRef,
    scopeId: overrides.scopeId ?? 'scope-A',
    tombstones,
    revision,
    snapshot: {
      attachments,
      readDrafts: async () => sections.drafts,
      readSettings: async () => sections.settings,
      readAppAssets: async () => sections.appAssets,
      readMemories: async () => sections.memories,
    },
    ...(overrides.noWriters === true ? {} : { restoreSections: writers }),
    now: () => 1_700_000_000_000,
  })
  return { files, store, attachments, sections, tombstones, revision, writers, wiring }
}

const restorePointOf = async (wiring) => {
  await wiring.guard(async () => {})
  const rows = await wiring.catalog.list()
  assert.equal(rows.length >= 1, true, '备份后应有恢复点')
  return rows[rows.length - 1]
}

// ───────────────────────────────────────────────────────── P0-03：快照完整性

test('P0-03：快照覆盖会话/草稿/设置/素材/记忆，并把附件原件字节写进备份集', async () => {
  const originals = utf8('%PDF-1.4 原件字节')
  const assetBytes = utf8('背景图字节')
  const attachmentId = 'att:abc'
  const attachments = createMemoryAttachments()
  attachments.put(attachmentId, { name: '原件.bin', mimeType: 'application/pdf', bytes: originals })
  // 元数据里的 sha256 必须与字节一致（快照会逐对象核对）
  attachments.metas.get(attachmentId).sha256 = await sha256Hex(originals)

  const workspace = workspaceOf({ attachments })
  await workspace.store.saveSession(sessionWithAttachment('s-1', attachmentId))
  workspace.sections.drafts = [{ id: 'd-1', sessionId: 's-1', text: '未发送的草稿' }]
  workspace.sections.appAssets = [{ key: 'bg-1', mime: 'image/png', bytes: assetBytes }]
  workspace.sections.memories = [{ sessionId: 's-1', items: ['用户在写周报'] }]

  const row = await restorePointOf(workspace.wiring)
  assert.equal(row.sessions, 1, '一代备份里应有 1 个会话文档')
  assert.equal(row.files, 2, '附件区应有：消息附件 + 用户素材')

  const read = await workspace.wiring.adapter.restoreFromSet(row.id)
  assert.equal(read.ok, true, `备份集应能读回来：${read.ok ? '' : read.detail}`)

  // 附件原件字节真的在备份集里（不是只有元数据）
  const stored = read.attachments.find((item) => item.id === attachmentId)
  assert.notEqual(stored, undefined, '备份集里必须有消息附件的原件对象')
  assert.deepEqual([...stored.bytes], [...originals], '备份集里的原件字节必须与源一致')
  const assetStored = read.attachments.find((item) => item.id === 'asset:bg-1')
  assert.notEqual(assetStored, undefined, '用户素材的字节也必须进备份集')
  assert.deepEqual([...assetStored.bytes], [...assetBytes])

  // 清单里有逐对象的 sha256 与 byteLength（完整引用闭包）
  const catalogue = JSON.parse(read.documents.find((doc) => doc.id === '__jl_attachments').body)
  const entry = catalogue.find((item) => item.id === attachmentId)
  assert.equal(entry.sha256, await sha256Hex(originals))
  assert.equal(entry.byteLength, originals.length)
  assert.equal(entry.origin, 'message')

  // 其余 A 类数据都在
  const settingsDoc = JSON.parse(read.documents.find((doc) => doc.id === '__jl_settings').body)
  assert.equal(settingsDoc.settings.customInstruction, '你是严谨的助手', '自定义指令必须进快照')
  const draftsDoc = JSON.parse(read.documents.find((doc) => doc.id === '__jl_drafts').body)
  assert.equal(draftsDoc[0].text, '未发送的草稿')
  const memoriesDoc = JSON.parse(read.documents.find((doc) => doc.id === '__jl_memories').body)
  assert.equal(memoriesDoc[0].items[0], '用户在写周报')

  // meta：scope + 覆盖面 + revision
  const meta = JSON.parse(read.documents.find((doc) => doc.id === '__jl_snapshot_meta').body)
  assert.equal(meta.scopeId, 'scope-A')
  assert.equal(meta.counts.attachments, 2)
  assert.equal(meta.counts.settings, 1)
  assert.equal(meta.coverage.includes('attachments-bytes'), true)
  assert.equal(meta.revisionBefore, meta.revisionAfter)
})

test('P0-03：少一份附件原件 ⇒ 失败关闭，且不生成任何恢复点', async () => {
  const attachments = createMemoryAttachments()
  attachments.put('att:lost', { name: '丢失.bin', mimeType: 'application/octet-stream', bytes: utf8('x') })
  attachments.dropOriginal('att:lost')

  const workspace = workspaceOf({ attachments })
  await workspace.store.saveSession(sessionWithAttachment('s-1', 'att:lost'))

  const outcome = await workspace.wiring.guard(async () => {}).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '缺原件必须失败')
  assert.equal(outcome.error instanceof SnapshotCaptureError, true, `应是快照缺项错误，实际 ${outcome.error}`)
  assert.equal(outcome.error.kind, 'incomplete')
  assert.equal(
    outcome.error.problems.some((problem) => problem.includes('att:lost')),
    true,
    `缺项清单必须点名缺失的原件：${outcome.error.problems.join(' | ')}`,
  )
  const rows = await workspace.wiring.catalog.list()
  assert.equal(rows.length, 0, '失败关闭时不得留下「看起来完整」的恢复点')
})

test('P0-03：一致性读 —— revision 变了就重采并记录，一直变则 stale 失败关闭', async () => {
  // 第一次采集期间「发生了新写入」：before=r1 → after=r2，于是重采；第二轮稳定在 r2。
  const sequence = ['r1', 'r2', 'r2', 'r2']
  let index = 0
  const revision = {
    read: async () => {
      const value = sequence[Math.min(index, sequence.length - 1)]
      index += 1
      return value
    },
  }
  const workspace = workspaceOf({ revision })
  await workspace.store.saveSession(sessionOf('s-1'))
  const row = await restorePointOf(workspace.wiring)
  const read = await workspace.wiring.adapter.restoreFromSet(row.id)
  const meta = JSON.parse(read.documents.find((doc) => doc.id === '__jl_snapshot_meta').body)
  assert.equal(meta.revisionRetries >= 1, true, '发生过写入的快照必须重采（不是静默接受撕裂快照）')
  assert.equal(meta.revisionBefore, meta.revisionAfter)

  // 一直在变 ⇒ 到上限仍不稳定 ⇒ 抛 stale
  let tick = 0
  const neverStable = { read: async () => `t-${(tick += 1)}` }
  const unstable = workspaceOf({ revision: neverStable })
  await unstable.store.saveSession(sessionOf('s-2'))
  const outcome = await unstable.wiring.guard(async () => {}).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, 'revision 一直变就必须失败')
  assert.equal(outcome.error.kind, 'stale')
  assert.equal((await unstable.wiring.catalog.list()).length, 0)
})

// ───────────────────────────────────────────────────────── P0-04：加密接入

test('P0-04：生产装配缺 crypto / keyRef 直接抛错（不允许静默明文）', () => {
  const files = createMemoryFiles()
  const store = createMemorySessionStore()
  const base = {
    files,
    sessionStore: store,
    sha256Hex,
    scopeId: 'scope-A',
    tombstones: { listDeletedSessionIds: async () => new Set() },
    revision: { read: async () => 'r1' },
    snapshot: {
      attachments: createMemoryAttachments(),
      readDrafts: async () => [],
      readSettings: async () => ({}),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
  }
  assert.throws(
    () => createMobileDataProtectionDeps(base),
    /备份加密参数缺失/,
    '不给 crypto/keyRef 必须构造就失败',
  )
  assert.throws(
    () => createMobileDataProtectionDeps({ ...base, allowPlaintext: true, plaintextReason: '   ' }),
    /plaintextReason/,
    '明文 opt-in 必须说明理由（空白不算）',
  )
})

test('P0-04：加密备份真的落成密文；明文只能是显式 opt-in 且状态如实报「未加密」', async () => {
  const encryptedWorld = workspaceOf()
  await encryptedWorld.store.saveSession(sessionOf('s-1'))
  const encryptedRow = await restorePointOf(encryptedWorld.wiring)
  const listed = await encryptedWorld.wiring.adapter.listBackupSets({ verifyBytes: true })
  assert.equal(listed.sets[0].encrypted, true, '注入 crypto + keyRef 后新写入必须是密文')
  assert.equal(encryptedWorld.wiring.encryption.encrypted, true)
  const mainPath = [...encryptedWorld.files.map.keys()].find((path) => path.endsWith('.zip'))
  assert.equal(textOf(encryptedWorld.files.map.get(mainPath).slice(0, 4)), 'JBK1', '主归档必须是 JBK 密文容器')
  assert.equal(encryptedRow.id.length > 0, true)

  // 明文 opt-in
  const files = createMemoryFiles()
  const store = createMemorySessionStore()
  await store.saveSession(sessionOf('s-1'))
  const attachments = createMemoryAttachments()
  const plainWiring = createMobileDataProtectionDeps({
    files,
    sessionStore: store,
    sha256Hex,
    allowPlaintext: true,
    plaintextReason: '用户显式选择了明文导出（测试用例）',
    scopeId: 'scope-A',
    tombstones: { listDeletedSessionIds: async () => new Set() },
    revision: { read: async () => 'r1' },
    snapshot: {
      attachments,
      readDrafts: async () => [],
      readSettings: async () => ({}),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
    now: () => 1_700_000_000_000,
  })
  await plainWiring.guard(async () => {})
  const plainListed = await plainWiring.adapter.listBackupSets()
  assert.equal(plainListed.sets[0].encrypted, false)
  assert.equal(plainWiring.encryption.encrypted, false)
  assert.match(plainWiring.encryption.label, /未加密/, 'UI 必须能如实显示「未加密」')
  assert.notEqual(
    textOf([...files.map.entries()].find(([path]) => path.endsWith('.zip'))[1].slice(0, 4)),
    'JBK1',
    '明文 opt-in 分支不加密（但状态必须报出来）',
  )
})

// ───────────────────────────────────────────────────────── P0-07：scope 与墓碑

test('P0-07：scope 不匹配拒绝恢复（A 账号的备份不能被 B 恢复）', async () => {
  const files = createMemoryFiles()
  const worldA = workspaceOf({ files, scopeId: 'account-A' })
  await worldA.store.saveSession(sessionOf('s-a'))
  const row = await restorePointOf(worldA.wiring)

  const worldB = workspaceOf({ files, scopeId: 'account-B' })
  const result = await worldB.wiring.restore.restore(row.id)
  assert.equal(result.ok, false, '跨账号恢复必须被拒绝')
  assert.equal(result.phase, 'scope')
  assert.equal(result.code, 'scope-mismatch')
  assert.match(result.detail, /account-A/)
  assert.match(result.detail, /account-B/)
})

test('P0-07：墓碑命中 ⇒ 整次拒绝复活（不是跳过那一条）', async () => {
  const files = createMemoryFiles()
  const world = workspaceOf({ files })
  await world.store.saveSession(sessionOf('s-1'))
  await world.store.saveSession(sessionOf('s-2'))
  const row = await restorePointOf(world.wiring)
  assert.equal(row.sessions, 2)

  // 恢复时点出现实时墓碑：s-2 已被永久删除
  const worldLater = workspaceOf({
    files,
    tombstones: { listDeletedSessionIds: async () => new Set(['s-2']) },
    store: createMemorySessionStore(),
  })
  const result = await worldLater.wiring.restore.restore(row.id)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'tombstone-blocked')
  assert.match(result.detail, /s-2/)
  assert.equal(worldLater.store.map.size, 0, '整次拒绝：一条都不能被写进主库')

  // 墓碑读不出来 ⇒ 失败关闭，不折成空集
  const unreadable = workspaceOf({
    files,
    tombstones: {
      listDeletedSessionIds: async () => {
        throw new Error('墓碑库打不开')
      },
    },
    store: createMemorySessionStore(),
  })
  const second = await unreadable.wiring.restore.restore(row.id)
  assert.equal(second.ok, false)
  assert.equal(second.code, 'tombstone-unreadable')
  assert.equal(unreadable.store.map.size, 0)
})

// ───────────────────────────────────────────────────────── P0-05：恢复原子性

test('P0-05：恢复中途失败 ⇒ 主库仍是旧数据（staging 未生效 / 已按撤销记录回滚）', async () => {
  const files = createMemoryFiles()
  const source = workspaceOf({ files })
  await source.store.saveSession(sessionOf('bk-1', { text: '备份里的 1' }))
  await source.store.saveSession(sessionOf('bk-2', { text: '备份里的 2' }))
  const row = await restorePointOf(source.wiring)
  assert.equal(row.sessions, 2)

  // 目标库：一条旧会话；恢复写到第 2 条会话时崩
  const targetStore = createMemorySessionStore([sessionOf('old-1', { text: '旧数据' })])
  const target = workspaceOf({ files, store: targetStore })
  targetStore.failSaveAt(2)

  const result = await target.wiring.restore.restore(row.id)
  assert.equal(result.ok, false, '中途失败必须报失败')
  assert.equal(result.phase, 'apply-sessions')
  assert.match(result.detail, /已按撤销记录回滚|主库仍是旧数据/)

  // 主库仍是旧数据：旧会话还在、备份里的两条一条都没留下
  assert.deepEqual([...targetStore.map.keys()], ['old-1'], '主库必须保持原样（不能留下半截恢复）')
  assert.equal(targetStore.map.get('old-1').messages[0].content, '旧数据')

  // journal 如实记了「已回滚」，而不是停在 applying 假装没事
  const journalPath = [...files.map.keys()].find((path) => path.includes('restore-staging') && path.endsWith('.journal.json'))
  assert.notEqual(journalPath, undefined, '恢复必须留 journal（断点续作的依据）')
  const journal = JSON.parse(textOf(files.map.get(journalPath)))
  assert.equal(journal.state, 'rolled-back')

  // 修复后重跑同一份恢复：成功且不含旧数据之外的残留
  const retry = workspaceOf({ files, store: targetStore })
  const second = await retry.wiring.restore.restore(row.id)
  assert.equal(second.ok, true, `重跑应成功：${second.ok ? '' : second.detail}`)
  assert.deepEqual(
    [...targetStore.map.keys()].sort(),
    ['bk-1', 'bk-2', 'old-1'],
    '成功那一次把备份内容写进来了（旧数据是否保留由恢复语义决定，这里只要求不重复/不残留半截）',
  )
})

test('P0-05：重复恢复不产生重复会话（按 id upsert，幂等）', async () => {
  const files = createMemoryFiles()
  const source = workspaceOf({ files })
  await source.store.saveSession(sessionOf('s-1'))
  const row = await restorePointOf(source.wiring)

  const targetStore = createMemorySessionStore()
  const target = workspaceOf({ files, store: targetStore })
  const first = await target.wiring.restore.restore(row.id)
  assert.equal(first.ok, true, first.ok ? '' : first.detail)
  const second = await target.wiring.restore.restore(row.id)
  assert.equal(second.ok, true, second.ok ? '' : second.detail)

  assert.deepEqual([...targetStore.map.keys()], ['s-1'], '恢复两次仍然只有一条会话（不产生重复数据）')
  assert.equal(targetStore.map.get('s-1').messages.length, 2)
})

test('P0-05：备份里有分区数据却没接分区写端口 ⇒ 拒绝恢复（不静默丢）', async () => {
  const files = createMemoryFiles()
  const source = workspaceOf({ files })
  await source.store.saveSession(sessionOf('s-1'))
  const row = await restorePointOf(source.wiring) // 默认 sections 带 settings（含自定义指令）

  const targetStore = createMemorySessionStore()
  const target = workspaceOf({ files, store: targetStore, noWriters: true })
  const result = await target.wiring.restore.restore(row.id)
  assert.equal(result.ok, false)
  assert.equal(result.phase, 'restore-sections')
  assert.equal(result.code, 'sections-not-wired')
  assert.equal(targetStore.map.size, 0, '既然拒绝，就不许先把会话写进去')
})

// ───────────────────────────────────────────────────────── P0-05：批量导入

test('P0-05：批量导入激活中途失败 ⇒ 主库保持旧数据，rollback() 真的撤销', async () => {
  const files = createMemoryFiles()
  const store = createMemorySessionStore([sessionOf('s-orig', { text: '导入前的旧数据' })])
  const attachments = createMemoryAttachments()
  const history = createMobileHistoryDeps({
    sessionStore: store,
    attachmentPorts: attachments,
    hash: sha256Hex,
    files,
    scopeId: 'scope-A',
    now: () => 1_700_000_000_000,
  })

  const tx = await history.commit.beginTransaction()
  await tx.putSession({ id: 'imp-1', title: '导入 1', rootMessageId: 'm-1', createdAt: 1, updatedAt: 2, messages: [] }, 'insert')
  await tx.putSession({ id: 'imp-2', title: '导入 2', rootMessageId: 'm-1', createdAt: 1, updatedAt: 2, messages: [] }, 'insert')
  store.failSaveAt(2)

  const outcome = await tx.commit().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '激活中途失败必须抛')
  assert.deepEqual([...store.map.keys()], ['s-orig'], '已落盘的写入必须被撤销：主库只剩旧数据')
  assert.equal(store.map.get('s-orig').messages[0].content, '导入前的旧数据')

  // rollback 幂等，且不会把已撤销的东西再写回去
  await tx.rollback()
  assert.deepEqual([...store.map.keys()], ['s-orig'])

  // 断点续作：journal 停在 rolled-back，说明主库没留半截
  const journalPath = [...files.map.keys()].find((path) => path.includes('import-staging') && path.endsWith('.journal.json'))
  assert.notEqual(journalPath, undefined, '导入必须留 journal')
  assert.equal(JSON.parse(textOf(files.map.get(journalPath))).state, 'rolled-back')
})

test('P0-05：批量导入正常提交后对象真的落库，且暂存区被清掉', async () => {
  const files = createMemoryFiles()
  const store = createMemorySessionStore()
  const attachments = createMemoryAttachments()
  const history = createMobileHistoryDeps({
    sessionStore: store,
    attachmentPorts: attachments,
    hash: sha256Hex,
    files,
    scopeId: 'scope-A',
    now: () => 1_700_000_000_000,
  })

  const bytes = utf8('导入的原件')
  const tx = await history.commit.beginTransaction()
  await tx.putSession({ id: 'imp-1', title: '导入 1', rootMessageId: 'm-1', createdAt: 1, updatedAt: 2, messages: [] }, 'insert')
  await tx.putAttachment({ id: 'att-1', name: 'a.bin', mimeType: 'application/octet-stream', size: bytes.length, sha256: '' })
  await tx.putOriginal('att-1', bytes)
  await tx.commit()

  assert.deepEqual([...store.map.keys()], ['imp-1'])
  assert.deepEqual([...(await attachments.readOriginal('att-1'))], [...bytes])
  const staged = [...files.map.keys()].filter((path) => path.includes('/staging/'))
  assert.equal(staged.length, 0, '提交后暂存区必须清干净')
  const journalPath = [...files.map.keys()].find((path) => path.endsWith('.journal.json'))
  assert.equal(JSON.parse(textOf(files.map.get(journalPath))).state, 'committed')
})

// ───────────────────────────────────────────────────────── 设备验收偏差 2：恢复点会话数口径 / 导出不留孤儿

const portableForBackupTests = await loadTsModule('apps/mobile/src/presentation/data-protection/portableArchive.ts')

const backupDirFiles = (files) => [...files.map.keys()].filter((path) => path.startsWith('backups')).sort()
const setIdsOnDisk = (files) =>
  [...new Set([...files.map.keys()].filter((p) => /\/b-\d+\.manifest\.json$/.test(p)).map((p) => /(b-\d+)\.manifest\.json$/.exec(p)[1]))].sort()

test('P1-COUNT：自动备份路径（1 会话 + 4 个内部文档、不写计数索引）的恢复点也报 1 个会话，不是 5', async () => {
  const workspace = workspaceOf()
  await workspace.store.saveSession(sessionOf('s-1'))
  // 与 productionAssembly.buildScheduledBackupInput 同形：会话文档 + meta / drafts / settings / memories 四个内部文档。
  const created = await workspace.wiring.adapter.createBackupSet({
    documents: [
      { id: 's-1', body: JSON.stringify(sessionOf('s-1')) },
      { id: '__jl_snapshot_meta', body: '{}' },
      { id: '__jl_drafts', body: '{"drafts":[]}' },
      { id: '__jl_settings', body: '{"settings":{}}' },
      { id: '__jl_memories', body: '{"memories":[]}' },
    ],
  })
  assert.equal(created.ok, true, created.ok ? '' : created.detail)

  const listed = await workspace.wiring.adapter.listBackupSets()
  assert.equal(listed.sets.find((set) => set.id === created.id).documents, 5, '前置：清单条目数确实是 5（旧口径会把它当会话数）')

  const row = (await workspace.wiring.catalog.list()).find((item) => item.id === created.id)
  assert.equal(row.sessions, 1, '真实会话数 = 1（内部文档不算会话）')
  assert.equal(row.valid, true)
})

test('P1-COUNT：计数索引丢了（索引写失败 / 被清）也按文档 id 剔除内部文档，真实会话数不变', async () => {
  const workspace = workspaceOf()
  await workspace.store.saveSession(sessionOf('s-1'))
  await workspace.store.saveSession(sessionOf('s-2'))
  const row = await restorePointOf(workspace.wiring)
  assert.equal(row.sessions, 2, '前置：有索引时就是 2')
  for (const path of [...workspace.files.map.keys()]) {
    if (path.startsWith('backups.index/')) workspace.files.map.delete(path)
  }
  assert.ok(![...workspace.files.map.keys()].some((p) => p.startsWith('backups.index/')), '前置：索引确实没了')
  const again = (await workspace.wiring.catalog.list()).find((item) => item.id === row.id)
  assert.equal(again.sessions, 2, '没有索引时仍是 2（旧口径会报 条目数 = 2 + 内部文档）')
})

test('P1-EXPORT：导出 N 次不往备份目录写任何东西：文件集合与导出前逐项相同，且每个备份集都有清单', async () => {
  const workspace = workspaceOf()
  await workspace.store.saveSession(sessionOf('s-1'))
  await restorePointOf(workspace.wiring)
  const before = backupDirFiles(workspace.files)
  const idsBefore = setIdsOnDisk(workspace.files)
  assert.ok(before.length > 0 && idsBefore.length === 1, '前置：备份目录里有且只有一个备份集')

  let delivered = 0
  const ports = {
    history: {
      export: async () => ({
        entries: [{ path: 'manifest.json', bytes: utf8('{}') }],
        stats: { sessions: 1, messages: 2, attachments: 0, originals: 0 },
        warnings: [],
      }),
    },
    crypto: cryptoPort,
    pack: async (entries) => entries[0].bytes,
    unpack: async () => [],
    sha256: async (bytes) => sha256Hex(bytes),
    newSalt: () => new Uint8Array(16).fill(3),
    existing: async () => ({ sessionIds: [], attachments: [] }),
    now: () => 1_700_000_000_000,
    deliver: async (bytes, fileName) => {
      delivered += 1
      // 生产：写应用缓存 + 系统分享面板；这里只写缓存，且**不在** backups 下。
      await workspace.files.writeBytes(`cache/${fileName}`, bytes)
      return { ok: true, uri: `file:///cache/${fileName}` }
    },
  }
  for (let round = 1; round <= 3; round += 1) {
    const result = await portableForBackupTests.exportPortableArchive({ ports, passphrase: 'abcd1234' })
    assert.equal(result.ok, true, result.ok ? '' : result.failure.title)
    assert.deepEqual(backupDirFiles(workspace.files), before, `第 ${round} 次导出后备份目录必须原样不变`)
  }
  assert.equal(delivered, 3)
  assert.deepEqual(setIdsOnDisk(workspace.files), idsBefore)
  const listed = await workspace.wiring.adapter.listBackupSets()
  assert.deepEqual(listed.sets.map((set) => set.id).sort(), idsBefore, '磁盘上的备份集 = 适配器列出的备份集')
})
