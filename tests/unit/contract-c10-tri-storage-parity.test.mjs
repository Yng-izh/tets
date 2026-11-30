// [layer: unit | 依赖: fake-indexeddb + idb | 耗时: <30s]
// 合同 C10：IDB × SQLite × Fake 三方仓储一致性（08 §5.1–5.2 / 17 §11.2）。
//
// 为什么需要这一份（和已有的三份测试不重复）：
//   · `p3a-fake-repository-contract` / `t4-repository-parity` 只比 **Fake ↔ IDB**；
//   · `w8-11-sqlite-repository-contract` 比 **IDB ↔ SQLite**，但两边各用各的 fixture；
//   · 谁也没做「同一份复合数据同时喂三方、逐字段读回比对」。
//   于是「三方各自的合同用例都绿」其实不能推出「同一份数据在三方读出来一样」——
//   字段口径（null / 缺键 / 时间戳精度 / 顺序）恰恰是最容易各自漂移的地方。
//
// 本文件做的事：
//   1. 一份复合 Fixture：多分支会话树（含 edit/branch）、附件引用计数（含引用归零需 GC）、
//      草稿、设置键值、迁移日志；
//   2. 同一份 Fixture 分别写进 **Fake**（tests/helpers/fake-repository.mjs）、
//      **IDB 替身**（fake-indexeddb + 真实 `src/services/chat/db.ts`）、
//      **SQLite**（W8-11 真约束内存替身）后逐字段读回，断言三方深相等；
//   3. 再把同一份 IDB 数据走一遍 `bridgeMigration`（IDB → SQLite staging），
//      断言 7 项对账全过、`verifyBridgeMigration` ok，且**迁移后的数据仍与 Fake 等价**；
//   4. 每条等价断言都配负向对照（丢字段 / 改时间戳 / 丢原件 / 少一个分支指针必须红，还原必须绿）。
//
// W10-06：本文件从「如实登记三方差异」升级为「零豁免直比」。W9-06 曾把三处不一致机械登记在这里
// （D1 显式 undefined 键、D2 摘要 pinnedAt 的 null、D3 非整数时间戳），登记让差异可见，但
// 「三方行为不同」本身就是缺陷：同一份数据在某一侧读出来的键形状不一样，UI 就会做出不同判断。
// 现在三处各只有一个口径（实现只有 `src/services/chat/storage/integrity.ts` 一处）：
//   D1 显式 undefined 一律**不落盘**（三方都剥，不补 null）；
//   D2 摘要 `pinnedAt` **缺键即未置顶**（null / undefined 都不出键）；
//   D3 时间戳必须是非负整数毫秒，非整数**三方一致失败关闭**（抛同一个 StorageIntegrityError）。
// 因此 C10-PARITY-4 / C10-PARITY-5 不再有任何「这一侧可以不同」的豁免，也不再靠 JSON 归一化凑相等。
//
// 场地照实写（不含「大概」）：
//   · SQLite 侧是**内存 SQL 替身**（`memoryDriver.ts`），不是真 SQLite：真机驱动属 W8-16/W8-17，
//     本文件不含任何真机结论（真机 / 掉电 / 磁盘满 / 并发进程 = NOT_RUN）。
//   · 桥接迁移的 staging 是**建在同一份内存 SQL 替身上的真表**（真主键 / 真事务回滚 / 按主键 upsert），
//     仍然不是真机 SQLite 文件。
//   · 「IDB 替身」是 fake-indexeddb（真 IDB 语义：事务、keyPath、版本升级），不是真 WebView。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/contract-c10-tri-storage-parity.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { makeFakeRepo } from '../helpers/fake-repository.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

// db.ts 走裸 `.ts` 说明符（与 t4-repository-parity 同一口子：hook 已把 `.js` 解析到 `.ts`）。
const idbModule = await import('../../src/services/chat/db.ts')
const sqliteDriverModule = await loadTsModule('src/infrastructure/storage/sqlite/driver.ts')
const sqliteMemoryDriverModule = await loadTsModule('src/infrastructure/storage/sqlite/memoryDriver.ts')
const sqliteSchema = await loadTsModule('src/infrastructure/storage/sqlite/schema.ts')
const sqliteRepositoryModule = await loadTsModule('src/infrastructure/storage/sqlite/repository.ts')
const bridge = await loadTsModule('src/infrastructure/storage/bridgeMigration/index.ts')
const integrity = await loadTsModule('src/services/chat/storage/integrity.ts')

const { createMemorySqliteDriver } = sqliteMemoryDriverModule
const { applySqliteSchema } = sqliteSchema
const { createSqliteSessionRepository, SQLITE_SESSION_REPOSITORY_CAPABILITIES } = sqliteRepositoryModule
const { isSqliteError } = sqliteDriverModule
/**
 * 三方共用的失败类（D3）：定义在 `storage/integrity.ts`，SQLite 适配器只是再导出一次。
 * 仍然是 `sqliteRepositoryModule.StorageIntegrityError` 这一个类对象 —— 三方各抛各的类就等于三方不一致，
 * 下方 `C10-PARITY-4` 用 `instanceof` 钉住这件事。
 */
const { StorageIntegrityError } = sqliteRepositoryModule

// ───────────────────────── 时间刻度与 fixture ─────────────────────────

/**
 * 时间戳刻意取 13 位毫秒（1.7e12），**远大于 2^32（4.29e9）**：
 * 任何「折成 32 位」或「按秒截断」的实现都会在这里掉精度，等价断言当场变红。
 * 也刻意带非整百的毫秒尾数（123 / 457 / 981），避免「按秒对齐」的实现在整秒上蒙对。
 */
const T0 = 1_700_000_000_123
const T1 = 1_700_000_001_457
const T2 = 1_700_000_002_981

/** 附件原件（字节内容确定性生成，便于逐字节比对；长度与元数据里的 size 一致）。 */
const FIXTURE_FILES = Object.freeze([
  Object.freeze({ id: 'f-shared', mimeType: 'image/png', bytes: Object.freeze([137, 80, 78, 71, 11]) }),
  Object.freeze({ id: 'f-pdf', mimeType: 'application/pdf', bytes: Object.freeze([37, 80, 68, 70, 45, 49, 46, 55]) }),
  Object.freeze({ id: 'f-gc', mimeType: 'text/plain', bytes: Object.freeze([104, 105]) }),
])

const fileSpecOf = (id) => {
  const spec = FIXTURE_FILES.find((file) => file.id === id)
  assert.ok(spec !== undefined, `fixture 里没有附件 ${id}`)
  return spec
}

/** 附件元数据（消息 `files` 数组里的那一份）。同一个 id 每次产出同一份内容。 */
const attachment = (id) => {
  const spec = fileSpecOf(id)
  return {
    id,
    serverId: id === 'f-pdf' ? 'srv-7' : null,
    name: `${id}.bin`,
    size: spec.bytes.length,
    isImage: spec.mimeType.startsWith('image/'),
    mimeType: spec.mimeType,
  }
}

/**
 * 复合 Fixture。
 *
 * 刻意的五种形状（每一种都对应一类真实漂移面）：
 *   1. **多分支会话树 + edit/branch**：`u1 → {a1, a2}`、`a2 → {u2, u2b}`、`u2b → a3`，
 *      `selectedChildId` 指向真正的子节点（`u1→a2`、`a2→u2b`），会话级 `branchOf` 指向前一会话
 *      （v2 形状 `{ sessionId, messageId }`：仓储按它拆 `branch_of_session_id` / `branch_of_message_id` 两列）；
 *   2. **附件引用计数 2**：`f-shared` 同时被 `sess-edit/u1` 与 `sess-b/b1` 引用（只存一份原件）；
 *   3. **附件引用计数 1**：`f-pdf` 只被 `sess-edit/u2b` 引用；
 *   4. **附件引用计数 0 需 GC**：`f-gc` 只被 `sess-gc/g1` 引用 —— 删掉该会话后必须全网消失；
 *   5. **null 与未知字段**：`parentId: null`、`model: null`、`usage: null`、`serverId: null`，
 *      以及会话级 / 消息级 / 块级未知字段（C06：不认识也得原样往返）。
 */
