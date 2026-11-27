// [layer: unit | 依赖: fake-indexeddb | 耗时: <1s]
// W5-3：把 w4-b 的迁移 journal 与 F15 四态检查接进**真实启动入口**之后的启动顺序回归。
//
// 这里只断言两件事：
//   1. 顺序：`src/services/chat/db.ts` 的启动闸门必须「先记开始再碰数据」「meta 先于状态文件」，
//      并且只有 `fresh-install` 会走到初始化（其余状态一行 journal 都不写、一次 getDB 都不调）；
//   2. 落点：四种状态各自继续启动还是落只读恢复入口（`state-unknown` / `migration-failed` 必须后者）。
//
// 现场约束（任务书）：时钟 / id / 校验和 / journal / 状态文件全部注入，IDB 用 fake-indexeddb
// 的独立 factory **换掉全局 indexedDB**（db.ts 其余部分本来就用全局，见 dp2 的静态钉），
// 因此**不碰真 IDB**、不需要浏览器。`src/main.tsx` 无法在 Node 里执行，所以「接线存在」
// 由文件级静态钉覆盖（dp2 对 db.ts 也是这个口径）。
//   node --import ./tests/helpers/injected.mjs tests/unit/w5-boot-migration.test.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { freshFactory, seedV12, seqIds, sha256Checksum, stepClock } from '../helpers/p3b-idb.mjs'

installTsResolve()
// fake-indexeddb 的构造器类（IDBRequest / IDBTransaction …）必须装进全局：idb 库内部用
// `instanceof IDBRequest` 判请求，缺了就是 ReferenceError。`auto` 只是把这些类挂到全局，
// 每个用例仍然换成自己的 `new IDBFactory()`（见 withFactory），不会互相污染。
await import('fake-indexeddb/auto')

const { runChatBoot } = await import('../../src/services/chat/db.ts')
const { beginAttempt, emptyJournal, parseJournal, serializeJournal, JOURNAL_KEY } = await import(
  '../../src/services/chat/storage/migration/journal.ts'
)
const { MIGRATION_REASONS, STATE_KEY } = await import('../../src/services/chat/storage/migration/state.ts')
const { LAUNCH_REASONS } = await import('../../src/services/chat/storage/migration/launch.ts')
const { bootContinuation, mayInitializeEmptyDatabase, refuseBoot } = await import(
  '../../src/services/chat/storage/migration/boot.ts'
)

/** 让被测模块（只读探针 + getDB）看到本场用例自己的 fake factory；用完还原。 */
const withFactory = (factory) => {
  const previous = globalThis.indexedDB
  globalThis.indexedDB = factory
  return () => {
    globalThis.indexedDB = previous
  }
}

/** 键值存储替身 + 每次写入前的观测钩子（「先记开始」「meta 先于状态文件」都靠它断言）。 */
const hookedStore = (onWrite = async () => {}) => {
  const map = new Map()
  return {
    read: async (key) => map.get(key),
    write: async (key, text) => {
      await onWrite(key, text)
      map.set(key, text)
    },
    raw: (key) => map.get(key),
  }
}

