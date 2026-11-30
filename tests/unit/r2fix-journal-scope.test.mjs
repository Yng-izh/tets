// [layer: unit | 依赖: 无（内存 FilePort / 内存会话仓库 / 真实 AES-256-GCM 端口，不碰 IDB / RN / Expo） | 耗时: <15s]
//
// r2fix：staging journal 的 scope 必须**在调用时**解析，不能在装配时冻结。
//
// 缺陷（P0-06 的串味路径之一）：`createMobileDataProtectionDeps` 里 `scopeId: scopeOf()` 只在构造时
// 求值一次，于是 journal 的键（`<stagingRoot>/<scopeKey>/restore.journal.json`）被冻在旧 scope 上 ——
// 切号之后写下的暂存记录 / 撤销记录会落进**上一个账号**的恢复路径。
//
// 三条验收（每条都对着一组可证伪的断言，断言口径是「真的碰过哪些路径」，不是「我以为会碰哪些路径」）：
//   1. 切号后 journal 键指向新 scope：读的是新 scope 的 journal，写也只落在新 scope 的目录；
//   2. 再切回旧 scope：键回到旧 scope（按 scopeKey 的缓存不许串到别的账号）；
//   3. 连续切号：每一次读都落在「当时」的 scope 路径上，不残留旧 scope 的缓存。
//   4. 真实恢复：staging / journal 都写在当时 scope 的目录里（切号后不落进旧账号）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/r2fix-journal-scope.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { normalizeLogicalPath, FilePortError } = await loadTsModule('src/services/platform/filePort.ts')
const { createMobileDataProtectionDeps, scopeKeyOf } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')

const STAGING = 'restore-staging'
const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

const scopeDirOf = (scopeId) => `${STAGING}/${scopeKeyOf(scopeId)}`
const journalPathOf = (scopeId) => `${scopeDirOf(scopeId)}/restore.journal.json`

/** 真实认证加密端口（只把 PBKDF2 迭代次数降到登记区间下限，仍然走 WebCrypto AES-256-GCM）。 */
const cryptoPort = createBackupCrypto({ iterations: 100_000 })
const keyRef = { keyVersion: 1, passphrase: 'r2fix 测试口令', salt: new Uint8Array(16).fill(3) }

