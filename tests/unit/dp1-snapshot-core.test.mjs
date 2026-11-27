// [layer: unit | 依赖: 无（纯 Node，合成数据 + fake port + 可注入哈希） | 耗时: <1s]
// DP-1：破坏性操作前的一致性快照与对账（纯逻辑层）。
// 覆盖的 B 编号（对照 jingluo-refactor-v1.3/14-tests-data-safety.md 读过原文；均只覆盖 L0 逻辑，不含真机/IDB 实机）：
//   B04（部分）：对象哈希/长度被改、对象缺失、悬空引用、计数与现场不符 → 对账失败（无并发写入场景）
//   B13（部分）：manifest 被篡改、对象字节被篡改 → 失败关闭；不含错误密钥/密钥轮换（无加密）
//   B05（部分）：capture/verify/commit 任一步失败 → 暂存代被 discard 或未提交、destructive 不执行；不含强杀/断电/磁盘满
//   B24（部分）：verify 不可被跳过——对账失败时一律拦截，不会默认成功；不含 G-BACKUP/G-RECOVERY 汇总器
//
//   node --import ./tests/helpers/injected.mjs tests/unit/dp1-snapshot-core.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { canonicalJson, canonicalBytes, utf8 } = await import(
  '../../src/services/chat/protection/canonical.ts'
)
const { verifySnapshot } = await import('../../src/services/chat/protection/verifySnapshot.ts')
const { snapshotBeforeDestructive, SnapshotGuardError } = await import(
  '../../src/services/chat/protection/snapshotBeforeDestructive.ts'
)

// 可注入哈希：测试里用 node:crypto，另有一个计数用的包装。
const sha = async (data) => createHash('sha256').update(data).digest('hex')

/** 合成数据：2 个会话、1 个文件，会话 s1 引用 f1。 */
const makeData = () => ({
  'session:s1': { id: 's1', title: 'alpha', messages: [{ id: 'm1', text: 'hi' }], files: ['file:f1'] },
  'session:s2': { id: 's2', title: 'beta', messages: [], files: [] },
  'file:f1': new Uint8Array([1, 2, 3, 4, 5]),
})

const toBytes = (v) => (v instanceof Uint8Array ? v : canonicalBytes(v))

const sealManifest = async (m, hash = sha) => ({
  ...m,
  manifestSha256: await hash(canonicalBytes({ ...m, manifestSha256: '' })),
})

/** 用合成数据构造 manifest + 对象仓。 */
const buildSnapshot = async (data = makeData(), hash = sha) => {
  const store = new Map()
  const objects = []
  for (const [id, value] of Object.entries(data)) {
    const bytes = toBytes(value)
    store.set(id, bytes)
    objects.push({
      id,
      kind: id.split(':')[0],
      byteLength: bytes.byteLength,
      sha256: await hash(bytes),
      dependsOn: id === 'session:s1' ? ['file:f1'] : [],
    })
  }
  const manifest = await sealManifest(
    {
      formatVersion: 1,
      schemaVersion: 12,
      backupId: 'b-1',
      parentBackupId: null,
      generation: 1,
      scopeId: 'device-global',
      sourceAppVersion: 'test',
      createdAt: 1_700_000_000_000,
      snapshotRevision: 1,
      lastDurableSequence: null,
      recordCounts: { sessions: 2, messages: 1, files: 1, assets: 0 },
      objects,
      encryption: { algorithm: 'none', keyVersion: null },
      verification: { state: 'unverified' },
      manifestSha256: '',
    },
    hash
  )
  return { manifest, store }
}

const readerOf = (store) => ({ readObject: async (_id, objectId) => store.get(objectId) })

const codes = (result) => result.failures.map((f) => f.code)