const openFake = (factory, name) =>
  new Promise((resolve, reject) => {
    const request = factory.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const appDatabaseExists = async (factory) =>
  (await factory.databases()).some((entry) => entry.name === 'chat-demo')

const appStoreNames = async (factory) => {
  const db = await openFake(factory, 'chat-demo')
  try {
    return [...db.objectStoreNames]
  } finally {
    db.close()
  }
}

/** 直接读 chat-demo.appAssets 里的迁移见证（不经被测代码），用来核对写入先后。 */
const readWitness = async (factory, key) => {
  if (!(await appDatabaseExists(factory))) {
    return undefined
  }
  const db = await openFake(factory, 'chat-demo')
  try {
    if (!db.objectStoreNames.contains('appAssets')) {
      return undefined
    }
    const row = await new Promise((resolve, reject) => {
      const request = db.transaction('appAssets', 'readonly').objectStore('appAssets').get(key)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    return row === undefined ? undefined : await row.blob.text()
  } finally {
    db.close()
  }
}

/** 走到过的状态（末尾那条用例确认四态都被真跑过，不是「没测到所以看着是绿的」）。 */
const observed = new Set()

test('① fresh-install：开始记录先落盘 → 碰数据 → meta → 结果 → 状态文件（真实 fake IDB）', async () => {
  const factory = await freshFactory()
  const restore = withFactory(factory)
  try {
    const journalSteps = []
    const stateSteps = []
    const journalStore = hookedStore(async (key, text) => {
      journalSteps.push({ key, text, dbExists: await appDatabaseExists(factory) })
    })
    const stateStore = hookedStore(async () => {
      stateSteps.push({ key: STATE_KEY, meta: await readWitness(factory, 'migration.committed_at') })
    })

    const outcome = await runChatBoot({
      journalStore,
      stateStore,
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
    })
    observed.add(outcome.decision.state)

    // 判定与走向：只有首次安装允许初始化
    assert.equal(outcome.decision.state, 'fresh-install')
    assert.equal(outcome.decision.action, 'initialize')
    assert.equal(outcome.decision.mayInitializeEmptyDatabase, true)
    assert.equal(outcome.decision.mayClearExistingData, false, '即便首次安装也不存在清库这条路')
    assert.equal(outcome.initialized, true)
    assert.equal(outcome.continuation, 'app')

    // ① 先记开始再碰数据：第一次 journal 写入时 chat-demo 还不存在，且内容是 running
    assert.equal(journalSteps.length, 2, 'journal 只该写「开始」和「结果」两条记录')
    assert.equal(journalSteps[0].dbExists, false, '开始记录必须早于任何建库 / 碰数据')
    assert.match(journalSteps[0].text, /"outcome":"running"/)
    assert.equal(journalSteps[1].dbExists, true, '结果记录写在数据面之后')
    assert.match(journalSteps[1].text, /"outcome":"succeeded"/)

    // ② meta 先于状态文件：状态文件写出时，appAssets 里的 committed_at 必须已经在库里
    assert.equal(stateSteps.length, 1)
    assert.notEqual(stateSteps[0].meta, undefined, '状态文件写出时 meta 见证必须已经落盘')

    // journal / 状态文件自洽：一次成功尝试，phase=committed，两边 attemptId 相同
    const journal = parseJournal(journalStore.raw(JOURNAL_KEY))
    assert.equal(journal.kind, 'ok')
    assert.equal(journal.journal.entries.length, 1)
    assert.equal(journal.journal.entries[0].outcome, 'succeeded')
    assert.equal(journal.journal.entries[0].phase, 'committed')
    const state = JSON.parse(stateStore.raw(STATE_KEY))
    assert.equal(state.phase, 'committed')
    assert.equal(state.attemptId, journal.journal.entries[0].attemptId)

    // 数据面：v12 结构原样建出（v12 升级路径保留），meta 见证写在自己的 appAssets 里
    const stores = await appStoreNames(factory)
    for (const name of ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'appAssets']) {
      assert.ok(stores.includes(name), `v12 schema 缺 ${name}`)
    }
    assert.equal(await readWitness(factory, 'migration.migrated_from'), '0', 'fromVersion 0 = 首启没有源 schema')

    // 第二次启动 = 稳态：不重复记尝试、不再初始化
    const second = await runChatBoot({
      journalStore,
      stateStore,
      clock: stepClock(),
      ids: seqIds('boot2'),
      checksum: sha256Checksum(),
    })
    assert.equal(second.decision.state, 'migrated')
    assert.equal(second.continuation, 'app')
    assert.equal(parseJournal(journalStore.raw(JOURNAL_KEY)).journal.entries.length, 1, '重复启动不得新增尝试')
  } finally {
    restore()
  }
})

test('② state-unknown（journal 损坏）：拒启动 → 只读恢复入口，不建库、不写一个字节', async () => {
  const factory = await freshFactory()
  const restore = withFactory(factory)
  try {
    const journalStore = hookedStore()
    const stateStore = hookedStore()
    await journalStore.write(JOURNAL_KEY, '这不是 journal{')
    let opened = 0
    const outcome = await runChatBoot({
      journalStore,
      stateStore,
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
      openDatabase: async () => {
        opened += 1
      },
    })
    observed.add(outcome.decision.state)

    assert.equal(outcome.decision.state, 'state-unknown')
    assert.equal(outcome.decision.action, 'refuse')
    assert.deepEqual(outcome.decision.reasons, [MIGRATION_REASONS.journalCorrupt])
    assert.equal(outcome.decision.mayInitializeEmptyDatabase, false, '状态未知绝不能建空库')
    assert.equal(outcome.initialized, false)
    assert.equal(outcome.continuation, 'recovery')
    assert.equal(opened, 0, '拒启动时一次都不许碰数据')
    assert.equal(journalStore.raw(JOURNAL_KEY), '这不是 journal{', '损坏文件必须原样保留（不许重建）')
    assert.equal(stateStore.raw(STATE_KEY), undefined, '拒启动时不许写状态文件')
    assert.equal(await appDatabaseExists(factory), false, '拒启动时不许建库')
    assert.equal(outcome.decision.recovery.readOnly, true)
    assert.deepEqual(outcome.decision.recovery.options, ['read-only-mode', 'export-and-contact-support'], '没有已验证快照就不给「从快照恢复」')
  } finally {
    restore()
  }
})

test('② state-unknown（状态文件损坏）：同样拒启动，且不改写损坏的状态文件', async () => {
  const factory = await freshFactory()
  const restore = withFactory(factory)
  try {
    const journalStore = hookedStore()
    const stateStore = hookedStore()
    await stateStore.write(STATE_KEY, '{"schemaVersion":1,"checksum":"deadbeef"}')
    let opened = 0
    const outcome = await runChatBoot({
      journalStore,
      stateStore,
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
      openDatabase: async () => {
        opened += 1
      },
    })
    assert.equal(outcome.decision.state, 'state-unknown')
    assert.deepEqual(outcome.decision.reasons, [LAUNCH_REASONS.stateFileCorrupt])
    assert.equal(outcome.continuation, 'recovery')
    assert.equal(opened, 0)
    assert.equal(stateStore.raw(STATE_KEY), '{"schemaVersion":1,"checksum":"deadbeef"}')
    assert.equal(journalStore.raw(JOURNAL_KEY), undefined)
  } finally {
    restore()
  }
})

test('③ migration-failed（上次没写完结局）：旧数据还在 → 只读恢复入口，不写新尝试', async () => {
  const factory = await freshFactory()
  const restore = withFactory(factory)
  try {
    await seedV12(factory)
    const journalStore = hookedStore()
    const stateStore = hookedStore()
    const interrupted = beginAttempt(emptyJournal(), { attemptId: 'ghost', fromVersion: 12, toVersion: 15, at: 10 })
    await journalStore.write(JOURNAL_KEY, serializeJournal(interrupted.journal))
    let opened = 0
    const outcome = await runChatBoot({
      journalStore,
      stateStore,
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
      openDatabase: async () => {
        opened += 1
      },
    })
    observed.add(outcome.decision.state)

    assert.equal(outcome.decision.state, 'migration-failed')
    assert.equal(outcome.decision.action, 'resume')
    assert.deepEqual(outcome.decision.reasons, [MIGRATION_REASONS.journalUnfinished])
    assert.equal(outcome.decision.mayInitializeEmptyDatabase, false, '迁移失败禁用建空库')
    assert.equal(outcome.initialized, false)
    assert.equal(outcome.continuation, 'recovery', '迁移失败落只读恢复入口，不静默继续启动')
    assert.equal(opened, 0)
    const after = parseJournal(journalStore.raw(JOURNAL_KEY))
    assert.equal(after.journal.entries.length, 1, '禁止在判定阶段补记 / 开新尝试（那是 migrator 的事）')
    assert.equal(after.journal.entries[0].outcome, 'running')
    assert.equal(stateStore.raw(STATE_KEY), undefined)
  } finally {
    restore()
  }
})

test('④ legacy-data-found：有旧数据、没有迁移痕迹 → 走既有 v12 启动路径，不建空库也不写 journal', async () => {
  const factory = await freshFactory()
  const restore = withFactory(factory)
  try {
    await seedV12(factory)
    const journalStore = hookedStore()
    const stateStore = hookedStore()
    let opened = 0
    const outcome = await runChatBoot({
      journalStore,
      stateStore,
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
      openDatabase: async () => {
        opened += 1
      },
    })
    observed.add(outcome.decision.state)

    assert.equal(outcome.decision.state, 'legacy-data-found')
    assert.equal(outcome.decision.action, 'migrate')
    assert.equal(outcome.decision.mayInitializeEmptyDatabase, false)
    assert.equal(outcome.initialized, false)
    assert.equal(outcome.continuation, 'app', '旧数据可以原地读，不能因为「还没迁移」就拒启动')
    assert.equal(opened, 0, '没有开始迁移就不许碰数据（更不许建空库）')
    assert.equal(journalStore.raw(JOURNAL_KEY), undefined)
    assert.equal(stateStore.raw(STATE_KEY), undefined)
    // 旧数据本身一根毫毛都没动
    const db = await openFake(factory, 'chat-demo')
    try {
      assert.deepEqual([...db.objectStoreNames].sort(), ['appAssets', 'files', 'filesStaging', 'sessions', 'sessionsStaging', 'sessionSummaries'].sort())
    } finally {
      db.close()
    }
  } finally {
    restore()
  }
})

test('⑤ 事实读不出来：fail-closed（拒启动），不猜、不建库', async () => {
  const brokenFactory = {
    databases: async () => {
      throw new Error('INDEXEDDB-BROKEN')
    },
    open: () => {
      throw new Error('INDEXEDDB-BROKEN')
    },
  }
  const restore = withFactory(brokenFactory)
  try {
    let opened = 0
    const outcome = await runChatBoot({
      journalStore: hookedStore(),
      stateStore: hookedStore(),
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
      openDatabase: async () => {
        opened += 1
      },
    })
    assert.equal(outcome.decision.state, 'state-unknown')
    assert.equal(outcome.decision.action, 'refuse')
    assert.deepEqual(outcome.decision.reasons, [MIGRATION_REASONS.storageUnreadable], '读不了 ≠ 没提交')
    assert.equal(outcome.continuation, 'recovery')
    assert.equal(opened, 0)

    // journal 读都读不了（localStorage 抛错那一类）：一样 fail-closed，且不把异常抛给 UI 白屏
    const thrown = await runChatBoot({
      journalStore: {
        read: async () => {
          throw new Error('READ-FAIL')
        },
        write: async () => {},
      },
      stateStore: hookedStore(),
      clock: stepClock(),
      ids: seqIds('boot'),
      checksum: sha256Checksum(),
      openDatabase: async () => {
        opened += 1
      },
    })
    assert.equal(thrown.decision.action, 'refuse')
    assert.match(thrown.decision.reasons[0], /^boot-facts-unreadable:/)
    assert.equal(thrown.continuation, 'recovery')
    assert.equal(opened, 0)
  } finally {
    restore()
  }
})

test('⑥ mayInitializeEmptyDatabase 双保险：布尔值写错也初始化不了非首次安装', () => {
  const lie = { state: 'state-unknown', action: 'refuse', mayInitializeEmptyDatabase: true, mayClearExistingData: false, reasons: [], recovery: { readOnly: true, options: [] } }
  assert.equal(mayInitializeEmptyDatabase(lie), false, '状态未知 + 布尔值为 true 也必须拒绝初始化')

  const failed = { ...lie, state: 'migration-failed', action: 'resume' }
  assert.equal(mayInitializeEmptyDatabase(failed), false, '迁移失败 + 布尔值为 true 也必须拒绝初始化')

  const legacy = { ...lie, state: 'legacy-data-found', action: 'migrate' }
  assert.equal(mayInitializeEmptyDatabase(legacy), false)

  const fresh = { ...lie, state: 'fresh-install', action: 'initialize', recovery: { readOnly: false, options: [] } }
  assert.equal(mayInitializeEmptyDatabase(fresh), true, '唯一允许初始化的分支')

  // 走向：只读状态一律恢复入口
  assert.equal(bootContinuation(lie), 'recovery')
  assert.equal(bootContinuation(failed), 'recovery')
  assert.equal(bootContinuation(legacy), 'app')
  assert.equal(bootContinuation(fresh), 'app')
  assert.equal(bootContinuation(refuseBoot('x')), 'recovery')
})

test('⑦ 四态都从真实启动闸门走到过（不是「没测到」）', () => {
  for (const state of ['fresh-install', 'legacy-data-found', 'state-unknown', 'migration-failed']) {
    assert.ok(observed.has(state), `启动闸门没有走到 ${state}`)
  }
})

test('⑧ 静态钉：main.tsx 的启动序列先跑闸门、再把只读状态渲染成恢复入口', async () => {
  const source = await readFile(new URL('../../src/main.tsx', import.meta.url), 'utf8')
  assert.match(source, /import \{ runChatBoot, type ChatBootOutcome \} from '\.\/services\/chat\/db\.js'/)
  assert.match(source, /await runChatBoot\(\)/)
  assert.match(source, /if \(outcome\.continuation === 'recovery'\) \{\n {4}root\.render\(<RecoveryEntry/)
  assert.match(source, /\nvoid boot\(\)\n/, '启动闸门必须被真的调用')
  assert.match(source, /root\.render\(\n {4}<ErrorBoundary>/, '继续启动时才渲染应用')
  // polyfill 仍必须是第一条 import（issue #13）：新 import 不能插到它前面。
  // 只看代码行：文件头注释里也会出现 "import" 这个词。
  const codeOnly = source
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
  assert.equal(codeOnly.slice(codeOnly.indexOf('import ')).startsWith("import './polyfills/legacy.js'"), true)
})