const makeFixture = () => ({
  sessions: [
    {
      id: 'sess-edit',
      title: '分支与编辑 🙂',
      createdAt: T0,
      updatedAt: T1,
      pinnedAt: T2,
      rootMessageId: 'u1',
      futureSessionField: { nested: [1, 'x', null] },
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: '第一个问题（带 emoji 🙂 与换行\\n的多行正文）',
          files: [attachment('f-shared')],
          createdAt: T0 + 10,
          parentId: null,
          selectedChildId: 'a2',
        },
        {
          id: 'a1',
          role: 'assistant',
          createdAt: T0 + 20,
          model: 'deepseek-chat',
          prefix: false,
          status: 'done',
          parentId: 'u1',
          blocks: [
            { type: 'thinking', thinking: '先想一想', signature: 'sig-1', startedAt: T0 + 21, endedAt: T0 + 30 },
            { type: 'text', text: '答案：你好 🙂', isTemplate: false },
          ],
          usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
        },
        {
          id: 'a2',
          role: 'assistant',
          createdAt: T0 + 40,
          model: 'deepseek-reasoner',
          prefix: false,
          status: 'stopped',
          parentId: 'u1',
          selectedChildId: 'u2b',
          stopReason: 'end_turn',
          blocks: [{ type: 'text', text: '分支甲的答案', isTemplate: false }],
          futureMsgField: 'keep',
        },
        {
          id: 'u2',
          role: 'user',
          content: '问题二（旧版本）',
          files: [],
          createdAt: T0 + 50,
          parentId: 'a2',
        },
        {
          id: 'u2b',
          role: 'user',
          content: '问题二（编辑后）',
          files: [attachment('f-shared'), attachment('f-pdf')],
          createdAt: T0 + 60,
          parentId: 'a2',
          selectedChildId: 'a3',
        },
        {
          id: 'a3',
          role: 'assistant',
          createdAt: T0 + 70,
          model: null,
          prefix: false,
          status: 'error',
          parentId: 'u2b',
          error: { kind: 'upload', message: '失败', retryable: true },
          blocks: [
            { type: 'text', text: '', isTemplate: false },
            { type: 'future_block', payload: { a: 1 } },
          ],
          usage: null,
        },
      ],
    },
    {
      id: 'sess-b',
      title: '第二章（共用附件）',
      createdAt: T1,
      updatedAt: T1 + 850,
      messages: [
        {
          id: 'b1',
          role: 'user',
          content: '继续',
          files: [attachment('f-shared')],
          createdAt: T1 + 810,
          parentId: null,
        },
        {
          id: 'b2',
          role: 'assistant',
          createdAt: T1 + 820,
          model: 'deepseek-chat',
          prefix: true,
          status: 'done',
          parentId: 'b1',
          blocks: [{ type: 'text', text: '好', isTemplate: false }],
        },
      ],
    },
    {
      id: 'sess-gc',
      title: '独占附件的会话（删掉后 f-gc 引用归零）',
      createdAt: T2,
      updatedAt: T2 + 50,
      // v2 形状（W14-08 / 上游 #831）：`branchOf` 是对象，不是 v1 的会话 id 字符串。
      branchOf: { sessionId: 'sess-b', messageId: 'b2' },
      messages: [
        {
          id: 'g1',
          role: 'user',
          content: '带一个独占附件',
          files: [attachment('f-gc')],
          createdAt: T2 + 10,
          parentId: null,
        },
      ],
    },
  ],
  /** 只有 SQLite 一侧有表的三个持久化面（08 §5.1 的 drafts / settings / migration_journal）。 */
  drafts: [
    { draftKey: '', sessionId: null, text: '新对话草稿 🙂', attachments: [], updatedAt: T1 },
    {
      draftKey: 'sess-b',
      sessionId: 'sess-b',
      text: '会话草稿',
      attachments: [{ id: 'f-pdf', name: 'notes.pdf' }],
      updatedAt: T2,
    },
  ],
  settings: [
    { key: 'chat-demo:theme-preference', value: 'dark', isDefault: false, updatedAt: T1 },
    { key: 'chat-demo:locale', value: 'zh-CN', isDefault: true, updatedAt: T1 },
    { key: 'chat-demo:thinking-display', value: 'purple', isDefault: false, updatedAt: T1 },
    { key: 'chat-demo:future-setting', value: 'raw-value', isDefault: false, updatedAt: T2 },
  ],
  /** 一条「已提交」的迁移日志行：字段与 migration_journal 的 CHECK 一一对应。 */
  journalRow: {
    attemptId: 'attempt-c10-1',
    fromVersion: 12,
    toVersion: 15,
    phase: 'committed',
    outcome: 'succeeded',
    failure: null,
    lastCompletedStep: 'commit-staging',
    startedAt: T0,
    updatedAt: T2,
  },
})

const sessionFileIds = (session) => [
  ...new Set(
    session.messages.flatMap((message) => (message.role === 'user' ? message.files.map((file) => file.id) : [])),
  ),
]

/** 会话里被引用的原件 → `StoredFile`（每次现造 Blob：不把同一份可变对象借给三个后端）。 */
const storedFilesOf = (session) =>
  sessionFileIds(session).map((id) => {
    const spec = fileSpecOf(id)
    return { id, blob: new Blob([Uint8Array.from(spec.bytes)], { type: spec.mimeType }) }
  })

// ───────────────────────── 逐字段比对工具 ─────────────────────────

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isPlainRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 逐路径审计两个值。
 *
 * 为什么不用「先归一化再 deepEqual」：归一化（例如把 undefined 抹成 null、把缺失键补成 null）
 * 会**把要测的差异抹平**，于是断言永远绿。这里反过来：先按路径列出每一处差异（含键存在性、
 * null vs 缺失 vs undefined、类型、数值），没有差异再落一次 deepEqual 兜底。
 */
const auditDiff = (left, right, path = '', out = []) => {
  if (Object.is(left, right)) {
    return out
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      out.push({ path, kind: 'type', left: typeof left, right: typeof right })
      return out
    }
    if (left.length !== right.length) {
      out.push({ path: `${path}.length`, kind: 'array-length', left: left.length, right: right.length })
    }
    const shared = Math.min(left.length, right.length)
    for (let index = 0; index < shared; index += 1) {
      auditDiff(left[index], right[index], `${path}[${index}]`, out)
    }
    return out
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      const inLeft = hasOwn(left, key)
      const inRight = hasOwn(right, key)
      if (!inLeft || !inRight) {
        out.push({
          path: `${path}.${key}`,
          kind: 'key-presence',
          left: inLeft ? left[key] : '<缺键>',
          right: inRight ? right[key] : '<缺键>',
        })
        continue
      }
      auditDiff(left[key], right[key], `${path}.${key}`, out)
    }
    return out
  }
  out.push({ path, kind: 'value', left, right })
  return out
}

const describeDiffs = (diffs) => JSON.stringify(diffs.slice(0, 4), null, 0)

/** 三方（Fake / IDB / SQLite）逐字段等价：先路径审计（能报出 null / 缺键 / 类型），再深相等。 */
const assertTripleEqual = (label, [fakeValue, idbValue, sqliteValue]) => {
  const fakeVsIdb = auditDiff(fakeValue, idbValue)
  assert.deepEqual(fakeVsIdb, [], `${label}：Fake ↔ IDB 有差异 —— ${describeDiffs(fakeVsIdb)}`)
  const idbVsSqlite = auditDiff(idbValue, sqliteValue)
  assert.deepEqual(idbVsSqlite, [], `${label}：IDB ↔ SQLite 有差异 —— ${describeDiffs(idbVsSqlite)}`)
  const fakeVsSqlite = auditDiff(fakeValue, sqliteValue)
  assert.deepEqual(fakeVsSqlite, [], `${label}：Fake ↔ SQLite 有差异 —— ${describeDiffs(fakeVsSqlite)}`)
  assert.deepEqual(fakeValue, idbValue, `${label}：Fake ↔ IDB 深相等`)
  assert.deepEqual(idbValue, sqliteValue, `${label}：IDB ↔ SQLite 深相等`)
}

const byId = (list) => [...list].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))

// ───────────────────────── 三个后端 ─────────────────────────

const IDB_STORES_TO_CLEAR = ['sessions', 'sessionSummaries', 'files', 'appAssets', 'sessionsStaging', 'filesStaging']

/**
 * 清空真实 db.ts 用的那个 IDB 库（独立连接，不动 db.ts 缓存的连接；与 t4-repository-parity 同法）。
 * 每个用例都要一份干净库，否则「上一条用例留下的会话」会混进摘要比对。
 */
const freshIdb = async () => {
  await idbModule.loadSessionSummaries() // 触发 db.ts 建库（v12）
  const { openDB } = await import('idb')
  const raw = await openDB('chat-demo')
  for (const store of IDB_STORES_TO_CLEAR) {
    if (raw.objectStoreNames.contains(store)) {
      await raw.clear(store)
    }
  }
  raw.close()
  return idbModule
}

const sha256Hex = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

/** 每个用例一份全新的 SQLite 空库（含 08 §5.1 的 15 张表 + 引用关系 + 版本登记）。 */
const freshSqlite = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  const repo = createSqliteSessionRepository(driver, {
    hasher: async (bytes) => sha256Hex(bytes),
    now: () => T1,
  })
  return { driver, repo }
}

/**
 * 三方后端。fake 用 `'fixed'`：内存 fake 的默认实现登记了已知缺陷 `KD-FILE-ORPHAN-ON-REPLACE`
 * （整会话替换后不清理旧原件），IDB 那条已由 W4-D 修好、SQLite 一上来就是跨会话引用计数清理。
 * **等价断言只对「已修复的 fake」成立**；默认 fake 的差异单独在 `C10-GC-2` 里如实断言。
 */
const makeBackends = async () => {
  const fixture = makeFixture()
  const fake = makeFakeRepo('fixed')
  const idb = await freshIdb()
  const sqlite = await freshSqlite()
  return { fixture, fake, idb, sqlite: sqlite.repo, driver: sqlite.driver }
}

/** 同一份 Fixture 写进三方（每个后端各自现造 Blob，避免共享可变对象）。 */
const seedAll = async ({ fixture, fake, idb, sqlite }) => {
  for (const session of fixture.sessions) {
    await fake.saveSession(structuredClone(session), storedFilesOf(session))
    await idb.saveSession(structuredClone(session), storedFilesOf(session))
    await sqlite.saveSession(structuredClone(session), storedFilesOf(session))
  }
}

/** 逐字段读回：详情 / 摘要 / 原件字节（不存在的原件记为 null，与「读到空 Blob」区分开）。 */
const readBack = async (repo, ids, fileIds) => {
  const sessions = {}
  for (const id of ids) {
    sessions[id] = await repo.loadSession(id)
  }
  const files = {}
  for (const id of fileIds) {
    const blob = await repo.loadFile(id)
    if (blob === undefined) {
      files[id] = null
    } else {
      files[id] = { type: blob.type, bytes: [...new Uint8Array(await blob.arrayBuffer())] }
    }
  }
  return { sessions, summaries: await repo.loadSessionSummaries(), files }
}

const readTriple = async (backends, ids, fileIds) => ({
  fake: await readBack(backends.fake, ids, fileIds),
  idb: await readBack(backends.idb, ids, fileIds),
  sqlite: await readBack(backends.sqlite, ids, fileIds),
})

// ───────────────────────── 1. 三方逐字段等价（主用例）─────────────────────────

