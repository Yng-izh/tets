// [layer: unit | 依赖: 无（内存 SQL 替身 / 内存 FilePort / 真 node:crypto 当原生宿主 + 真 WebCrypto 当对照） | 耗时: <15s]
//
// 用户主动归档 × 附件撤销：两处「装配看着成功、真机上必然失败」的回归。
//
//   A. 归档加密端口必须来自 `createMobileBackupCrypto()`（与本地备份**同一个**引擎选择）。
//      Hermes 没有 `crypto.subtle`，就地造 WebCrypto 端口 = 装配成功、点导出必挂；
//   B. `AttachmentPorts.deleteMeta` 必须真的存在、真的删。缺了它，导入/恢复失败时撤不掉
//      「本次新建的元数据行」，journal 永远停在 `applying`，下次启动被闸门锁死。
//
// 钉住七件事（每一条都是「接错就让用户丢数据或进不去 App」的那一类）：
//   ① 归档走 createMobileBackupCrypto：有原生宿主 ⇒ kind=native 且引擎自检通过；无宿主 ⇒ WebCrypto 仍可用；
//   ② 跨实现互解：原生加密的容器 WebCrypto 解得开，反之亦然（容器格式一个字没改）；
//   ③ 加密不可用 ⇒ `read-only-rescue`：禁建保护点、救援导出仍允许；连打包/交付也没了才是 `blocked`；
//   ④ deleteMeta 存在且真的删掉元数据行（原件登记行 / 解析行一起走，不依赖外键级联）；
//   ⑤ 带引用的原件不被误删：`message_attachments` 还有引用 ⇒ 拒绝删除，元数据与原件都还在；
//   ⑥ 导入失败回滚真的撤销本次新建的元数据（真仓储 + 真 journal）；
//   ⑦ 撤不干净 ⇒ journal 保留 `applying`（绝不虚报 rolled-back），补齐 deleteMeta 后结清才变 rolled-back。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/wire-arch-*.test.mjs
import assert from 'node:assert/strict'
import nodeCrypto from 'node:crypto'
import { test } from 'node:test'

import { unzip, zip } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const portable = await loadTsModule('apps/mobile/src/presentation/data-protection/portableArchive.ts')
const dp = await loadTsModule('apps/mobile/src/shell/adapters/dataProtectionDeps.ts')
const hd = await loadTsModule('apps/mobile/src/shell/adapters/historyDeps.ts')
const ad = await loadTsModule('apps/mobile/src/shell/adapters/attachmentDeps.ts')
const { createMemorySqliteDriver } = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const schema = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const repoModule = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const filePort = await loadTsModule('src/services/platform/filePort.ts')
const txn = await loadTsModule('packages/core/src/data-protection/txn/index.ts')
const history = await loadTsModule('packages/core/src/history/index.ts')

const { exportHistory, inspectArchive, planImport, commitImport, createImportProtection } = history
const { normalizeLogicalPath } = filePort
const { createSqliteAttachmentRepository } = repoModule

const PASSPHRASE = 'correct horse battery staple 口令'
const NOW = 1_764_500_000_000
const SCOPE = 'scope-A'

const utf8 = (text) => new TextEncoder().encode(text)
const textOf = (bytes) => new TextDecoder().decode(bytes)
const sha256Hex = async (bytes) => nodeCrypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const randomSalt = () => {
  const salt = new Uint8Array(16)
  globalThis.crypto.getRandomValues(salt)
  return salt
}

// ───────────────────────────────────────── 加密引擎：真 node:crypto 当「原生宿主」

/** `react-native-quick-crypto` 就是 node:crypto 的 JSI 移植（同名同参），这里用真的驱动同一份引擎逻辑。 */
const nodeHost = () => ({
  id: 'node:crypto',
  api: {
    randomBytes: (size) => new Uint8Array(nodeCrypto.randomBytes(size)),
    pbkdf2Sync: (password, salt, iterations, keylen, digest) =>
      new Uint8Array(nodeCrypto.pbkdf2Sync(Buffer.from(password), Buffer.from(salt), iterations, keylen, digest)),
    createCipheriv: (algorithm, key, iv, options) =>
      nodeCrypto.createCipheriv(algorithm, Buffer.from(key), Buffer.from(iv), options),
    createDecipheriv: (algorithm, key, iv, options) =>
      nodeCrypto.createDecipheriv(algorithm, Buffer.from(key), Buffer.from(iv), options),
  },
})

