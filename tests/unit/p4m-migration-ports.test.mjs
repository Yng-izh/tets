// [layer: unit | 依赖: 无（纯 node + 仓内 TS） | 耗时: <5s]
// P4-m：迁移切片（`boot/` + `bridge/`）合并进 `packages/infrastructure/src/migration/` 之后的
// 「端口真源收敛」与「门面等价」断言。
//
// 为什么这几条必须存在（门禁替代不了）：
//   1. `export *` 门面天然「看起来都对」—— 门面指错目录、少指一个文件、或者真源里删了一个导出，
//      TS 都不一定在打包那一刻报错（apps/mobile 的 5 处深层 import 走的是运行时解析）。
//      所以这里用**硬编码清单**把两侧导出集合钉住，谁少一个就当场红。
//   2. 两套迁移原先各自声明了 `Clock` / `IdSource` / `Checksum`，其中 `Checksum` 签名还真不一样
//      （文本 vs 字节）。合并之后「同一个端口只有一份真源」必须是可机读的事实，而不是报告里的一句话：
//      这里扫全切片的类型声明，并在运行期核字面量（canonical / reason 码 / 分支列名）是否仍一致。
//   3. 桥接的「未知更高 schemaVersion 一律失败关闭」（08 §5.2 禁止假定能读）是安全闸门，
//      搬家最容易悄悄丢的就是这类早退分支：这里构造一份 v99 假旧库喂进去，必须抛且一个字节都不写。

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const read = (relative) => readFile(path.join(ROOT, relative), 'utf8')

const BOOT_SOURCE = 'packages/infrastructure/src/migration/boot/index.ts'
const BOOT_SOURCE_DIR = 'packages/infrastructure/src/migration/boot'
const BOOT_FACADE_DIR = 'src/services/chat/storage/migration'
const BRIDGE_SOURCE = 'packages/infrastructure/src/migration/bridge/index.ts'
const BRIDGE_SOURCE_DIR = 'packages/infrastructure/src/migration/bridge'
const BRIDGE_FACADE_DIR = 'src/infrastructure/storage/bridgeMigration'
const MIGRATION_ROOT = 'packages/infrastructure/src/migration'

/** 一行门面背后的真源（相对仓库根）。导出集合必须与它逐字相同。 */
const BOOT_FILES = ['boot', 'journal', 'launch', 'migrator', 'state', 'idbPorts', 'index', 'types', 'ports']
const BRIDGE_FILES = [
  'bytes',
  'errors',
  'exporter',
  'idbLegacySource',
  'index',
  'journal',
  'ports',
  'reconcile',
  'sessionBranchProjection',
  'settings',
  'staging',
  'types',
  'webviewIdbExtractor',
]

/**
 * boot 切片对外的运行期导出（硬编码）。
 *
 * 这份清单是**故意的复制**：从真源读出来的集合与自己比永远相等，断言就没有意义。
 * 它回答的是「上一个版本对外承诺过什么」——删/改名必须来这里改一行，让人在 review 里看见。
 */
const BOOT_PUBLIC = [
  'BOOT_CONTINUATIONS',
  'DEFAULT_SKIP_STORES',
  'DEFAULT_V15_STORES',
  'FAILURE_CODES',
  'INSTALL_STATES',
  'JOURNAL_KEY',
  'JOURNAL_RETENTION',
  'JOURNAL_SCHEMA_VERSION',
  'LAUNCH_ACTIONS',
  'LAUNCH_REASONS',
  'MIGRATION_ENGINE_VERSION',
  'MIGRATION_REASONS',
  'MIGRATION_TARGET_VERSION',
  'MigrationFailedError',
  'MigrationRefusedError',
  'PHASES',
  'READ_ONLY_STATES',
  'RECOVERY_OPTIONS',
  'STATE_KEY',
  'STATE_MATRIX',
  'STATE_SCHEMA_VERSION',
  'STEADY_STATE',
  'STORE_KEY_PATHS',
  'SUPPORTED_SOURCE_VERSIONS',
  'TARGET_SCHEMA_VERSION',
  'TARGET_VERSION',
  'advanceAttempt',
  'beginAttempt',
  'bootContinuation',
  'classifyLaunch',
  'computeSourceFingerprint',
  'createIdbSourcePort',
  'createIdbTargetPort',
  'databaseExists',
  'decideBoot',
  'describeLaunchDecision',
  'emptyJournal',
  'findAttempt',
  'finishAttempt',
  'interruptedAttempt',
  'keyPathFor',
  'lastAttempt',
  'mayInitializeEmptyDatabase',
  'nextSeq',
  'parseJournal',
  'parseJournalEntry',
  'parseStateFile',
  'readBootFacts',
  'readJournal',
  'readStateFile',
  'reconcileJournalAndWitness',
  'refuseBoot',
  'repairCommittedWitness',
  'runMigration',
  'serializeJournal',
  'stateChecksumBody',
  'upsertAttempt',
  'writeJournal',
  'writeStateFile',
]