test('C10-PARITY-1 | 同一份复合 Fixture 写进三方：详情/摘要/原件逐字段 100% 等价，且等于原值', async () => {
  const backends = await makeBackends()
  const { fixture } = backends
  await seedAll(backends)

  const ids = fixture.sessions.map((session) => session.id)
  const fileIds = FIXTURE_FILES.map((file) => file.id)
  const triple = await readTriple(backends, ids, fileIds)

  for (const session of fixture.sessions) {
    const expected = structuredClone(session)
    assertTripleEqual(`会话 ${session.id}`, [
      triple.fake.sessions[session.id],
      triple.idb.sessions[session.id],
      triple.sqlite.sessions[session.id],
    ])
    // 三方都等于**原值**（不是三方一起漂到同一个错值上）。
    assert.deepEqual(triple.fake.sessions[session.id], expected, `Fake 读回的 ${session.id} 必须等于原值`)
    assert.deepEqual(triple.idb.sessions[session.id], expected, `IDB 读回的 ${session.id} 必须等于原值`)
    assert.deepEqual(triple.sqlite.sessions[session.id], expected, `SQLite 读回的 ${session.id} 必须等于原值`)
    // 消息顺序（分支兄弟的先后是分支语义的一部分）：三方都必须保持 fixture 的数组顺序。
    const wantedOrder = session.messages.map((message) => message.id)
    for (const [name, value] of Object.entries(triple)) {
      assert.deepEqual(
        value.sessions[session.id].messages.map((message) => message.id),
        wantedOrder,
        `${name} 的 ${session.id} 消息顺序必须与 fixture 一致`,
      )
    }
  }

  // 摘要按集合比（顺序口径三方不同，见 C10-PARITY-3）。
  assertTripleEqual('摘要集合', [
    byId(triple.fake.summaries),
    byId(triple.idb.summaries),
    byId(triple.sqlite.summaries),
  ])
  // 原件字节逐字节相等。
  assertTripleEqual('原件字节', [triple.fake.files, triple.idb.files, triple.sqlite.files])
  for (const file of FIXTURE_FILES) {
    for (const [name, value] of Object.entries(triple)) {
      assert.deepEqual(value.files[file.id].bytes, [...file.bytes], `${name} 的 ${file.id} 字节必须逐字节一致`)
      assert.equal(value.files[file.id].type, file.mimeType, `${name} 的 ${file.id} MIME 必须保留`)
    }
  }

  // 三方能力声明必须逐字一致（不一致就意味着「三方同一套用例」这个前提已经不成立）。
  assert.deepEqual(
    Object.keys(SQLITE_SESSION_REPOSITORY_CAPABILITIES).sort(),
    ['revision', 'summaryOrder', 'transactions', 'writeConflict'],
  )
  assert.equal(SQLITE_SESSION_REPOSITORY_CAPABILITIES.summaryOrder, 'id-asc')
})

// ───────────────────────── 2. 附件引用计数 ─────────────────────────

test('C10-PARITY-2 | 附件引用计数：共用原件只存一份、计数 1 与 2 三方一致，字节与 sha256 同源', async () => {
  const backends = await makeBackends()
  await seedAll(backends)

  // 三方都能读到三个原件（两个被引用、一个只被 sess-gc 引用）。
  for (const id of ['f-shared', 'f-pdf', 'f-gc']) {
    assert.notEqual(await backends.fake.loadFile(id), undefined, `Fake 缺原件 ${id}`)
    assert.notEqual(await backends.idb.loadFile(id), undefined, `IDB 缺原件 ${id}`)
    assert.notEqual(await backends.sqlite.loadFile(id), undefined, `SQLite 缺原件 ${id}`)
  }

  // SQLite 侧把引用关系规范化成三张表：共用附件只有一行元数据、一行原件，引用关系两行。
  const metaRows = await (await backends.driver.prepare('SELECT id FROM attachment_meta ORDER BY id')).all()
  assert.deepEqual(metaRows.map((row) => row.id), ['f-gc', 'f-pdf', 'f-shared'], '三个附件各一行元数据')
  const objectRows = await (await backends.driver.prepare('SELECT attachment_id FROM file_objects ORDER BY attachment_id')).all()
  assert.deepEqual(objectRows.map((row) => row.attachment_id), ['f-gc', 'f-pdf', 'f-shared'], '原件也是一份')
  const refRows = await (
    await backends.driver.prepare('SELECT session_id, attachment_id FROM message_attachments ORDER BY session_id, attachment_id')
  ).all()
  assert.deepEqual(
    refRows.map((row) => `${row.session_id}/${row.attachment_id}`),
    ['sess-b/f-shared', 'sess-edit/f-pdf', 'sess-edit/f-shared', 'sess-edit/f-shared', 'sess-gc/f-gc'],
    '引用关系逐行列出（f-shared 在 sess-edit 内被两条消息引用 → 两行）',
  )

  // IDB 侧只有一份原件（files store 按 id 存，共用引用不会复制字节）。
  const { openDB } = await import('idb')
  const raw = await openDB('chat-demo')
  const idbFiles = await raw.getAllKeys('files')
  raw.close()
  assert.deepEqual([...idbFiles].sort(), ['f-gc', 'f-pdf', 'f-shared'], 'IDB 侧原件也是按 id 一份')
})

// ───────────────────────── 3. 排序稳定性 ─────────────────────────

/** 刻意用「插入顺序与 id 升序不同」的 id 序列，才能区分两种口径（两张表分别验一遍）。 */
test('C10-PARITY-3 | 排序稳定性：摘要按能力声明（IDB/SQLite=id-asc、Fake=插入序），消息顺序三方一致', async () => {
  const backends = await makeBackends()
  const order = ['sess-edit', 'sess-gc', 'sess-b']
  const backendsFixture = backends.fixture
  for (const id of order) {
    const session = backendsFixture.sessions.find((candidate) => candidate.id === id)
    await backends.fake.saveSession(structuredClone(session), storedFilesOf(session))
    await backends.idb.saveSession(structuredClone(session), storedFilesOf(session))
    await backends.sqlite.saveSession(structuredClone(session), storedFilesOf(session))
  }

  const fakeOrder = (await backends.fake.loadSessionSummaries()).map((summary) => summary.id)
  const idbOrder = (await backends.idb.loadSessionSummaries()).map((summary) => summary.id)
  const sqliteOrder = (await backends.sqlite.loadSessionSummaries()).map((summary) => summary.id)

  // 集合三方一致（不重不漏）。
  const sorted = [...order].sort()
  assert.deepEqual([...fakeOrder].sort(), sorted, 'Fake 摘要集合')
  assert.deepEqual([...idbOrder].sort(), sorted, 'IDB 摘要集合')
  assert.deepEqual([...sqliteOrder].sort(), sorted, 'SQLite 摘要集合')

  // 顺序口径：声明了 id-asc 的必须真的升序（能力声明不是注释）。
  assert.deepEqual(idbOrder, sorted, 'IDB 声明 summaryOrder=id-asc → 实测必须升序')
  assert.deepEqual(sqliteOrder, sorted, 'SQLite 声明 summaryOrder=id-asc → 实测必须升序')
  assert.deepEqual(fakeOrder, order, '内存 fake 声明 unspecified → 实测就是插入序（调用方须自行排序）')
  assert.notDeepEqual(fakeOrder, sorted, '这条 fixture 下插入序必须与升序不同，否则本用例没有鉴别力')

  // 消息顺序（含分支兄弟 u2 → u2b）三方都必须保持 fixture 顺序。
  for (const id of order) {
    const wanted = backendsFixture.sessions.find((candidate) => candidate.id === id).messages.map((message) => message.id)
    for (const [name, repo] of [
      ['Fake', backends.fake],
      ['IDB', backends.idb],
      ['SQLite', backends.sqlite],
    ]) {
      const loaded = await repo.loadSession(id)
      assert.deepEqual(loaded.messages.map((message) => message.id), wanted, `${name} 的 ${id} 消息顺序`)
    }
  }
})

// ───────────────────────── 4. 时间戳精度 ─────────────────────────

