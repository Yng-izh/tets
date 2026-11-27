// [layer: unit | 依赖: 无（纯 Node：内存 FilePort + fflate 真压真解 + node:crypto 当摘要端口；不连网络 / IndexedDB） | 耗时: <2s]
//
// W13-07 子项 C：`src/infrastructure/backup/privateDirBackupAdapter.ts` 的行为门。
//
// 钉住四件必须成立的事：
//   §1 产物形态照抄上游：b-<ts>.zip / .attachments.zip / .manifest.json / status.json 四件齐，
//      且**清单是最后一个写成的文件**（否则中断会留下「有清单没数据」的假成功备份）；
//   §2 中断（清单前抛错）→ 半成品**不算**有效备份：listBackupSets 里看不见它，status.json 也不算数；
//   §3 往返：正文（含非 ASCII / 换行）与原件字节 + **MIME** 完整回来；
//   §4 清理豁免本次恢复目标（protectIds），且不会误删别人的备份。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-07-backup-adapter.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const adapterModule = await loadTsModule('src/infrastructure/backup/privateDirBackupAdapter.ts')
const { createPrivateDirBackupAdapter, createFilePortRename, parseManifest } = adapterModule
const { createFakeFilePort } = await loadTsModule('src/services/platform/filePortFake.ts')

const T0 = 1_760_000_000_000
const sha256Hex = async (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * 装配一个可观测的适配器：`writes` 记录**每一次** writeBytes（含 rename 里那一次），
 * 因此能断言「清单最后写」，而不是只看最后存了哪些文件。
 */
const setup = (options = {}) => {
  const fake = createFakeFilePort()
  const writes = []
  const ports = {
    readBytes: (p) => fake.readBytes(p),
    writeBytes: async (p, bytes) => {
      if (options.failWrite && options.failWrite(p)) {
        throw Object.assign(new Error(`injected write failure: ${p}`), { kind: 'unavailable' })
      }
      writes.push(p)
      return fake.writeBytes(p, bytes)
    },
    exists: (p) => fake.exists(p),
    remove: (p) => fake.remove(p),
    list: (p) => fake.list(p),
  }
  let clock = T0
  const adapter = createPrivateDirBackupAdapter({
    files: ports,
    checksum: { sha256Hex },
    now: () => clock,
    rename: createFilePortRename(ports),
  })
  return { adapter, fake, writes, advance: (ms) => (clock += ms) }
}

const documents = [
  { id: 'doc-1', body: '第一段：中文 + emoji 🙂\n第二段 with newline' },
  { id: 'doc-2', body: '' },
]
const attachments = [
  { id: 'att-1', mime: 'image/png', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]) },
  { id: 'att-2', mime: 'application/pdf', bytes: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]) },
]

test('§1 产物形态：四件齐，且清单是最后一个写成的文件', async () => {
  const { adapter, fake, writes } = setup()
  const result = await adapter.createBackupSet({ documents, attachments })

  assert.equal(result.ok, true, '合法输入必须成功')
  assert.equal(result.id, `b-${T0}`, 'id 形如 b-<timestamp>')
  assert.equal(result.paths.main, `backups/b-${T0}.zip`)
  assert.equal(result.paths.attachments, `backups/b-${T0}.attachments.zip`)
  assert.equal(result.paths.manifest, `backups/b-${T0}.manifest.json`)
  assert.equal(result.paths.status, 'backups/status.json')

  for (const p of [result.paths.main, result.paths.attachments, result.paths.manifest, result.paths.status]) {
    assert.equal(await fake.exists(p), true, `缺了 ${p}`)
  }

  // 清单最后写：rename 会写最终名，所以 writes 的最后一条必须是清单本身（不是 .tmp，不是 status）。
  assert.equal(writes[writes.length - 1], result.paths.manifest, '清单必须是最后一个落盘的文件')
  assert.ok(
    writes.indexOf(result.paths.status) < writes.indexOf(result.paths.manifest),
    'status.json 在清单之前（它只是提示，不是有效性判据）'
  )
  assert.equal(writes.filter((p) => p.endsWith('.manifest.json')).length, 1, '清单只写一次最终名')

  // 清单内容自洽：计数、MIME、条目名都对得上。
  const manifest = JSON.parse(await (async () => new TextDecoder().decode(await fake.readBytes(result.paths.manifest)))())
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.counts.documents, 2)
  assert.equal(manifest.counts.attachments, 2)
  assert.deepEqual(manifest.attachments.map((a) => a.mime), ['image/png', 'application/pdf'])
  assert.equal(manifest.mainArchive.sha256, await sha256Hex(await fake.readBytes(result.paths.main)))
  assert.equal(manifest.attachmentsArchive.bytes, (await fake.readBytes(result.paths.attachments)).length)

  const listed = await adapter.listBackupSets({ verifyBytes: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 1)
  assert.equal(listed.sets[0].id, result.id)
  assert.equal(listed.sets[0].complete, true)
  assert.deepEqual(listed.sets[0].problems, [])
  assert.equal(listed.sets[0].documents, 2)
  assert.equal(listed.sets[0].attachments, 2)
  assert.ok(listed.sets[0].bytes > 0)
  assert.deepEqual(listed.rejected, [])
})

