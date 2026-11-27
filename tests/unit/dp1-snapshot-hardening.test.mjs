// [layer: unit | 依赖: 无（纯 Node，合成数据 + fake port） | 耗时: <1s]
// DP-1 加固（review-dp-1 观察 O1~O4）：失败必须关闭，且异常要受控。
//   O1 readLiveCounts 传了但返回 null/非对象 → 拦截并 discard（不能当成“未提供”放行）
//   O2 readObject 返回 null/非 Uint8Array → verifySnapshot 返回 ok:false，不外抛 TypeError
//   O3 空 manifest 且没有 readLiveCounts 交叉确认 → 拦截；有 readLiveCounts 且现场确为 0 → 放行
//   O4 canonicalJson 遇循环引用 → 受控 TypeError（显式环检测），共享子引用（非环）仍可序列化
// 只覆盖 L0 逻辑，不涉及 B 编号的真机/IDB 部分（沿用 dp1-snapshot-core.test.mjs 的 B04/B05/B13/B24 部分覆盖）。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/dp1-snapshot-hardening.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { canonicalJson, canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')
const { verifySnapshot } = await import('../../src/services/chat/protection/verifySnapshot.ts')
const { snapshotBeforeDestructive, SnapshotGuardError } = await import(
  '../../src/services/chat/protection/snapshotBeforeDestructive.ts'
)

const sha = async (data) => createHash('sha256').update(data).digest('hex')

const seal = async (m) => ({ ...m, manifestSha256: await sha(canonicalBytes({ ...m, manifestSha256: '' })) })

const baseManifest = (objects, counts) => ({
  formatVersion: 1,
  schemaVersion: 12,
  backupId: 'b-h',
  parentBackupId: null,
  generation: 1,
  scopeId: 'device-global',
  sourceAppVersion: 'test',
  createdAt: 1_700_000_000_000,
  snapshotRevision: 1,
  lastDurableSequence: null,
  recordCounts: counts,
  objects,
  encryption: { algorithm: 'none', keyVersion: null },
  verification: { state: 'unverified' },
  manifestSha256: '',
})

const oneSession = async () => {
  const bytes = canonicalBytes({ id: 's1' })
  const manifest = await seal(
    baseManifest(
      [{ id: 'session:s1', kind: 'session', byteLength: bytes.byteLength, sha256: await sha(bytes), dependsOn: [] }],
      { sessions: 1, messages: 0, files: 0, assets: 0 }
    )
  )
  return { manifest, store: new Map([['session:s1', bytes]]) }
}

const emptyManifest = () => seal(baseManifest([], { sessions: 0, messages: 0, files: 0, assets: 0 }))

const fakePort = (manifest, store) => {
  const calls = []
  return {
    calls,
    capture: async () => manifest,
    readManifest: async () => manifest, // D6/F5：落盘 manifest 读回
    readObject: async (_b, id) => store.get(id),
    commit: async (id) => { calls.push(`commit:${id}`) },
    discard: async (id) => { calls.push(`discard:${id}`) },
  }
}

test('O1: readLiveCounts 返回 null → 拦截、discard、destructive 未执行', async () => {
  const { manifest, store } = await oneSession()
  for (const bad of [null, undefined, 5, 'x']) {
    const port = fakePort(manifest, store)
    let ran = false
    await assert.rejects(
      snapshotBeforeDestructive('clear-history', { port, hash: sha, readLiveCounts: async () => bad }, async () => { ran = true }),
      (err) => err instanceof SnapshotGuardError && err.phase === 'verify'
    )
    assert.equal(ran, false, `live=${String(bad)}`)
    assert.ok(port.calls.includes('discard:b-h'))
    assert.ok(!port.calls.some((c) => c.startsWith('commit')))
  }
})

test('O1: readLiveCounts 返回合法对象 → 仍可放行（回归）', async () => {
  const { manifest, store } = await oneSession()
  const port = fakePort(manifest, store)
  const out = await snapshotBeforeDestructive(
    'clear-history',
    { port, hash: sha, readLiveCounts: async () => ({ sessions: 1, files: 0, assets: 0 }) },
    async () => 'ok'
  )
  assert.equal(out, 'ok')
})

test('O2: readObject 返回 null / 非 Uint8Array → verifySnapshot 返回 ok:false，不外抛', async () => {
  const { manifest } = await oneSession()
  for (const bad of [null, 'abc', [1, 2], {}, new ArrayBuffer(4)]) {
    const result = await verifySnapshot(manifest, { readObject: async () => bad }, { hash: sha })
    assert.equal(result.ok, false, String(bad))
    assert.ok(result.failures.length > 0)
  }
})

test('O3: 空 manifest 且没有 readLiveCounts → 拦截并 discard', async () => {
  const manifest = await emptyManifest()
  const port = fakePort(manifest, new Map())
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive('clear-history', { port, hash: sha }, async () => { ran = true }),
    (err) => err instanceof SnapshotGuardError && err.phase === 'verify'
  )
  assert.equal(ran, false)
  assert.ok(port.calls.includes('discard:b-h'))
})

test('O3: 空 manifest 但 readLiveCounts 确认现场为 0 → 放行；现场非 0 → 拦截', async () => {
  const manifest = await emptyManifest()
  const okPort = fakePort(manifest, new Map())
  assert.equal(
    await snapshotBeforeDestructive(
      'clear-history',
      { port: okPort, hash: sha, readLiveCounts: async () => ({ sessions: 0, files: 0, assets: 0 }) },
      async () => 'cleared'
    ),
    'cleared'
  )
  const badPort = fakePort(manifest, new Map())
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive(
      'clear-history',
      { port: badPort, hash: sha, readLiveCounts: async () => ({ sessions: 3, files: 0, assets: 0 }) },
      async () => { ran = true }
    )
  )
  assert.equal(ran, false)
})

test('O4: canonicalJson 循环引用 → TypeError（不是 RangeError）', () => {
  const a = { name: 'a' }
  a.self = a
  assert.throws(() => canonicalJson(a), (e) => e instanceof TypeError && !(e instanceof RangeError) && /circular/i.test(e.message))
  const arr = []
  arr.push({ arr })
  assert.throws(() => canonicalJson(arr), (e) => e instanceof TypeError && /circular/i.test(e.message))
  const x = {}
  const y = { x }
  x.y = y
  assert.throws(() => canonicalJson({ x }), (e) => e instanceof TypeError && /circular/i.test(e.message))
})

test('O4: 共享子引用（非环）仍可序列化', () => {
  const shared = { v: 1 }
  assert.equal(canonicalJson({ a: shared, b: shared, c: [shared, shared] }), '{"a":{"v":1},"b":{"v":1},"c":[{"v":1},{"v":1}]}')
})
