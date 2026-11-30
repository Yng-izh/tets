# `packages/infrastructure/src/storage/sqlite`（Phase 3 迁入）

本目录是 `src/infrastructure/storage/sqlite` 的**真源**（Phase 3 存储切片）。切片内已落地的文件：
`driver.ts`（端口形状 + `SqliteError`）、`memoryDriver.ts` 与 `sql/{lexer,parser,ast,engine}.ts`（内存 SQL 替身）。

**仍是根 `src` 真源、尚未迁入的三块**（各自被既有断言/口径钉住，见包入口 `index.ts` 的文件头）：
`schema.ts`、`repository.ts`、`expoSqliteDriver.ts`（含 `expo-sqlite.d.ts` 垫片）。
下方「文件」「跨工作包待办」两节保留原生目录全貌，读的时候按上面这条分清「已迁 / 未迁」。

---

# `src/infrastructure/storage/sqlite`

**Phase 3 存储切片之后，本目录只剩门面与三块尚未下沉的实现**；文档真源已迁到
[`packages/infrastructure/src/storage/sqlite/README.md`](../../../../packages/infrastructure/src/storage/sqlite/README.md)。

| 本目录文件 | 现状 |
| --- | --- |
| `driver.ts` / `memoryDriver.ts` / `sql/*.ts` | 一行 `export *` 门面 → `packages/infrastructure/src/storage/sqlite/`（真源） |
| `schema.ts` / `repository.ts` / `expoSqliteDriver.ts` / `expo-sqlite.d.ts` | 仍是真源，未迁（用例 `w14-08` / `contract-c10` / `w11-01` 把路径与源码结构钉在根 `src`） |