test('§3 往返：正文（非 ASCII / 换行 / 空串）与原件字节 + MIME 完整回来', async () => {
  const { adapter } = setup()
  const created = await adapter.createBackupSet({ documents, attachments })
  const restored = await adapter.restoreFromSet(created.id)

  assert.equal(restored.ok, true)
  assert.equal(restored.id, created.id)
  assert.deepEqual(
    restored.documents,
    [
      { id: 'doc-1', body: '第一段：中文 + emoji 🙂\n第二段 with newline' },
      { id: 'doc-2', body: '' },
    ],
    '正文必须逐字节还原（UTF-8 编码 / 换行 / 空正文都不能被裁掉）'
  )
  assert.deepEqual(
    restored.attachments.map((a) => ({ id: a.id, mime: a.mime, bytes: [...a.bytes] })),
    attachments.map((a) => ({ id: a.id, mime: a.mime, bytes: [...a.bytes] })),
    '原件字节与 MIME 一起回来 —— 少了 MIME 就是「恢复回来打不开」'
  )
})

test('§2 中断（清单写不出去）→ 半成品不算有效备份，status.json 也不算数', async () => {
  const { adapter, fake } = setup({ failWrite: (p) => p.endsWith('.manifest.json') })
  const result = await adapter.createBackupSet({ documents, attachments })

  assert.equal(result.ok, false, '清单没落地就不能报成功')
  assert.equal(result.reason, 'write-failed')

  // 半成品确实存在（说明测的是真实的中间窗口，不是空目录）。
  assert.equal(await fake.exists(`backups/b-${T0}.zip`), true, '主归档已经写好了')
  assert.equal(await fake.exists(`backups/b-${T0}.attachments.zip`), true, '附件归档已经写好了')
  assert.equal(await fake.exists(`backups/b-${T0}.manifest.json`), false, '清单没写成')

  const listed = await adapter.listBackupSets()
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 0, '没有清单的半成品不许被算成有效备份（否则就是伪造成功）')

  // status.json 写了但只能证明「尝试过」，不能把半成品变成有效备份。
  const status = await adapter.readStatus()
  assert.equal(status.lastAttempt.id, `b-${T0}`, 'status 如实记下这次尝试的 id')
  assert.deepEqual(status.sets, [], 'status 里的有效集合仍然为空：它不参与有效性判定')

  // 恢复也不能靠半成品：清单不在 → not-found。
  const restored = await adapter.restoreFromSet(`b-${T0}`)
  assert.equal(restored.ok, false)
  assert.equal(restored.reason, 'not-found')

  // .tmp 残留会被清掉（否则永远占空间）。
  assert.ok((await fake.list('backups')).some((p) => p.endsWith('.tmp')), '中断会留下 .tmp')
  assert.ok((await adapter.sweepTemporaries()) >= 1)
  assert.equal((await fake.list('backups')).some((p) => p.endsWith('.tmp')), false)
})

test('§2 清单本身被截断 / 缺字段 → 进 rejected，而不是被当成一份空备份', async () => {
  const { adapter, fake } = setup()
  await fake.writeBytes('backups/b-1700000000000.zip', Uint8Array.from([1, 2, 3]))
  await fake.writeBytes('backups/b-1700000000000.manifest.json', new TextEncoder().encode('{"schemaVersion":1,'))

  const listed = await adapter.listBackupSets()
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 0, '解析不了的清单不是有效备份')
  assert.equal(listed.rejected.length, 1, '但要说清它为什么不算（不能静默丢）')
  assert.equal(listed.rejected[0].path, 'backups/b-1700000000000.manifest.json')
  assert.match(listed.rejected[0].detail, /JSON/)

  // parseManifest 的字段校验：少了 documents 也必须拒绝。
  const noDocuments = parseManifest(
    JSON.stringify({
      schemaVersion: 1,
      id: 'b-1',
      createdAt: 1,
      mainArchive: { path: 'backups/b-1.zip', bytes: 1, sha256: 'x' },
      attachmentsArchive: null,
      counts: { documents: 0, attachments: 0 },
    })
  )
  assert.equal(noDocuments.ok, false)
  assert.match(noDocuments.detail, /documents/)

  // 附件缺 MIME 也要拒（否则恢复回来的原件打不开）。
  const noMime = parseManifest(
    JSON.stringify({
      schemaVersion: 1,
      id: 'b-1',
      createdAt: 1,
      mainArchive: { path: 'backups/b-1.zip', bytes: 1, sha256: 'x' },
      attachmentsArchive: null,
      counts: { documents: 0, attachments: 1 },
      documents: [],
      attachments: [{ id: 'a', entry: 'attachments/0001.bin', bytes: 1, sha256: 'y' }],
    })
  )
  assert.equal(noMime.ok, false)
  assert.match(noMime.detail, /MIME/)
})

