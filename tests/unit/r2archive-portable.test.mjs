// [layer: unit | 依赖: 无（纯 Node；真 fflate + 真 WebCrypto 端口，不碰文件系统 / IndexedDB / 平台库） | 耗时: <2s]
//
// R2 复审 P0-07：**L4 用户主动加密归档入口**真正接通的回归。
//
// 钉住七件必须成立的事（每一件都是「接错就会让用户丢数据或被骗」的那一类）：
//   §1 导出 → 导入往返后 A 类数据（会话 / 消息 / 分支 / 附件引用）逐字节一致，且再导出与首份归档逐字节相等；
//   §2 口令错**失败关闭**：不产生半导入（事务零开启、库里零写入）；
//   §3 容器篡改（改 1 个字节）被检出，且不当成「口令错以外的成功」；
//   §4 未知容器版本 / 未知 KDF 版本一律拒绝（不猜参数）；
//   §5 清单里含 `../evil.json` 越权条目整包拒绝；
//   §6 导入前必须有预览与确认：没确认就调提交，一个字节都不写；
//   §7 导出回执不出现「已安全保管 / 已云端备份」这类本 App 证明不了的措辞。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/r2archive-portable.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { unzip, zip } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const portable = await loadTsModule('apps/mobile/src/presentation/data-protection/portableArchive.ts')
const cryptoMod = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const sha = await loadTsModule('packages/infrastructure/src/crypto/sha256.ts')
const history = await loadTsModule('packages/core/src/history/index.ts')

const sha256Hex = sha.sha256Hex

/**
 * ZIP 编解码替身：用被测链路同一套底层库（fflate）在测试里直接做「条目 ↔ 字节」，
 * 不加载 `presentation/settings/archiveZip.ts`（它用了构造器参数属性，Node 的 strip-only
 * 类型擦除模式不支持，与本次改动无关）。
 */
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
const { exportHistory, inspectArchive, planImport, commitImport, createImportProtection } = history
const { createBackupCrypto } = cryptoMod
const {
  exportPortableArchive,
  preparePortableImport,
  commitPortableImport,
  formatExportReceipt,
  formatImportPreview,
  sealPortableContainer,
} = portable

const enc = (text) => new TextEncoder().encode(text)
const PASSPHRASE = 'correct horse battery staple 口令'
const NOW = 1_764_500_000_000
const ITERATIONS = 100_000 // 单测专用：登记区间 [100k, 4M] 的下限（生产是 600k）
/** 每次新建一个端口：PBKDF2 派生是纯计算，多实例之间没有状态。 */
const newCrypto = () => createBackupCrypto({ iterations: ITERATIONS })

// ───────────────────────────────────────── A 类数据夹具（会话 / 消息 / 分支 / 附件引用）

const ORIGINAL_BYTES = enc('附件原件的字节：这一段必须逐字节往返')
const ORIGINAL_SHA = sha256Hex(ORIGINAL_BYTES)
const ATTACHMENT_ID = `att:${ORIGINAL_SHA}`
const REQUIRED_FEATURES = ['sessions', 'message-tree', 'attachments']

const fixtures = () => [
  {
    id: 's-1',
    title: '会话一',
    // 分支：m-2a / m-2b 同父（parentId = m-1），当前停在 m-2b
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
          { id: ATTACHMENT_ID, name: 'a.bin', mimeType: 'application/octet-stream', size: ORIGINAL_BYTES.length, sha256: ORIGINAL_SHA },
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

/** 内存「本机库」：写入只能发生在 `beginTransaction()` 之后 —— 于是「零写入」可被数出来。 */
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
        putSession: async (session) => {
          sessions.set(session.id, session)
        },
        readSession: async (id) => sessions.get(id),
        putAttachment: async (meta) => {
          attachments.set(meta.id, meta)
        },
        putOriginal: async (id, bytes) => {
          originals.set(id, bytes)
        },
        commit: async () => undefined,
        rollback: async () => undefined,
      }
    },
  }
  return { ports, sessions, attachments, originals, beginCalls: () => beginCalls }
}

