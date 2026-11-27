// [layer: unit | 依赖: fake-indexeddb（缺失时本文件直接失败，不 skip） | 耗时: <10s]
// P3-a：会话存储合同套件 × 真实 src/services/chat/db.ts（IDB）。fake-indexeddb 不是真机 IDB：强杀/断电/磁盘满仍是 NOT_RUN。
// KD-FILE-ORPHAN-ON-REPLACE 已由 W4-D 修好（saveSession 在同一事务里清理「旧引用 − 新引用」的孤儿原件），
// 所以这里不再把它登记成 knownDefects —— 登记了反而会让那条合同用例断言「缺陷仍在」。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3a-idb-repository-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { evaluateRepositoryContract, runRepositoryContract } from '../helpers/repository-contract.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

const { openDB } = await import('idb')
const db = await import('../../src/services/chat/db.ts')
const storage = await import('../../src/services/chat/storage/index.ts')

/** 已修复的缺陷：`src/services/chat/storage/capabilities.ts` 的 IDB_KNOWN_DEFECTS 里还留着登记（该文件不在 W4-D 写集），这里过滤掉。 */
const FIXED_DEFECTS = ['KD-FILE-ORPHAN-ON-REPLACE']
const knownDefects = () => [...storage.IDB_KNOWN_DEFECTS].filter((id) => !FIXED_DEFECTS.includes(id))

/** 每个用例前清空三个正式 store（独立连接，不动 db.ts 内部缓存的连接）。 */
const makeIdbRepo = async () => {
  await db.loadSessionSummaries() // 触发 db.ts 建库
  const raw = await openDB('chat-demo')
  for (const store of ['sessions', 'sessionSummaries', 'files']) {
    await raw.clear(store)
  }
  raw.close()
  return {
    repo: {
      loadSessionSummaries: db.loadSessionSummaries,
      loadSession: db.loadSession,
      saveSession: db.saveSession,
      pinSession: db.pinSession,
      renameSession: db.renameSession,
      deleteSession: db.deleteSession,
      loadFile: db.loadFile,
    },
    capabilities: storage.IDB_SESSION_REPOSITORY_CAPABILITIES,
    knownDefects: knownDefects(),
  }
}

runRepositoryContract('IDB(db.ts)', makeIdbRepo, { test })

test('KD 反向：KD-FILE-ORPHAN-ON-REPLACE 已修复 —— 即使在 knownDefects 里不登记，IDB 也必须通过（缺陷不再存在）', async () => {
  const results = await evaluateRepositoryContract(makeIdbRepo)
  assert.deepEqual(
    results.filter((r) => r.status === 'fail').map((r) => r.id),
    [],
    '任何合同用例变红都说明修复引入了回归'
  )
  // 再显式钉一次「理想行为」：不登记 knownDefects 时那条用例必须绿（登记则会被断言成「缺陷仍在」）
  assert.equal(knownDefects().includes('KD-FILE-ORPHAN-ON-REPLACE'), false)
})
