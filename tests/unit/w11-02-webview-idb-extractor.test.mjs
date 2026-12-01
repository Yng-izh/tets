// [layer: unit | 依赖: 无（WebView 宿主自造，不装 react-native-webview） | 耗时: <5s]
// W11-02：真设备上「旧 WebView 的 IndexedDB → 提取结果」这一段的口径用例。
//
// 场地说明（照实写）：
//   · 假宿主（`hostOf`）交出**页面会发出的那条文本**，页面脚本本身在真 WebView 里跑 —— 那一段
//     本包没有 `react-native-webview` 可装（`node_modules` 里没有，且 WP-BRIEF 禁止装包），
//     所以「真的渲染一页 HTML 去读 IDB」是 NOT_RUN，见 W11-02 报告。
//   · 正向用例的判据不是「解析没抛」，而是**把提取结果喂给 W8-12 的 `exportLegacySnapshot`**
//     —— 形状不对的话，导出器与 `reconcile` 的口径（主键、Blob、设置前缀）会当场炸。
//   · 库名 / 版本 / store 清单**从 `src/services/chat/db.ts` 源码里读出来比对**：
//     本文件不写第三份常量副本（写死就等于三个地方可以各改各的）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const bridge = await loadTsModule('src/infrastructure/storage/bridgeMigration/index.ts')

// ───────────────────────── db.ts 是唯一事实来源（现场读源码） ─────────────────────────

// 建库语句已随 9d2b350 从 src/services/chat/db.ts 下沉到 IDB 仓储（db.ts 现在只是门面）
const DB_SOURCE_FILE = 'packages/infrastructure/src/storage/idb/idbSessionRepository.ts'
const dbSource = await readFile(path.join(ROOT, DB_SOURCE_FILE), 'utf8')

/** `db.ts` 建库语句里的全部 object store：建库循环的数组 + 单独 `createObjectStore('x', …)` 的字面量。 */
const storesDeclaredInDb = () => {
  const names = []
  const loop = /for \(const name of \[([^\]]+)\] as const\)/.exec(dbSource)
  assert.ok(loop, 'db.ts 里找不到建库循环（脚本口径变了，本用例必须跟着改，不许静默退化成 0 项比对）')
  for (const literal of loop[1].matchAll(/'([^']+)'/g)) {
    names.push(literal[1])
  }
  for (const literal of dbSource.matchAll(/createObjectStore\(\s*'([^']+)'/g)) {
    names.push(literal[1])
  }
  assert.ok(names.length >= 5, `db.ts 里只解析出 ${names.length} 个 store：解析口径失效`)
  return [...new Set(names)].sort()
}

/** `openDB<ChatDB>('chat-demo', DB_VERSION, …)` 的字面量库名。 */
const dbNameDeclared = () => {
  // 库名可能是字面量（旧写法），也可能是本文件里的常量（现在是 CHAT_DB_NAME）：常量就解析回它的字面量。
  const match = /openDB(?:<[^>]*>)?\(\s*(?:'([^']+)'|([A-Z_][A-Z0-9_]*))\s*,\s*DB_VERSION\b/.exec(dbSource)
  assert.ok(match, 'db.ts 里找不到 openDB(…) 的库名字面量')
  if (match[1] === undefined) {
    const constant = new RegExp(`const ${match[2]} = '([^']+)'`).exec(dbSource)
    assert.ok(constant, `openDB 用了常量 ${match[2]}，但建库源里找不到它的字面量定义`)
    return constant[1]
  }
  return match[1]
}

/** `const DB_VERSION = 12`。 */
const dbVersionDeclared = () => {
  const match = /const DB_VERSION = (\d+)/.exec(dbSource)
  assert.ok(match, 'db.ts 里找不到 DB_VERSION')
  return Number(match[1])
}

// ───────────────────────── 端口替身 ─────────────────────────

const checksum = {
  sha256: async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}