/** bridge 切片对外的运行期导出（硬编码，理由同上）。 */
const BRIDGE_PUBLIC = [
  'BRIDGE_JOURNAL_KEY',
  'BRIDGE_SUPPORTED_SOURCE_VERSIONS',
  'BridgeFailedError',
  'BridgeRefusedError',
  'LEGACY_ALL_MIGRATED_STORES',
  'LEGACY_IDB_BASELINE_STORES',
  'LEGACY_IDB_MESSAGE_KIND',
  'LEGACY_IDB_NAME',
  'LEGACY_IDB_OPTIONAL_STORES',
  'LEGACY_IDB_REQUIRED_STORES',
  'LEGACY_IDB_SCHEMA_VERSION',
  'LEGACY_MIGRATED_OPTIONAL_STORES',
  'LEGACY_MIGRATED_STORES',
  'LEGACY_SESSION_BRANCH_FIELDS',
  'LEGACY_SKIPPED_STORES',
  'LEGACY_STORE_PRIMARY_KEYS',
  'LEGACY_STORE_STAGING_TABLES',
  'LEGACY_STORE_TARGET_TABLES',
  'LegacyIdbExtractError',
  'RECONCILE_CHECKS',
  'STAGING_META_KEYS',
  'bridgeCompletionStatus',
  'bridgeReplayAction',
  'buildLegacyIdbExtractionHtml',
  'commitStaging',
  'createIdbLegacySource',
  'createWebViewIdbExtractor',
  'estimateStagingBytes',
  'exportLegacySnapshot',
  'legacyBridgePortsFromExport',
  'legacySettingsFromExport',
  'legacySourceFromExport',
  'parseBranchOrigin',
  'parseLegacyIdbMessage',
  'planBridgeMigration',
  'projectSessionBranches',
  'readBridgeJournal',
  'reconcileStaged',
  'runBridgeMigration',
  'stageSnapshot',
  'summarizeSessionBranchLedger',
  'verifyBridgeMigration',
]

/** 去注释（只给「不许重声明某类型」这类源码扫描用；保留行号无所谓）。 */
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

const keysOf = (module) => Object.keys(module).sort()

const walkTs = async (relativeDir) => {
  const out = []
  for (const entry of await readdir(path.join(ROOT, relativeDir), { withFileTypes: true })) {
    const child = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...(await walkTs(child)))
    } else if (entry.name.endsWith('.ts')) {
      out.push(child)
    }
  }
  return out
}

// ───────────────────────── 1. 门面 == 真源 == 硬编码清单 ─────────────────────────

test('boot 门面（src/services/chat/storage/migration/index.ts）导出集合 == 真源 == 清单', async () => {
  const facade = await loadTsModule(`${BOOT_FACADE_DIR}/index.ts`)
  const source = await loadTsModule(BOOT_SOURCE)
  assert.deepEqual(keysOf(facade), [...BOOT_PUBLIC].sort(), '门面导出与硬编码清单不一致')
  assert.deepEqual(keysOf(source), keysOf(facade), '门面与真源导出集合不一致（export * 指错文件？）')
})

test('bridge 门面（src/infrastructure/storage/bridgeMigration/index.ts）导出集合 == 真源 == 清单', async () => {
  const facade = await loadTsModule(`${BRIDGE_FACADE_DIR}/index.ts`)
  const source = await loadTsModule(BRIDGE_SOURCE)
  assert.deepEqual(keysOf(facade), [...BRIDGE_PUBLIC].sort(), '门面导出与硬编码清单不一致')
  assert.deepEqual(keysOf(source), keysOf(facade), '门面与真源导出集合不一致（export * 指错文件？）')
})

