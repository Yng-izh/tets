# `src/infrastructure/storage/sqlite`（W8-11）

SQLite 后端的**第一块**：驱动端口（形状）、08 §5.1 的 schema、会话仓储实现，以及一个**真实检查约束**的内存 SQL 替身。
真机接线（`expo-sqlite` / 原生驱动）与设备证据属于 **W8-16 / W8-17**，本目录不含任何真机结论。

## 文件

| 文件 | 职责 |
| --- | --- |
| `driver.ts` | `SqliteDriverPort` 端口形状（`exec` / `prepare` / `transaction` / `close`）、`SqlValue` 值域、`SqliteErrorCode` 失败分类。**没有任何平台代码**。 |
| `schema.ts` | 08 §5.1 的 15 张业务表 + `message_attachments` + `schema_tables` 版本登记表；DDL、索引、CHECK/外键、`applySqliteSchema()`、`assertSupportedSchemaVersion()`。 |
| `repository.ts` | `createSqliteSessionRepository(driver)`：会话仓储合同（与 IDB 版同一套用例）。能力声明 `SQLITE_SESSION_REPOSITORY_CAPABILITIES`。 |
| `memoryDriver.ts` | `createMemorySqliteDriver()`：内存替身（事务 FIFO 串行、CHECK/UNIQUE/FK/回滚都真跑）。**不是**真 SQLite。 |
| `expoSqliteDriver.ts` | `createExpoSqliteDriver({ databaseName, openDatabase? })`：**真 `expo-sqlite` 实现**（W11-01）。打开即设 WAL / `foreign_keys=ON` / `user_version` 并**读回校验**，事务走 `withExclusiveTransactionAsync`／`withTransactionAsync`，任何一步失败都抛、不返回半可用连接。 |
| `expo-sqlite.d.ts` | `expo-sqlite` 的**最小类型垫片**：该包只装在 `apps/mobile`，仓库根 `tsc` 看不它。根 `src` 纳入 mobile 类型检查后删除。 |
| `index.ts` | 本目录公开入口。**打包边界**：`expoSqliteDriver` 静态 import 原生包，只有移动端装配层可经它引用；Web 侧直接 import 具体文件。 |
| `sql/lexer.ts` `sql/parser.ts` `sql/ast.ts` `sql/engine.ts` | 内存替身内部的 SQL 子集（词法 / 语法 / AST / 执行引擎）。 |

## 为什么内存替身要实现真语义

CI 里没有真 SQLite，而「schema 有外键」「事务失败不留半条记录」这类要求如果只靠读代码相信，等于没测。
所以替身真的实现：主键 / UNIQUE / NOT NULL / CHECK 表达式 / 外键（立即 + `DEFERRABLE INITIALLY DEFERRED` 提交校验）/
`BEGIN`/`COMMIT`/`ROLLBACK` 全库快照回滚 / 语句级失败只回滚该语句 / 写时索引维护（含 UNIQUE 索引拒重）。
负控见 `tests/unit/w8-11-sqlite-repository-contract.test.mjs` 的 `NEG-*` 用例。

刻意**不**支持（遇到即 `sql-unsupported` 报错，不静默跳过）：JOIN、聚合、子查询、CTE、触发器、视图、ALTER、
`CURRENT_*`（时间必须由调用方绑定参数）。

## 与真 SQLite 的已知差异（别把替身跑绿当成真机没问题）

1. **强类型**：声明 `TEXT` 的列拒收数字。真 SQLite 会按 affinity 转换。这里宁可早失败 —— 静默换类型是数据事故的常见起点。
2. **无查询优化器**：索引被真实维护（写入/更新/删除同步，`driver.engine.indexEntryCount()` 可查），但 SELECT 仍全表扫描。
3. **无磁盘**：`file_objects.bytes` 在进程内存里。掉电、磁盘满、加密、文件句柄失效等真机故障面 **NOT_RUN**。
4. **无并发进程**：同一连接内事务按发起顺序 FIFO 串行，跨进程/跨线程并发行为未覆盖。

## 数据模型取舍

- **`payload` 列是保真真相，具名列是可查询投影**：会话/消息/块里可能有当前版本不认识的字段（C06），
  具名列存不下它们；`payload` 原样存整份 JSON，读取时以它还原对象。两者由同一个对象派生，不会漂移。
- **附件三表规范化**：`attachment_meta`（元数据）/ `file_objects`（原件字节 + sha256）/ `message_attachments`（引用关系，冗余 `session_id` 便于一句 SQL 清理孤儿）。
  删除会话只清理「没有任何会话再引用」的附件（跨会话引用计数，合同 `DELETE-FILE-CLEANUP` 钉的就是它）。
- **`messages` 主键是 `message_key`**（`session_id` + `\u001f` + 消息 id）：消息 id 只保证会话内唯一。
  若用复合主键 `(session_id, id)`，`parent_key` 的 `ON DELETE SET NULL` 会把两列一起置空，连 NOT NULL 的
  `session_id` 都被抹掉 —— 单列代理键让父子外键只碰 `parent_key` 一列。
- **更新版本必须失败关闭**：行 `schema_version` 高于本版本支持时，读和写都抛 `UnsupportedSchemaVersionError`（C02）。
  不「降级读取」，更不「覆盖写回」—— 那会把新版本数据静默改写成旧语义，不可逆。

## 跨工作包待办（不是本包的活）

- **真机驱动**：`SqliteDriverPort` 的 `expo-sqlite` 实现**已存在**（`expoSqliteDriver.ts`，W11-01），但**还没接线、也没在真机/模拟器上跑过**（本包跑不了原生 SQLite）；参数化 SQL 全量过一遍与设备证据仍归 W8-16 / W8-17。
- **原件落盘**：真机上 `file_objects.bytes` 应改为「原件路径 + sha256」，切换只动这一张表，仓储接口不变。
- **启动时序**：`applySqliteSchema()` 需要与 08 §5.2 的迁移流程（`migration_journal` / `import_jobs`）串起来。
- **门禁脚本接线**：`scripts/run-layer.mjs --only` 是**子串**匹配，`test:contracts` 用的是 `--only contract-`，
  而本包的用例文件名是 `w8-11-sqlite-repository-contract.test.mjs`（不含前缀 `contract-`），
  所以它**不会**被 `test:contracts` 自动选中。改名或调整 `--only` 口径属于工作包外的门禁改动，本包未动
  `package.json`（写包约束）；当前用
  `node --import ./tests/helpers/injected.mjs tests/unit/w8-11-sqlite-repository-contract.test.mjs` 直接跑。
