# `src/infrastructure/storage/sqlite`

**Phase 3 存储切片之后，本目录只剩门面与三块尚未下沉的实现**；文档真源已迁到
[`packages/infrastructure/src/storage/sqlite/README.md`](../../../../packages/infrastructure/src/storage/sqlite/README.md)。

| 本目录文件 | 现状 |
| --- | --- |
| `driver.ts` / `memoryDriver.ts` / `sql/*.ts` | 一行 `export *` 门面 → `packages/infrastructure/src/storage/sqlite/`（真源） |
| `schema.ts` / `repository.ts` / `expoSqliteDriver.ts` / `expo-sqlite.d.ts` | 仍是真源，未迁（用例 `w14-08` / `contract-c10` / `w11-01` 把路径与源码结构钉在根 `src`） |
