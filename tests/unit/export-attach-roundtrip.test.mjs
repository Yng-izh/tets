// [layer: unit | 依赖: 内存 SQLite 驱动 + 真附件仓储 + 内存 DurableFilePort + 内容寻址仓 + 真 fflate + 真 WebCrypto 端口 | 耗时: <15s]
//
// 设备实测：带附件的数据点「生成备份文件」失败，日志 `export 失败 code=invalid-input（… archive zip error: corrupt）`。
//
// 真因（本文件前两条钉住，撤销修复即转红）：
//   `presentation/settings/archiveZip.ts` 的 `zipArchive` 用 fflate 的**异步** `zip()`。该 API 对「单个条目 ≥ 160000 字节」
//   的文件改走 Web Worker（`new Worker(...)`），Hermes 没有 `Worker` → 抛 `Worker is not defined`，被 catch 后统一包成
//   `ArchiveZipError('corrupt')`。fixture 里 307200B 的原件触发；27277B 的 PNG、5863B 的文本、以及没有附件时的清单 / 会话
//   条目都在 160000 以下，走同步 deflate，所以「无附件」或「只有小附件」时从不暴露。
//   对称地，`unzipArchive` 用异步 `unzip()`：解压后 ≥ 524288B 且压缩率超过 20% 的条目同样走 Worker（导入侧同一颗雷）。
//   与 `att:` 冒号条目名、同一 sha 重复引用、`subarray` 视图都无关（见后面各条：它们在修复后的往返里全部通过）。
//
// Node 默认的 fflate 是 worker_threads 版（有 Worker），测不出来；设备走 Metro 的浏览器构建（`new Worker`）。
// 所以本文件把 archiveZip.ts 里的 `fflate` 解析到 `fflate/esm/browser.js`，且断言 `typeof Worker === 'undefined'`
// （Node 本来就没有全局 Worker），与 Hermes 同形。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/export-attach-roundtrip.test.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { zipSync } from 'fflate'

import { ROOT, installTsResolve, loadTsModule, moduleUrl } from '../helpers/dom-env.mjs'
import { buildFixtureArchive, createEnv, history, rows, runImport, sha256Hex, tableCounts } from './attach-import-harness.mjs'

// archiveZip.ts 里的 fflate → 浏览器构建（与 Metro 打包进设备的那份同源）。后注册的 hook 先执行。
const browserFflate = moduleUrl('node_modules/fflate/esm/browser.js')
assert.ok(existsSync(path.join(ROOT, 'node_modules/fflate/esm/browser.js')))
installTsResolve({
  onResolve: (specifier, context) =>
    specifier === 'fflate' && String(context.parentURL).endsWith('/presentation/settings/archiveZip.ts')
      ? browserFflate
      : undefined,
})

const archiveZip = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const portable = await loadTsModule('apps/mobile/src/presentation/data-protection/portableArchive.ts')
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')

const PASSPHRASE = 'roundtrip9'
const NOW = 1_764_500_000_000
const ITERATIONS = 100_000 // 单测下限（生产 600k）

const fixture = await buildFixtureArchive()

// 形状与设备上的 /tmp/fixtures/expected.json 相同（3 会话 / 8 消息 / 4 引用 / 3 唯一原件：27277B / 5863B / 307200B）；
// 字节由 harness 确定性生成，所以 sha256 取自 fixture 本身（不是 expected.json 里的那三个值）。
const EXPECTED = {
  counts: { sessions: 3, messages: 8, message_attachments: 4, attachment_meta: 3, file_objects: 3 },
  attachments: fixture.atts.map((att) => ({ name: att.name, bytes: att.size, sha256: att.sha256 })),
}
assert.deepEqual(EXPECTED.attachments.map((a) => a.bytes), [27277, 5863, 307200])

/** 某个确定性、几乎不可压缩的字节串（与 fflate 的 level 无关，必然超过 160000 的 Worker 阈值）。 */
const noise = (size, seed = 7) => {
  let x = seed >>> 0
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    out[i] = x >>> 24
  }
  return out
}

/** 与 `useProtectionArchive` 同形的端口：真历史端口 + 真 `archiveZip` + 真加密端口，交付出口只截获字节。 */
const makePorts = (env, capture = {}) => ({
  crypto: createBackupCrypto({ iterations: ITERATIONS }),
  history: {
    export: (options) => history.exportHistory(env.deps.export, options),
    inspect: (entries) => history.inspectArchive(entries),
    plan: (inspection, existing, options) => history.planImport(inspection, existing, options),
    commit: (input) => history.commitImport(input, env.deps.commit, env.deps.protection),
  },
  pack: async (entries) => {
    const zipped = await archiveZip.zipArchive(entries)
    capture.entries = entries
    capture.zip = zipped
    return zipped
  },
  unpack: archiveZip.unzipArchive,
  sha256: async (bytes) => sha256Hex(bytes),
  newSalt: () => {
    const salt = new Uint8Array(16)
    globalThis.crypto.getRandomValues(salt)
    return salt
  },
  existing: async () => ({
    sessionIds: (await rows(env.driver, 'SELECT id FROM sessions')).map((row) => row.id),
    attachments: [],
  }),
  now: () => NOW,
  deliver: async (bytes, fileName) => {
    capture.container = bytes
    capture.fileName = fileName
    return { ok: true, uri: `file:///cache/${fileName}` }
  },
})