/** 与 `useProtectionArchive` 里同一套：选择结果 → 归档侧端口（原生盐走宿主 randomBytes）。 */
const nativeSelection = () => {
  const host = nodeHost()
  const mobile = dp.createMobileBackupCrypto({ nativeHost: host })
  return {
    host,
    mobile,
    selection: portable.portableCryptoSelectionOf(mobile, () => new Uint8Array(host.api.randomBytes(16))),
  }
}

const webSelection = () => {
  const mobile = dp.createMobileBackupCrypto()
  return { mobile, selection: portable.portableCryptoSelectionOf(mobile, randomSalt) }
}

// ───────────────────────────────────────── A 类数据夹具（会话 / 消息 / 分支 / 附件引用）

const ORIGINAL_BYTES = utf8('附件原件的字节：这一段必须逐字节往返')
const ORIGINAL_SHA = await sha256Hex(ORIGINAL_BYTES)
const ATTACHMENT_ID = `att:${ORIGINAL_SHA}`

const fixtures = () => [
  {
    id: 's-1',
    title: '会话一',
    rootMessageId: 'm-2b',
    createdAt: 1_000,
    updatedAt: 2_000,
    messages: [
      {
        id: 'm-1',
        role: 'user',
        parentId: null,
        content: '你好，附件在这',
        createdAt: 1_100,
        attachments: [
          {
            id: ATTACHMENT_ID,
            name: 'a.bin',
            mimeType: 'application/octet-stream',
            size: ORIGINAL_BYTES.length,
            sha256: ORIGINAL_SHA,
          },
        ],
      },
      { id: 'm-2a', role: 'assistant', parentId: 'm-1', content: '分支 A', createdAt: 1_200, attachments: [] },
      { id: 'm-2b', role: 'assistant', parentId: 'm-1', content: '分支 B（当前停留）', createdAt: 1_300, attachments: [] },
    ],
  },
  {
    id: 's-2',
    title: null,
    rootMessageId: 'm-3',
    createdAt: 3_000,
    updatedAt: 3_500,
    messages: [{ id: 'm-3', role: 'user', parentId: null, content: '第二条会话（没有附件）', createdAt: 3_100, attachments: [] }],
  },
]

const shapeOf = (session) => ({
  id: session.id,
  title: session.title,
  rootMessageId: session.rootMessageId,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  messages: session.messages.map((message) => ({
    id: message.id,
    role: message.role,
    parentId: message.parentId,
    content: message.content,
    createdAt: message.createdAt,
    attachments: message.attachments.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      sha256: attachment.sha256,
    })),
  })),
})

const zipArchive = (entries) =>
  new Promise((resolve, reject) => {
    const files = {}
    for (const entry of entries) {
      files[entry.path] = entry.bytes
    }
    zip(files, { level: 6 }, (error, data) => (error === null ? resolve(data) : reject(error)))
  })

const unzipArchive = (bytes) =>
  new Promise((resolve, reject) => {
    unzip(bytes, (error, files) => {
      if (error !== null) {
        reject(error)
        return
      }
      resolve(
        Object.keys(files)
          .filter((path) => !path.endsWith('/'))
          .map((path) => ({ path, bytes: files[path] })),
      )
    })
  })

/** 内存「本机库」：写入只能发生在 `beginTransaction()` 之后。 */
const makeStore = () => {
  const sessions = new Map()
  const attachments = new Map()
  const originals = new Map()
  let beginCalls = 0
  const ports = {
    hash: async (bytes) => sha256Hex(bytes),
    beginTransaction: async () => {
      beginCalls += 1
      return {
        putSession: async (session) => sessions.set(session.id, session),
        readSession: async (id) => sessions.get(id),
        putAttachment: async (meta) => attachments.set(meta.id, meta),
        putOriginal: async (id, bytes) => originals.set(id, bytes),
        commit: async () => undefined,
        rollback: async () => undefined,
      }
    },
  }
  return { ports, sessions, attachments, originals, beginCalls: () => beginCalls }
}