/** 带调用记录的 fake SnapshotPort。 */
const makeFakePort = (manifest, store, overrides = {}) => {
  const calls = []
  return {
    calls,
    capture: async (req) => {
      calls.push(`capture:${req.operation}`)
      if (overrides.capture) return overrides.capture()
      return manifest
    },
    readManifest: async () => manifest, // D6/F5：落盘 manifest 读回
    readObject: async (backupId, objectId) => {
      calls.push(`read:${objectId}`)
      return store.get(objectId)
    },
    commit: async (backupId) => {
      calls.push(`commit:${backupId}`)
      if (overrides.commit) return overrides.commit()
    },
    discard: async (backupId) => {
      calls.push(`discard:${backupId}`)
      if (overrides.discard) return overrides.discard()
    },
  }
}

// ───────────────────────── verifySnapshot ─────────────────────────

test('verify: 合法快照对账通过', async () => {
  const { manifest, store } = await buildSnapshot()
  const result = await verifySnapshot(manifest, readerOf(store), {
    hash: sha,
    expectedLive: { sessions: 2, files: 1, assets: 0, messages: 1 },
  })
  assert.deepEqual(result.failures, [])
  assert.equal(result.ok, true)
  assert.equal(result.checkedObjects, 3)
})

test('verify: 篡改对象字节（长度不变）→ hash-mismatch', async () => {
  const { manifest, store } = await buildSnapshot()
  store.set('file:f1', new Uint8Array([1, 2, 3, 4, 6]))
  const result = await verifySnapshot(manifest, readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('hash-mismatch'))
})

test('verify: 篡改对象字节（长度变化）→ length-mismatch', async () => {
  const { manifest, store } = await buildSnapshot()
  store.set('file:f1', new Uint8Array([1, 2, 3]))
  const result = await verifySnapshot(manifest, readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('length-mismatch'))
})

test('verify: 少一条记录——仓库缺对象 → object-missing', async () => {
  const { manifest, store } = await buildSnapshot()
  store.delete('session:s2')
  const result = await verifySnapshot(manifest, readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('object-missing'))
})

test('verify: 少一条记录——manifest 删条目且重新封印 → count-mismatch', async () => {
  const { manifest } = await buildSnapshot()
  const { store } = await buildSnapshot()
  const smaller = await sealManifest({
    ...manifest,
    objects: manifest.objects.filter((o) => o.id !== 'session:s2'),
  })
  const result = await verifySnapshot(smaller, readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('count-mismatch'))
})

test('verify: 多一条记录——manifest 多条目且重新封印 → count-mismatch', async () => {
  const { manifest, store } = await buildSnapshot()
  const extraBytes = canonicalBytes({ id: 's3' })
  store.set('session:s3', extraBytes)
  const bigger = await sealManifest({
    ...manifest,
    objects: [
      ...manifest.objects,
      { id: 'session:s3', kind: 'session', byteLength: extraBytes.byteLength, sha256: await sha(extraBytes), dependsOn: [] },
    ],
  })
  const result = await verifySnapshot(bigger, readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('count-mismatch'))
})

test('verify: 多一条记录——现场比快照多一个会话 → live-mismatch', async () => {
  const { manifest, store } = await buildSnapshot()
  const result = await verifySnapshot(manifest, readerOf(store), {
    hash: sha,
    expectedLive: { sessions: 3 },
  })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('live-mismatch'))
})

test('verify: 条目哈希被改且重新封印 → hash-mismatch', async () => {
  const { manifest, store } = await buildSnapshot()
  const objects = manifest.objects.map((o) => (o.id === 'file:f1' ? { ...o, sha256: 'a'.repeat(64) } : o))
  const result = await verifySnapshot(await sealManifest({ ...manifest, objects }), readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('hash-mismatch'))
})

test('verify: 条目哈希被改但未重新封印 → manifest-digest（失败关闭）', async () => {
  const { manifest, store } = await buildSnapshot()
  const objects = manifest.objects.map((o) => (o.id === 'file:f1' ? { ...o, sha256: 'a'.repeat(64) } : o))
  const result = await verifySnapshot({ ...manifest, objects }, readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('manifest-digest'))
})