const makePortablePorts = (store, capture = {}, options = {}) => {
  const source = options.sourceSessions ?? fixtures()
  const crypto = newCrypto()
  return {
    crypto,
    history: {
      export: (exportOptions) =>
        exportHistory(
          {
            readSessions: async () => store.sessions.size === 0 ? source : [...store.sessions.values()],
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
    newSalt: () => {
      const salt = new Uint8Array(16)
      globalThis.crypto.getRandomValues(salt)
      return salt
    },
    existing: async () => ({ sessionIds: [...store.sessions.keys()], attachments: [] }),
    now: () => NOW,
    deliver: async (bytes, fileName) => {
      capture.bytes = bytes
      capture.fileName = fileName
      return { ok: true, uri: `file:///cache/${fileName}` }
    },
  }
}

const latestContainer = async () => {
  const capture = {}
  const store = makeStore()
  const ports = makePortablePorts(store, capture)
  const result = await exportPortableArchive({ ports, passphrase: PASSPHRASE })
  assert.equal(result.ok, true, '导出必须成功（否则后续负向用例没有输入）')
  assert.ok(capture.bytes instanceof Uint8Array, '导出必须真的把字节交给出口')
  return { bytes: capture.bytes, receipt: result.receipt, store, ports }
}

// ───────────────────────────────────────── §1 往返逐字节一致

test('§1 导出 → 导入往返：A 类数据（会话 / 消息 / 分支 / 附件引用）逐字节一致', async () => {
  const capture = {}
  const sourceStore = makeStore()
  const sourcePorts = makePortablePorts(sourceStore, capture)

  // 第一份归档（导出侧的条目由 core 的 exportHistory 产出，作为字节基准）
  const firstEntries = (await sourcePorts.history.export()).entries
  const exported = await exportPortableArchive({ ports: sourcePorts, passphrase: PASSPHRASE })
  assert.equal(exported.ok, true, JSON.stringify(exported))

  // 导入到一台「空库」
  const target = makeStore()
  const targetPorts = makePortablePorts(target)
  const prepared = await preparePortableImport({
    ports: targetPorts,
    bytes: capture.bytes,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(prepared.ok, true, JSON.stringify(prepared.failure ?? {}))
  assert.equal(prepared.prepared.preview.insert, 2, '空库导入两段会话都应是「新增」')
  assert.equal(prepared.prepared.preview.replace, 0)
  assert.equal(prepared.prepared.preview.attachWrite, 1, '附件原件应写入一次')
  assert.equal(prepared.prepared.preview.verifiedOriginals, 1, '清单里有摘要的原件必须逐条核对通过')
  assert.equal(prepared.prepared.preview.unverifiedOriginals, 0)
  assert.match(formatImportPreview(prepared.prepared.preview), /还没有写入任何数据/)

  const committed = await commitPortableImport({
    ports: targetPorts,
    prepared: prepared.prepared,
    confirm: { confirmed: true },
  })
  assert.equal(committed.ok, true, JSON.stringify(committed))

  // ① 会话树逐字段相等（分支 = 同一 parentId 的兄弟消息 + rootMessageId 指向当前分支）
  const restored = [...target.sessions.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
  /** A 类数据逐字段比对：只比「用户真的拥有的东西」，不比编解码器自己补的 `originalPath` 等搬运字段。 */
  const shape = (session) => ({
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
  assert.deepEqual(restored.map(shape), fixtures().map(shape))
  const branch = restored[0].messages.filter((message) => message.parentId === 'm-1').map((message) => message.id)
  assert.deepEqual(branch, ['m-2a', 'm-2b'], '分支的两条兄弟消息必须都在，且顺序稳定')
  assert.equal(restored[0].rootMessageId, 'm-2b', '当前分支指针不能丢')
  assert.equal(restored[0].messages[0].attachments[0].id, ATTACHMENT_ID, '附件引用必须原样保留')

  // ② 原件字节逐字节相等
  const restoredOriginal = target.originals.get(ATTACHMENT_ID)
  assert.ok(restoredOriginal instanceof Uint8Array, '原件必须真的写进了本机')
  assert.equal(Buffer.compare(Buffer.from(restoredOriginal), Buffer.from(ORIGINAL_BYTES)), 0)

  // ③ 再导出 = 与首份归档逐字节相等（固定点；键序/数字格式漂移都会在这里露出来）
  const secondEntries = (await targetPorts.history.export()).entries
  assert.deepEqual(
    secondEntries.map((entry) => entry.path),
    firstEntries.map((entry) => entry.path),
    '条目顺序必须一致（manifest 首位 + 原件按 id 升序）',
  )
  for (const [index, first] of firstEntries.entries()) {
    assert.equal(
      Buffer.compare(Buffer.from(secondEntries[index].bytes), Buffer.from(first.bytes)),
      0,
      `条目 ${first.path} 的字节必须逐字节一致`,
    )
  }
  assert.equal(exported.receipt.sessions, 2)
  assert.equal(exported.receipt.messages, 4)
  assert.equal(exported.receipt.originals, 1)
  assert.equal(exported.receipt.keyVersion, 1)
})

// ───────────────────────────────────────── §2 口令错 → 失败关闭

test('§2 错误口令失败关闭：不产生半导入（事务零开启、库里零写入）', async () => {
  const { bytes } = await latestContainer()
  const target = makeStore()
  const targetPorts = makePortablePorts(target)

  const prepared = await preparePortableImport({
    ports: targetPorts,
    bytes,
    passphrase: 'wrong passphrase',
    strategy: 'merge',
  })
  assert.equal(prepared.ok, false, '错口令绝不能通过')
  assert.equal(prepared.failure.code, 'passphrase-or-tamper', '口令错与被改动在密码学上同一类，不区分（防口令预言机）')
  assert.ok(prepared.failure.hint.length > 0, '失败必须给可执行建议')
  assert.equal(target.beginCalls(), 0, '校验没过时绝不开事务')
  assert.equal(target.sessions.size, 0)
  assert.equal(target.attachments.size, 0)
  assert.equal(target.originals.size, 0)

  // 只读安全模式同样在解密之前就挡下（连口令都不试）
  const readOnly = await preparePortableImport({
    ports: targetPorts,
    bytes,
    passphrase: PASSPHRASE,
    strategy: 'merge',
    readOnly: true,
  })
  assert.equal(readOnly.ok, false)
  assert.equal(readOnly.failure.code, 'read-only')
  assert.equal(target.beginCalls(), 0)
})

// ───────────────────────────────────────── §3 容器篡改

test('§3 容器篡改（改 1 个字节）被检出，且不产生任何写入', async () => {
  const { bytes } = await latestContainer()
  const tampered = bytes.slice()
  // 末 16 字节是 GCM tag：改其中 1 个字节必须被认证性挡住
  tampered[tampered.length - 5] ^= 0xff

  const target = makeStore()
  const targetPorts = makePortablePorts(target)
  const prepared = await preparePortableImport({
    ports: targetPorts,
    bytes: tampered,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(prepared.ok, false, '篡改过的容器绝不能通过')
  assert.equal(prepared.failure.code, 'passphrase-or-tamper')
  assert.equal(target.beginCalls(), 0, '被篡改的包一个字节都不许写')
  assert.equal(target.originals.size, 0)

  // 改头部（盐）同样过不去：派生出不同 KEK → 认证失败
  const headerLen = ((bytes[5] ?? 0) << 8) | (bytes[6] ?? 0)
  const headerAt = 7
  const saltTampered = bytes.slice()
  const saltJson = JSON.parse(new TextDecoder().decode(bytes.subarray(headerAt, headerAt + headerLen)))
  saltJson.salt = '07'.repeat(16)
  const newHeader = enc(JSON.stringify(saltJson))
  const rebuilt = new Uint8Array(7 + newHeader.length + (bytes.length - headerAt - headerLen))
  rebuilt.set(bytes.subarray(0, 5), 0)
  rebuilt[5] = (newHeader.length >>> 8) & 0xff
  rebuilt[6] = newHeader.length & 0xff
  rebuilt.set(newHeader, 7)
  rebuilt.set(bytes.subarray(headerAt + headerLen), 7 + newHeader.length)
  const saltPrepared = await preparePortableImport({
    ports: targetPorts,
    bytes: rebuilt,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(saltPrepared.ok, false, '换盐后的容器必须解不开')
  assert.equal(target.beginCalls(), 0)
})

// ───────────────────────────────────────── §4 未知版本拒绝

test('§4 未知版本拒绝：容器版本 / 外层格式版本都不猜着解', async () => {
  const { bytes } = await latestContainer()
  const headerLen = ((bytes[5] ?? 0) << 8) | (bytes[6] ?? 0)
  const jbkAt = 7 + headerLen
  // JBK1 布局：魔数 4 / 容器版本 1（偏移 +4）
  const badContainerVersion = bytes.slice()
  badContainerVersion[jbkAt + 4] = 9

  const target = makeStore()
  const targetPorts = makePortablePorts(target)
  const byContainer = await preparePortableImport({
    ports: targetPorts,
    bytes: badContainerVersion,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(byContainer.ok, false)
  assert.equal(byContainer.failure.code, 'unsupported-version', '这不可能是口令问题，必须报版本')

  // 外层格式版本被改高
  const headerJson = JSON.parse(new TextDecoder().decode(bytes.subarray(7, 7 + headerLen)))
  headerJson.v = 99
  const mutatedHeader = enc(JSON.stringify(headerJson))
  const rebuilt = new Uint8Array(7 + mutatedHeader.length + (bytes.length - 7 - headerLen))
  rebuilt.set(bytes.subarray(0, 5), 0)
  rebuilt[5] = (mutatedHeader.length >>> 8) & 0xff
  rebuilt[6] = mutatedHeader.length & 0xff
  rebuilt.set(mutatedHeader, 7)
  rebuilt.set(bytes.subarray(7 + headerLen), 7 + mutatedHeader.length)
  const byFormat = await preparePortableImport({
    ports: targetPorts,
    bytes: rebuilt,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(byFormat.ok, false)
  assert.equal(byFormat.failure.code, 'unsupported-version')
  assert.equal(target.beginCalls(), 0)

  // 不是本 App 的加密归档（魔数不对）→ 单独一类，提示「选错文件」而不是「口令错」
  const notOurs = new Uint8Array(bytes)
  notOurs[0] = 0x51
  const byMagic = await preparePortableImport({
    ports: targetPorts,
    bytes: notOurs,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(byMagic.ok, false)
  assert.equal(byMagic.failure.code, 'not-archive')
})

// ───────────────────────────────────────── §5 越权条目

test('§5 清单里含 ../evil.json 越权条目：整包拒绝，条目永不落地', async () => {
  const crypto = newCrypto()
  const salt = new Uint8Array(16).fill(3)
  const evilEntries = [
    {
      path: 'manifest.json',
      bytes: enc(JSON.stringify({ formatVersion: 1, requiredFeatures: REQUIRED_FEATURES })),
    },
    {
      path: 'archive.json',
      bytes: enc(JSON.stringify({ formatVersion: 1, requiredFeatures: REQUIRED_FEATURES, sessions: [] })),
    },
    { path: '../evil.json', bytes: enc('{"escape":true}') },
  ]
  const sealed = await sealPortableContainer({
    plain: await zipArchive(evilEntries),
    passphrase: PASSPHRASE,
    crypto,
    salt,
  })
  assert.equal(sealed.ok, true, JSON.stringify(sealed.failure ?? {}))

  const target = makeStore()
  const targetPorts = makePortablePorts(target)
  const prepared = await preparePortableImport({
    ports: targetPorts,
    bytes: sealed.container,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(prepared.ok, false, '越权路径的包必须整包拒绝')
  assert.equal(prepared.failure.code, 'path-traversal')
  assert.match(prepared.failure.title, /\.\./, '结论要指名「越出备份目录」这件事')
  assert.equal(target.beginCalls(), 0)
  assert.equal(target.sessions.size, 0)

})

// ───────────────────────────────────────── §6 未确认不得写库

test('§6 导入前必须有预览与确认：没确认就调提交，一个字节都不写', async () => {
  const { bytes } = await latestContainer()
  const target = makeStore()
  const targetPorts = makePortablePorts(target)

  const prepared = await preparePortableImport({
    ports: targetPorts,
    bytes,
    passphrase: PASSPHRASE,
    strategy: 'merge',
  })
  assert.equal(prepared.ok, true)
  // 预览阶段本身就是零写入：连事务都没开
  assert.equal(target.beginCalls(), 0, '预览阶段不许开事务')

  const noToken = await commitPortableImport({ ports: targetPorts, prepared: prepared.prepared, confirm: null })
  assert.equal(noToken.ok, false)
  assert.equal(noToken.failure.code, 'not-confirmed')

  const emptyToken = await commitPortableImport({ ports: targetPorts, prepared: prepared.prepared, confirm: {} })
  assert.equal(emptyToken.ok, false)
  assert.equal(emptyToken.failure.code, 'not-confirmed')

  assert.equal(target.beginCalls(), 0, '没确认就绝不开事务')
  assert.equal(target.sessions.size, 0)
  assert.equal(target.originals.size, 0)

  // 确认之后才真的写
  const confirmed = await commitPortableImport({
    ports: targetPorts,
    prepared: prepared.prepared,
    confirm: { confirmed: true },
  })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.added, 2)
  assert.equal(target.beginCalls(), 1)
  assert.equal(target.sessions.size, 2)
})

// ───────────────────────────────────────── §7 回执措辞

test('§7 导出回执只说「交给了系统分享面板」：不出现「已安全保管 / 已云端备份」', async () => {
  const { receipt } = await latestContainer()
  const text = formatExportReceipt(receipt)
  const banned = ['已安全保管', '安全保管', '已云端备份', '云端备份', '已备份到云', '已上传', '已异地保管', '安全保存']
  for (const phrase of banned) {
    assert.equal(text.includes(phrase), false, `回执不许出现「${phrase}」这类本 App 无法证明的措辞`)
  }
  assert.ok(text.includes('已交给系统分享面板'), '回执要如实说明字节交给了谁')
  assert.ok(text.includes('本机没有上传任何内容'), '必须明确「没有上传」')
  assert.ok(text.includes('无法确认'), '必须承认「是否保存成功无法确认」')
  assert.ok(text.includes('密钥代次 v1') && text.includes('KDF v1'), '回执要记密钥代次与 KDF 版本')
  assert.ok(text.includes('2 个会话') && text.includes('4 条消息'), '回执要记范围与条数')
  assert.equal(receipt.formatVersion, 1)
  assert.ok(receipt.fileName.endsWith('.jlpk'))
  assert.equal(receipt.exportedAtMs, NOW)
  // 口令不进回执（也不进文件名）
  assert.equal(text.includes(PASSPHRASE), false)
})