const FIXED_NOW = 1_700_000_000_000

/** 超时端口替身：把「表」抓到手里，用例自己决定什么时候响。 */
const timerOf = () => {
  const pending = []
  const cancelledMs = []
  return {
    pending,
    cancelledMs,
    port: {
      after(ms, onTimeout) {
        const entry = { ms, onTimeout, cancelled: false }
        pending.push(entry)
        return {
          cancel() {
            entry.cancelled = true
            cancelledMs.push(ms)
          },
        }
      },
    },
    /** 触发当前还活着的那个定时器（= 旧库在限期内没有回消息）。 */
    fire() {
      const entry = pending.find((item) => !item.cancelled)
      assert.ok(entry, '没有待触发的超时定时器：提取器根本没装表')
      entry.onTimeout()
    },
  }
}

/**
 * 假 WebView 宿主。`reply` 是字符串（页面那条消息）、也可以是函数（按 request 算）。
 * `hanging` 用于超时对照：`exchange` 永远不 settle。
 */
const hostOf = ({ reply, hanging = false } = {}) => {
  const requests = []
  const aborted = []
  return {
    requests,
    aborted,
    exchange: async (request) => {
      requests.push(request)
      if (hanging) {
        return new Promise(() => {})
      }
      return typeof reply === 'function' ? reply(request) : reply
    },
    abort: (reason) => {
      aborted.push(reason)
    },
  }
}

const extractorOf = ({ host, timer, timeoutMs = 60_000 }) =>
  bridge.createWebViewIdbExtractor({ host, timeout: timer.port, timeoutMs, dbName: dbNameDeclared() })

/**
 * 跑一次提取并取回「失败结论」。
 *
 * 每个负向对照都必须断言**没有拿到任何导出**：返回 `undefined` 说明提取器老实抛了；
 * 若它返回一份 `{ stores: [] }`（= 看起来成功的空结果），用例会在这里红。
 */
const extractExpectingFailure = async ({ host, timer, timeoutMs }) => {
  let produced
  const failed = extractorOf({ host, timer, timeoutMs })
    .extract()
    .then(
      (value) => {
        produced = value
        return undefined
      },
      (reason) => reason,
    )
  const error = await failed
  assert.equal(produced, undefined, '失败时不得返回任何导出（尤其不是「看起来成功的空导出」）')
  assert.ok(error instanceof Error, '失败必须抛 Error，不许返回 ok:false 之类的结果对象')
  return error
}

// ───────────────────────── 旧库消息夹具（= 页面会发出来的那条文本） ─────────────────────────

const FILE_ONE_TEXT = 'attachment-one'
const base64Of = (text) => Buffer.from(text, 'utf8').toString('base64')

const sessionRows = () => [
  {
    id: 'sess-a',
    title: '第一章',
    createdAt: 100,
    updatedAt: 300,
    rootMessageId: 'a1',
    messages: [
      { id: 'a1', role: 'user', content: '开场', createdAt: 110, files: [{ id: 'file-1', name: 'note.txt' }] },
      { id: 'a2', role: 'assistant', content: '回应', createdAt: 120, parentId: 'a1' },
    ],
  },
  {
    id: 'sess-b',
    title: '第二章',
    createdAt: 200,
    updatedAt: 210,
    messages: [
      { id: 'b1', role: 'user', content: '继续', createdAt: 205, files: [{ id: 'file-2', name: 'lost.bin' }] },
    ],
  },
]

/**
 * 一份合法的页面消息。
 *
 * 刻意包含三种形状：
 *   1. `files` 行带原件（blob 已被页面摘到 `blobs` 里，行上不留二进制）；
 *   2. 消息引用了一个旧库里**本来就没有原件**的附件（file-2）：既有降级状态，导出器要登记 `absent`；
 *   3. 设置里既有合法值也有脏值，还有一个前缀之外、不归桥接迁移管的键。
 */
