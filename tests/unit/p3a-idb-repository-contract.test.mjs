// [layer: unit | 依赖: fake-indexeddb（缺失时本文件直接失败，不 skip） | 耗时: <10s]
// P3-a：会话存储合同套件 × 真实 src/services/chat/db.ts（IDB）。fake-indexeddb 不是真机 IDB：强杀/断电/磁盘满仍是 NOT_RUN。
// KD-FILE-ORPHAN-ON-REPLACE 已由 W4-D 修好（saveSession 在同一事务里清理「旧引用 − 新引用」的孤儿原件），
// 所以这里不再把它登记成 knownDefects —— 登记了反而会让那条合同用例断言「缺陷仍在」。
// G9：登记表（当前为空）与 KD-* 用例由「登记守护」逐条对齐 —— 以后往 IDB_KNOWN_DEFECTS 加一个 id
// 却没写同名用例，本文件直接红（登记不再靠人记）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3a-idb-repository-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { CONTRACT_CASES, evaluateRepositoryContract, runRepositoryContract } from '../helpers/repository-contract.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

const { openDB } = await import('idb')
const db = await import('../../src/services/chat/db.ts')
const storage = await import('../../src/services/chat/storage/index.ts')

/**
 * 直接照抄登记，**不做任何过滤**（T4 G9）：W4-D 遗留的 `FIXED_DEFECTS` 过滤已删——登记表已空，
 * 过滤没有意义，留着反而会把将来新增的登记悄悄吃掉，让「新增即红」失效。
 */
const knownDefects = () => [...storage.IDB_KNOWN_DEFECTS]

/** 合同套件里现有的用例 id（G9 守护要拿它和登记表逐条对）。 */
const CONTRACT_CASE_IDS = new Set(CONTRACT_CASES.map((c) => c.id))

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

/**
 * G9：`IDB_KNOWN_DEFECTS` 的**每一个** id 都必须有同名 `KD-*` 合同用例，否则红。
 * 为什么需要这条：缺陷登记此前纯靠人记 —— 往 capability 表里加一个 id 而忘了写用例，
 * 那个缺陷就永远不会被断言（既不会红也不会绿），合同套件看着全绿却漏掉了它。
 * 现在「登记了却没用例」当场失败；配一条反向自证见 w5-5-report.md（临时塞假 id 必须红）。
 */
test('登记守护 G9：IDB_KNOWN_DEFECTS 的每个 id 都有同名 KD-* 合同用例（新增即红）', () => {
  const registered = knownDefects()
  const missing = registered.filter((id) => !CONTRACT_CASE_IDS.has(id))
  assert.deepEqual(missing, [],
    `IDB_KNOWN_DEFECTS 登记了却没有同名 KD-* 合同用例：${missing.join(', ')}`
    + ' —— 缺陷登记必须能被用例断言，否则等于没测；要么补用例，要么删登记')
  for (const id of registered) {
    assert.match(String(id), /^KD-/, `已知缺陷编号必须是 KD-* 形状：${String(id)}`)
  }
})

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