test('C10-PARITY-4 | 时间戳精度：毫秒级 13 位数值逐位相等；非整数时间戳三方一致失败关闭（D3）', async () => {
  const backends = await makeBackends()
  await seedAll(backends)

  const session = backends.fixture.sessions[0]
  for (const [name, repo] of [
    ['Fake', backends.fake],
    ['IDB', backends.idb],
    ['SQLite', backends.sqlite],
  ]) {
    const loaded = await repo.loadSession(session.id)
    assert.equal(loaded.createdAt, T0, `${name} 的会话 createdAt 必须逐位相等（不许折成秒/32 位）`)
    assert.equal(loaded.updatedAt, T1, `${name} 的会话 updatedAt 必须逐位相等`)
    assert.equal(loaded.pinnedAt, T2, `${name} 的 pinnedAt 必须逐位相等`)
    assert.ok(loaded.createdAt > 2 ** 32, `${name} 的 timestamp 必须大于 2^32，否则本断言没有鉴别力`)
    assert.equal(loaded.messages[0].createdAt, T0 + 10, `${name} 的消息 createdAt 必须逐位相等`)
    // 毫秒尾数保留（不是整秒）。
    assert.equal(loaded.createdAt % 1000, 123, `${name} 的毫秒尾数必须保留`)
  }
  const sqliteSummaries = await backends.sqlite.loadSessionSummaries()
  const pinned = sqliteSummaries.find((summary) => summary.id === session.id)
  assert.equal(pinned.pinnedAt, T2, 'SQLite 摘要里的 pinnedAt 也必须逐位相等')

  // ── 负向对照（D3）：非整数时间戳**三方一致失败关闭** ──
  // 以前只有 SQLite 拒（列是 INTEGER），Fake / IDB 原样收下 T0 + 0.5 —— 同一份数据在某一侧合法、
  // 另一侧非法，问题只会在「迁移到 SQLite」时才爆出来。现在三方走同一个校验（integrity.ts）。
  const floatSession = {
    id: 'sess-float',
    title: '非整数时间戳',
    createdAt: T0 + 0.5,
    updatedAt: T1,
    messages: [],
  }
  for (const [name, repo] of [
    ['Fake', backends.fake],
    ['IDB', backends.idb],
    ['SQLite', backends.sqlite],
  ]) {
    await assert.rejects(
      repo.saveSession({ ...floatSession }),
      (error) => {
        assert.equal(
          error instanceof StorageIntegrityError,
          true,
          `${name} 必须抛 storage/integrity.ts 里的那个 StorageIntegrityError（不是各自定义的同名类）`,
        )
        assert.equal(error.name, 'StorageIntegrityError', `${name} 的错误名必须一致`)
        assert.match(String(error.message), /createdAt/, `${name} 的错误信息必须点名是哪一列/哪一字段`)
        return true
      },
      `${name} 必须拒收非整数时间戳（宁可红，也不要静默截断成 T0）`,
    )
    // 失败关闭 = 库里什么都没留下（不是「留了半行」）。
    assert.equal(await repo.loadSession('sess-float'), undefined, `${name} 被拒的会话不能留下任何行`)
    assert.deepEqual(
      (await repo.loadSessionSummaries()).filter((summary) => summary.id === 'sess-float'),
      [],
      `${name} 被拒的会话也不能留下摘要`,
    )
  }

  // 消息级时间戳同样是三方的同一道门（不是「只校验会话头」）。
  const floatMessage = {
    id: 'sess-float-message',
    title: '非整数消息时间戳',
    createdAt: T0,
    updatedAt: T1,
    messages: [{ id: 'm1', role: 'user', content: 'x', files: [], createdAt: T0 + 0.25, parentId: null }],
  }
  for (const [name, repo] of [
    ['Fake', backends.fake],
    ['IDB', backends.idb],
    ['SQLite', backends.sqlite],
  ]) {
    await assert.rejects(
      repo.saveSession(structuredClone(floatMessage)),
      (error) => error instanceof StorageIntegrityError,
      `${name} 必须拒收非整数的消息级 createdAt`,
    )
  }

  // 还原（必须绿）：同一个会话把时间戳改回整数 → 三方都收下并逐位读回。
  const fixedSession = { ...floatSession, createdAt: T0 }
  for (const [name, repo] of [
    ['Fake', backends.fake],
    ['IDB', backends.idb],
    ['SQLite', backends.sqlite],
  ]) {
    await repo.saveSession(structuredClone(fixedSession))
    assert.equal(
      (await repo.loadSession('sess-float')).createdAt,
      T0,
      `${name}：整数时间戳必须正常写入（证明上方的拒收来自非整数，而不是把这条路径全堵死）`,
    )
  }
})

// ───────────────────────── 5. null / 缺键 / 显式 undefined ─────────────────────────