const legacyDump = (dbName = dbNameDeclared()) => ({
  kind: bridge.LEGACY_IDB_MESSAGE_KIND,
  ok: true,
  dbName,
  version: dbVersionDeclared(),
  storeNames: ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'appAssets'],
  stores: [
    { name: 'sessions', keyPath: 'id', rows: sessionRows() },
    {
      name: 'sessionSummaries',
      keyPath: 'id',
      rows: [
        { id: 'sess-a', title: '第一章', createdAt: 100, updatedAt: 300, fileIds: ['file-1'] },
        { id: 'sess-b', title: '第二章', createdAt: 200, updatedAt: 210, fileIds: ['file-2'] },
      ],
    },
    { name: 'files', keyPath: 'id', rows: [{ id: 'file-1', name: 'note.txt', size: FILE_ONE_TEXT.length }] },
    { name: 'sessionsStaging', keyPath: 'id', rows: [{ id: 'staging-session', title: '上次没做完的导入' }] },
    { name: 'filesStaging', keyPath: 'id', rows: [] },
    { name: 'appAssets', keyPath: 'key', rows: [{ key: 'chat-background', value: 'asset-1', updatedAt: 500 }] },
  ],
  blobs: [
    {
      store: 'files',
      field: 'blob',
      key: 'file-1',
      bytes: Buffer.byteLength(FILE_ONE_TEXT, 'utf8'),
      base64: base64Of(FILE_ONE_TEXT),
    },
  ],
  settings: {
    'chat-demo:theme-preference': 'dark',
    'chat-demo:chat-mode': 'expert',
    'chat-demo:thinking-display': 'purple',
    'something-else': 'not-a-setting',
  },
})

// ───────────────────────── 正向：合法消息 → 逐字段对上 bridgeMigration 的输入形状 ─────────────────────────