const importedEnv = async () => {
  const env = await createEnv()
  const outcome = await runImport(env, fixture.entries)
  assert.ok(outcome, '前置：fixture 必须能导入真仓储')
  assert.deepEqual(await tableCounts(env.driver), EXPECTED.counts)
  return env
}

const importContainer = async (env, container, passphrase = PASSPHRASE) => {
  const ports = makePorts(env)
  const prepared = await portable.preparePortableImport({ ports, bytes: container, passphrase, strategy: 'merge' })
  if (!prepared.ok) return { prepared }
  const committed = await portable.commitPortableImport({ ports, prepared: prepared.prepared, confirm: { confirmed: true } })
  return { prepared, committed }
}

const assertFixtureStored = async (env) => {
  assert.deepEqual(await tableCounts(env.driver), EXPECTED.counts)
  const objects = await rows(env.driver, 'SELECT attachment_id, sha256, byte_length FROM file_objects ORDER BY attachment_id')
  assert.equal(objects.length, 3)
  for (const expected of EXPECTED.attachments) {
    const row = objects.find((item) => item.sha256 === expected.sha256)
    assert.ok(row, `file_objects 缺 ${expected.name}`)
    assert.equal(row.byte_length, expected.bytes)
    const bytes = await env.attachmentPorts.readOriginal(row.attachment_id)
    assert.equal(bytes.byteLength, expected.bytes)
    assert.equal(await sha256Hex(bytes), expected.sha256, `${expected.name} 读回字节的 sha256 与 fixture 不符`)
  }
  // 同一张 PNG 被两个会话引用：引用 2 条、元数据 1 条、原件 1 份
  const png = EXPECTED.attachments[0]
  const refs = await rows(env.driver, 'SELECT session_id FROM message_attachments WHERE attachment_id = ?', [`att:${png.sha256}`])
  assert.equal(refs.length, 2)
  assert.equal(objects.filter((item) => item.sha256 === png.sha256).length, 1, '同一张 PNG 只存一份')
}

/** 把一份「导出前的明文 ZIP」解出内容：会话树（含引用）+ 原件 sha 集合。 */
const decodeContent = async (zipBytes) => {
  const entries = await archiveZip.unzipArchive(zipBytes)
  const inspection = history.inspectArchive(entries)
  const originals = {}
  for (const [id, bytes] of inspection.originals) originals[id] = await sha256Hex(bytes)
  return { sessions: inspection.document.sessions, originals, paths: entries.map((entry) => entry.path).sort() }
}

// ───────────────────────────── 真因：ZIP 层 ─────────────────────────────

test('1 [真因] zipArchive：单条目 ≥ 160000B 不得因 Worker 缺失而失败（设备上的 307200B 原件）', async () => {
  assert.equal(typeof Worker, 'undefined', '测试前提：与 Hermes 同形，没有全局 Worker')
  for (const size of [159_999, 160_000, 307_200, 1_000_000]) {
    const bytes = noise(size)
    let zipped
    try {
      zipped = await archiveZip.zipArchive([{ path: `originals/att:${'a'.repeat(64)}`, bytes }])
    } catch (error) {
      assert.fail(`size=${size} 打包失败：${error.message} / detail=${error.detail}`)
    }
    const back = await archiveZip.unzipArchive(zipped)
    assert.equal(back.length, 1)
    assert.equal(await sha256Hex(back[0].bytes), await sha256Hex(bytes), `size=${size} 往返字节不同`)
  }
})

test('2 [真因·对称] unzipArchive：解压后 ≥ 512KB 且可压缩的条目不得走 Worker（导入侧同一颗雷）', async () => {
  const big = new TextEncoder().encode('鲸落 jingluo 备份 📦\n'.repeat(60_000)) // ≈ 1.3MB，高压缩率
  assert.ok(big.byteLength > 524_288)
  // 用 Node 同步打包造一份「别的工具产出的」ZIP，只测读
  const zipped = zipSync({ 'originals/att:big': big }, { level: 6 })
  assert.ok(zipped.byteLength < big.byteLength * 0.8, '前提：压缩率超过 20%，会走 fflate 的异步 Worker 分支')
  const back = await archiveZip.unzipArchive(zipped)
  assert.equal(back.length, 1)
  assert.equal(await sha256Hex(back[0].bytes), await sha256Hex(big))
})