test('§3 归档被篡改 → 恢复拒绝（checksum-mismatch），不返回半截数据', async () => {
  const { adapter, fake } = setup()
  const created = await adapter.createBackupSet({ documents, attachments })
  const original = await fake.readBytes(created.paths.main)
  const tampered = original.slice()
  tampered[tampered.length - 5] ^= 0xff
  await fake.writeBytes(created.paths.main, tampered)

  const restored = await adapter.restoreFromSet(created.id)
  assert.equal(restored.ok, false)
  assert.equal(restored.reason, 'checksum-mismatch')
  assert.equal('documents' in restored, false, '失败时不许带出半截正文')

  const listed = await adapter.listBackupSets({ verifyBytes: true })
  assert.equal(listed.sets[0].complete, false)
  assert.match(listed.sets[0].problems.join(';'), /sha256/)
})

test('§4 pruneByRetention：删该删的，豁免本次恢复目标（#1005）', async () => {
  const { adapter, fake, advance } = setup()
  const first = await adapter.createBackupSet({ documents: [documents[0]] })
  advance(1000)
  const second = await adapter.createBackupSet({ documents: [documents[1]] })
  assert.notEqual(first.id, second.id, '同一时钟不同毫秒 → 不同 id')

  const pruned = await adapter.pruneByRetention({ remove: [first.id, second.id], protectIds: [first.id] })
  assert.deepEqual(pruned.removed, [second.id])
  assert.deepEqual(pruned.skippedProtected, [first.id], '本次恢复目标绝不删（否则下一次没得恢复）')
  assert.deepEqual(pruned.failed, [])

  const listed = await adapter.listBackupSets()
  assert.deepEqual(listed.sets.map((s) => s.id), [first.id], '留下的正好是被豁免的那一份')
  assert.equal(await fake.exists(second.paths.manifest), false)
  assert.equal(await fake.exists(`backups/${second.id}.zip`), false)

  // 幂等：再删一次同一批 id → notFound，不报错。
  const again = await adapter.pruneByRetention({ remove: [second.id] })
  assert.deepEqual(again.removed, [])
  assert.deepEqual(again.notFound, [second.id])

  // status 只记最后一次操作，且集合与目录对得上。
  const status = await adapter.readStatus()
  assert.equal(status.lastAttempt.operation, 'prune')
  assert.deepEqual(status.sets.map((s) => s.id), [first.id])
})

test('§1 无附件时不写空的附件归档（不假装「有附件」）', async () => {
  const { adapter, fake } = setup()
  const created = await adapter.createBackupSet({ documents: [documents[0]] })
  assert.equal(created.paths.attachments, null)
  assert.equal(created.manifest.attachmentsArchive, null)
  assert.equal(await fake.exists(`backups/${created.id}.attachments.zip`), false)
  const listed = await adapter.listBackupSets({ verifyBytes: true })
  assert.equal(listed.sets[0].complete, true, '没有附件也是一份完整备份')
  assert.equal(listed.sets[0].attachments, 0)
})

test('§1 非法输入直接拒绝（重复 id / 空 id / 非字节附件），不留半个文件', async () => {
  const { adapter, fake } = setup()
  const cases = [
    { documents: [{ id: 'dup', body: 'a' }, { id: 'dup', body: 'b' }] },
    { documents: [{ id: '', body: 'a' }] },
    { documents: [], attachments: [{ id: 'a', mime: 'image/png', bytes: 'not-bytes' }] },
    { documents: [], attachments: [{ id: 'a', mime: '', bytes: Uint8Array.from([1]) }] },
  ]
  for (const input of cases) {
    const result = await adapter.createBackupSet(input)
    assert.equal(result.ok, false, `非法输入必须拒绝：${JSON.stringify(input)}`)
    assert.equal(result.reason, 'invalid-input')
  }
  assert.deepEqual(await fake.list('backups'), [], '拒绝时一个字节都不该落下')
})

test('结构断言：适配器不 import expo-file-system / react-native / @capacitor（跨平台只经 FilePort）', async () => {
  const source = await readFile(
    path.join(ROOT, 'src/infrastructure/backup/privateDirBackupAdapter.ts'),
    'utf8'
  )
  // 只看 import 语句：文件头注释里会**提到**这些包名（说明为什么不许用），那不是依赖。
  const imports = source
    .split('\n')
    .filter((line) => /^\s*import\b/.test(line))
    .join('\n')
  assert.ok(imports.length > 0, '至少要有 import 行，否则这条断言等于空转')
  for (const forbidden of ['expo-file-system', 'react-native', '@capacitor', 'node:fs', 'node:crypto']) {
    assert.equal(imports.includes(forbidden), false, `不许 import ${forbidden}（平台差异只能经端口注入）`)
  }
  assert.match(imports, /from 'fflate'/, 'zip 用仓内已有的 fflate')
  assert.match(imports, /from '\.\.\/\.\.\/services\/platform\/filePort\.js'/, '文件能力只经 FilePort 端口')
  assert.equal(/require\s*\(/.test(source), false, '不许用 require（静态扫描会被绕过）')
})