test('合法导出：解析成功，且字段与 exportLegacySnapshot 的输入形状逐字段对上', async () => {
  const timer = timerOf()
  const host = hostOf({ reply: JSON.stringify(legacyDump()) })
  const exported = await extractorOf({ host, timer }).extract()

  // 1) 提取器交出的字段（= 页面上报的那一份）
  assert.equal(exported.dbName, dbNameDeclared())
  assert.equal(exported.version, dbVersionDeclared())
  // 这份 fixture 是一台 v12 设备：只有 v12 就有的 6 张强制层 store（W13-01 A 的两层口径）。
  // 所以它报的清单必须**恰好**等于强制层，且强制层的每一张都必须出现在建库语句里（不许写死第二份）。
  const requiredDeclared = storesDeclaredInDb().filter((name) => bridge.LEGACY_IDB_REQUIRED_STORES.includes(name))
  assert.deepEqual(requiredDeclared, [...bridge.LEGACY_IDB_REQUIRED_STORES].sort(), '强制层的每一张 store 都必须在建库语句里')
  assert.deepEqual([...exported.storeNames].sort(), requiredDeclared, 'v12 设备报的 store 清单必须恰好是强制层')
  assert.deepEqual([...exported.stores.map((store) => store.name)].sort(), requiredDeclared)
  assert.deepEqual(
    exported.stores.map((store) => [store.name, store.keyPath, store.rows.length]),
    [
      ['sessions', 'id', 2],
      ['sessionSummaries', 'id', 2],
      ['files', 'id', 1],
      ['sessionsStaging', 'id', 1],
      ['filesStaging', 'id', 0],
      ['appAssets', 'key', 1],
    ],
    '摘走 blob 之后行数与主键路径必须原样',
  )
  assert.deepEqual(exported.blobs, [
    {
      store: 'files',
      field: 'blob',
      key: 'file-1',
      bytes: Buffer.byteLength(FILE_ONE_TEXT, 'utf8'),
      base64: base64Of(FILE_ONE_TEXT),
    },
  ])
  assert.equal(exported.stores[2].rows[0].blob, undefined, '行上不得留二进制（它进不了 postMessage 的 JSON）')
  assert.equal(timer.cancelledMs.length, 1, '成功后必须撤掉超时定时器（别留一个悬着的表）')

  // 2) 宿主拿到的页面：库名抄自 db.ts，且**不传 version**（传了就会顺手建库）
  assert.equal(host.requests.length, 1)
  const html = host.requests[0].html
  assert.equal(host.requests[0].timeoutMs, 60_000)
  assert.ok(html.includes(JSON.stringify(dbNameDeclared())), '页面脚本里必须是 db.ts 的库名字面量')
  assert.ok(html.includes('indexedDB.databases()'), '开库前必须先查库是否存在（否则会新建空库）')
  assert.match(html, /indexedDB\.open\(DB_NAME\)/, '只按库名打开，不传版本')
  assert.equal(/indexedDB\.open\(DB_NAME\s*,/.test(html), false, '不得给 open() 传版本参数')
  assert.ok(html.includes("onupgradeneeded"), 'onupgradeneeded 必须当「库其实不存在」处理')
  assert.ok(html.includes('ReactNativeWebView'), '页面必须往 react-native-webview 的桥回消息')

  // 3) 折成 W8-12 的两个端口，字段名逐个对上端口合同（不是「看起来像」）
  const { source, settings } = bridge.legacyBridgePortsFromExport(exported)
  assert.deepEqual(Object.keys(source).sort(), ['close', 'readAll', 'readOriginal', 'storeNames', 'version'])
  assert.deepEqual(Object.keys(settings).sort(), ['readAll'])
  assert.equal(await source.version(), dbVersionDeclared())
  assert.deepEqual([...(await source.storeNames())].sort(), requiredDeclared)
  assert.deepEqual(await source.readAll('sessions'), sessionRows(), '会话行必须原样（不增不减不改）')
  assert.equal(await source.readOriginal('file-2'), undefined, '没有原件的附件读出来是 undefined（由导出器判 absent）')
  const originalBytes = await source.readOriginal('file-1')
  assert.equal(new TextDecoder().decode(originalBytes), FILE_ONE_TEXT, '原件字节必须原样往返')
  const filesRow = (await source.readAll('files'))[0]
  assert.ok(filesRow.blob instanceof Blob, 'files 行的 blob 必须还原成 Blob（导出器用它判「行在字节不在」）')
  assert.equal(new TextDecoder().decode(new Uint8Array(await filesRow.blob.arrayBuffer())), FILE_ONE_TEXT)
  await source.close()

  // 4) 真的喂给 W8-12 的导出器：口径（计数 / 原件哈希 / 附件 / 设置前缀 / 指纹）全部对得上
  const snapshot = await bridge.exportLegacySnapshot({
    clock: { now: () => FIXED_NOW },
    checksum,
    source: bridge.legacySourceFromExport(exported),
    settings: bridge.legacySettingsFromExport(exported),
  })
  assert.equal(snapshot.sourceVersion, exported.version)
  assert.equal(snapshot.targetVersion, 15)
  assert.equal(snapshot.exportedAt, FIXED_NOW, '导出时刻只来自注入的时钟')
  assert.deepEqual(
    snapshot.stores.map((store) => [store.name, store.count, store.ids]),
    [
      ['sessions', 2, ['sess-a', 'sess-b']],
      ['sessionSummaries', 2, ['sess-a', 'sess-b']],
      ['files', 1, ['file-1']],
      ['appAssets', 1, ['chat-background']],
    ],
    '暂存区残渣不进快照；appAssets 的主键是 key',
  )
  assert.deepEqual(
    snapshot.attachments.map((attachment) => [attachment.fileId, attachment.origin, attachment.referencedBy]),
    [
      ['file-1', 'original', ['a1']],
      ['file-2', 'absent', ['b1']],
    ],
    'file-2 在旧库里本来就没有原件：如实登记 absent，不是损坏',
  )
  assert.deepEqual(snapshot.corruptAttachments, [])
  const fileAttachment = snapshot.attachments[0]
  assert.equal(fileAttachment.bytes, Buffer.byteLength(FILE_ONE_TEXT, 'utf8'))
  assert.equal(fileAttachment.sha256, createHash('sha256').update(FILE_ONE_TEXT).digest('hex'))
  assert.deepEqual(snapshot.stores[2].records, [{ id: 'file-1', name: 'note.txt', size: FILE_ONE_TEXT.length }])
  assert.deepEqual(snapshot.settings.entries, {
    'chat-demo:chat-mode': 'expert',
    'chat-demo:theme-preference': 'dark',
    'chat-demo:thinking-display': 'purple',
  })
  assert.equal(snapshot.settings.semantics['chat-demo:thinking-display'], 'default', '脏值的生效语义是缺省')
  assert.equal(snapshot.settings.entries['something-else'], undefined, '前缀之外的键不归桥接迁移管')
  assert.match(snapshot.sourceFingerprint, /^[0-9a-f]{64}$/)
  assert.equal(snapshot.stores[0].records[0].messages.length, 2, '消息树原样（含 parentId）')
})

// ───────────────────────── 负向对照 1：坏 JSON ─────────────────────────

test('负向对照：宿主交出坏 JSON ⇒ 抛，且没有返回成功的空结果', async () => {
  const timer = timerOf()
  const truncated = JSON.stringify(legacyDump()).slice(0, 120)
  const error = await extractExpectingFailure({ host: hostOf({ reply: truncated }), timer })
  assert.equal(error.name, 'LegacyIdbExtractError')
  assert.equal(error.code, 'payload-not-json', `坏 JSON 必须报 payload-not-json，实际 ${error.code}`)
  assert.equal(error.bridgeCode, 'legacy-unavailable')
  assert.match(error.message, /不是 JSON/)
  assert.equal(timer.cancelledMs.length, 1, '宿主已交付消息：定时器必须被撤掉，别等到超时再重复失败')

  // 空消息同样不许被当成「旧库没有数据」
  const emptyTimer = timerOf()
  const empty = await extractExpectingFailure({ host: hostOf({ reply: '   ' }), timer: emptyTimer })
  assert.equal(empty.code, 'payload-not-json')
})

// ───────────────────────── 负向对照 2：形状缺 store ─────────────────────────

test('负向对照：页面少读一个 store ⇒ 抛（不许把没读完的 store 当成 0 条）', async () => {
  // 2a) storeNames 里有 files，stores 里没有 = 读一半
  const halfRead = legacyDump()
  halfRead.stores = halfRead.stores.filter((store) => store.name !== 'files')
  const halfTimer = timerOf()
  const halfError = await extractExpectingFailure({ host: hostOf({ reply: JSON.stringify(halfRead) }), timer: halfTimer })
  assert.equal(halfError.code, 'payload-shape')
  assert.match(halfError.message, /files/)

  // 2b) 两边都没有 files = 缺 v12 基线 store
  const missing = legacyDump()
  missing.storeNames = missing.storeNames.filter((name) => name !== 'files')
  missing.stores = missing.stores.filter((store) => store.name !== 'files')
  missing.blobs = []
  const missingTimer = timerOf()
  const missingError = await extractExpectingFailure({
    host: hostOf({ reply: JSON.stringify(missing) }),
    timer: missingTimer,
  })
  assert.equal(missingError.code, 'missing-required-store')
  assert.equal(missingError.bridgeCode, 'missing-required-store')
  assert.match(missingError.message, /files/)

  // 2c) 一个 store 都没报 = 空清单（最常见的「假装没有旧数据」）
  const vacant = legacyDump()
  vacant.storeNames = []
  vacant.stores = []
  vacant.blobs = []
  const vacantError = await extractExpectingFailure({ host: hostOf({ reply: JSON.stringify(vacant) }), timer: timerOf() })
  assert.equal(vacantError.code, 'payload-shape')
})

// ───────────────────────── 负向对照 3：超时 ─────────────────────────

test('负向对照：旧库在限期内不回消息 ⇒ 超时抛，且没有返回成功的空结果', async () => {
  const timer = timerOf()
  const host = hostOf({ hanging: true })
  const pending = extractorOf({ host, timer, timeoutMs: 45_000 }).extract().then(
    (value) => ({ produced: value }),
    (reason) => ({ error: reason }),
  )
  await Promise.resolve()
  assert.equal(timer.pending.length, 1, '提取必须装一次超时表')
  assert.equal(timer.pending[0].ms, 45_000, '定时时长只来自注入的 timeoutMs')
  assert.equal(host.requests.length, 1, '宿主已经收到页面（所以超时是真的「没回消息」，不是没装载）')
  timer.fire()
  const outcome = await pending
  assert.equal(outcome.produced, undefined, '超时不得返回任何导出（尤其不是空导出）')
  assert.equal(outcome.error.name, 'LegacyIdbExtractError')
  assert.equal(outcome.error.code, 'timeout')
  assert.equal(outcome.error.bridgeCode, 'legacy-unavailable')
  assert.match(outcome.error.message, /超时/)
  assert.deepEqual(host.aborted, ['timeout'], '超时必须顺手卸载 WebView（否则那条读库连接一直挂着）')
})

// ───────────────────────── 负向对照 4：旧库不可读 ≠ 没有旧数据 ─────────────────────────

test('负向对照：页面报「旧库不存在」⇒ 抛 legacy-unavailable，不降级成空导出', async () => {
  const dump = {
    kind: bridge.LEGACY_IDB_MESSAGE_KIND,
    ok: false,
    code: 'legacy-unavailable',
    detail: 'legacy-db-not-found:chat-demo',
  }
  const error = await extractExpectingFailure({ host: hostOf({ reply: JSON.stringify(dump) }), timer: timerOf() })
  assert.equal(error.code, 'legacy-unavailable')
  assert.equal(error.bridgeCode, 'legacy-unavailable')
  assert.match(error.message, /legacy-db-not-found/)

  // 库名对不上（读到了另一个库）同样不许当旧库用
  const otherDb = legacyDump('some-other-db')
  const mismatch = await extractExpectingFailure({ host: hostOf({ reply: JSON.stringify(otherDb) }), timer: timerOf() })
  assert.equal(mismatch.code, 'db-name-mismatch')

  // 宿主装载失败（白屏 / 脚本被拦）也不是「没有旧数据」
  const host = hostOf({ hanging: false })
  host.exchange = async () => {
    throw new Error('net::ERR_BLOCKED_BY_CLIENT')
  }
  const load = await extractExpectingFailure({ host, timer: timerOf() })
  assert.equal(load.code, 'webview-load-failed')
  assert.match(load.message, /ERR_BLOCKED_BY_CLIENT/)
})

// ───────────────────────── 常量与 db.ts 一致（现场比对，不写死第二份） ─────────────────────────

test('库名 / 版本 / store 清单与 db.ts 的建库语句一致', () => {
  assert.equal(bridge.LEGACY_IDB_NAME, dbNameDeclared(), 'LEGACY_IDB_NAME 必须等于 db.ts 的库名字面量')
  assert.equal(bridge.LEGACY_IDB_SCHEMA_VERSION, dbVersionDeclared(), 'LEGACY_IDB_SCHEMA_VERSION 必须等于 DB_VERSION')
  assert.deepEqual([...bridge.LEGACY_IDB_BASELINE_STORES].sort(), storesDeclaredInDb(), '基线 store 清单必须与 db.ts 建库语句逐字一致')
  assert.equal(bridge.LEGACY_IDB_MESSAGE_KIND, 'legacy-idb-export')
})