test('3 ZIP 错误仍然 fail-closed：非 ZIP / 截断都抛 ArchiveZipError，原因保留在 detail', async () => {
  await assert.rejects(archiveZip.unzipArchive(new Uint8Array([1, 2, 3, 4, 5])), (error) => error.reason === 'not-zip')
  const good = await archiveZip.zipArchive([{ path: 'a.txt', bytes: noise(2000) }])
  await assert.rejects(
    archiveZip.unzipArchive(good.slice(0, good.byteLength - 40)),
    (error) => error.name === 'ArchiveZipError' && error.reason === 'corrupt' && typeof error.detail === 'string' && error.detail.length > 0,
  )
})

// ───────────────────────────── 全链路往返 ─────────────────────────────

test('4 导入 fixture → exportPortableArchive（口令 ≥6 位）成功，得到 JLPK 字节', async () => {
  const env = await importedEnv()
  const capture = {}
  const result = await portable.exportPortableArchive({ ports: makePorts(env, capture), passphrase: PASSPHRASE })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(capture.container instanceof Uint8Array && capture.container.byteLength > 307_200 * 0.9)
  assert.match(capture.fileName, /\.jlpk$/)
  assert.equal(result.receipt.sessions, 3)
  // 冒号条目名真的在归档里（F09 约定未改）：3 份唯一原件、条目名不重复
  const originalPaths = capture.entries.map((entry) => entry.path).filter((p) => p.startsWith('originals/'))
  assert.equal(originalPaths.length, 3)
  assert.equal(new Set(originalPaths).size, 3)
  assert.ok(originalPaths.every((p) => /^originals\/att:[0-9a-f]{64}$/.test(p)), originalPaths.join(','))
})

test('5 该 JLPK 在全新空库 prepare + commit → 3 会话 / 8 消息 / 4 引用 / 3 原件，字节 sha256 逐一等于 fixture 的 sha256，同一 PNG 只存一份', async () => {
  const source = await importedEnv()
  const capture = {}
  const exported = await portable.exportPortableArchive({ ports: makePorts(source, capture), passphrase: PASSPHRASE })
  assert.equal(exported.ok, true, JSON.stringify(exported))

  const target = await createEnv()
  assert.deepEqual(await tableCounts(target.driver), { sessions: 0, messages: 0, message_attachments: 0, attachment_meta: 0, file_objects: 0 })
  const { prepared, committed } = await importContainer(target, capture.container)
  assert.equal(prepared.ok, true, JSON.stringify(prepared.failure ?? {}))
  assert.equal(prepared.prepared.preview.insert, 3)
  assert.equal(prepared.prepared.preview.attachWrite, 3)
  assert.equal(prepared.prepared.preview.verifiedOriginals, 3, '三份原件的摘要必须逐条核对通过')
  assert.equal(committed.ok, true, JSON.stringify(committed))
  await assertFixtureStored(target)
  const titles = (await rows(target.driver, 'SELECT title FROM sessions ORDER BY title')).map((row) => row.title)
  assert.deepEqual(titles, fixture.sessions.map((s) => s.title).sort())
})

test('6 口令错误 → passphrase-or-tamper，不写库', async () => {
  const source = await importedEnv()
  const capture = {}
  await portable.exportPortableArchive({ ports: makePorts(source, capture), passphrase: PASSPHRASE })
  const target = await createEnv()
  const { prepared, committed } = await importContainer(target, capture.container, 'wrong-pass-9')
  assert.equal(prepared.ok, false)
  assert.equal(prepared.failure.code, 'passphrase-or-tamper')
  assert.equal(committed, undefined)
  assert.deepEqual(await tableCounts(target.driver), { sessions: 0, messages: 0, message_attachments: 0, attachment_meta: 0, file_objects: 0 })
  // 同一份包，口令对了才进
  const ok = await importContainer(target, capture.container)
  assert.equal(ok.committed.ok, true)
})