test('C10-PARITY-5 | 显式 undefined 不落盘、可选字段缺键即未置顶：三方零豁免直比（D1/D2）', async () => {
  const backends = await makeBackends()
  /**
   * 三份刻意构造的输入，合起来把 D1 / D2 的正反两面都钉住：
   *  · `edge`：显式 `undefined` 键（一条消息的 `stopReason`、另一条的 `usage`）+ 显式 `null`
   *    （会话 `pinnedAt` / `rootMessageId`、助手 `model`）—— 前者必须消失，后者必须留着；
   *  · `control`：**同样的键位换成真实取值** —— 三方都必须原样保留（证明 D1 不是「把这些字段一律丢了」）；
   *  · `noPin`：会话上根本没有 `pinnedAt` 这个属性 —— 摘要同样不出键。
   */
  const edge = {
    id: 'sess-edge',
    title: 'null 与显式 undefined',
    createdAt: T0,
    updatedAt: T1,
    pinnedAt: null,
    rootMessageId: null,
    messages: [
      { id: 'e1', role: 'user', content: 'x', files: [], createdAt: T0, parentId: null, stopReason: undefined },
      {
        id: 'e2',
        role: 'assistant',
        createdAt: T1,
        model: null,
        prefix: false,
        status: 'done',
        parentId: 'e1',
        blocks: [{ type: 'text', text: 'y', isTemplate: false }],
        usage: undefined,
      },
    ],
  }
  const control = {
    id: 'sess-control',
    title: '同样的键位换成真实取值',
    createdAt: T0,
    updatedAt: T1,
    pinnedAt: T2,
    rootMessageId: 'c1',
    messages: [
      { id: 'c1', role: 'user', content: 'x', files: [], createdAt: T0, parentId: null, stopReason: 'end_turn' },
      {
        id: 'c2',
        role: 'assistant',
        createdAt: T1,
        model: 'deepseek-chat',
        prefix: false,
        status: 'done',
        parentId: 'c1',
        blocks: [{ type: 'text', text: 'y', isTemplate: false }],
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      },
    ],
  }
  const noPin = { id: 'sess-nopin', title: '从未置顶', createdAt: T0, updatedAt: T1, messages: [] }

  for (const repo of [backends.fake, backends.idb, backends.sqlite]) {
    await repo.saveSession(structuredClone(edge))
    await repo.saveSession(structuredClone(control))
    await repo.saveSession(structuredClone(noPin))
  }

  const detailOf = async (repo, id) => await repo.loadSession(id)
  const tripleDetail = async (id) => [
    await detailOf(backends.fake, id),
    await detailOf(backends.idb, id),
    await detailOf(backends.sqlite, id),
  ]
  const [fakeDetail, idbDetail, sqliteDetail] = await tripleDetail('sess-edge')

  // ① `null` 是**真实取值**：会话级 pinnedAt / rootMessageId、消息级 model 三方都保留成 null（不是缺键）。
  //    （详情的第一要求是 payload 保真往返：存进去是 null，读回来就得是 null。）
  for (const [name, detail] of [
    ['Fake', fakeDetail],
    ['IDB', idbDetail],
    ['SQLite', sqliteDetail],
  ]) {
    assert.equal(hasOwn(detail, 'pinnedAt'), true, `${name} 必须保留显式 pinnedAt 键`)
    assert.equal(detail.pinnedAt, null, `${name} 的 pinnedAt 必须是 null`)
    assert.equal(hasOwn(detail, 'rootMessageId'), true, `${name} 必须保留 rootMessageId 键`)
    assert.equal(detail.rootMessageId, null, `${name} 的 rootMessageId 必须是 null`)
    assert.equal(detail.messages[1].model, null, `${name} 的 assistant.model 必须是 null`)
  }

  // ② D1：显式 `undefined` 的值**不落盘** —— 三方读回都**不含**这个键（不是「含 undefined」，也不是「补成 null」）。
  for (const [name, detail] of [
    ['Fake', fakeDetail],
    ['IDB', idbDetail],
    ['SQLite', sqliteDetail],
  ]) {
    assert.equal(hasOwn(detail.messages[0], 'stopReason'), false, `${name} 不许把显式 undefined 落成键`)
    assert.equal(detail.messages[0].stopReason, undefined, `${name} 读回时也不许补出别的值`)
    assert.equal(hasOwn(detail.messages[0], 'stopReason'), false, `${name}：缺键就是缺键，不是 null`)
    assert.equal(hasOwn(detail.messages[1], 'usage'), false, `${name} 的 usage: undefined 同样不许落盘`)
  }
  // 零豁免直比：不再需要「按 JSON 语义归一后」再比 —— 三方详情**原样**逐字段完全相同。
  assertTripleEqual('edge 会话详情（零豁免：含 undefined 键形状）', [fakeDetail, idbDetail, sqliteDetail])

  // 反向对照（必须绿）：同样的键位换成真实取值 → 三方都保留，且值逐位相等。
  const [fakeControl, idbControl, sqliteControl] = await tripleDetail('sess-control')
  for (const [name, detail] of [
    ['Fake', fakeControl],
    ['IDB', idbControl],
    ['SQLite', sqliteControl],
  ]) {
    assert.equal(hasOwn(detail.messages[0], 'stopReason'), true, `${name} 必须保留真实的 stopReason 键`)
    assert.equal(detail.messages[0].stopReason, 'end_turn', `${name} 的 stopReason 必须原值往返`)
    assert.equal(hasOwn(detail.messages[1], 'usage'), true, `${name} 必须保留真实的 usage 键`)
    assert.deepEqual(
      detail.messages[1].usage,
      { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      `${name} 的 usage 必须逐字段往返`,
    )
  }
  assertTripleEqual('control 会话详情（零豁免）', [fakeControl, idbControl, sqliteControl])

  // ③ D2：摘要的 `pinnedAt` 是「缺键即未置顶」—— null / undefined 三方**都不出键**；数字三方都出键。
  //    为什么必须剥掉 null：列表 UI 用 `'pinnedAt' in summary` / `!== undefined` 判定置顶，
  //    留一个 `pinnedAt: null` 会被读成「置顶于 null」（未置顶的会话被画上置顶图标、排序挪到最上面）。
  const summariesOf = async (repo) => new Map((await repo.loadSessionSummaries()).map((summary) => [summary.id, summary]))
  const fakeSummaries = await summariesOf(backends.fake)
  const idbSummaries = await summariesOf(backends.idb)
  const sqliteSummaries = await summariesOf(backends.sqlite)
  for (const [name, summaries] of [
    ['Fake', fakeSummaries],
    ['IDB', idbSummaries],
    ['SQLite', sqliteSummaries],
  ]) {
    assert.equal(hasOwn(summaries.get('sess-edge'), 'pinnedAt'), false, `${name}：pinnedAt=null 不许在摘要里留键`)
    assert.equal(hasOwn(summaries.get('sess-nopin'), 'pinnedAt'), false, `${name}：从未置顶同样不许出键`)
    assert.equal(hasOwn(summaries.get('sess-control'), 'pinnedAt'), true, `${name}：置顶必须出键`)
    assert.equal(summaries.get('sess-control').pinnedAt, T2, `${name}：置顶时间戳必须原值`)
  }
  // 三方摘要集合逐字段相等（含「有没有 pinnedAt 这个键」这件事）。
  assertTripleEqual('摘要集合（含 pinnedAt 键形状）', [
    byId([...fakeSummaries.values()]),
    byId([...idbSummaries.values()]),
    byId([...sqliteSummaries.values()]),
  ])

  // ④ 真的没这个属性：三方一致地不出现（不许凭空造字段）。
  for (const [name, detail] of [
    ['Fake', fakeDetail],
    ['IDB', idbDetail],
    ['SQLite', sqliteDetail],
  ]) {
    assert.equal(hasOwn(detail, 'archiveExtras'), false, `${name} 不该凭空造出 archiveExtras`)
  }
})

// ───────────────────────── 6–7. 引用归零 → GC ─────────────────────────

test('C10-GC-1 | 引用归零：删会话后独占原件三方一起消失，共用原件（计数 1）保留', async () => {
  const backends = await makeBackends()
  await seedAll(backends)

  for (const repo of [backends.fake, backends.idb, backends.sqlite]) {
    await repo.deleteSession('sess-gc')
  }
  const triple = await readTriple(backends, ['sess-edit', 'sess-b'], ['f-shared', 'f-pdf', 'f-gc'])

  for (const [name, value] of Object.entries(triple)) {
    assert.equal(value.sessions['sess-gc'], undefined, `${name} 里 sess-gc 必须消失（返回 undefined，不是空对象）`)
    assert.equal(value.files['f-gc'], null, `${name} 必须在引用归零后清掉独占原件`)
    assert.notEqual(value.files['f-shared'], null, `${name} 必须保留仍被两个会话引用的共用原件`)
    assert.notEqual(value.files['f-pdf'], null, `${name} 必须保留仍被 sess-edit 引用的原件`)
    assert.deepEqual(
      value.summaries.map((summary) => summary.id).sort(),
      ['sess-b', 'sess-edit'],
      `${name} 的摘要里不能留下已删会话`,
    )
  }
  assertTripleEqual('删会话后的详情', [triple.fake.sessions, triple.idb.sessions, triple.sqlite.sessions])
  assertTripleEqual('删会话后的原件', [triple.fake.files, triple.idb.files, triple.sqlite.files])

  // 重复删除 / 删不存在的 id 三方都不抛错（合同 A01 的口径，三方一起钉）。
  for (const repo of [backends.fake, backends.idb, backends.sqlite]) {
    await repo.deleteSession('sess-gc')
    await repo.deleteSession('never-existed')
  }
})

test('C10-GC-2 | 整会话替换后引用归零：修复版 fake / IDB / SQLite 一致清理；默认 fake 的已知缺陷如实断言', async () => {
  const backends = await makeBackends()
  await seedAll(backends)

  // sess-edit 的 u2b 原本引用 f-pdf（计数 1）→ 替换成不带 f-pdf 的版本，引用归零。
  const replaced = structuredClone(backends.fixture.sessions[0])
  replaced.updatedAt = T2
  replaced.messages = replaced.messages.map((message) =>
    message.id === 'u2b' ? { ...message, files: [attachment('f-shared')] } : message,
  )
  for (const repo of [backends.fake, backends.idb, backends.sqlite]) {
    await repo.saveSession(structuredClone(replaced), storedFilesOf(replaced))
  }

  for (const [name, repo] of [
    ['Fake(已修复)', backends.fake],
    ['IDB', backends.idb],
    ['SQLite', backends.sqlite],
  ]) {
    assert.equal(await repo.loadFile('f-pdf'), undefined, `${name} 必须在替换后清掉引用归零的 f-pdf`)
    assert.notEqual(await repo.loadFile('f-shared'), undefined, `${name} 必须保留仍被引用的 f-shared`)
  }

  // 默认（未修复）的 fake：登记在 `FAKE_KNOWN_DEFECTS` 里的 KD-FILE-ORPHAN-ON-REPLACE —— 原件会留下来。
  // 这正是「等价断言必须用已修复的 fake」的原因，也是这条等价断言的负向对照（差异必须能被看见）。
  const defective = makeFakeRepo()
  const defectiveIdb = await freshIdb()
  await defective.saveSession(structuredClone(backends.fixture.sessions[0]), storedFilesOf(backends.fixture.sessions[0]))
  await defectiveIdb.saveSession(
    structuredClone(backends.fixture.sessions[0]),
    storedFilesOf(backends.fixture.sessions[0]),
  )
  await defective.saveSession(structuredClone(replaced), storedFilesOf(replaced))
  await defectiveIdb.saveSession(structuredClone(replaced), storedFilesOf(replaced))
  assert.notEqual(await defective.loadFile('f-pdf'), undefined, '默认 fake 的已知缺陷：替换后原件不清理')
  assert.equal(await defectiveIdb.loadFile('f-pdf'), undefined, 'IDB 已经修好（KD 只存在于 fake 侧）')
  assert.notDeepEqual(
    auditDiff({ has: (await defective.loadFile('f-pdf')) !== undefined }, { has: (await defectiveIdb.loadFile('f-pdf')) !== undefined }),
    [],
    '默认 fake 与 IDB 在这条上必须能被比出差异（否则等价断言没有鉴别力）',
  )
})

// ───────────────────────── 8. 只有 SQLite 一侧有表的三个面 ─────────────────────────

test('C10-SQLITE-ONLY | drafts / settings / migration_journal 往返逐字段相等 + 约束负控', async () => {
  const backends = await makeBackends()
  const { fixture, driver } = backends
  await seedAll(backends) // 草稿里带着 session_id 外键，先有会话

  // ① 草稿：新对话（draft_key='' / session_id NULL）与会话草稿（draft_key=session_id）各一条。
  const insertDraft = await driver.prepare(
    'INSERT INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
  )
  for (const draft of fixture.drafts) {
    await insertDraft.run([
      draft.draftKey,
      draft.sessionId,
      draft.text,
      JSON.stringify(draft.attachments),
      draft.updatedAt,
      1,
    ])
  }
  // ② 设置键值：显式 / 显式等于缺省 / 脏值 / 未登记键各一条。
  const insertSetting = await driver.prepare(
    'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
  )
  for (const setting of fixture.settings) {
    await insertSetting.run([setting.key, setting.value, setting.isDefault ? 1 : 0, setting.updatedAt, 1])
  }
  // ③ 迁移日志：一条已提交的尝试。
  const insertJournal = await driver.prepare(
    `INSERT INTO migration_journal
      (attempt_id, from_version, to_version, phase, outcome, failure, last_completed_step, started_at, updated_at, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const journal = fixture.journalRow
  await insertJournal.run([
    journal.attemptId,
    journal.fromVersion,
    journal.toVersion,
    journal.phase,
    journal.outcome,
    journal.failure,
    journal.lastCompletedStep,
    journal.startedAt,
    journal.updatedAt,
    1,
  ])

  // 读回逐字段比。
  const draftRows = await (
    await driver.prepare('SELECT draft_key, session_id, text, attachments, updated_at FROM drafts ORDER BY draft_key')
  ).all()
  assert.deepEqual(
    draftRows.map((row) => ({
      draftKey: row.draft_key,
      sessionId: row.session_id,
      text: row.text,
      attachments: JSON.parse(row.attachments),
      updatedAt: row.updated_at,
    })),
    [...fixture.drafts].sort((left, right) => (left.draftKey < right.draftKey ? -1 : 1)),
    '草稿往返必须逐字段相等（含「新对话」的 session_id=NULL 与空 draft_key）',
  )

  const settingRows = await (await driver.prepare('SELECT key, value, is_default, updated_at FROM settings ORDER BY key')).all()
  assert.deepEqual(
    settingRows.map((row) => ({ key: row.key, value: row.value, isDefault: row.is_default === 1, updatedAt: row.updated_at })),
    [...fixture.settings].sort((left, right) => (left.key < right.key ? -1 : 1)),
    '设置键值往返必须逐字段相等（is_default 保留「显式等于缺省」这一事实）',
  )

  const journalRead = await (
    await driver.prepare(
      `SELECT attempt_id, from_version, to_version, phase, outcome, failure, last_completed_step, started_at, updated_at
         FROM migration_journal WHERE attempt_id = ?`,
    )
  ).get([journal.attemptId])
  assert.deepEqual(
    {
      attemptId: journalRead.attempt_id,
      fromVersion: journalRead.from_version,
      toVersion: journalRead.to_version,
      phase: journalRead.phase,
      outcome: journalRead.outcome,
      failure: journalRead.failure,
      lastCompletedStep: journalRead.last_completed_step,
      startedAt: journalRead.started_at,
      updatedAt: journalRead.updated_at,
    },
    journal,
    '迁移日志往返必须逐字段相等',
  )

  // 负向对照 1：phase='failed' 而不写原因 → CHECK 必须拒（否则事后无法判断为什么失败）。
  await assert.rejects(
    insertJournal.run(['attempt-bad-1', 12, 15, 'failed', 'failed', null, null, T0, T1, 1]),
    (error) => isSqliteError(error, 'constraint-check'),
    'phase=failed 且 failure 为空必须被 CHECK 拒',
  )
  // 负向对照 2：会话草稿指向不存在的会话 → 外键必须拒（孤儿草稿没有任何界面入口）。
  const orphanDraft = await driver.prepare(
    'INSERT INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
  )
  await assert.rejects(
    orphanDraft.run(['ghost-session', 'ghost-session', 'x', '[]', T1, 1]),
    (error) => isSqliteError(error, 'constraint-foreign-key'),
    '草稿的 session_id 外键必须拦悬空引用',
  )
  // 负向对照 3：to_version < from_version → CHECK 必须拒（反向迁移不是「迁移」）。
  await assert.rejects(
    insertJournal.run(['attempt-bad-2', 15, 12, 'committed', 'succeeded', null, null, T0, T1, 1]),
    (error) => isSqliteError(error, 'constraint-check'),
    'to_version 小于 from_version 必须被 CHECK 拒',
  )

  // 这三张表今天**只有** SQLite 一侧有接口：Fake / IDB 仓储都不提供，因此不存在「三方等价」可言。
  // 这条断言是机械化的缺口登记：谁哪天给三方的仓储加了草稿/设置/日志面，这里会立刻变红，
  // 提醒把那部分也纳入本文件的三方比对（而不是让它悄悄只在一侧被测）。
  const SQLITE_ONLY_SURFACE = ['loadDrafts', 'saveDraft', 'loadSettings', 'saveSetting', 'readMigrationJournal', 'appendMigrationJournal']
  for (const [name, repo] of [
    ['Fake', backends.fake],
    ['IDB', backends.idb],
    ['SQLite 仓储', backends.sqlite],
  ]) {
    for (const method of SQLITE_ONLY_SURFACE) {
      assert.equal(typeof repo[method], 'undefined', `${name} 今天不该有 ${method}（drafts/settings/journal 只有 SQLite 表）`)
    }
  }
})

// ───────────────────────── 桥接迁移：IDB → 对真的 staging 表 ─────────────────────────

/**
 * staging 写端（`StagingPort`）——建在同一份**真约束内存 SQL 替身**上的三张真表。
 *
 * 为什么不用纯 Map 替身：本文件的主题是「迁移后仍然等价」，而「整批回滚 / 按主键 upsert /
 * 原件字节读回来还是字节」这三条正是纯 Map 替身最容易做到「看起来对」的地方。用真表 + 真事务，
 * 这三条就是被 SQL 引擎判定的，不是被我的 JS 断言的。
 */
const createSqliteStaging = async ({ tamper } = {}) => {
  const driver = createMemorySqliteDriver()
  await driver.exec(
    'CREATE TABLE IF NOT EXISTS staging_rows (row_key TEXT NOT NULL PRIMARY KEY, bucket TEXT NOT NULL, payload TEXT NOT NULL)',
  )
  await driver.exec('CREATE TABLE IF NOT EXISTS staging_originals (file_id TEXT NOT NULL PRIMARY KEY, bytes BLOB NOT NULL)')
  await driver.exec('CREATE TABLE IF NOT EXISTS staging_meta (meta_key TEXT NOT NULL PRIMARY KEY, meta_value TEXT NOT NULL)')

  /** 与桥接约定一致：appAssets / settings 用 `key`，其余 store 用 `id`。 */
  const primaryKeyOf = (table) => (table === 'appAssets' || table === 'settings' ? 'key' : 'id')
  const rowKeyOf = (table, row) => `${table}\u0001${String(row[primaryKeyOf(table)])}`

  const maybeTamper = (table, rows) => (tamper === undefined ? rows : tamper(table, rows))

  const port = {
    async transaction(work) {
      return await driver.transaction(async (scope) => {
        const tx = {
          putRows: async (table, rows) => {
            for (const row of maybeTamper(table, rows)) {
              await (
                await scope.prepare('INSERT OR REPLACE INTO staging_rows (row_key, bucket, payload) VALUES (?, ?, ?)')
              ).run([rowKeyOf(table, row), table, JSON.stringify(row)])
            }
          },
          putOriginal: async (fileId, bytes) => {
            await (await scope.prepare('INSERT OR REPLACE INTO staging_originals (file_id, bytes) VALUES (?, ?)')).run([
              fileId,
              new Uint8Array(bytes),
            ])
          },
          putMeta: async (key, value) => {
            await (await scope.prepare('INSERT OR REPLACE INTO staging_meta (meta_key, meta_value) VALUES (?, ?)')).run([
              key,
              String(value),
            ])
          },
        }
        return await work(tx)
      })
    },
    async count(table) {
      const rows = await (await driver.prepare('SELECT row_key FROM staging_rows WHERE bucket = ?')).all([table])
      return rows.length
    },
    async readAll(table) {
      const rows = await (await driver.prepare('SELECT payload FROM staging_rows WHERE bucket = ? ORDER BY row_key')).all([
        table,
      ])
      return rows.map((row) => JSON.parse(row.payload))
    },
    async readOriginal(fileId) {
      const row = await (await driver.prepare('SELECT bytes FROM staging_originals WHERE file_id = ?')).get([fileId])
      return row === undefined ? undefined : row.bytes
    },
    async readMeta(key) {
      const row = await (await driver.prepare('SELECT meta_value FROM staging_meta WHERE meta_key = ?')).get([key])
      return row === undefined ? undefined : row.meta_value
    },
    async close() {
      await driver.close()
    },
  }
  return { driver, port }
}

/** 时钟：每次读前进固定步长（严格递增，可断言先后顺序）。 */
const stepClock = (start = 1_700_000_100_000, step = 1_000) => {
  let current = start - step
  return {
    now: () => {
      current += step
      return current
    },
  }
}

const seqIds = (prefix = 'attempt-c10') => {
  let count = 0
  return {
    next: () => {
      count += 1
      return `${prefix}-${count}`
    },
  }
}

/** journal 的文本存储（原子替换语义由 Map 天然满足；这里不测崩溃面，那是 W8-12 的用例）。 */
const memoryJournalStore = () => {
  const map = new Map()
  return {
    read: async (key) => map.get(key),
    write: async (key, text) => {
      map.set(key, text)
    },
  }
}

/** 旧设置快照：整份 localStorage（含一个**非** chat-demo 前缀的键，用来证明前缀过滤真的生效）。 */
const settingsSnapshotOf = (fixture) => {
  const entries = { 'other-app:unrelated': 'ignore-me' }
  for (const setting of fixture.settings) {
    entries[setting.key] = setting.value
  }
  return entries
}

const bridgeDepsOf = ({ fixture, staging, journal, source, settings, freeBytes = 64 * 2 ** 20 }) => ({
  clock: stepClock(),
  ids: seqIds(),
  checksum: { sha256: async (bytes) => sha256Hex(bytes) },
  source,
  settings: { readAll: async () => settings },
  staging,
  disk: { freeBytes: async () => freeBytes },
  journalStore: journal,
})

test('C10-BRIDGE-1 | IDB → SQLite 迁移：8 项对账全过 + verify ok + 提交见证齐全', async () => {
  const backends = await makeBackends()
  await seedAll(backends)

  const { port } = await createSqliteStaging()
  const source = bridge.createIdbLegacySource({ factory: globalThis.indexedDB, dbName: 'chat-demo' })
  const journal = memoryJournalStore()
  const settings = settingsSnapshotOf(backends.fixture)
  const deps = bridgeDepsOf({ fixture: backends.fixture, staging: port, journal, source, settings })

  const run = await bridge.runBridgeMigration(deps)
  assert.equal(run.action, 'migrated', '首次迁移必须真的迁移，而不是 noop')
  assert.ok(run.reconcile !== undefined, '迁移结果必须带对账报告')
  assert.equal(run.reconcile.ok, true, '对账必须整体通过')
  assert.deepEqual(
    run.reconcile.checks.map((check) => check.id),
    [...bridge.RECONCILE_CHECKS],
    '8 项对账必须逐项跑到（顺序也按口径表）',
  )
  // 口径表 RECONCILE_CHECKS 在 W9-06 之后又长了一类（W14-08 的 session-branch / source-fingerprint），
  // 这里钉两件事：条数必须等于口径表、且当前口径表是 8 项（列表再变时这条会红，提醒同步）。
  assert.equal(run.reconcile.checks.length, bridge.RECONCILE_CHECKS.length)
  assert.equal(run.reconcile.checks.length, 8)
  for (const check of run.reconcile.checks) {
    assert.equal(check.ok, true, `${check.id} 必须通过：${check.detail}`)
    assert.ok(check.detail.length > 0, `${check.id} 通过时也要写「比了什么」，不能空`)
  }

  // 三件事同时成立才算迁移完成：对账通过 / staging 有 committed_at / journal 记为 succeeded+committed。
  const verify = await bridge.verifyBridgeMigration(deps)
  assert.equal(verify.ok, true, '迁移后自检必须通过')
  assert.ok(typeof verify.committedAt === 'string' && verify.committedAt.length > 0, 'staging 必须有提交见证人')
  assert.equal(verify.journal.migrated, true, 'journal 必须记为已迁移')
  assert.equal((await port.readMeta(bridge.STAGING_META_KEYS.committedAt)) !== undefined, true)

  // 重放：同一批源数据再跑一次必须是 noop 且一个字节都不写（不是「又迁移一遍」）。
  const writesBefore = await port.count('sessions')
  const replay = await bridge.runBridgeMigration(deps)
  assert.equal(replay.action, 'noop', '同一份源数据重放必须 noop')
  assert.equal(await port.count('sessions'), writesBefore, 'noop 不得写任何行')

  await source.close()
})

test('C10-BRIDGE-2 | 迁移后的数据仍与 Fake 等价：staging 行 + 目标 SQLite 仓储双路径逐字段比对', async () => {
  const backends = await makeBackends()
  await seedAll(backends)
  const { fixture } = backends

  const { port } = await createSqliteStaging()
  const source = bridge.createIdbLegacySource({ factory: globalThis.indexedDB, dbName: 'chat-demo' })
  const deps = bridgeDepsOf({
    fixture,
    staging: port,
    journal: memoryJournalStore(),
    source,
    settings: settingsSnapshotOf(fixture),
  })
  const run = await bridge.runBridgeMigration(deps)
  assert.equal(run.action, 'migrated')

  // ① staging 里的 sessions 行必须逐字段等于 Fake 读回的会话（迁移不改数据，只搬位置）。
  const stagedSessions = await port.readAll('sessions')
  assert.equal(stagedSessions.length, fixture.sessions.length, '会话条数必须一致')
  for (const row of stagedSessions) {
    const fakeSession = await backends.fake.loadSession(row.id)
    assert.notEqual(fakeSession, undefined, `Fake 里必须有 ${row.id}`)
    assertTripleEqual(`迁移后 staging ↔ Fake（${row.id}）`, [
      JSON.parse(JSON.stringify(fakeSession)),
      JSON.parse(JSON.stringify(row)),
      JSON.parse(JSON.stringify(await backends.idb.loadSession(row.id))),
    ])
  }

  // ② 附件：staging 的原件字节与 Fake 手里的字节逐字节一致，sha256 与导出时的记录一致。
  const stagedAttachments = await port.readAll('attachments')
  assert.deepEqual(
    stagedAttachments.map((row) => row.id).sort(),
    ['f-gc', 'f-pdf', 'f-shared'],
    '迁移必须把三个附件都登记上（含只被一个会话引用的）',
  )
  for (const row of stagedAttachments) {
    assert.equal(row.origin, 'original', `${row.id} 的原件应当被搬走（fixture 里三个原件都在）`)
    const stagedBytes = await port.readOriginal(row.id)
    assert.notEqual(stagedBytes, undefined, `${row.id} 在 staging 里必须有原件字节`)
    const fakeBlob = await backends.fake.loadFile(row.id)
    const fakeBytes = new Uint8Array(await fakeBlob.arrayBuffer())
    assert.deepEqual([...stagedBytes], [...fakeBytes], `${row.id} 的原件字节必须与 Fake 侧逐字节一致`)
    assert.equal(row.sha256, sha256Hex(stagedBytes), `${row.id} 记录的 sha256 必须真的是这份字节的摘要`)
    assert.equal(row.bytes, fakeBytes.byteLength, `${row.id} 记录的字节数必须与实际一致`)
  }

  // ③ 设置：staging 的 settings 行必须复现「显式 / 缺省 / 脏值 / 未登记键」四种口径。
  const stagedSettings = new Map((await port.readAll('settings')).map((row) => [row.key, row]))
  for (const setting of fixture.settings) {
    const row = stagedSettings.get(setting.key)
    assert.notEqual(row, undefined, `staging 必须有设置 ${setting.key}`)
    assert.equal(row.explicit, true, `${setting.key} 在旧库里是显式设置`)
    assert.equal(row.value, setting.value, `${setting.key} 的原始值必须原样保留`)
  }
  assert.equal(stagedSettings.has('other-app:unrelated'), false, '非 chat-demo 前缀的键不归桥接迁移管')
  assert.equal(stagedSettings.get('chat-demo:theme-preference').semantics, 'explicit:dark')
  assert.equal(stagedSettings.get('chat-demo:locale').semantics, 'explicit:zh-CN', '显式等于缺省也要如实记为显式')
  assert.equal(stagedSettings.get('chat-demo:thinking-display').semantics, 'default', '脏值（purple）的生效语义是缺省')
  assert.equal(stagedSettings.get('chat-demo:future-setting').semantics, 'raw:raw-value', '未登记键按原样比较')

  // ④ 迁移后的数据装进**目标 SQLite 仓储**再读回来，仍与 Fake 等价（不是只看 staging 里那份 JSON）。
  const target = await freshSqlite()
  const originals = new Map()
  for (const row of stagedAttachments) {
    if (row.origin === 'original') {
      originals.set(row.id, await port.readOriginal(row.id))
    }
  }
  for (const row of stagedSessions) {
    const files = sessionFileIds(row)
      .filter((id) => originals.has(id))
      .map((id) => ({ id, blob: new Blob([Uint8Array.from(originals.get(id))], { type: fileSpecOf(id).mimeType }) }))
    await target.repo.saveSession(JSON.parse(JSON.stringify(row)), files)
  }
  for (const session of fixture.sessions) {
    const fromTarget = await target.repo.loadSession(session.id)
    const fromFake = await backends.fake.loadSession(session.id)
    assert.deepEqual(fromTarget, JSON.parse(JSON.stringify(fromFake)), `${session.id}：迁移落进目标仓储后必须仍等于 Fake`)
    // 插件与摘要也一致。
  }
  assertTripleEqual('迁移后摘要（Fake / 迁移落入的目标仓储 / IDB）', [
    byId((await backends.fake.loadSessionSummaries()).map((summary) => JSON.parse(JSON.stringify(summary)))),
    byId((await target.repo.loadSessionSummaries()).map((summary) => JSON.parse(JSON.stringify(summary)))),
    byId((await backends.idb.loadSessionSummaries()).map((summary) => JSON.parse(JSON.stringify(summary)))),
  ])
  for (const file of FIXTURE_FILES) {
    const fromTarget = new Uint8Array(await (await target.repo.loadFile(file.id)).arrayBuffer())
    assert.deepEqual([...fromTarget], [...file.bytes], `${file.id} 的原件必须随迁移完整落到目标仓储`)
  }

  await source.close()
})

// ───────────────────────── 负向对照（必须红，还原必须绿）─────────────────────────

/** 按 message id 找到 SQLite 里那行消息（不手拼 message_key：分隔符是实现细节，用例不去猜它）。 */
const findMessageRow = async (driver, messageId) => {
  const rows = await (await driver.prepare('SELECT message_key, payload FROM messages ORDER BY message_key')).all()
  const found = rows.find((row) => JSON.parse(row.payload).id === messageId)
  assert.ok(found !== undefined, `SQLite 里找不到消息 ${messageId}`)
  return found
}

test('NEG-SQLITE-DROP-FIELD | SQLite 替身丢一个消息字段 → 等价断言必须红；重写还原后必须绿', async () => {
  const backends = await makeBackends()
  await seedAll(backends)
  const ids = backends.fixture.sessions.map((session) => session.id)
  const fileIds = FIXTURE_FILES.map((file) => file.id)

  const baseline = await readTriple(backends, ids, fileIds)
  assertTripleEqual('负向前基线（必须绿）', [
    baseline.fake.sessions['sess-edit'],
    baseline.idb.sessions['sess-edit'],
    baseline.sqlite.sessions['sess-edit'],
  ])

  // 注入违规：把 a2 的 `stopReason` 从 payload 里抹掉（不是改代码，是改库里的字节 —— 真实事故形状）。
  const target = await findMessageRow(backends.driver, 'a2')
  const payload = JSON.parse(target.payload)
  delete payload.stopReason
  await (await backends.driver.prepare('UPDATE messages SET payload = ? WHERE message_key = ?')).run([
    JSON.stringify(payload),
    target.message_key,
  ])

  const tampered = await readTriple(backends, ids, fileIds)
  assert.notDeepEqual(tampered.sqlite.sessions['sess-edit'], tampered.fake.sessions['sess-edit'], '丢字段后必须不相等')
  assert.throws(
    () =>
      assertTripleEqual('负向：丢字段', [
        tampered.fake.sessions['sess-edit'],
        tampered.idb.sessions['sess-edit'],
        tampered.sqlite.sessions['sess-edit'],
      ]),
    /差异|深相等/,
    '丢字段必须让等价断言变红',
  )
  // 路径审计必须能指名道姓地报出是哪一处（不能只说「不相等」）。
  const diffs = auditDiff(tampered.fake.sessions['sess-edit'], tampered.sqlite.sessions['sess-edit'])
  assert.equal(diffs.length > 0, true)
  assert.equal(
    diffs.some((diff) => diff.path.includes('stopReason')),
    true,
    `差异必须定位到 stopReason：${describeDiffs(diffs)}`,
  )

  // 还原：整会话重写一次（真实修复路径就是重新落库），等价必须回到绿。
  const original = backends.fixture.sessions[0]
  await backends.sqlite.saveSession(structuredClone(original), storedFilesOf(original))
  const restored = await readTriple(backends, ids, fileIds)
  assertTripleEqual('负向还原后（必须绿）', [
    restored.fake.sessions['sess-edit'],
    restored.idb.sessions['sess-edit'],
    restored.sqlite.sessions['sess-edit'],
  ])
})

test('NEG-SQLITE-TIMESTAMP | SQLite 具名列的时间戳被改 1ms（与 payload 漂移）→ 摘要等价断言必须红', async () => {
  const backends = await makeBackends()
  await seedAll(backends)

  const before = byId(await backends.sqlite.loadSessionSummaries())
  const fakeBefore = byId(await backends.fake.loadSessionSummaries())
  assertTripleEqual('负向前基线（必须绿）', [fakeBefore, before, byId(await backends.idb.loadSessionSummaries())])

  // 注入违规：只动 `sessions.updated_at` 这一列（payload 不动）——这是「具名列与 payload 漂移」的形状。
  await (await backends.driver.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')).run([T2 + 1, 'sess-b'])

  const after = byId(await backends.sqlite.loadSessionSummaries())
  const fakeAfter = byId(await backends.fake.loadSessionSummaries())
  const moved = after.find((summary) => summary.id === 'sess-b')
  assert.equal(moved.updatedAt, T2 + 1, 'SQLite 摘要必须读到被改过的列值')
  assert.throws(
    () => assertTripleEqual('负向：时间戳被改', [fakeAfter, after, after]),
    /差异|深相等/,
    '时间戳被改 1ms 必须让等价断言变红',
  )
  const diffs = auditDiff(fakeAfter, after)
  assert.equal(
    diffs.some((diff) => diff.path.includes('updatedAt')),
    true,
    `差异必须定位到 updatedAt：${describeDiffs(diffs)}`,
  )
  // 详情不受影响（payload 才是详情真相）——这条也钉住「列只是投影」。
  assert.equal((await backends.sqlite.loadSession('sess-b')).updatedAt, T1 + 850, 'payload 未动，详情必须不变')

  // 还原：重写该会话（真实修复路径），摘要必须回到绿。
  const session = backends.fixture.sessions.find((candidate) => candidate.id === 'sess-b')
  await backends.sqlite.saveSession(structuredClone(session), storedFilesOf(session))
  assertTripleEqual('负向还原后（必须绿）', [
    byId(await backends.fake.loadSessionSummaries()),
    byId(await backends.sqlite.loadSessionSummaries()),
    byId(await backends.idb.loadSessionSummaries()),
  ])
})

test('NEG-SQLITE-FILE-LOST | SQLite 原件行被删 → 原件等价断言必须红；重写还原后必须绿', async () => {
  const backends = await makeBackends()
  await seedAll(backends)
  const fileIds = FIXTURE_FILES.map((file) => file.id)
  const ids = backends.fixture.sessions.map((session) => session.id)

  await (await backends.driver.prepare('DELETE FROM file_objects WHERE attachment_id = ?')).run(['f-shared'])

  assert.equal(await backends.sqlite.loadFile('f-shared'), undefined, '原件被删后 SQLite 必须读不到')
  assert.notEqual(await backends.fake.loadFile('f-shared'), undefined, 'Fake 侧原件还在')
  const tampered = await readTriple(backends, ids, fileIds)
  assert.notDeepEqual(tampered.sqlite.files, tampered.fake.files, '丢原件后原件比对必须不相等')
  assert.throws(
    () => assertTripleEqual('负向：丢原件', [tampered.fake.files, tampered.idb.files, tampered.sqlite.files]),
    /差异|深相等/,
  )

  // 还原：重写引用它的两个会话（每次保存都会补齐传入的原件字节）。
  for (const id of ['sess-edit', 'sess-b']) {
    const session = backends.fixture.sessions.find((candidate) => candidate.id === id)
    await backends.sqlite.saveSession(structuredClone(session), storedFilesOf(session))
  }
  const restored = await readTriple(backends, ids, fileIds)
  assertTripleEqual('负向还原后（必须绿）', [restored.fake.files, restored.idb.files, restored.sqlite.files])
})

test('NEG-BRIDGE-RECONCILE | staging 少一个 selectedChildId → 对账红、迁移失败关闭、journal 记 failed', async () => {
  const backends = await makeBackends()
  await seedAll(backends)
  const { fixture } = backends

  /** 注入违规：sessions 行落 staging 时抹掉 a2 的 selectedChildId（分支指针丢失）。 */
  const tamper = (table, rows) => {
    if (table !== 'sessions') {
      return rows
    }
    return rows.map((row) => {
      if (row.id !== 'sess-edit') {
        return row
      }
      const copy = JSON.parse(JSON.stringify(row))
      for (const message of copy.messages) {
        if (message.id === 'a2') {
          delete message.selectedChildId
        }
      }
      return copy
    })
  }
  const { port } = await createSqliteStaging({ tamper })
  const source = bridge.createIdbLegacySource({ factory: globalThis.indexedDB, dbName: 'chat-demo' })
  const journal = memoryJournalStore()
  const settings = settingsSnapshotOf(fixture)
  const deps = bridgeDepsOf({ fixture, staging: port, journal, source, settings })

  await assert.rejects(
    bridge.runBridgeMigration(deps),
    (error) => {
      assert.equal(error instanceof bridge.BridgeFailedError, true, '对账失败必须是「已动过数据」的 BridgeFailedError')
      assert.equal(error.code, 'reconcile-failed', '失败码必须是 reconcile-failed')
      return true
    },
    '对账不过时迁移必须失败关闭（不许写 committed_at 更不许标成功）',
  )
  // 半迁移可见性：journal 如实记 failed，staging 上没有提交见证人。
  // 用生产读端解析（journal 是「头一行 + 每条尝试一行」的行式格式，不是单个 JSON 文档）。
  const journalRead = await bridge.readBridgeJournal(journal)
  assert.equal(journalRead.kind, 'ok', 'journal 必须能被严格解析回来')
  const lastAttempt = journalRead.journal.entries.at(-1)
  assert.equal(lastAttempt.outcome, 'failed', 'journal 最后一次尝试必须记为 failed')
  assert.equal(lastAttempt.failure.code, 'reconcile-failed')
  assert.equal(await port.readMeta(bridge.STAGING_META_KEYS.committedAt), undefined, '对账不过绝不能留下 committed_at')

  // 逐项定位：直接看对账报告，必须恰好会话树那一项红、其余不受牵连（说明这 7 项不是一起瞎报）。
  const snapshot = await bridge.exportLegacySnapshot(deps)
  const report = await bridge.reconcileStaged({ checksum: deps.checksum, staging: port }, snapshot)
  assert.equal(report.ok, false, '被篡改的 staging 必须整体不通过')
  const failed = report.checks.filter((check) => !check.ok).map((check) => check.id)
  assert.deepEqual(failed, ['session-tree'], `必须只有 session-tree 变红，实际红了：${failed.join(', ')}`)
  assert.match(report.checks.find((check) => check.id === 'session-tree').detail, /树形/, '失败原因必须说清是哪一类不一致')

  await source.close()
})

// ───────────────────────── 负向对照：审计工具本身有鉴别力 ─────────────────────────

test('NEG-AUDIT | 逐字段审计能分辨 null / 缺键 / undefined / 类型 / 数组长度（否则等价断言不可信）', () => {
  assert.deepEqual(auditDiff({ a: 1 }, { a: 1 }), [], '相同值必须无差异')
  assert.deepEqual(auditDiff({ a: null }, { a: null }), [])
  const missingKey = auditDiff({ a: 1 }, {})
  assert.deepEqual(missingKey.map((diff) => diff.kind), ['key-presence'], '缺键必须被判为 key-presence')
  const undefinedValue = auditDiff({ a: 1, b: undefined }, { a: 1 })
  assert.deepEqual(undefinedValue.map((diff) => diff.kind), ['key-presence'], 'undefined 值与缺键必须被区分')
  assert.deepEqual(auditDiff({ a: '1' }, { a: 1 }).map((diff) => diff.kind), ['value'], '类型不同必须被判为 value')
  assert.deepEqual(auditDiff([1, 2], [1, 2, 3]).map((diff) => diff.kind), ['array-length'], '数组长度不同必须被发现')
  assert.deepEqual(auditDiff({ a: -0 }, { a: 0 }).map((diff) => diff.kind), ['value'], '-0 与 0 必须被区分')
  assert.deepEqual(
    auditDiff({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 3 }] } }).map((diff) => diff.path),
    ['.a.b[1].c'],
    '深层差异必须定位到具体路径',
  )
})

// ───────────────────────── 负向对照：三方共用的落盘口径本身有鉴别力 ─────────────────────────

/**
 * D1 / D2 / D3 的实现只有 `src/services/chat/storage/integrity.ts` 一处，三方都调它 ——
 * 所以这一条直接钉那个实现：它要是把 `null` 一起剥掉、或者把 `1.5` 放过去，三方的「一致」
 * 就只是「一起错」。每一条断言都配一条反向对照（剥掉 undefined 的另一半是保留真实取值）。
 */
test('NEG-TRIPLE-NORMALIZER | 落盘口径有鉴别力：undefined 剥掉、null/0/false/"" 保留、非整数时间戳抛错', () => {
  const { withoutUndefined, requireIntegerTimestamp, assertSessionTimestamps } = integrity
  assert.equal(integrity.StorageIntegrityError, StorageIntegrityError, '共享模块导出的类必须是 SQLite 适配器再导出的那一个')

  // ① 只剥 undefined：一遍就够，不允许「顺手也剥掉别的假值」。
  assert.deepEqual(withoutUndefined({ a: 1, b: undefined }), { a: 1 })
  assert.equal('b' in withoutUndefined({ a: 1, b: undefined }), false, 'undefined 键必须消失')
  const kept = withoutUndefined({
    n: null,
    z: 0,
    f: false,
    s: '',
    nested: { deep: undefined, keep: 1 },
    list: [1, { x: undefined, y: 2 }],
  })
  assert.deepEqual(
    kept,
    { n: null, z: 0, f: false, s: '', nested: { keep: 1 }, list: [1, { y: 2 }] },
    'null / 0 / false / 空串都是真实取值，必须保留；undefined 在嵌套对象与数组元素里同样剥掉',
  )
  // 反向对照：把 nested.deep 换成真实值 → 必须留下（证明上一条不是「整块丢了」）。
  assert.equal('deep' in withoutUndefined({ nested: { deep: 0 } }).nested, true)

  // ② 时间戳校验：0 合法（pinnedAt: 0 = 置顶于 1970），非整数 / 负数 / 缺键 / 字符串一律抛。
  assert.equal(requireIntegerTimestamp(0, 'x'), 0, '0 是合法时间戳，不许当成缺键')
  for (const bad of [T0 + 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined, null, '123']) {
    assert.throws(
      () => requireIntegerTimestamp(bad, '测试字段'),
      (error) => error instanceof StorageIntegrityError && /测试字段/.test(error.message),
      `requireIntegerTimestamp 必须拒收 ${String(bad)}`,
    )
  }
  // 会话级：消息时间戳也要查（不是只看会话头）；同一份数据把 0.5 改回整数必须通过。
  assert.doesNotThrow(() => assertSessionTimestamps({ id: 'ok', createdAt: T0, updatedAt: T1, messages: [] }))
  assert.throws(
    () => assertSessionTimestamps({ id: 'bad', createdAt: T0, updatedAt: T1, messages: [{ createdAt: T0 + 0.5 }] }),
    (error) => error instanceof StorageIntegrityError && /消息 createdAt/.test(error.message),
    '消息级非整数时间戳必须被拒',
  )
  assert.doesNotThrow(
    () => assertSessionTimestamps({ id: 'bad', createdAt: T0, updatedAt: T1, messages: [{ createdAt: T0 }] }),
    '还原成整数后必须通过（负向对照）',
  )
  assert.throws(
    () => assertSessionTimestamps({ id: 'bad', createdAt: T0, updatedAt: T1, pinnedAt: T2 + 0.5, messages: [] }),
    (error) => error instanceof StorageIntegrityError && /pinnedAt/.test(error.message),
    'pinnedAt 非整数同样必须被拒（置顶时间戳也是时间戳）',
  )
})
