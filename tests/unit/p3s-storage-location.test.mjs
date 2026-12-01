// [layer: unit | 依赖: 无（纯 Node；expo-sqlite 用内联替身，不跑原生） | 耗时: <3s]
//
// P3-S：结构化存储切片（`driver` / `memoryDriver` / `sql` 引擎 / `outboxJournal`）迁入
// `packages/infrastructure/src/storage/**` 之后，旧路径必须仍是**同一份真源**的门面。
// 断言的都是「位置与导出面」，不是把实现再抄一遍：
//   [1] 门面 `src/infrastructure/storage/sqlite/index.ts` 的运行时导出集合 = 硬编码清单
//       （清单里同时钉住「仍在根 src 的三块」——少一个 = 有人悄悄砍了导出面）
//   [2] 包入口 `packages/infrastructure/src/storage/sqlite/index.ts` 的导出集合 = 硬编码子集（driver.ts + revision.ts 的真源）
//   [3] 两者差集 = 文档化的「仍在根 src」清单；并且包入口**不**导出 memoryDriver（测试替身不进公开面）
//   [4] 符号同一性：门面的 `SqliteError` / `isSqliteError` 就是包内那一份（不是复制品，`instanceof` 才有意义）
//   [5] outbox：门面 `src/infrastructure/storage/outboxJournal.ts` 与包真源导出集合逐字相同
//   [6] `packages/infrastructure/package.json` 的 exports 不含 "./*"，且两条新子路径指向真源文件
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

/** 真 `expo-sqlite` 的替身：门面会经 `expoSqliteDriver.ts` 静态 import 原生包，这里只要求「不被调用」。 */
const EXPOSQLITE_STUB = `export const openDatabaseAsync = async () => {
  throw new Error('测试替身：本用例只取导出面，不许打开真 expo-sqlite')
}`

installTsResolve({
  stubs: {
    'expo-sqlite': inlineModule(EXPOSQLITE_STUB),
    // 迁移切片（`bridgeMigration/types.ts`）正由并行的 Phase 4 切片改门面，这里只钉导出面、不钉那个版本常量，
    // 免得两个切片互相把对方跑红。
    '../bridgeMigration/types.js': inlineModule('export const BRIDGE_TARGET_SCHEMA_VERSION = 15'),
  },
})

const FACADE_SQLITE = 'src/infrastructure/storage/sqlite/index.ts'
const PKG_SQLITE = 'packages/infrastructure/src/storage/sqlite/index.ts'
const FACADE_OUTBOX = 'src/infrastructure/storage/outboxJournal.ts'
const PKG_OUTBOX = 'packages/infrastructure/src/storage/outbox/index.ts'

/** 运行时导出名（类型 / interface 编译期擦除，不出现在这里）。 */
const exportedNames = (module) => Object.keys(module).sort()

/**
 * [2] 包入口 `@jingluo/infrastructure/storage/sqlite` 的导出面（14 个运行时符号）。
 *
 * 来源两块（都是真源在包内，经 `export *` 进入口）：
 *   · `driver.ts`（10）：
 *       SqliteError / isSqliteError                 —— 端口错误类型（W11-01 起）
 *       runInTransaction                            —— 全仓唯一写事务入口，事务体拿到**实测**外键状态
 *                                                     （P0 外键治理；apps/mobile adapters/sql.ts 经本入口使用）
 *       probeForeignKeys / foreignKeysStateOf       —— 事务连接上实测 `PRAGMA foreign_keys`（runInTransaction 的组成）
 *       FOREIGN_KEYS_PRAGMA                         —— 驱动 / 替身 / 用例共用的 PRAGMA 文本
 *       FOREIGN_KEYS_OFF_OBSERVATION_CAPACITY       —— OFF 观测表容量（有界诊断面）
 *       foreignKeysOffObservations                  —— 读 OFF 观测（诊断）
 *       recordForeignKeysOffObservation / clearForeignKeysOffObservations
 *                                                   —— 观测表写入 / 清空（驱动与替身共用一处口径；清空用于用例隔离）
 *   · `../revision.js`（4，P0-05 复审）：
 *       createRevisionStore                         —— 核心写入共用的单调 revision 包装
 *                                                     （apps/mobile adapters/productionAssembly.ts 经本入口使用）
 *       REVISION_TABLE / REVISION_ROW_ID            —— revision 表名与行号
 *       OUTSIDE_TRANSACTION_WRITE                   —— 「事务外写被拒」错误的机器可读标记
 */