const makePortablePorts = (selection, store, capture = {}) => ({
  crypto: selection.crypto,
  history: {
    export: (exportOptions) =>
      exportHistory(
        {
          readSessions: async () => (store.sessions.size === 0 ? fixtures() : [...store.sessions.values()]),
          readOriginal: async (id) => (id === ATTACHMENT_ID ? (store.originals.get(id) ?? ORIGINAL_BYTES) : undefined),
          hash: async (bytes) => sha256Hex(bytes),
        },
        exportOptions,
      ),
    inspect: (entries) => inspectArchive(entries),
    plan: (inspection, existing, planOptions) => planImport(inspection, existing, planOptions),
    commit: (input) => commitImport(input, store.ports, createImportProtection(async (run) => run())),
  },
  pack: zipArchive,
  unpack: unzipArchive,
  sha256: async (bytes) => sha256Hex(bytes),
  newSalt: selection.newSalt,
  existing: async () => ({ sessionIds: [...store.sessions.keys()], attachments: [] }),
  now: () => NOW,
  deliver: async (bytes, fileName) => {
    capture.bytes = bytes
    capture.fileName = fileName
    return { ok: true, uri: `file:///cache/${fileName}` }
  },
})

// ───────────────────────────────────────── 真仓储 + 真 journal 需要的夹具

const makeRepo = async () => {
  const driver = createMemorySqliteDriver()
  await schema.applySqliteSchema(driver, { now: () => 1000 })
  return { driver, repo: createSqliteAttachmentRepository(driver, { now: () => 2000 }) }
}

const makeMeta = async (bytes, overrides = {}) => {
  const sha = await sha256Hex(bytes)
  return {
    id: overrides.id ?? `att:${sha}`,
    name: overrides.name ?? 'a.txt',
    mimeType: overrides.mimeType ?? 'text/plain',
    size: bytes.byteLength,
    sha256: overrides.sha256 ?? sha,
  }
}

const exec = async (driver, sql, params) => {
  const statement = await driver.prepare(sql)
  await statement.run(params)
}

const rowsOf = async (driver, sql, params) => {
  const statement = await driver.prepare(sql)
  return statement.all(params)
}

