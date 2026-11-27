// [layer: unit | 依赖: fake-indexeddb（缺失时本文件直接失败，不 skip） | 耗时: <10s]
// P3-a：会话存储合同套件 × 真实 src/services/chat/db.ts（IDB）。fake-indexeddb 不是真机 IDB：强杀/断电/磁盘满仍是 NOT_RUN。
// 已知缺陷：KD-FILE-ORPHAN-ON-REPLACE（见 repository-contract.mjs）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3a-idb-repository-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { evaluateRepositoryContract, runRepositoryContract } from '../helpers/repository-contract.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

const { openDB } = await import('idb')
const db = await import('../../src/services/chat/db.ts')

const IDB_CAPABILITIES = {
  transactions: true,
  revision: false,
  writeConflict: 'last-write-wins',
  summaryOrder: 'id-asc',
}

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
    capabilities: IDB_CAPABILITIES,
    knownDefects: ['KD-FILE-ORPHAN-ON-REPLACE'],
  }
}

runRepositoryContract('IDB(db.ts)', makeIdbRepo, { test })

test('KD 反向：不登记已知缺陷时，IDB 必须在 KD-FILE-ORPHAN-ON-REPLACE 上变红（证明缺陷真实存在）', async () => {
  const results = await evaluateRepositoryContract(async () => ({ ...(await makeIdbRepo()), knownDefects: [] }))
  assert.deepEqual(results.filter((r) => r.status === 'fail').map((r) => r.id), ['KD-FILE-ORPHAN-ON-REPLACE'])
})
