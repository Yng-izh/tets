// [layer: unit | 依赖: 无（纯 Node + fake-indexeddb；真实 store / backup / reply / sink，IndexedDB 与 importArchive 只换边界） | 耗时: <12s]
//
// W5-2（P3-i）接线：把**已经造好但悬空**的存储端口、快照保护点、加密导出入口、诊断脱敏装配
// 逐条接到生产入口上。每条断言都是「接线前拿不到、接线后拿得到」，不是把实现再抄一遍：
//   [1] store.ts 的会话读写全经 SessionRepository 端口：换掉实现即可接管，db.ts 不再是 API
//   [2] B07：commitWithRetention 真的接在 guard 上 —— 受保护点在配额淘汰下必须活着
//   [3] 'pre-restore' 进 DestructiveOperation 并随代记录落盘（列表不再是 unknown）；旧记录有可读回落值
//   [4] 加密导出 / 导入是真实入口：口令由调用方给，加密封装在打包之后、解封装在解析之前
//   [5] 诊断 sink 的装配处默认注入真脱敏器；恒等 / 缺失的 RedactorPort 一律拒收
//   [6] reply.ts 的模块级副作用收成端口：注入即替换，默认逐字节等价于旧行为
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w5-storage-wiring.test.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { fixtureUrl, inlineModule, installTsResolve, resolveTypescript } from '../helpers/dom-env.mjs'
import { installBuildDefines } from '../fixtures/domain05/hooks.mjs'
import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { createSnapshotCryptoFixture } from '../helpers/snapshot-crypto-fixture.mjs'
import { reset as resetIdb, seedLive, webCryptoSha256 } from '../helpers/p3f-env.mjs'

// ── 边界替身：IndexedDB 落点（db.ts）、诊断写入口、原生桥；store / backup / reply 全是真的 ──
// 记录型假库：既当「默认实现」又当「有没有绕过端口」的探针（__dbCalls 为空 = 一次都没走 db.ts）。
const fakeDb = inlineModule(`
globalThis.__dbCalls = []
const log = (name) => globalThis.__dbCalls.push(name)
export const loadSessionSummaries = async () => { log('loadSessionSummaries'); return [] }
export const loadSession = async (id) => { log('loadSession:' + id); return undefined }
export const saveSession = async () => { log('saveSession') }
export const saveFiles = async () => { log('saveFiles') }
export const loadFile = async (id) => { log('loadFile:' + id); return undefined }
export const deleteSession = async (id) => { log('deleteSession:' + id) }
export const pinSession = async (id) => { log('pinSession:' + id) }
export const renameSession = async (id) => { log('renameSession:' + id) }
export const clearStaging = async () => { log('clearStaging') }
export const addStagingSession = async () => { log('addStagingSession') }
export const saveStagingFiles = async () => { log('saveStagingFiles') }
export const updateStagingFileTypes = async () => { log('updateStagingFileTypes') }
export const commitStaging = async () => { log('commitStaging'); return [] }
export const mergeStaging = async () => {
  log('mergeStaging')
  return { added: 0, overwritten: 0, skipped: 0, skippedTitles: [], written: [] }
}
export const reportStorageError = (where) => () => { log('reportStorageError:' + where) }
`)

// P3-h 的入口替身：只验「交给它的是不是已经解好封的明文 ZIP」，字节与文件名都记下来。
const importArchiveStub = inlineModule(`
globalThis.__importArchiveCalls = []
export const checkArchiveFormat = async (file) => {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer())
  if (head[0] !== 0x50 || head[1] !== 0x4b) { throw new Error('not a zip: ' + [...head]) }
}
export const importArchive = async (file) => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  globalThis.__importArchiveCalls.push({ name: file.name, size: file.size, magic: [...bytes.slice(0, 2)] })
  return { skipped: [] }
}
`)

const errorsStub = fixtureUrl('import-archive-stubs/errors.mjs')