const PKG_SQLITE_EXPORTS = [
  'FOREIGN_KEYS_OFF_OBSERVATION_CAPACITY',
  'FOREIGN_KEYS_PRAGMA',
  'OUTSIDE_TRANSACTION_WRITE',
  'REVISION_ROW_ID',
  'REVISION_TABLE',
  'SqliteError',
  'clearForeignKeysOffObservations',
  'createRevisionStore',
  'foreignKeysOffObservations',
  'foreignKeysStateOf',
  'isSqliteError',
  'probeForeignKeys',
  'recordForeignKeysOffObservation',
  'runInTransaction',
].sort()

/**
 * [3] 文档化的「仍在根 src」清单（= 门面 − 包入口，35 个运行时符号）。
 *
 *   · `schema.ts`（13）：原 9 + applySqliteSchema，加上 file_objects v2 的
 *       FILE_OBJECTS_STORAGE_PATH_COLUMN / planFileObjectsStoragePathColumn / migrateFileObjectsStoragePathColumn
 *       （S01–S08：file_objects 加 storage_path 列的幂等 ALTER，与 branch 两列同一套 plan/migrate 形状）
 *   · `repository.ts`（18）：原 4，加上
 *       LEGACY_BYTES_PLACEHOLDER / publishFileObject / writeFileObjectRow / readFileObjectBytes /
 *       migrateFileObjectsToContentStore（S01–S08：附件字节走 content store，行里只留路径）；
 *       以及从 `packages/infrastructure/src/storage/sqlite/migrateFileObjects.ts` 转出的 9 个：
 *       FILE_OBJECTS_{MIGRATION_ATTEMPT,CLEAR_LEGACY_BYTES_ATTEMPT,MIGRATION_CHUNK_BYTES,MIGRATION_STAGES} /
 *       FileObjectsMigrationError / fileObjectsMigrationStageIndex / runFileObjectsMigration /
 *       runFileObjectsMigrationBatch / approveAndClearLegacyBlobs（真源已在包内，但**不在**包的
 *       `./storage/sqlite` 入口里，走的是单独子路径 `./storage/sqlite/migrateFileObjects`）
 *   · `expoSqliteDriver.ts`（3）/ `memoryDriver.ts`（1）
 * 这些一旦出现在包入口里，就说明对应的文件已经真的搬过去了 —— 那时请同步改本清单。
 */
const STILL_IN_ROOT_SRC = [
  'ExpoSqliteOpenError',
  'FILE_OBJECTS_CLEAR_LEGACY_BYTES_ATTEMPT',
  'FILE_OBJECTS_MIGRATION_ATTEMPT',
  'FILE_OBJECTS_MIGRATION_CHUNK_BYTES',
  'FILE_OBJECTS_MIGRATION_STAGES',
  'FILE_OBJECTS_STORAGE_PATH_COLUMN',
  'FileObjectsMigrationError',
  'LEGACY_BYTES_PLACEHOLDER',
  'SESSION_BRANCH_COLUMNS',
  'SESSION_BRANCH_INDEX',
  'SQLITE_DRIVER_USER_VERSION',
  'SQLITE_SCHEMA_STATEMENTS',
  'SQLITE_SESSION_REPOSITORY_CAPABILITIES',
  'StorageIntegrityError',
  'TABLE_SCHEMAS',
  'UnsupportedSchemaVersionError',
  'applySqliteSchema',
  'approveAndClearLegacyBlobs',
  'assertSupportedSchemaVersion',
  'createExpoSqliteDriver',
  'createMemorySqliteDriver',
  'createSqliteSessionRepository',
  'fileObjectsMigrationStageIndex',
  'migrateFileObjectsStoragePathColumn',
  'migrateFileObjectsToContentStore',
  'migrateSessionBranchColumns',
  'planFileObjectsStoragePathColumn',
  'planSessionBranchColumnMigration',
  'publishFileObject',
  'readFileObjectBytes',
  'readSessionBranches',
  'runFileObjectsMigration',
  'runFileObjectsMigrationBatch',
  'tableSchemaVersion',
  'writeFileObjectRow',
].sort()

/**
 * [1] 门面 `sqlite/index.ts` 的导出面（49 个运行时符号）= 包入口 [2] ∪ 仍在根 src [3]，两者不相交。
 * 显式写成并集而不是再抄一遍：任何一侧漏/多一个符号，[1] 与 [2]/[3] 至少一条会红。
 */
const FACADE_SQLITE_EXPORTS = [...PKG_SQLITE_EXPORTS, ...STILL_IN_ROOT_SRC].sort()