test('verify: 悬空引用（session 依赖不存在的 file）→ dangling-reference', async () => {
  const { manifest, store } = await buildSnapshot()
  const objects = manifest.objects.map((o) => (o.id === 'session:s2' ? { ...o, dependsOn: ['file:ghost'] } : o))
  const result = await verifySnapshot(await sealManifest({ ...manifest, objects }), readerOf(store), { hash: sha })
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('dangling-reference'))
})

test('verify: manifest 结构残缺 / 格式版本不符 / 声称加密 → 失败，不抛', async () => {
  const { manifest, store } = await buildSnapshot()
  for (const bad of [
    { ...manifest, objects: [{ id: 'session:s1' }] },
    { ...manifest, recordCounts: { sessions: 'x' } },
    { ...manifest, formatVersion: 99 },
  ]) {
    const result = await verifySnapshot(bad, readerOf(store), { hash: sha })
    assert.equal(result.ok, false)
  }
  const enc = await sealManifest({ ...manifest, encryption: { algorithm: 'aes-256-gcm', keyVersion: 'k1' } })
  const encResult = await verifySnapshot(enc, readerOf(store), { hash: sha })
  assert.equal(encResult.ok, false)
  assert.ok(codes(encResult).includes('encryption-unsupported'))
})

test('verify: readObject 抛错 / hash 抛错 → 失败而非成功', async () => {
  const { manifest, store } = await buildSnapshot()
  const readThrow = await verifySnapshot(
    manifest,
    { readObject: async () => { throw new Error('io') } },
    { hash: sha }
  )
  assert.equal(readThrow.ok, false)
  assert.ok(codes(readThrow).includes('object-read-error'))

  let n = 0
  const flaky = async (data) => {
    // 第 1 次（manifest 摘要）正常，之后对象哈希抛错。
    if (n++ === 0) return sha(data)
    throw new Error('hash boom')
  }
  const hashThrow = await verifySnapshot(manifest, readerOf(store), { hash: flaky })
  assert.equal(hashThrow.ok, false)
  assert.ok(codes(hashThrow).includes('hash-error'))
})

test('verify: 可注入哈希被真正使用（假哈希与 sha256 不通用）', async () => {
  const fake = async (data) => `f${data.byteLength}`.padEnd(64, '0')
  const { manifest, store } = await buildSnapshot(makeData(), fake)
  assert.equal((await verifySnapshot(manifest, readerOf(store), { hash: fake })).ok, true)
  assert.equal((await verifySnapshot(manifest, readerOf(store), { hash: sha })).ok, false)
})

// ───────────────────────── snapshotBeforeDestructive ─────────────────────────

test('guard: 全部通过 → commit 后才执行 destructive，返回其结果', async () => {
  const { manifest, store } = await buildSnapshot()
  const port = makeFakePort(manifest, store)
  const out = await snapshotBeforeDestructive('clear-history', { port, hash: sha }, async () => {
    port.calls.push('destructive')
    return 'done'
  })
  assert.equal(out, 'done')
  const iCommit = port.calls.indexOf('commit:b-1')
  const iRun = port.calls.indexOf('destructive')
  assert.ok(iCommit >= 0 && iRun > iCommit, port.calls.join(','))
  assert.ok(!port.calls.some((c) => c.startsWith('discard')))
})

test('guard: capture 抛错 → destructive 未调用，错误原样上抛', async () => {
  const { manifest, store } = await buildSnapshot()
  const boom = new Error('capture boom')
  const port = makeFakePort(manifest, store, { capture: async () => { throw boom } })
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive('import-overwrite', { port, hash: sha }, async () => { ran = true }),
    (err) => err === boom
  )
  assert.equal(ran, false)
  assert.ok(!port.calls.some((c) => c.startsWith('commit')))
})