installTsResolve({
  stubs: [
    [/^@capacitor\/core$/, fixtureUrl('chat-stubs/capacitor.mjs')],
    [/^\.\/history\/importArchive\.js$/, importArchiveStub],
  ],
  onResolve: (specifier, context) => {
    const parent = String(context.parentURL ?? '')
    const inChat = /\/chat\/(store|backup)\.ts$/.test(parent)
    if (specifier === './db.js' && inChat) {
      return fakeDb
    }
    // history/errors.ts 用了 TS 参数属性（裸 Node 的 type-stripping 跑不了），换成语义等价的替身。
    // 说明符有 `./errors.js`（history 内部）与 `./history/errors.js`（backup.ts re-export）两种写法，
    // 所以按「解析后的真实目标」判定，不按字符串拼。
    const target = resolveTypescript(specifier, context.parentURL)
    if (target !== null && target.endsWith('/chat/history/errors.ts')) {
      return errorsStub
    }
    return undefined
  },
})
await installBuildDefines()

globalThis.__log = { records: [], events: [], actions: [] }
globalThis.__API_ORIGIN__ ??= 'https://api.deepseek.com'
globalThis.__INTERNAL_BUILD__ ??= false
const memory = new Map()
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => {
    memory.set(key, String(value))
  },
  removeItem: (key) => {
    memory.delete(key)
  },
  clear: () => memory.clear(),
  key: (index) => [...memory.keys()][index] ?? null,
  get length() {
    return memory.size
  },
}

const store = await import('../../src/services/chat/store.ts')
const backup = await import('../../src/services/chat/backup.ts')
const protection = await import('../../src/services/chat/protection/index.ts')
const restoreIdb = await import('../../src/services/chat/protection/restoreIdb.ts')
const restoreList = await import('../../src/services/chat/protection/restoreList.ts')
const encrypted = await import('../../src/services/chat/history/encryptedArchive.ts')
const zipReader = await import('../../src/services/chat/history/zipReader.ts')
const paths = await import('../../src/services/chat/history/paths.ts')
const reply = await import('../../src/services/chat/reply.ts')
const contextBudget = await import('../../src/services/chat/pure/contextBudget.ts')
const sink = await import('../../src/services/diagnostics/memorySink.ts')