/** 造一条真实存在的「消息 → 附件」引用（外键都需要真行，替身驱动会真判定外键）。 */
const seedMessageReference = async (driver, attachmentId) => {
  await exec(
    driver,
    `INSERT INTO sessions
       (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['s-ref', '引用方', 1, 1, null, 'm-ref', null, null, 1, schema.tableSchemaVersion('sessions'), '{}'],
  )
  await exec(
    driver,
    `INSERT INTO messages
       (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['s-ref|m-ref', 'm-ref', 's-ref', 0, 'user', null, null, 1, 'hi', null, 0, schema.tableSchemaVersion('messages'), '{}'],
  )
  await exec(
    driver,
    'INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES (?, ?, ?, ?)',
    ['s-ref', 's-ref|m-ref', 0, attachmentId],
  )
}

const createMemoryFiles = () => {
  const map = new Map()
  return {
    map,
    async readBytes(path) {
      const key = normalizeLogicalPath(path)
      const bytes = map.get(key)
      if (bytes === undefined) {
        throw new Error(`缺少文件 ${key}`)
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
  return {
    map,
    async loadSessionSummaries() {
      return [...map.values()].map((session) => ({ id: session.id, title: session.title }))
    },
    async loadSession(id) {
      const found = map.get(id)
      return found === undefined ? undefined : JSON.parse(JSON.stringify(found))
    },
    async saveSession(session) {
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

const sessionOf = (id, overrides = {}) => ({
  id,
  title: overrides.title ?? id,
  rootMessageId: overrides.rootMessageId ?? null,
  createdAt: 1,
  updatedAt: 2,
  messages: overrides.messages ?? [],
})

const archiveSessionOf = (id) => ({
  id,
  title: `导入 ${id}`,
  rootMessageId: null,
  createdAt: 1,
  updatedAt: 2,
  messages: [],
})

const killAt = (step) => (current) => {
  if (current === step) {
    throw new Error(`注入：${step} 之后强杀`)
  }
}

const readImportJournal = (files) => {
  const path = normalizeLogicalPath(`import-staging/${dp.scopeKeyOf(SCOPE)}/import.journal.json`)
  const bytes = files.map.get(path)
  return bytes === undefined ? null : JSON.parse(textOf(bytes))
}

// ═════════════════════════════════════════ ARCH-01

test('ARCH-01 | 归档加密端口来自 createMobileBackupCrypto：原生优先、无宿主回落 WebCrypto、宿主残缺当场抛', async () => {
  const { mobile, selection } = nativeSelection()
  assert.equal(mobile.kind, 'native', '有原生宿主就必须走原生（Hermes 上这是唯一能加密的路）')
  const resolvedNative = portable.resolvePortableCryptoSelection(selection)
  assert.equal(resolvedNative.kind, 'native')
  assert.ok(resolvedNative.crypto !== null)
  assert.ok(resolvedNative.newSalt !== null, '原生路径的盐必须来自宿主 CSPRNG')
  assert.equal((await portable.resolvePortableArchiveCapability({ selection, packAndDeliverAvailable: true })).level, 'full')

  const web = webSelection()
  assert.equal(web.mobile.kind, 'webcrypto', '没有 quick-crypto 宿主时仍是 WebCrypto（不能被「原生优先」顺手关掉）')
  assert.equal(web.mobile.crypto.kdf.kdf, 'pbkdf2-sha256')
  assert.equal((await portable.resolvePortableArchiveCapability({ selection: web.selection, packAndDeliverAvailable: true })).level, 'full')

  // 原生宿主形状不全：选择函数当场抛（绝不静默降级到 WebCrypto 或明文）
  assert.throws(() => dp.createMobileBackupCrypto({ nativeHost: { id: 'broken', api: { randomBytes: (n) => new Uint8Array(n) } } }), /缺少方法/)

  // 完全没有引擎：端口为 null（界面据此如实禁用，而不是塞假实现）
  assert.equal(portable.resolvePortableCryptoSelection(null).crypto, null)
  assert.equal(portable.resolvePortableCryptoSelection(null).newSalt, null)
})

// ═════════════════════════════════════════ ARCH-02

test('ARCH-02 | 跨实现互解：原生加密的归档 WebCrypto 解得开，反之亦然（A 类数据逐字段一致）', async () => {
  const native = nativeSelection()
  const web = webSelection()

  // ① 原生导出 → WebCrypto 导入
  const capture = {}
  const sourceStore = makeStore()
  const sourcePorts = makePortablePorts(native.selection, sourceStore, capture)
  const exported = await portable.exportPortableArchive({ ports: sourcePorts, passphrase: PASSPHRASE })
  assert.equal(exported.ok, true, JSON.stringify(exported.failure ?? {}))
  assert.ok(capture.bytes instanceof Uint8Array)

  const target = makeStore()
  const targetPorts = makePortablePorts(web.selection, target)
  const prepared = await portable.preparePortableImport({
    ports: targetPorts,
    bytes: capture.bytes,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(prepared.ok, true, JSON.stringify(prepared.failure ?? {}))
  const committed = await portable.commitPortableImport({
    ports: targetPorts,
    prepared: prepared.prepared,
    confirm: { confirmed: true },
  })
  assert.equal(committed.ok, true, JSON.stringify(committed))
  assert.deepEqual([...target.sessions.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(shapeOf), fixtures().map(shapeOf))
  assert.equal(Buffer.compare(Buffer.from(target.originals.get(ATTACHMENT_ID)), Buffer.from(ORIGINAL_BYTES)), 0)

  // ② WebCrypto 导出 → 原生导入（同一个容器格式，两个实现互解）
  const capture2 = {}
  const source2 = makeStore()
  const sourcePorts2 = makePortablePorts(web.selection, source2, capture2)
  const exported2 = await portable.exportPortableArchive({ ports: sourcePorts2, passphrase: PASSPHRASE })
  assert.equal(exported2.ok, true, JSON.stringify(exported2.failure ?? {}))

  const target2 = makeStore()
  const targetPorts2 = makePortablePorts(native.selection, target2)
  const prepared2 = await portable.preparePortableImport({
    ports: targetPorts2,
    bytes: capture2.bytes,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(prepared2.ok, true, JSON.stringify(prepared2.failure ?? {}))
  const committed2 = await portable.commitPortableImport({
    ports: targetPorts2,
    prepared: prepared2.prepared,
    confirm: { confirmed: true },
  })
  assert.equal(committed2.ok, true, JSON.stringify(committed2))
  assert.deepEqual([...target2.sessions.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(shapeOf), fixtures().map(shapeOf))
  assert.equal(Buffer.compare(Buffer.from(target2.originals.get(ATTACHMENT_ID)), Buffer.from(ORIGINAL_BYTES)), 0)

  // 两侧写出的容器头是同一份格式（v / kdf 相同，盐随容器走）
  assert.equal(exported.receipt.formatVersion, exported2.receipt.formatVersion)
  assert.equal(exported.receipt.kdfVersion, exported2.receipt.kdfVersion)
})

// ═════════════════════════════════════════ ARCH-03

test('ARCH-03 | 加密不可用 ⇒ read-only-rescue：禁建保护点、救援导出可用；打包/交付也没了才 blocked', async () => {
  const unavailable = {
    crypto: {
      kdf: { kdf: 'pbkdf2-sha256', version: 1, iterations: 100_000, saltBytes: 16 },
      encrypt: async () => {
        throw new Error('no engine')
      },
      decrypt: async () => {
        throw new Error('no engine')
      },
    },
    kind: 'webcrypto',
    probe: async () => ({ available: false, reason: 'no-subtle' }),
    detail: 'stub：模拟宿主没有可用引擎',
    newSalt: () => randomSalt(),
  }

  const rescue = await portable.resolvePortableArchiveCapability({ selection: unavailable, packAndDeliverAvailable: true })
  assert.equal(rescue.level, 'read-only-rescue')
  assert.equal(rescue.rights.encryptedExport, false)
  assert.equal(rescue.rights.importArchive, false)
  assert.equal(rescue.rights.createProtectionPoint, false, '加密不可用时禁止创建保护点（明文保护点会让用户误以为有加密备份）')
  assert.equal(rescue.rights.plaintextRescueExport, true, '救援导出必须还开着 —— 那是用户唯一的退路')
  assert.equal(rescue.rights.readArchive, true)
  assert.match(rescue.detail, /no-subtle/)
  assert.throws(() => portable.assertPortableProtectionPoint(rescue), /不允许创建保护点/)
  assert.doesNotThrow(() => portable.assertPortableExportAllowed(rescue, 'plaintext-rescue'))
  assert.throws(() => portable.assertPortableExportAllowed(rescue, 'encrypted'), /不允许/)

  const blocked = await portable.resolvePortableArchiveCapability({ selection: unavailable, packAndDeliverAvailable: false })
  assert.equal(blocked.level, 'blocked')
  assert.equal(blocked.rights.plaintextRescueExport, false, '连打包/交付都没有时不许画饼')

  // 连端口都没有（null）同样只到 rescue，且原因如实是 no-engine
  const noEngine = await portable.resolvePortableArchiveCapability({ selection: null, packAndDeliverAvailable: true })
  assert.equal(noEngine.level, 'read-only-rescue')
  assert.equal(noEngine.rights.createProtectionPoint, false)
  assert.match(noEngine.detail, /no-engine/)
})

// ═════════════════════════════════════════ ARCH-04

test('ARCH-04 | deleteMeta 存在且真的删掉元数据行（原件登记行 / 解析行一起走，不依赖外键级联）', async () => {
  const { driver, repo } = await makeRepo()
  const wiring = ad.createMobileAttachmentDeps({ driver, hash: async (bytes) => sha256Hex(bytes) })
  assert.equal(typeof wiring.port.deleteMeta, 'function', '装配出来的端口必须带 deleteMeta（撤销「本次新建」只有这一条路）')
  assert.equal(typeof repo.ports.deleteMeta, 'function')

  const bytes = utf8('要被撤销的原件')
  const meta = await makeMeta(bytes)
  await repo.ports.writeMeta(meta)
  await repo.ports.writeOriginal(meta.id, bytes)
  await repo.ports.saveParseProgress({ attachmentId: meta.id, cursor: 3, text: 'abc', carryHex: '', done: true })
  assert.notEqual(await repo.ports.readMeta(meta.id), undefined)
  assert.ok((await repo.ports.readOriginal(meta.id)) instanceof Uint8Array)

  await repo.ports.deleteMeta(meta.id)
  assert.equal(await repo.ports.readMeta(meta.id), undefined, '元数据行必须真的没了')
  assert.equal(await repo.ports.readOriginal(meta.id), undefined)
  assert.equal(await repo.ports.readParseProgress(meta.id), undefined)
  assert.equal(await repo.ports.readServerId(meta.id), undefined)
  assert.deepEqual(await rowsOf(driver, 'SELECT attachment_id FROM file_objects WHERE attachment_id = ?', [meta.id]), [])
  assert.deepEqual(await rowsOf(driver, 'SELECT attachment_id FROM attachment_texts WHERE attachment_id = ?', [meta.id]), [])

  // 幂等：撤销可能重试，不存在的 id 视为已删
  await repo.ports.deleteMeta(meta.id)
  await repo.ports.deleteMeta('att:nothing-here')
})

// ═════════════════════════════════════════ ARCH-05

test('ARCH-05 | 带引用的原件不被误删：还有消息引用时拒绝，引用摘掉后才删；别的同摘要附件不受连坐', async () => {
  const { driver, repo } = await makeRepo()
  const bytes = utf8('被消息引用的原件')
  const meta = await makeMeta(bytes)
  await repo.ports.writeMeta(meta)
  await repo.ports.writeOriginal(meta.id, bytes)

  // 同一个 sha256 的另一条登记（去重后仍可能同时存在两条登记行）：删一条不能动它
  const siblingBytes = utf8('另一份原件（另一个摘要）')
  const sibling = await makeMeta(siblingBytes, { name: 'b.txt' })
  await repo.ports.writeMeta(sibling)
  await repo.ports.writeOriginal(sibling.id, siblingBytes)

  await seedMessageReference(driver, meta.id)

  await assert.rejects(() => repo.ports.deleteMeta(meta.id), /仍被 1 条消息引用/)
  assert.notEqual(await repo.ports.readMeta(meta.id), undefined, '拒绝时元数据必须还在')
  assert.ok((await repo.ports.readOriginal(meta.id)) instanceof Uint8Array, '拒绝时原件必须还在')

  // 摘掉引用之后才允许删
  await exec(driver, 'DELETE FROM message_attachments WHERE attachment_id = ?', [meta.id])
  await repo.ports.deleteMeta(meta.id)
  assert.equal(await repo.ports.readMeta(meta.id), undefined)

  // 另一条附件（有自己的原件）不受影响：原件字节逐位还在
  assert.deepEqual(await repo.ports.readMeta(sibling.id), sibling)
  const back = await repo.ports.readOriginal(sibling.id)
  assert.ok(back instanceof Uint8Array)
  assert.equal(Buffer.compare(Buffer.from(back), Buffer.from(siblingBytes)), 0)
})

// ═════════════════════════════════════════ ARCH-06

test('ARCH-06 | 导入失败回滚：本次新建的附件元数据被 deleteMeta 撤销，撤干净了 journal 才标 rolled-back', async () => {
  txn.resetSettlementParticipants()
  const files = createMemoryFiles()
  const { driver, repo } = await makeRepo()
  const store = createSessionStore([sessionOf('s-orig', { title: '导入前的旧会话' })])
  const importDeps = hd.createMobileHistoryDeps({
    sessionStore: store,
    attachmentPorts: repo.ports,
    hash: sha256Hex,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    // 强杀点选在「元数据 + 会话都写完、提交标记还没写」之后：
    // 这时撤销记录里那条 `attachment-meta:existed=false` 就是本次新建的那一行。
    txnHook: killAt('verify-readback'),
  })

  const tx = await importDeps.commit.beginTransaction()
  const bytes = utf8('导入里带进来的附件（只登记元数据）')
  const meta = await makeMeta(bytes)
  await tx.putAttachment(meta)
  await tx.putSession(archiveSessionOf('imp-1'), 'insert')

  const outcome = await tx.commit().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false, '激活失败必须抛')
  assert.equal(await repo.ports.readMeta(meta.id), undefined, '本次新建的元数据必须被撤销（deleteMeta）')
  assert.deepEqual(await rowsOf(driver, 'SELECT id FROM attachment_meta WHERE id = ?', [meta.id]), [], '真表里也不能留残行')
  assert.deepEqual(await rowsOf(driver, 'SELECT attachment_id FROM file_objects WHERE attachment_id = ?', [meta.id]), [])
  assert.equal(await store.loadSession('imp-1'), undefined, '半截会话也撤掉')
  assert.deepEqual([...store.map.keys()], ['s-orig'])
  assert.equal(readImportJournal(files).state, 'rolled-back', '全部撤成功才能标 rolled-back')
})

// ═════════════════════════════════════════ ARCH-07

test('ARCH-07 | 撤不干净（端口缺 deleteMeta）⇒ journal 保留 applying 绝不虚报；补齐后结清才变 rolled-back', async () => {
  txn.resetSettlementParticipants()
  const files = createMemoryFiles()
  const { driver, repo } = await makeRepo()
  const store = createSessionStore([sessionOf('s-orig', { title: '导入前的旧会话' })])

  // 故意缺 deleteMeta 的端口（旧底座形状）：撤销「本次新建的元数据」必然失败
  const withoutDeleteMeta = {
    readMeta: repo.ports.readMeta,
    writeMeta: repo.ports.writeMeta,
    readOriginal: repo.ports.readOriginal,
    writeOriginal: repo.ports.writeOriginal,
    deleteOriginal: repo.ports.deleteOriginal,
    readParseProgress: repo.ports.readParseProgress,
    saveParseProgress: repo.ports.saveParseProgress,
    readServerId: repo.ports.readServerId,
    saveServerId: repo.ports.saveServerId,
  }
  const importDeps = hd.createMobileHistoryDeps({
    sessionStore: store,
    attachmentPorts: withoutDeleteMeta,
    hash: sha256Hex,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    txnHook: killAt('verify-readback'),
  })

  const tx = await importDeps.commit.beginTransaction()
  const bytes = utf8('缺 deleteMeta 时新建的附件')
  const meta = await makeMeta(bytes)
  await tx.putAttachment(meta)
  await tx.putSession(archiveSessionOf('imp-1'), 'insert')

  const outcome = await tx.commit().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )
  assert.equal(outcome.ok, false)
  assert.equal(readImportJournal(files).state, 'applying', '撤不干净必须保留 applying，绝不标 rolled-back')
  assert.notEqual(await repo.ports.readMeta(meta.id), undefined, '残留要如实留着（不假装撤掉了）')

  const retry = await hd
    .settlePendingImport({
      sessionStore: store,
      attachmentPorts: withoutDeleteMeta,
      files,
      scopeId: SCOPE,
      now: () => NOW,
      hash: sha256Hex,
    })
    .then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    )
  assert.equal(retry.ok, false, '结清不清必须继续拒绝（否则下次启动会在半截数据上放行）')
  assert.equal(readImportJournal(files).state, 'applying')

  // 补上 deleteMeta（生产已由 attachmentDeps 装配期保证）：同一个 journal 结清成功
  const settled = await hd.settlePendingImport({
    sessionStore: store,
    attachmentPorts: repo.ports,
    files,
    scopeId: SCOPE,
    now: () => NOW,
    hash: sha256Hex,
  })
  assert.equal(settled.state, 'rolled-back')
  assert.equal(await repo.ports.readMeta(meta.id), undefined, '补齐后才真的撤掉')
  assert.equal(readImportJournal(files).state, 'rolled-back')
  assert.deepEqual([...store.map.keys()], ['s-orig'])
})