/** [5] outbox/journal 的导出面（7 个运行时符号）：门面与包真源必须逐字相同。 */
const OUTBOX_EXPORTS = [
  'OUTBOX_INDEX_KIND',
  'OUTBOX_INDEX_SCHEMA_VERSION',
  'OUTBOX_KIND',
  'OUTBOX_SCHEMA_VERSION',
  'createOutboxJournal',
  'outboxIndexKey',
  'outboxKey',
].sort()

test('门面 src/infrastructure/storage/sqlite/index.ts 的导出面 = 硬编码清单（含仍在根 src 的三块）', async () => {
  const facade = await loadTsModule(FACADE_SQLITE)
  assert.deepEqual(exportedNames(facade), FACADE_SQLITE_EXPORTS, '门面的导出面变了：要么真源搬了（同步改清单），要么有人砍了导出')
})

test('包入口 exports 只放已迁的真 driver，且差集就是「仍在根 src」清单', async () => {
  const pkg = await loadTsModule(PKG_SQLITE)
  const facade = await loadTsModule(FACADE_SQLITE)
  assert.deepEqual(exportedNames(pkg), PKG_SQLITE_EXPORTS, '包入口只导出包内真源：driver.ts + revision.ts')

  const facadeNames = exportedNames(facade)
  const residual = facadeNames.filter((name) => !PKG_SQLITE_EXPORTS.includes(name))
  assert.deepEqual(residual, STILL_IN_ROOT_SRC, '门面里比包入口多的符号必须正好是「仍在根 src」的那几块')

  assert.equal(
    Object.prototype.hasOwnProperty.call(pkg, 'createMemorySqliteDriver'),
    false,
    '包入口不许导出 memoryDriver（MONO-NO-FAKE-IN-PROD 把测试替身挡在生产公开面之外）',
  )
})

test('符号同一性：门面的 SqliteError / isSqliteError 就是包内那一份（不是复制品）', async () => {
  const pkg = await loadTsModule(PKG_SQLITE)
  const facade = await loadTsModule(FACADE_SQLITE)
  const sqliteDriverFacade = await loadTsModule('src/infrastructure/storage/sqlite/driver.ts')
  const pkgDriver = await loadTsModule('packages/infrastructure/src/storage/sqlite/driver.ts')

  assert.equal(facade.SqliteError, pkg.SqliteError, '类对象必须同一个（否则 instanceof 分成两套）')
  assert.equal(facade.isSqliteError, pkg.isSqliteError)
  assert.equal(sqliteDriverFacade.SqliteError, pkgDriver.SqliteError)
  assert.equal(new facade.SqliteError('x').name, 'SqliteError')
})

test('outbox 门面与包真源的导出集合逐字相同（memoryDriver 之外的迁移已完整）', async () => {
  const facade = await loadTsModule(FACADE_OUTBOX)
  const pkg = await loadTsModule(PKG_OUTBOX)
  assert.deepEqual(exportedNames(facade), OUTBOX_EXPORTS, '门面导出面变了')
  assert.deepEqual(exportedNames(pkg), OUTBOX_EXPORTS, '包真源导出面与门面不再相同 = 门面漏了符号')
  assert.equal(facade.createOutboxJournal, pkg.createOutboxJournal, '工厂函数必须是同一个')
  assert.equal(facade.OUTBOX_SCHEMA_VERSION, 1)
})

test('packages/infrastructure/package.json：exports 不含 "./*"，两条新子路径指向真源文件', () => {
  const pkgJson = JSON.parse(readFileSync(path.join(ROOT, 'packages/infrastructure/package.json'), 'utf8'))
  const keys = Object.keys(pkgJson.exports)

  assert.equal(keys.includes('./*'), false, 'exports 不许写通配符 —— 否则外部能穿透到包内任意文件')

  // 既有 6 条一条都不许丢（Phase 2 的文件系统 / 解析器入口）。
  for (const kept of [
    './filesystem/web',
    './filesystem/idb',
    './filesystem/native',
    './filesystem/content-store',
    './filesystem/external-import',
    './parsers',
  ]) {
    assert.equal(keys.includes(kept), true, `既有的 ${kept} 出口不许删`)
  }

  assert.equal(pkgJson.exports['./storage/sqlite'], './src/storage/sqlite/index.ts')
  assert.equal(pkgJson.exports['./storage/outbox'], './src/storage/outbox/index.ts')

  // 出口必须真的存在（写错路径等于把一个死出口挂上架）。
  for (const target of ['./src/storage/sqlite/index.ts', './src/storage/outbox/index.ts']) {
    assert.equal(existsSync(path.join(ROOT, 'packages/infrastructure', target)), true, `${target} 必须存在`)
  }
})
