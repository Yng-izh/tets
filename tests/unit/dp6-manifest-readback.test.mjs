// [layer: unit | 依赖: 无（纯 Node，假 LiveSource + 假 SnapshotStore） | 耗时: <1s]
// D6 / F5：commit 前把落盘的 manifest 从存储读回再校验（摘要、计数、对象 sha256、与 capture 返回值一致）。
//   node --import ./tests/helpers/injected.mjs tests/unit/dp6-manifest-readback.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { createIdbSnapshotPort, readLiveCountsFrom } = await import('../../src/services/chat/protection/idbAdapter.ts')
const { canonicalBytes } = await import('../../src/services/chat/protection/canonical.ts')
const { snapshotBeforeDestructive, SnapshotGuardError } = await import(
  '../../src/services/chat/protection/snapshotBeforeDestructive.ts'
)

const sha = async (data) => createHash('sha256').update(data).digest('hex')
const bytes = (text) => new TextEncoder().encode(text)
const session = (id, fileIds = []) => ({
  id, messages: [{ id: `${id}-m`, role: 'user', content: 'hi', files: fileIds.map((f) => ({ id: f })) }],
})
const live = {
  sessions: new Map([['s1', session('s1', ['f1'])]]),
  files: new Map([['f1', bytes('AAA')]]),
  listSessionIds: async () => [...live.sessions.keys()],
  readSession: async (id) => live.sessions.get(id),
  listFileIds: async () => [...live.files.keys()],
  readFile: async (id) => live.files.get(id),
}
const reseal = async (m) => {
  const unsealed = { ...m, manifestSha256: '' }
  return { ...unsealed, manifestSha256: await sha(canonicalBytes(unsealed)) }
}

/** mutateStored：落盘瞬间对 manifest 做的改写；getManifest 可单独覆盖。 */
const setup = ({ mutateStored, getManifest } = {}) => {
  const gens = new Map()
  const store = {
    begin: async (id) => { gens.set(id, { state: 'staging', objects: new Map(), manifest: null }); return { generation: 1, parentBackupId: null } },
    putObject: async (id, o, d) => { gens.get(id).objects.set(o, d) },
    putManifest: async (id, m) => { gens.get(id).manifest = mutateStored ? await mutateStored(structuredClone(m)) : m },
    getObject: async (id, o) => gens.get(id)?.objects.get(o),
    getManifest: getManifest ?? (async (id) => gens.get(id)?.manifest ?? undefined),
    commit: async (id) => { gens.get(id).state = 'committed' },
    discard: async (id) => { gens.delete(id) },
  }
  const port = createIdbSnapshotPort({ live, store, hash: sha, now: () => 1, newId: () => 'bk-1' })
  return { gens, deps: { port, hash: sha, readLiveCounts: () => readLiveCountsFrom(live) } }
}
const expectBlocked = async ({ mutateStored, getManifest }, pattern) => {
  const { gens, deps } = setup({ mutateStored, getManifest })
  let ran = false
  await assert.rejects(
    snapshotBeforeDestructive('clear-history', deps, async () => { ran = true }),
    (e) => e instanceof SnapshotGuardError && e.phase === 'verify' && pattern.test(e.message),
  )
  assert.equal(ran, false)
  assert.equal([...gens.values()].filter((g) => g.state === 'committed').length, 0)
  assert.equal(gens.size, 0, '暂存代已丢弃')
}

test('F5 基线：落盘 manifest 未被改动 → 放行并 commit', async () => {
  const { gens, deps } = setup()
  let ran = false
  await snapshotBeforeDestructive('clear-history', deps, async () => { ran = true })
  assert.equal(ran, true)
  assert.equal(gens.get('bk-1').state, 'committed')
})

test('F5 落盘时篡改计数（未重算摘要）→ manifest-digest，拦截', async () => {
  await expectBlocked({ mutateStored: (m) => { m.recordCounts.sessions += 1; return m } }, /manifest-digest/)
})

test('F5 落盘时篡改某对象 sha256 并重算摘要 → 拦截', async () => {
  await expectBlocked({ mutateStored: (m) => { m.objects[0].sha256 = 'a'.repeat(64); return reseal(m) } }, /hash-mismatch/)
})

test('F5 落盘时篡改计数并重算摘要 → 与现场/对象对账不符，拦截', async () => {
  await expectBlocked({ mutateStored: (m) => { m.recordCounts.sessions = 7; return reseal(m) } }, /count-mismatch|live-mismatch/)
})

test('F5 落盘时改动不影响计数的字段（scopeId）并重算摘要 → 与 capture 返回值不一致，拦截', async () => {
  await expectBlocked({ mutateStored: (m) => { m.scopeId = 'other-account'; return reseal(m) } }, /manifest-divergent/)
})

test('F5 读不回 manifest（undefined / 抛错）→ 拦截', async () => {
  await expectBlocked({ getManifest: async () => undefined }, /manifest-unreadable/)
  await expectBlocked({ getManifest: async () => { throw new Error('idb read failed') } }, /idb read failed|manifest-unreadable/)
})