const dbCalls = () => globalThis.__dbCalls
const settle = async (predicate, label = 'condition') => {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ───────────────────────────────────────── [1] store.ts → SessionRepository 端口

test('[1] store.ts 的读取 / 落盘全经 SessionRepository：换实现即接管，db.ts 一次都不碰', async () => {
  const original = store.getSessionRepository()
  const calls = []
  const repo = {
    loadSessionSummaries: async () => {
      calls.push('loadSessionSummaries')
      return [{ id: 'port-1', title: '来自端口', createdAt: 10, updatedAt: 20 }]
    },
    loadSession: async (id) => {
      calls.push(`loadSession:${id}`)
      return { id, title: '来自端口', createdAt: 10, updatedAt: 20, messages: [] }
    },
    saveSession: async () => calls.push('saveSession'),
    pinSession: async () => calls.push('pinSession'),
    renameSession: async () => calls.push('renameSession'),
    deleteSession: async () => calls.push('deleteSession'),
    loadFile: async () => undefined,
  }
  try {
    store.configureSessionRepository(repo)
    store.useChatStore.setState({ ready: false, sessions: [], sessionCache: {}, initError: false })
    dbCalls().length = 0
    await store.initChat()
    // 默认实现是记录型假库、它自己的列表是空的：拿到 port-1 就证明走的是注入的端口。
    assert.deepEqual(store.useChatStore.getState().sessions.map((s) => s.id), ['port-1'])
    assert.ok(calls.includes('loadSessionSummaries'))
    assert.deepEqual(dbCalls(), [], 'db.ts 的会话读写不应该再被直接调用')

    store.selectSession('port-1')
    await settle(() => store.useChatStore.getState().sessionCache['port-1'] !== undefined, 'sessionCache')
    assert.deepEqual(calls.filter((c) => c.startsWith('loadSession:')), ['loadSession:port-1'])

    assert.equal(await store.removeSession('port-1'), true)
    assert.ok(calls.includes('deleteSession'), '删除必须走端口')
    assert.deepEqual(dbCalls(), [], 'db.ts 仍然一次都没被碰过')
  } finally {
    store.configureSessionRepository(original)
    store.useChatStore.setState({ ready: false, sessions: [], sessionCache: {}, activeId: null })
  }
})

test('[1] 落盘与改名 / 置顶同样走端口：db.ts 只保留暂存事务与诊断上报', async () => {
  const calls = []
  const repo = {
    loadSessionSummaries: async () => [{ id: 'port-2', title: 'A', createdAt: 1, updatedAt: 2 }],
    loadSession: async (id) => ({ id, title: 'A', createdAt: 1, updatedAt: 2, messages: [] }),
    saveSession: async () => calls.push('saveSession'),
    pinSession: async () => calls.push('pinSession'),
    renameSession: async () => calls.push('renameSession'),
    deleteSession: async () => calls.push('deleteSession'),
    loadFile: async () => undefined,
  }
  const original = store.getSessionRepository()
  try {
    store.configureSessionRepository(repo)
    store.useChatStore.setState({ ready: false, sessions: [], sessionCache: {} })
    await store.initChat()
    dbCalls().length = 0
    store.pinSession('port-2', true)
    store.renameSession('port-2', 'B')
    await settle(() => calls.includes('pinSession') && calls.includes('renameSession'), 'pin/rename')
    assert.deepEqual(calls.sort(), ['pinSession', 'renameSession'])
    assert.deepEqual(dbCalls(), [])
  } finally {
    store.configureSessionRepository(original)
  }
})

// W8-05 把 `store.ts`（1588 → 197 行）拆成「组合根 + `slices/*` + `orchestrators/*`」，
// 暂存事务（`clearStaging` / `commitStaging` / `mergeStaging`）随历史导入编排搬进了
// `orchestrators/historyImportCoordinator.ts`。所以「store.ts 里必须有 X」这类静态断言要扫
// **组合树**（三块加起来才等于拆分前的 store.ts），而不是死盯那一个文件 ——
// 否则拆分一落地断言就假红，而修假红最容易走偏成「把行为改回去迁就断言」。
const CHAT_DIR = new URL('../../src/services/chat/', import.meta.url)

/** 组合树 = 组合根 `store.ts` + `slices/**` + `orchestrators/**`（返回相对 CHAT_DIR 的路径） */
const compositionTreeFiles = () => {
  const files = ['store.ts']
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(`${dir}/`, CHAT_DIR), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(relative)
      else if (/\.tsx?$/u.test(entry.name)) files.push(relative)
    }
  }
  walk('slices')
  walk('orchestrators')
  return files
}

/** 组合树的合并源码（附文件清单，失败信息里能点出「扫的是哪几份」） */
const compositionTree = () => {
  const files = compositionTreeFiles()
  return { files, text: files.map((relative) => readFileSync(new URL(relative, CHAT_DIR), 'utf8')).join('\n') }
}