test('7 导入 → 导出 → 再导入 → 再导出：两份导出解出的内容（会话 / 消息 / 附件 sha256）一致', async () => {
  const env1 = await importedEnv()
  const cap1 = {}
  const exp1 = await portable.exportPortableArchive({ ports: makePorts(env1, cap1), passphrase: PASSPHRASE })
  assert.equal(exp1.ok, true, JSON.stringify(exp1))

  const env2 = await createEnv()
  const imp2 = await importContainer(env2, cap1.container)
  assert.equal(imp2.committed.ok, true, JSON.stringify(imp2))
  await assertFixtureStored(env2)

  const cap2 = {}
  const exp2 = await portable.exportPortableArchive({ ports: makePorts(env2, cap2), passphrase: PASSPHRASE })
  assert.equal(exp2.ok, true, JSON.stringify(exp2))

  const first = await decodeContent(cap1.zip)
  const second = await decodeContent(cap2.zip)
  assert.equal(first.sessions.length, 3)
  assert.equal(first.sessions.reduce((n, s) => n + s.messages.length, 0), 8)
  assert.equal(first.sessions.reduce((n, s) => n + s.messages.reduce((m, msg) => m + (msg.attachments?.length ?? 0), 0), 0), 4)
  assert.deepEqual(Object.values(first.originals).sort(), EXPECTED.attachments.map((a) => a.sha256).sort())
  assert.deepEqual(second.originals, first.originals)
  assert.deepEqual(second.paths, first.paths)
  assert.deepEqual(second.sessions, first.sessions)
})

test('8 Android 风格路径：带 att: 冒号的条目名只存在于归档里，落地的文件路径不含冒号，且导入成功', async () => {
  const source = await importedEnv()
  const capture = {}
  await portable.exportPortableArchive({ ports: makePorts(source, capture), passphrase: PASSPHRASE })
  assert.ok(capture.entries.some((entry) => entry.path.includes('att:')), '归档条目名含冒号（既有约定）')

  // 内存 DurableFilePort 的每个入口都过 normalizeLogicalPath（含冒号即拒绝，与 Android 口径一致）
  const target = await createEnv()
  const { committed } = await importContainer(target, capture.container)
  assert.equal(committed.ok, true, JSON.stringify(committed))
  const stored = await target.memory.port.list()
  assert.ok(stored.length >= 3, `内容寻址仓里应有原件文件：${stored.join(',')}`)
  assert.ok(stored.every((p) => !p.includes(':')), `落地路径含冒号：${stored.filter((p) => p.includes(':')).join(',')}`)
})

test('9 向后兼容：旧版本打出的 `originals/att:<sha>` JLPK（同步 deflate / 逐条 store）仍可读、可导入', async () => {
  // 旧格式 = 现有约定本身（本次修复没有改条目命名）；这里用 fflate 同步 API 独立打包，再用生产的 seal 封装。
  const entries = history.encodeArchive(
    { formatVersion: 1, requiredFeatures: ['sessions', 'message-tree', 'attachments'], sessions: fixture.sessions },
    new Map(fixture.atts.map((a) => [a.id, a.bytes])),
  )
  assert.ok(entries.some((entry) => entry.path === `originals/att:${EXPECTED.attachments[0].sha256}`))
  const files = Object.fromEntries(entries.map((entry) => [entry.path, entry.bytes]))
  const legacyDeflate = zipSync(files, { level: 6 })
  const legacyStore = zipSync(files, { level: 0 })
  for (const legacyZip of [legacyDeflate, legacyStore]) {
    const ports = makePorts(await createEnv())
    const sealed = await portable.sealPortableContainer({
      plain: legacyZip,
      passphrase: PASSPHRASE,
      crypto: ports.crypto,
      salt: ports.newSalt(),
    })
    assert.equal(sealed.ok, true)
    const target = await createEnv()
    const { prepared, committed } = await importContainer(target, sealed.container)
    assert.equal(prepared.ok, true, JSON.stringify(prepared.failure ?? {}))
    assert.equal(committed.ok, true, JSON.stringify(committed))
    await assertFixtureStored(target)
  }
})

test('10 重复条目与视图：同一 att:<sha> 被两个会话引用只进归档一次；readOriginal 返回 subarray 视图也能正确打包', async () => {
  const env = await importedEnv()
  // 把仓储读口包一层：返回「更大 buffer 上的 subarray 视图」（byteOffset ≠ 0）
  const viewExport = {
    ...env.deps.export,
    readOriginal: async (id) => {
      const bytes = await env.deps.export.readOriginal(id)
      if (bytes === undefined) return bytes
      const backing = new Uint8Array(bytes.byteLength + 17)
      backing.set(bytes, 9)
      return backing.subarray(9, 9 + bytes.byteLength)
    },
  }
  const ports = makePorts(env)
  ports.history.export = (options) => history.exportHistory(viewExport, options)
  const capture = {}
  ports.pack = async (entries) => (capture.zip = await archiveZip.zipArchive(entries))
  const result = await portable.exportPortableArchive({ ports, passphrase: PASSPHRASE })
  assert.equal(result.ok, true, JSON.stringify(result))
  const decoded = await decodeContent(capture.zip)
  assert.deepEqual(Object.values(decoded.originals).sort(), EXPECTED.attachments.map((a) => a.sha256).sort())
  assert.equal(decoded.paths.filter((p) => p.startsWith('originals/')).length, 3)
})