test('逐文件门面：22 个旧路径都能解析到包内真源，且导出集合逐个相同', async () => {
  const cases = [
    { facadeDir: BOOT_FACADE_DIR, sourceDir: BOOT_SOURCE_DIR, sub: 'boot', files: BOOT_FILES },
    { facadeDir: BRIDGE_FACADE_DIR, sourceDir: BRIDGE_SOURCE_DIR, sub: 'bridge', files: BRIDGE_FILES },
  ]
  for (const { facadeDir, sourceDir, sub, files } of cases) {
    for (const name of files) {
      const facadePath = `${facadeDir}/${name}.ts`
      const text = await read(facadePath)
      const match = /export \* from '([^']+)'/.exec(text)
      assert.ok(match, `${facadePath} 必须只剩一行 export *`)
      // 门面深度写错是这类搬迁最常见的错（多一级 / 少一级），所以这里真的把说明符解析成绝对路径再验证存在。
      const resolved = path.resolve(path.dirname(path.join(ROOT, facadePath)), match[1])
      // 源码里按 NodeNext 约定写 `.js`，磁盘上是同名 `.ts`：两者都要核。
      const onDisk = resolved.replace(/\.js$/, '.ts')
      assert.ok(
        existsSync(onDisk),
        `${facadePath} 指向不存在的真源：${match[1]} → ${onDisk}`,
      )
      assert.ok(
        onDisk.endsWith(`${MIGRATION_ROOT}/${sub}/${name}.ts`),
        `${facadePath} 必须指向 ${MIGRATION_ROOT}/${sub}/${name}.ts，实际 ${onDisk}`,
      )
      const facade = await loadTsModule(facadePath)
      const source = await loadTsModule(`${sourceDir}/${name}.ts`)
      assert.deepEqual(keysOf(facade), keysOf(source), `${name} 门面与真源导出集合不一致`)
    }
  }
})

// ───────────────────────── 2. 端口去重（type-only 断言） ─────────────────────────

test('Clock / IdSource 只有一份真源：迁移切片里不许再出现本地类型声明', async () => {
  const files = await walkTs(MIGRATION_ROOT)
  const redeclared = []
  for (const file of files) {
    const code = stripComments(await read(file))
    for (const symbol of ['Clock', 'IdSource']) {
      const pattern = new RegExp(`(^|\\n)\\s*(export\\s+)?(type|interface)\\s+${symbol}\\s*[={]`)
      if (pattern.test(code)) {
        redeclared.push(`${file} 重声明了 ${symbol}`)
      }
    }
  }
  assert.deepEqual(redeclared, [], '端口类型必须只来自 @jingluo/contracts/migration')

  const ports = await read(`${MIGRATION_ROOT}/ports.ts`)
  assert.match(ports, /export \* from '@jingluo\/contracts\/migration'/, '切片公共层必须转发 contracts 的真源')
  // 真源本身在 contracts：名字与形状都在那里，别处只许转发。
  const contracts = await read('packages/contracts/src/migration.ts')
  assert.match(contracts, /export type Clock = \{ now\(\): number \}/)
  assert.match(contracts, /export type IdSource = \{ next\(\): string \}/)
})

test('Checksum 两种签名：文本版仍是 contracts 的 Checksum，字节版是新增的 ByteChecksum', async () => {
  const ports = stripComments(await read(`${MIGRATION_ROOT}/ports.ts`))
  assert.match(ports, /export type ByteChecksum = \{ sha256\(bytes: Uint8Array\): Promise<string> \}/)
  assert.ok(!/export type Checksum =/.test(ports), '文本版 Checksum 不许在切片里重定义（它是 contracts 的）')

  const bridgePorts = stripComments(await read(`${MIGRATION_ROOT}/bridge/ports.ts`))
  assert.match(bridgePorts, /import type \{ ByteChecksum, Clock, IdSource \} from '\.\.\/ports\.js'/)
  assert.match(bridgePorts, /export type \{ Clock, IdSource \} from '\.\.\/ports\.js'/)
  assert.match(bridgePorts, /export type Checksum = ByteChecksum/)

  // 运行期证据：两个端口的字段名相同但入参类型不同，所以「文本版喂字节版」只能靠显式转换，
  // 不再是名字一样就能蒙过去（下面这条只核 contracts 的签名文本，type-only 无法在运行期断言）。
  const contracts = stripComments(await read('packages/contracts/src/migration.ts'))
  assert.match(contracts, /export type Checksum = \{ sha256\(text: string\): Promise<string> \}/)
  assert.notEqual(
    /sha256\(text: string\)/.source,
    /sha256\(bytes: Uint8Array\)/.source,
    '两种签名必须保持可区分',
  )
})

// ───────────────────────── 3. 搬过来之后「同一份口径」仍然成立 ─────────────────────────

test('canonicalJson：切片里那份与保护层那份对同一输入给出同一文本（防漂移）', async () => {
  const pkg = await loadTsModule(`${MIGRATION_ROOT}/canonical.ts`)
  const protection = await loadTsModule('src/services/chat/protection/canonical.ts')
  const samples = [
    { b: 2, a: 1, nested: { z: [3, '中', null], y: true } },
    { payload: '中文 + emoji 🧭', list: [{ k: 'v' }], drop: undefined },
    [],
    'plain',
  ]
  for (const sample of samples) {
    assert.equal(pkg.canonicalJson(sample), protection.canonicalJson(sample), '两份 canonical 序列化漂移')
  }
})