/** 记录**每一次**读写路径的内存 FilePort：断言口径 = 实际碰过的路径。 */
const createRecordingFiles = () => {
  const map = new Map()
  const reads = []
  const writes = []
  const files = {
    map,
    reads,
    writes,
    reset() {
      reads.length = 0
      writes.length = 0
    },
    journalTouches() {
      return {
        reads: reads.filter((path) => path.endsWith('.journal.json')),
        writes: writes.filter((path) => path.endsWith('.journal.json') || path.endsWith('.journal.json.tmp')),
      }
    },
    async readBytes(path) {
      const key = normalizeLogicalPath(path)
      reads.push(key)
      const bytes = map.get(key)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${key}`)
      }
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      const key = normalizeLogicalPath(path)
      writes.push(key)
      map.set(key, new Uint8Array(bytes))
    },
    async exists(path) {
      return map.has(normalizeLogicalPath(path))
    },
    async remove(path) {
      map.delete(normalizeLogicalPath(path))
    },
    async list(prefix = '') {
      const head = prefix === '' ? '' : `${normalizeLogicalPath(prefix)}/`
      return [...map.keys()].filter((path) => head === '' || path.startsWith(head)).sort()
    },
  }
  return files
}

/** 一条形状合法的 journal 记录（`staged` = 主库没动过，recoverPending 会就地写回 `rolled-back`）。 */
const stagedRecordOf = (scopeId) => ({
  schema: 1,
  operation: 'restore',
  scopeId,
  txId: `tx-${scopeId}-1`,
  targetId: 'b-1',
  state: 'staged',
  planDigest: 'digest',
  updatedAt: 1_700_000_000_000,
  note: 'seed',
})

const createMemorySessionStore = (sessions = []) => {
  const map = new Map(sessions.map((session) => [session.id, JSON.parse(JSON.stringify(session))]))
  return {
    map,
    async loadSessionSummaries() {
      return [...map.values()].map((session) => ({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      }))
    },
    async loadSession(id) {
      const found = map.get(id)
      return found === undefined ? undefined : JSON.parse(JSON.stringify(found))
    },
    async saveSession(session) {
      map.set(session.id, JSON.parse(JSON.stringify(session)))
    },
    async renameSession(id, title) {
      const found = map.get(id)
      if (found !== undefined) {
        map.set(id, { ...found, title })
      }
    },
    async deleteSession(id) {
      map.delete(id)
    },
  }
}

const sessionOf = (id) => ({
  id,
  title: `会话 ${id}`,
  createdAt: 900,
  updatedAt: 1000,
  rootMessageId: 'm-1',
  messages: [{ id: 'm-1', role: 'user', content: '你好', createdAt: 901, parentId: null, files: [] }],
})

/** 装配一套 dataProtection 接线；`scopeRef.current` 就是「当前账号」，可在运行中切换。 */
const createWiring = ({ files, scopeRef, sessionStore }) => {
  const wrote = []
  return createMobileDataProtectionDeps({
    files,
    sessionStore: sessionStore ?? createMemorySessionStore(),
    sha256Hex,
    crypto: cryptoPort,
    keyRef,
    scopeId: () => scopeRef.current,
    tombstones: { listDeletedSessionIds: async () => new Set() },
    revision: { read: async () => 'rev-1' },
    snapshot: {
      attachments: {
        async readMeta() {
          return undefined
        },
        async readOriginal() {
          return undefined
        },
      },
      readDrafts: async () => [],
      readSettings: async () => ({ theme: 'dark', customInstruction: '你是严谨的助手' }),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
    restoreSections: {
      async writeDrafts(drafts) {
        wrote.push(['drafts', drafts])
      },
      async writeSettings(settings) {
        wrote.push(['settings', settings])
      },
      async writeAppAssets(assets) {
        wrote.push(['appAssets', assets])
      },
      async writeMemories(memories) {
        wrote.push(['memories', memories])
      },
    },
    now: () => 1_700_000_000_000,
  })
}

// ───────────────────────────────────────────────────────── 1. 切号后 → 新 scope

test('切号后 journal 键指向新 scope：读新 scope、写也只落新 scope', async () => {
  const scopeRef = { current: 'scope-A' }
  const files = createRecordingFiles()
  const wiring = createWiring({ files, scopeRef })

  // A 账号有一条 staged journal（主库未动）⇒ recoverPending 就地写回 rolled-back
  await files.writeBytes(journalPathOf('scope-A'), utf8(JSON.stringify(stagedRecordOf('scope-A'))))
  files.reset()
  const atA = await wiring.recoverPending()
  assert.equal(atA.state, 'rolled-back')
  assert.deepEqual(
    files.journalTouches().reads,
    [journalPathOf('scope-A')],
    '读的必须是 A 的 journal',
  )
  assert.equal(
    files.journalTouches().writes.includes(`${journalPathOf('scope-A')}.tmp`),
    true,
    '写回必须落在 A 的 journal',
  )

  // 切号：A → B
  scopeRef.current = 'scope-B'
  files.reset()
  const atBEmpty = await wiring.recoverPending()
  assert.equal(atBEmpty.state, 'none', 'B 没有未结事务 ⇒ 不许读到 A 的 journal 而误报「有事务」')
  assert.deepEqual(files.journalTouches().reads, [journalPathOf('scope-B')], '切号后必须读 B 的 journal')
  assert.equal(
    files.journalTouches().writes.length,
    0,
    'B 没有未结事务 ⇒ 一个字节都不许写（尤其不许写回 A 的目录）',
  )

  // B 也有一条 staged journal ⇒ 写回必须落在 B
  await files.writeBytes(journalPathOf('scope-B'), utf8(JSON.stringify(stagedRecordOf('scope-B'))))
  files.reset()
  const atB = await wiring.recoverPending()
  assert.equal(atB.state, 'rolled-back')
  assert.equal(
    files.journalTouches().writes.includes(`${journalPathOf('scope-B')}.tmp`),
    true,
    '切号后的写回必须落在新 scope 的 journal',
  )
  assert.equal(
    files.writes.some((path) => path.startsWith(`${scopeDirOf('scope-A')}/`)),
    false,
    '切号后的任何写入都不许进旧 scope 的目录',
  )
})

// ───────────────────────────────────────────────────────── 2. 切回旧 scope

test('再切回旧 scope：journal 键回到旧 scope（scopeKey 缓存不串）', async () => {
  const scopeRef = { current: 'scope-A' }
  const files = createRecordingFiles()
  const wiring = createWiring({ files, scopeRef })

  const seed = async (scopeId) => {
    await files.writeBytes(journalPathOf(scopeId), utf8(JSON.stringify(stagedRecordOf(scopeId))))
  }

  for (const scopeId of ['scope-A', 'scope-B', 'scope-A']) {
    scopeRef.current = scopeId
    await seed(scopeId)
    files.reset()
    const note = await wiring.recoverPending()
    assert.equal(note.state, 'rolled-back', `${scopeId}：应就地结清自己那条 staged journal`)
    assert.deepEqual(files.journalTouches().reads, [journalPathOf(scopeId)], `${scopeId}：读的必须是本 scope`)
    assert.equal(
      files.journalTouches().writes.includes(`${journalPathOf(scopeId)}.tmp`),
      true,
      `${scopeId}：写回必须落在本 scope`,
    )
  }

  // 最后一轮（切回 A）里，B 的目录一次都没被碰过：缓存没有把键留在上一个账号上
  assert.deepEqual(files.journalTouches().reads, [journalPathOf('scope-A')], '最后一次读必须是 A 的 journal')
  assert.equal(
    files.writes.some((path) => path.startsWith(`${scopeDirOf('scope-B')}/`)),
    false,
    '切回 A 之后不许再碰 B 的目录',
  )
})

// ───────────────────────────────────────────────────────── 3. 连续切号不残留

test('连续切号 A→B→A→B→A：每一步都指向当时的 scope，不残留旧缓存', async () => {
  const scopeRef = { current: 'scope-A' }
  const files = createRecordingFiles()
  const wiring = createWiring({ files, scopeRef })

  const sequence = ['scope-A', 'scope-B', 'scope-A', 'scope-B', 'scope-A']
  const seen = []
  for (const scopeId of sequence) {
    scopeRef.current = scopeId
    files.reset()
    const note = await wiring.recoverPending()
    assert.equal(note.state, 'none', '这条序列里谁的 journal 都没种 ⇒ 一律 none')
    const read = files.journalTouches().reads
    assert.equal(read.length, 1, `${scopeId}：只该读一份 journal，实际 ${JSON.stringify(read)}`)
    assert.equal(read[0], journalPathOf(scopeId), `${scopeId}：读的键必须是当时的 scope`)
    seen.push(read[0])
    // 不残留旧缓存：读路径里绝不许出现「别的 scope 的目录」
    for (const other of sequence) {
      if (other !== scopeId) {
        assert.equal(
          read[0].startsWith(`${scopeDirOf(other)}/`),
          false,
          `${scopeId} 却读到了 ${other} 的 journal：缓存残留`,
        )
      }
    }
  }
  assert.deepEqual(seen, sequence.map(journalPathOf), '五次切换的读写键必须逐次跟随当前 scope')
})

// ───────────────────────────────────────────────────────── 4. 真实恢复的写入路径

test('真实恢复：暂存与 journal 写在当时 scope 的目录（切号后不落旧账号）', async () => {
  const scopeRef = { current: 'scope-A' }
  const files = createRecordingFiles()
  const sessionStore = createMemorySessionStore([sessionOf('s-1')])
  const wiring = createWiring({ files, scopeRef, sessionStore })

  // A 账号先有一代恢复点
  await wiring.guard(async () => {})
  const rowsAtA = await wiring.catalog.list()
  assert.equal(rowsAtA.length >= 1, true, 'A 账号应有一代恢复点')

  // 切到 B，再拍一代（这一代属于 B）
  scopeRef.current = 'scope-B'
  await wiring.guard(async () => {})
  const rowsAtB = await wiring.catalog.list()
  const setOfB = rowsAtB.find((row) => rowsAtA.some((old) => old.id === row.id) === false)
  assert.notEqual(setOfB, undefined, 'B 账号应有自己的一代恢复点')

  // 在 B 上恢复 B 的恢复点：staging / journal 必须写在 B 的目录
  files.reset()
  const result = await wiring.restore.restore(setOfB.id)
  assert.equal(result.ok, true, `B 账号恢复自己的恢复点应成功：${result.ok ? '' : result.detail}`)
  assert.equal(
    files.writes.some((path) => path.startsWith(`${scopeDirOf('scope-B')}/`)),
    true,
    '切号后的暂存 / journal 必须写在 B 的目录',
  )
  assert.equal(
    files.writes.some((path) => path.startsWith(`${scopeDirOf('scope-A')}/`)),
    false,
    '切号后的暂存 / journal 一个字节都不许写进 A 的目录',
  )
  assert.equal(
    await files.exists(`${journalPathOf('scope-B')}`),
    true,
    'B 的 journal 必须落在 B 的目录里',
  )
})
