// [layer: unit | 依赖: 无（纯 Node；expo-sqlite 用内联替身，不跑原生） | 耗时: <3s]
//
// P3-S：结构化存储切片（`driver` / `memoryDriver` / `sql` 引擎 / `outboxJournal`）迁入
// `packages/infrastructure/src/storage/**` 之后，旧路径必须仍是**同一份真源**的门面。
// 断言的都是「位置与导出面」，不是把实现再抄一遍：
//   [1] 门面 `src/infrastructure/storage/sqlite/index.ts` 的运行时导出集合 = 硬编码清单
//       （清单里同时钉住「仍在根 src 的三块」——少一个 = 有人悄悄砍了导出面）
//   [2] 包入口 `packages/infrastructure/src/storage/sqlite/index.ts` 的导出集合 = 硬编码子集（只有真 driver）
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
 * [1] 门面 `sqlite/index.ts` 的导出面（20 个运行时符号）。
 *
 * 拆开看：2 个来自**已迁**的 `driver.ts`（真源在包内），其余 18 个来自**仍在根 src** 的
 * `schema.ts`（9 + applySqliteSchema）/ `repository.ts`（4）/ `expoSqliteDriver.ts`（3）/ `memoryDriver.ts`（1）。
 * 这 18 个一旦出现在包入口里，就说明对应的文件已经真的搬过去了 —— 那时请同步改本清单。
 */
const FACADE_SQLITE_EXPORTS = [
  'ExpoSqliteOpenError',
  'SESSION_BRANCH_COLUMNS',
  'SESSION_BRANCH_INDEX',
  'SQLITE_DRIVER_USER_VERSION',
  'SQLITE_SCHEMA_STATEMENTS',
  'SQLITE_SESSION_REPOSITORY_CAPABILITIES',
  'SqliteError',
  'StorageIntegrityError',
  'TABLE_SCHEMAS',
  'UnsupportedSchemaVersionError',
  'applySqliteSchema',
  'assertSupportedSchemaVersion',
  'createExpoSqliteDriver',
  'createMemorySqliteDriver',
  'createSqliteSessionRepository',
  'isSqliteError',
  'migrateSessionBranchColumns',
  'planSessionBranchColumnMigration',
  'readSessionBranches',
  'tableSchemaVersion',
].sort()

/** [2] 包入口 `@jingluo/infrastructure/storage/sqlite` 的导出面：只有已迁的 `driver.ts`。 */
const PKG_SQLITE_EXPORTS = ['SqliteError', 'isSqliteError'].sort()

/** [3] 文档化的「仍在根 src」清单（= 门面 − 包入口）。 */
const STILL_IN_ROOT_SRC = [
  'ExpoSqliteOpenError',
  'SESSION_BRANCH_COLUMNS',
  'SESSION_BRANCH_INDEX',
  'SQLITE_DRIVER_USER_VERSION',
  'SQLITE_SCHEMA_STATEMENTS',
  'SQLITE_SESSION_REPOSITORY_CAPABILITIES',
  'StorageIntegrityError',
  'TABLE_SCHEMAS',
  'UnsupportedSchemaVersionError',
  'applySqliteSchema',
  'assertSupportedSchemaVersion',
  'createExpoSqliteDriver',
  'createMemorySqliteDriver',
  'createSqliteSessionRepository',
  'migrateSessionBranchColumns',
  'planSessionBranchColumnMigration',
  'readSessionBranches',
  'tableSchemaVersion',
].sort()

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
  assert.deepEqual(exportedNames(pkg), PKG_SQLITE_EXPORTS, '包入口只导出已迁入包内的真 driver')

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