test('[1] 静态：组合树（store.ts + slices + orchestrators）不再把 db.ts 当存储 API', () => {
  const { files, text } = compositionTree()

  // 负向对照 ①：组合树必须真的扫到东西。扫空 / 只扫到组合根时，下面每一条 doesNotMatch 都是假绿。
  assert.ok(files.includes('store.ts'), `组合树没扫到组合根：${files.join(', ')}`)
  assert.ok(
    files.includes('orchestrators/historyImportCoordinator.ts'),
    `组合树没扫到编排器（漏扫 = 假绿）：${files.join(', ')}`
  )
  assert.ok(files.includes('slices/sessionsSlice.ts'), `组合树没扫到切片（漏扫 = 假绿）：${files.join(', ')}`)
  assert.ok(files.length >= 10, `组合树只有 ${files.length} 份文件，疑似 walk 没进子目录：${files.join(', ')}`)

  // 负向对照 ②：判据本身不是恒假 —— 故意违规的样例必须被抓到。
  const directDbRead = (name) => new RegExp(`db\\.${name}\\(`)
  assert.match(
    'const [session] = await db.saveSession(payload)',
    directDbRead('saveSession'),
    '负向对照失败：banned 判据抓不到违规样例（判据恒假 → 下面的 doesNotMatch 全是假绿）'
  )

  for (const banned of ['loadSessionSummaries', 'loadSession', 'saveSession', 'pinSession', 'renameSession', 'deleteSession', 'loadFile']) {
    assert.doesNotMatch(text, directDbRead(banned), `组合树里仍有对 db.${banned} 的直接调用（会话读写必须走 SessionRepository 端口）`)
  }

  // 允许留下的两类：历史替换的暂存事务 + 诊断上报（都不在 repository 合同里）。
  // 这两条同样扫组合树：`clearStaging` 已随 W8-05 的拆分迁进编排器。
  const STAGING_TXN = /\.clearStaging\(/u
  assert.match(text, STAGING_TXN, '组合树里找不到 clearStaging 调用：历史替换的暂存清理没接上')
  assert.match(
    readFileSync(new URL('orchestrators/historyImportCoordinator.ts', CHAT_DIR), 'utf8'),
    STAGING_TXN,
    '暂存清理应落在编排器里（W8-05 拆分后的归属），不在组合根'
  )

  // 负向对照 ③：把组合树里的 clearStaging 调用**整体删掉**，同一条判据必须变红。
  assert.doesNotMatch(
    text.replace(/\.clearStaging\(/gu, '.clearStagingGone('),
    STAGING_TXN,
    '负向对照失败：删掉 clearStaging 调用后判据仍然成立（判据恒真）'
  )

  assert.match(text, /db\.reportStorageError\b/u, '诊断上报仍由组合根引用 db.reportStorageError（不在端口合同里）')
  assert.match(
    text,
    /let repository: SessionRepositoryWithFiles = db\b/u,
    '会话存储端口的缺省实现仍是 db.ts（拆分后留在组合根）'
  )
})

// ───────────────────────────────────────── [2] B07：受保护点在配额淘汰下必须活着

const generationBytes = (gen) => gen.manifest.objects.reduce((sum, object) => sum + object.byteLength, 0)

/**
 * 测试密钥端口（[2] / [3] 用）：W7-1 之后快照加密在生产上默认开机，密钥落宿主 `localStorage`。
 * 这里显式注入一对测试端口，让「写」的 guard 与「读」的 catalog 看到**同一把密钥** ——
 * 否则读侧会按明文去核封过的字节，valid 恒为 false（那是在断已不存在的明文语义）。
 */
const SNAPSHOT_KEYS = await createSnapshotCryptoFixture()

test('[2] 真实 guard 装配走 commitWithRetention：配额淘汰只删可淘汰点，受保护点与最后有效非空点留下', async () => {
  await resetIdb()
  await seedLive()
  const catalog = await restoreIdb.openIdbSnapshotCatalog(SNAPSHOT_KEYS.options)
  try {
    // 无配额（默认 SNAPSHOT_QUOTA_BYTES）先造两代：G1 之后会被用户标成保护点。
    const guard = backup.createImportOverwriteSnapshotGuard({ crypto: SNAPSHOT_KEYS.options })
    await guard(async () => {})
    await guard(async () => {})
    const before = await catalog.listGenerations()
    assert.equal(before.length, 2, '两代都已提交')
    const [g1, g2] = before.sort((a, b) => a.generation - b.generation)
    await catalog.setProtected(g1.backupId, true)

    // 配额只够放两代 + 半代：再提两代就必须淘汰最旧的可淘汰点（G2），G3 也会被压出去。
    const quotaBytes = generationBytes(g1) * 2 + Math.floor(generationBytes(g1) / 2)
    const tight = backup.createImportOverwriteSnapshotGuard({ quotaBytes, crypto: SNAPSHOT_KEYS.options })
    await tight(async () => {})
    await tight(async () => {})
    const after = await catalog.listGenerations()
    const ids = after.map((gen) => gen.backupId)
    assert.ok(ids.includes(g1.backupId), '受保护点必须活过配额淘汰（接线前这条是红的）')
    assert.ok(!ids.includes(g2.backupId), '可淘汰的最旧点应该被配额淘汰')
    assert.equal(after.find((gen) => gen.backupId === g1.backupId).protected, true)

    // 列表页看到的就是 B07 之后的真实状态：受保护 + 校验通过 + 操作名可读。
    const listed = await restoreList.listSnapshots({ catalog, hash: webCryptoSha256 })
    const kept = listed.find((snap) => snap.snapshotId === g1.backupId)
    assert.equal(kept.protected, true)
    assert.equal(kept.valid, true)
    assert.equal(kept.operation, 'import-overwrite')
  } finally {
    catalog.close()
  }
})

// ───────────────────────────────────────── [3] 'pre-restore' 进类型并真的落盘

test("[3] 恢复前回滚点用 'pre-restore'：代记录与列表都读到这个操作名，不是 unknown", async () => {
  await resetIdb()
  await seedLive()
  const catalog = await restoreIdb.openIdbSnapshotCatalog(SNAPSHOT_KEYS.options)
  try {
    await backup.createPreRestoreSnapshotGuard({ crypto: SNAPSHOT_KEYS.options })(async () => {})
    const [gen] = await catalog.listGenerations()
    assert.equal(gen.operation, 'pre-restore')
    const [snap] = await restoreList.listSnapshots({ catalog, hash: webCryptoSha256 })
    assert.equal(snap.operation, 'pre-restore')
    assert.equal(snap.valid, true)
  } finally {
    catalog.close()
  }
})

test('[3] 旧 guard 的记录没有 operation 字段：回落成可读值（永不返回 unknown），联合类型覆盖四种操作', () => {
  // P3-i 之前 DP-2 的 capture 不写操作名，这些代记录只能靠回落口径展示。
  assert.equal(protection.SNAPSHOT_OPERATION_UNLABELED, 'guard-snapshot')
  assert.equal(protection.snapshotOperationLabel(undefined), 'guard-snapshot')
  assert.equal(protection.snapshotOperationLabel(''), 'guard-snapshot')
  assert.equal(protection.snapshotOperationLabel('unknown'), 'guard-snapshot')
  assert.equal(protection.snapshotOperationLabel(42), 'guard-snapshot')
  assert.equal(protection.snapshotOperationLabel(' clear-history '), 'clear-history')
  const operations = ['import-overwrite', 'clear-history', 'import-merge', 'pre-restore']
  assert.deepEqual(operations.map((op) => protection.snapshotOperationLabel(op)), operations)
})

// ───────────────────────────────────────── [4] 加密导出 / 导入是真实入口

const PASSPHRASE = 'correct horse battery staple'
const seededSessions = [
  { id: 'enc-1', title: '机密会话标题', createdAt: 100, updatedAt: 200, messages: [] },
  { id: 'enc-2', title: '第二个会话', createdAt: 110, updatedAt: 210, messages: [] },
]
const seedStoreForExport = () => {
  store.useChatStore.setState({
    sessions: seededSessions.map(({ messages, ...summary }) => summary),
    sessionCache: Object.fromEntries(seededSessions.map((session) => [session.id, session])),
  })
}

test('[4] 加密导出：口令由调用方传入，密文里读不出会话标题，解封回来仍是同一个 ZIP', async () => {
  seedStoreForExport()
  const port = createNodePort()
  const plain = await backup.exportHistory()
  assert.equal(plain.encrypted, false)
  assert.ok(plain.name.endsWith('.zip'))

  const sealed = await backup.exportHistory({ passphrase: PASSPHRASE, crypto: port })
  assert.equal(sealed.encrypted, true)
  assert.equal(sealed.name, plain.name + '.enc')
  const sealedBytes = new Uint8Array(await sealed.blob.arrayBuffer())
  assert.equal(encrypted.isEncryptedArchive(sealedBytes), true)
  // 明文包里有会话标题，密文里不能有（说明真的加了密，不是改了个后缀）。
  assert.ok((await plain.blob.text()).includes('机密会话标题'))
  assert.equal(new TextDecoder().decode(sealedBytes).includes('机密会话标题'), false)

  const opened = await encrypted.decryptArchive(sealedBytes, PASSPHRASE, port)
  const plainPaths = (await zipReader.listArchivePaths(plain.blob))
    .filter((path) => paths.parseSessionPath(path) !== null)
    .sort()
  const openedPaths = (await zipReader.listArchivePaths(new File([opened], plain.name)))
    .filter((path) => paths.parseSessionPath(path) !== null)
    .sort()
  assert.deepEqual(openedPaths, plainPaths)
  assert.equal(openedPaths.length, seededSessions.length)
})

test('[4] 加密导入：解封装发生在解析之前，P3-h 收到的是明文 ZIP；口令错 / 缺失都失败关闭', async () => {
  await resetIdb()
  await seedLive()
  seedStoreForExport()
  const port = createNodePort()
  const sealed = await backup.exportHistory({ passphrase: PASSPHRASE, crypto: port })
  const sealedBytes = new Uint8Array(await sealed.blob.arrayBuffer())
  const archive = new File([sealedBytes], sealed.name, { type: 'application/octet-stream' })
  globalThis.__importArchiveCalls = []

  // 覆盖导入会先过快照守卫（P3-i 起是 B07 那套）→ 顺手证明加密包走的是同一条受保护的提交路径。
  const summary = await backup.importHistory(archive, {
    mode: 'overwrite',
    passphrase: PASSPHRASE,
    crypto: port,
  })
  assert.equal(summary.mode, 'overwrite')
  assert.equal(globalThis.__importArchiveCalls.length, 1, 'P3-h 的 importArchive 必须被调用一次')
  assert.deepEqual(globalThis.__importArchiveCalls[0].magic, [0x50, 0x4b], '交给它的是明文 ZIP（PK）')
  assert.equal(globalThis.__importArchiveCalls[0].name, sealed.name)
  assert.ok(dbCalls().includes('clearStaging'))
  const catalog = await restoreIdb.openIdbSnapshotCatalog()
  try {
    const gens = await catalog.listGenerations()
    assert.deepEqual(gens.map((gen) => gen.operation), ['import-overwrite'])
  } finally {
    catalog.close()
  }

  // 口令错：EncryptedArchiveError，一个字节都不写暂存。
  globalThis.__importArchiveCalls = []
  await assert.rejects(
    backup.importHistory(archive, { mode: 'overwrite', passphrase: 'wrong passphrase', crypto: port }),
    (error) => error.name === 'EncryptedArchiveError' && error.kind === 'wrong-passphrase-or-corrupt'
  )
  // 加密包没给口令：明确说缺口令，而不是报成「坏 ZIP」。
  await assert.rejects(
    backup.importHistory(archive, { mode: 'overwrite' }),
    (error) => error.name === 'EncryptedArchiveError' && error.kind === 'invalid-input'
  )
  // 给了口令却没有密码学端口：装配错误，直接拒。
  await assert.rejects(
    backup.importHistory(archive, { mode: 'overwrite', passphrase: PASSPHRASE }),
    (error) => error instanceof TypeError && /CryptoPort/.test(error.message)
  )
  assert.deepEqual(globalThis.__importArchiveCalls, [], '失败的导入一次都不能进 P3-h')

  // 未加密的包照旧：口令参数不会把普通 ZIP 当密文。
  const plain = await backup.exportHistory()
  await backup.importHistory(new File([await plain.blob.arrayBuffer()], plain.name), {
    mode: 'overwrite',
    passphrase: PASSPHRASE,
    crypto: port,
  })
  assert.deepEqual(globalThis.__importArchiveCalls.map((call) => call.magic), [[0x50, 0x4b]])
})

// ───────────────────────────────────────── [5] 诊断 sink 装配处强制真脱敏

const SECRET = `sk-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'}`
const identity = { redact: (input) => input }
const clock = () => 1700000000000

test('[5] 装配处不传 redactor 也拿到默认脱敏器：sk- / 密钥键名都不会原样进导出包', () => {
  const assembled = sink.createDiagnosticsMemorySink({ capacity: 8, clock })
  assembled.record({ level: 'error', msg: `upload failed: ${SECRET}`, meta: { apiKey: SECRET } })
  const bundle = assembled.export()
  assert.equal(bundle.count, 1)
  assert.equal(bundle.text.includes(SECRET), false)
  assert.equal(bundle.text.includes('sk-***'), true)
  assert.equal(bundle.text.includes('[REDACTED]'), true)
  assert.doesNotThrow(() => JSON.parse(bundle.text))
})

test('[5] 装配处拒收恒等 / 缺失的 RedactorPort；纯实现层只校验形状（既有负控仍可用）', () => {
  assert.throws(() => sink.createDiagnosticsMemorySink({ capacity: 8, clock, redactor: identity }), TypeError)
  assert.throws(
    () => sink.createDiagnosticsMemorySink({ capacity: 8, clock, redactor: { redact: () => { throw new Error('boom') } } }),
    TypeError
  )
  assert.throws(() => sink.createMemorySink({ capacity: 8, clock, redactor: undefined }), TypeError)
  assert.throws(() => sink.createMemorySink({ capacity: 8, clock }), TypeError)
  // 低层工厂是纯实现：恒等 redactor 建得起来、也确实会漏 —— 这正是「必须由装配处兜住」的证据。
  const leaky = sink.createMemorySink({ capacity: 8, clock, redactor: identity })
  leaky.record({ level: 'error', msg: SECRET })
  assert.ok(leaky.export().text.includes(SECRET))
  assert.equal(typeof sink.defaultDiagnosticsRedactor().redact, 'function')
})

test('[5] 装配入口只在 diagnostics 门面导出：src 里没有任何构造点（开机采集属产品决策，不是接线缺陷）', () => {
  const read = (path) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8')
  assert.match(read('services/diagnostics/memorySink.ts'), /export const createDiagnosticsMemorySink = \(/)
  assert.match(
    read('services/diagnostics/index.ts'),
    /export \{ createDiagnosticsMemorySink \} from '\.\/memorySink\.js'/
  )
  // 启动路径不许顺手构造：门面只导出，主入口连名字都不出现（开机采集是产品决策）。
  assert.doesNotMatch(read('main.tsx'), /createDiagnosticsMemorySink/)
  assert.match(read('services/diagnostics/index.ts'), /不属接线范围/)
})

// ───────────────────────────────────────── [6] reply.ts 的副作用收成端口

const userMessage = (id, content) => ({ id, role: 'user', content, createdAt: 1, files: [] })
const assistantMessage = (id, text) => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: 'deepseek-chat',
  prefix: false,
  status: 'done',
  blocks: [{ type: 'text', text, isTemplate: false }],
})
const longHistory = () => [
  userMessage('u1', '问题一'),
  assistantMessage('a1', '答复一'),
  userMessage('u2', '问题二'),
  assistantMessage('a2', '答复二'),
  userMessage('u3', '问题三'),
  assistantMessage('a3', '答复三'),
]

test('[6] 注入 ports 后不再碰 contextBudget 的模块级锚点表，裁剪统计走注入的上报口', () => {
  const budget = contextBudget.resolveContextBudget({ maxRounds: 1 })
  const seen = { reads: [], remembers: [], trims: [] }
  const ports = {
    readRoundAnchor: (key) => {
      seen.reads.push(key)
      return undefined
    },
    rememberRoundAnchor: (key, firstKeptId) => seen.remembers.push([key, firstKeptId]),
    reportTrim: (report) => seen.trims.push(report),
  }
  contextBudget.resetRoundAnchors()
  reply.toRequestMessages(longHistory(), userMessage('u4', '本轮提问'), undefined, false, undefined, {
    budget: { maxRounds: 1 },
    anchorKey: 'sess-injected',
    ports,
  })
  assert.deepEqual(seen.reads, ['sess-injected'])
  assert.equal(seen.remembers.length, 1)
  assert.equal(seen.remembers[0][0], 'sess-injected')
  assert.equal(seen.trims.length, 1)
  assert.equal(seen.trims[0].roundsDropped, 2, '裁掉最旧的两轮')
  // 隔离证明：注入之后，模块级锚点表里不该出现这个 key（旧实现会写进去）。
  assert.equal(contextBudget.readRoundAnchor('sess-injected', budget), undefined)
})

test('[6] 不传 ports 时行为与接线前一致：模块级锚点照旧记录，onTrim 照旧回调', () => {
  const budget = contextBudget.resolveContextBudget({ maxRounds: 1 })
  contextBudget.resetRoundAnchors()
  const trims = []
  reply.toRequestMessages(longHistory(), userMessage('u4', '本轮提问'), undefined, false, undefined, {
    budget: { maxRounds: 1 },
    anchorKey: 'sess-default',
    onTrim: (report) => trims.push(report),
  })
  assert.equal(trims.length, 1)
  assert.equal(trims[0].roundsDropped, 2)
  assert.equal(contextBudget.readRoundAnchor('sess-default', budget), 'u3')
})