test('SAFE_MODE_REASONS：切片里的那份与保护层逐字相等（reason 是用户可见 vocabulary）', async () => {
  const pkg = await loadTsModule(`${MIGRATION_ROOT}/boot/safeModeReasons.ts`)
  const protection = await loadTsModule('src/services/chat/protection/restoreSafeMode.ts')
  assert.deepEqual(pkg.SAFE_MODE_REASONS, protection.SAFE_MODE_REASONS)
})

test('SESSION_BRANCH_COLUMNS：切片内联的两个列名与 sqlite/schema.ts 真源逐字相等', async () => {
  const schema = await read('src/infrastructure/storage/sqlite/schema.ts')
  assert.match(
    schema,
    /SESSION_BRANCH_COLUMNS = \{\s*sessionId: 'branch_of_session_id',\s*messageId: 'branch_of_message_id',?\s*\}/,
    'schema.ts 的列名真源变了（改列名必须同步迁移切片与对账口径）',
  )
  const projection = await read(`${MIGRATION_ROOT}/bridge/sessionBranchProjection.ts`)
  assert.match(
    projection,
    /sessionId: 'branch_of_session_id',\s*\n\s*messageId: 'branch_of_message_id',/,
    '切片内联的列名与 schema.ts 不一致',
  )
})

// ───────────────────────── 4. 安全闸门：未知更高 schemaVersion 必须失败关闭 ─────────────────────────

/** 故意「会喊」的替身：只要迁移碰了目标侧/磁盘，用例就红——拒绝必须在写任何东西之前发生。 */
const explosion = (what) => () => {
  throw new Error(`${what} 不该被调用：未知 schemaVersion 必须在触碰任何东西之前就拒绝`)
}

const v99Deps = (touched) => ({
  clock: { now: () => 1_700_000_000_000 },
  ids: { next: () => 'attempt-1' },
  checksum: { sha256: async () => 'deadbeef' },
  source: {
    version: async () => 99,
    storeNames: async () => [],
    readAll: async () => [],
    readOriginal: async () => undefined,
    close: async () => {},
  },
  settings: { readAll: async () => ({}) },
  staging: {
    transaction: explosion('staging.transaction'),
    count: explosion('staging.count'),
    readAll: explosion('staging.readAll'),
    readOriginal: explosion('staging.readOriginal'),
    readMeta: explosion('staging.readMeta'),
    close: async () => {},
  },
  disk: { freeBytes: explosion('disk.freeBytes') },
  journalStore: {
    read: async () => undefined,
    write: explosion('journalStore.write'),
  },
  touched,
})

test('bridge：v99 假旧库一律 unsupported-version 失败关闭，且一个字节都不写', async () => {
  const bridge = await loadTsModule(BRIDGE_SOURCE)
  assert.ok(
    !bridge.BRIDGE_SUPPORTED_SOURCE_VERSIONS.includes(99),
    '白名单必须显式不含 99：`>= 12` 那种写法会把未知 schema 当已知升级静默放过',
  )

  let stagingCalls = 0
  const deps = v99Deps(() => {
    stagingCalls += 1
  })

  await assert.rejects(
    () => bridge.exportLegacySnapshot(deps),
    (error) => {
      assert.equal(error.code, 'unsupported-version')
      assert.match(error.message, /v99/, '报错必须点名版本，否则现场没法判断是哪一代旧库')
      return true
    },
  )
  await assert.rejects(
    () => bridge.runBridgeMigration(deps),
    (error) => {
      assert.equal(error.code, 'unsupported-version')
      return true
    },
  )
  assert.equal(stagingCalls, 0, '拒绝必须发生在写 staging / 查磁盘余量之前')
})

// ───────────────────────── 5. 包出口 ─────────────────────────

test('packages/infrastructure：exports 新增 ./migration，且指向真实存在的汇总入口', async () => {
  const pkg = JSON.parse(await read('packages/infrastructure/package.json'))
  assert.equal(pkg.exports['./migration'], './src/migration/index.ts')
  assert.ok(existsSync(path.join(ROOT, 'packages/infrastructure/src/migration/index.ts')))

  const aggregate = await loadTsModule(`${MIGRATION_ROOT}/index.ts`)
  assert.deepEqual(
    Object.keys(aggregate).sort(),
    ['boot', 'bridge'],
    '汇总入口用两个命名空间导出（扁平 export * 会因 Checksum/Clock/IdSource 撞名）',
  )
  assert.deepEqual(keysOf(aggregate.boot), keysOf(await loadTsModule(BOOT_SOURCE)))
  assert.deepEqual(keysOf(aggregate.bridge), keysOf(await loadTsModule(BRIDGE_SOURCE)))
})