test('guard: verify 失败 → destructive 未调用，已 discard，抛 SnapshotGuardError', async () => {
  const { manifest, store } = await buildSnapshot()
  store.set('file:f1', new Uint8Array([9, 9, 9, 9, 9]))
  const port = makeFakePort(manifest, store)
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive('clear-history', { port, hash: sha }, async () => { ran = true }),
    (err) => err instanceof SnapshotGuardError && err.phase === 'verify' && err.verifyResult?.ok === false
  )
  assert.equal(ran, false)
  assert.ok(port.calls.includes('discard:b-1'))
  assert.ok(!port.calls.some((c) => c.startsWith('commit')))
})

test('guard: 捕获后现场计数不一致 → 拦截并 discard', async () => {
  const { manifest, store } = await buildSnapshot()
  const port = makeFakePort(manifest, store)
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive(
      'clear-history',
      { port, hash: sha, readLiveCounts: async () => ({ sessions: 5, files: 1, assets: 0 }) },
      async () => { ran = true }
    ),
    (err) => err instanceof SnapshotGuardError
  )
  assert.equal(ran, false)
  assert.ok(port.calls.includes('discard:b-1'))
})

test('guard: verify 过程抛错（hash 抛错被转为失败 / readLiveCounts 抛错）→ 拦截并 discard', async () => {
  const { manifest, store } = await buildSnapshot()
  const port = makeFakePort(manifest, store)
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive(
      'clear-history',
      { port, hash: sha, readLiveCounts: async () => { throw new Error('live boom') } },
      async () => { ran = true }
    ),
    (err) => err instanceof SnapshotGuardError && err.phase === 'verify'
  )
  assert.equal(ran, false)
  assert.ok(port.calls.includes('discard:b-1'))
})

test('guard: capture 返回畸形 manifest（null）→ 拦截，不放行', async () => {
  const { store } = await buildSnapshot()
  const port = makeFakePort(null, store, { capture: async () => null })
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive('clear-history', { port, hash: sha }, async () => { ran = true })
  )
  assert.equal(ran, false)
})

test('guard: discard 失败不掩盖验证失败，仍不放行', async () => {
  const { manifest, store } = await buildSnapshot()
  store.delete('file:f1')
  const port = makeFakePort(manifest, store, { discard: async () => { throw new Error('discard boom') } })
  let ran = false
  const origError = console.error
  console.error = () => {}
  try {
    await assert.rejects(
      snapshotBeforeDestructive('clear-history', { port, hash: sha }, async () => { ran = true }),
      (err) => err instanceof SnapshotGuardError
    )
  } finally {
    console.error = origError
  }
  assert.equal(ran, false)
})

test('guard: commit 抛错 → destructive 未调用，原错误上抛，暂存代被 discard', async () => {
  const { manifest, store } = await buildSnapshot()
  const boom = new Error('commit boom')
  const port = makeFakePort(manifest, store, { commit: async () => { throw boom } })
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive('import-overwrite', { port, hash: sha }, async () => { ran = true }),
    (err) => err === boom
  )
  assert.equal(ran, false)
  assert.ok(port.calls.includes('discard:b-1'))
})

test('guard: destructive 自身抛错 → 原样上抛（快照已 commit，不再 discard）', async () => {
  const { manifest, store } = await buildSnapshot()
  const port = makeFakePort(manifest, store)
  const boom = new Error('destructive boom')
  await assert.rejects(
    snapshotBeforeDestructive('clear-history', { port, hash: sha }, async () => { throw boom }),
    (err) => err === boom
  )
  assert.ok(port.calls.includes('commit:b-1'))
  assert.ok(!port.calls.some((c) => c.startsWith('discard')))
})

// ───────────────────────── canonicalJson ─────────────────────────

test('canonicalJson: NaN / Infinity / 函数 / bigint / symbol / 非纯对象 → 抛错', () => {
  for (const bad of [NaN, Infinity, () => 1, 10n, Symbol('x'), new Date(), new Map(), { a: { b: NaN } }, [() => 1]]) {
    assert.throws(() => canonicalJson(bad), TypeError)
  }
})

test('canonicalJson: 键顺序无关，undefined 属性省略，数组保序', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }))
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}')
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]))
  assert.deepEqual([...utf8('é')], [0xc3, 0xa9])
})
