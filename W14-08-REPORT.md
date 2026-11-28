# W14-08 报告：`sessions` 加分支来源列（W13-05 / W13-01 共同缺口 1）

- 工作包：W14-08（分支 `wp/w14-08`，基线 `8d4de7ea`）
- 证据等级：**L0**（目标侧只有内存 SQL 替身，未跑真 SQLite 驱动；详见「未覆盖」）
- 结论一句话：`sessions` 现在有 `branch_of_session_id` / `branch_of_message_id` 两列 + `idx_sessions_branch_of_session_id` 索引；
  老库靠**幂等 ALTER** 补列；桥接迁移的 `branch-projection` 从「显式未投影」改成「已投影 + 三分账」；
  W13-01 遗留的 `tests/unit/w13-01-bridge-v15.test.mjs` 有 1 条断言与新契约正面冲突（见「偏离与冲突」），
  我不在白名单内，没改它。

---

## 1. 列名与理由

| 领域字段（上游 #831 / W13-05 `fork.ts`） | 列 | 类型 |
| --- | --- | --- |
| `branchOf.sessionId` | `branch_of_session_id` | `TEXT NULL` |
| `branchOf.messageId` | `branch_of_message_id` | `TEXT NULL` |

命名理由（任务允许命名微调，这里说明为什么落在这一版）：

1. **两列而不是一段 JSON**：存 `branchOf` JSON 就是 W13-01 当时的妥协「能存能读但查不了」。
   「这条会话是从哪条会话的哪一分叉点来的」是会话列表做分支分组/支线展示的**查询条件**，
   必须能进索引、能等值查。所以拆成两列。
2. **`branch_of_*` 而不是 `parent_session_id`**：`parent` 在 `messages` 表里已经专指**消息**父节点
   （`messages.parent_key`），同一个词两套语义会让「消息父链 / 会话分支链」互相污染。
3. **`branch_of_*` 而不是 `branch_source`**：`source` 读起来像「分支策略/来源类型」（枚举），
   而这两列存的是 **id**。
4. **`_session_id` / `_message_id` 后缀而不是 `branch_of` + `branch_message`**：与领域对象逐字对应
   （`branchOf.sessionId` → `branch_of_session_id`），grep 一个词就能把
   「领域字段 → 列 → 索引 → 对账项 → 用例」串起来。
5. **`TEXT NULL`，不加 CHECK**：无分支会话两列都是 NULL，这是**正常语义**（不是缺数据）。
   空串没有合法含义，但也没有任何历史数据带空串，加 CHECK 只会给未来老库迁移添一道没必要的失败面。

**不建外键到 `sessions(id)`**（任务明确要求，我确认没有冲突）：
上游语义是「分支后父会话删了，子会话照样活着」。建外键只有三种结局，全部违反语义：

- `ON DELETE CASCADE` → 删父会把子会话一起删掉（直接丢用户数据）；
- `ON DELETE SET NULL` → 子会话活着但**来源被悄悄抹掉**（UI 上变成「没有来源」，与「真的没分支」不可区分）；
- `ON DELETE RESTRICT` → 父会话变成删不掉的。

所以 `branch_of_session_id` 上**故意保留悬空引用**，语义是「这里曾经有一条父会话」。
这条语义有用例钉住（`tests/unit/w14-08-branch-column.test.mjs` 的「父删子留」）。

## 2. 幂等 ALTER 的做法

`CREATE TABLE IF NOT EXISTS` 对**已经存在**的表一个字都不改 → 老库（W13-01 及更早建的 `sessions`）
不会因为改了 DDL 就长出列。所以加列单独走一步迁移，拆成「纯规划 + 执行」两半：

```
planSessionBranchColumnMigration(existingColumns)          // 纯函数：缺哪列 → 生成哪几条 ALTER
  → 列名比较一律 lower-case（SQLite 列名大小写不敏感，`Branch_Of_Session_Id` 不能算「缺」）
  → 已存在的列**不生成**语句

migrateSessionBranchColumns(driver)                        // 执行：PRAGMA table_info → 缺才 ALTER
  → PRAGMA table_info(sessions) 回读列清单
  → 缺一列补一列：ALTER TABLE sessions ADD COLUMN <col> TEXT NULL
```

幂等的关键与两个「查不到」的处理：

- **为什么不能无条件 ALTER**：SQLite 没有 `ADD COLUMN IF NOT EXISTS`，第二次必然撞
  `duplicate column name`。所以顺序**必须**是「先查、再补」。
- 驱动**不支持列内省**（`PRAGMA table_info` 抛错 / 解析不了）→ 一个语句都不下发，
  返回 `introspected:false` 并把原因写进 `note`。内存替身就是这种情况（它的表由**全量 DDL**
  一次建全，本来也没有「老库」可迁）。
- `PRAGMA table_info(sessions)` **返回 0 行** → 说明这个连接上看不到列清单（例如表刚建、驱动不回读），
  此时**猜着 ALTER 才会出事**（真机上就是 duplicate column），所以同样不下发，如实记 `note`。
- **ALTER 本身的失败不会被吞**：try/catch 只包「内省」这一步。真机上 ALTER 失败是真错误，必须冒出来。

`applySqliteSchema` 里的顺序（硬约束）：**DDL（首句仍是 `PRAGMA foreign_keys = ON`）→ 加列迁移 → 版本登记**，
并把迁移结果**返回**给调用方（不吞证据：补了什么、为什么没补都能进报告）。

## 3. 索引

```
CREATE INDEX IF NOT EXISTS idx_sessions_branch_of_session_id ON sessions(branch_of_session_id)
```

- 用途：「这条会话分叉出了哪些子会话」= 会话列表的分支分组。没有这条索引，新列就是「只能存不能查」。
- 用例同时钉住两件事：(a) 索引语句在 `SQLITE_SCHEMA_STATEMENTS` 里；(b) 内存引擎的索引**真的被维护**
  （写入后 `engine.indexEntryCount(idx_sessions_branch_of_session_id)` 有值、删除后回落，且不与
  「不存在的索引名」混淆——负向对照先跑）。
- 口径说明：**NULL 键也进索引**（真 SQLite 同样如此），所以两条会话（一条有分支、一条无分支）会有 2 条索引条目。
  这不是缺陷：索引要服务 `WHERE branch_of_session_id = ?`，不是替 NULL 做过滤。
- 配套查询：`readSessionBranches(driver, sessionId)`（`sqlite/repository.ts`），返回 `[{sessionId, messageId}]`，
  不假设父会话还在（悬空引用照查）。

## 4. 写路径（真正投影进去）

- **真仓储**（`sqlite/repository.ts` 的 `writeSessionsRow`）：`envelope.branchOf` → 两列 + **payload 双写**。
  形状不对一律抛 `StorageIntegrityError`（不是「当 NULL」——那会把写坏的数据渲染成「没有来源」，
  与「真的没分支」在界面上无法区分，属于必须失败关闭的静默降级）。
  `messageId` 允许 `null`（W13-05：从未有任何消息的会话也能被分叉）。
- **桥接迁移**（新增 `bridgeMigration/sessionBranchProjection.ts`）：
  `summarizeSessionBranchLedger(records)` 生成三分账 → `projectSessionBranches(driver, ledger)`
  在一个事务里逐条 `UPDATE sessions SET branch_of_session_id = ?, branch_of_message_id = ? WHERE id = ?`。
  目标行不存在时**不造行**，记进 `missingSessionIds`（造行 = 凭空编一份会话对象）。

## 5. 分段变更清单

| 文件 | 改了什么 |
| --- | --- |
| `src/infrastructure/storage/sqlite/schema.ts` | `sessions` DDL 加两列 + 索引语句；`SESSION_BRANCH_COLUMNS` / `SESSION_BRANCH_INDEX` / `planSessionBranchColumnMigration` / `migrateSessionBranchColumns`；`applySqliteSchema` 串入迁移并返回结果 |
| `src/infrastructure/storage/sqlite/repository.ts` | `writeSessionsRow` 写两列（+ payload 双写）；新增 `readSessionBranches` |
| `src/infrastructure/storage/bridgeMigration/sessionBranchProjection.ts` | 新增：`parseBranchOrigin` / `summarizeSessionBranchLedger`（三分账）/ `projectSessionBranches` |
| `src/infrastructure/storage/bridgeMigration/reconcile.ts` | `branch-projection` 从「显式未投影」改成「已投影 + 三分账」；异常点名 sessionId 并失败关闭 |
| `src/infrastructure/storage/bridgeMigration/types.ts` | `LEGACY_UNPROJECTED_FIELDS` → `LEGACY_SESSION_BRANCH_FIELDS`（同名同形状，语义从「未投影」变「投影源」） |
| `src/infrastructure/storage/bridgeMigration/index.ts` | 导出改名 + 导出新模块 API |
| `tests/unit/w14-08-branch-column.test.mjs` | 新增 11 条用例（见下） |

## 6. 四代源库（v12 / v13 / v14 / v15）对账表

场地：旧库是真 IndexedDB（`fake-indexeddb` 的 `IDBFactory`，store/索引/版本升级都是真语义）；
目标侧是 `sqlite/memoryDriver` + `applySqliteSchema` 的**真 DDL / 真约束**。
每代旧库都灌两条会话：`sess-child`（带 `branchOf = {sessionId:'sess-parent', messageId:'p7'}`）与
`sess-plain`（无 `branchOf`）。`branchOf` 是**数据**（v15 才给它建索引），所以四代都可能带值 ——
这正是「向前兼容」要测的形状。

| 源版本 | 迁移+投影后 `branch_of_session_id` | `branch_of_message_id` | 无分支会话两列 | 源 `branchOf` 逐字段一致 | 对账 `branch-projection` |
| --- | --- | --- | --- | --- | --- |
| v12 | `sess-parent` | `p7` | `NULL` / `NULL` | ✅ | 通过（异常 0） |
| v13 | `sess-parent` | `p7` | `NULL` / `NULL` | ✅ | 通过（异常 0） |
| v14 | `sess-parent` | `p7` | `NULL` / `NULL` | ✅ | 通过（异常 0） |
| v15 | `sess-parent` | `p7` | `NULL` / `NULL` | ✅ | 通过（异常 0） |

- 「无分支两列 NULL」**不是丢失**：账本把它们记在「源无分支」一类，且用例断言它们不进异常、不长出值。
- 双写：`sessions.payload` 里 `branchOf` 仍在（走真仓储写入后断言 payload 与列指向同一个父会话），
  老读路径不依赖新列。

## 7. 三分账（`branch-projection`）

`summarizeSessionBranchLedger` 对每个会话**只归一类**（优先级：异常 > 已投影 > 源无分支）：

| 分类 | 判据 | 落点 |
| --- | --- | --- |
| 已投影 | `branchOf` 是对象且 `sessionId` 为非空字符串（`messageId` 允许 `null`） | `sessions.branch_of_*` 两列 |
| 源无分支 | `branchOf` 缺失或为 `null` | 两列 NULL（正常语义） |
| 异常 | 形状不对（非对象 / sessionId 空或非字符串 / messageId 非字符串）；或 `sessions` 与 `sessionSummaries` 两个 store 说法**不一致** | 对账失败，逐条点名 sessionId |

口径：

- **算术自洽**：`已投影 + 源无分支 + 异常 = 总数`（用例断言，含混合 fixture：1 已投影 / 2 无分支 / 1 异常 → 4）。
- **异常失败关闭**：三条异常以内也不放过，失败信息里带三分账与每一条的 `sessionId（store：原因）`。
- **同源重复只算一次**：两个 store 说同样的话 → 1 条（不重复计数）；说法不一致 → 异常（**不按优先级挑一个**，
  那会把矛盾洗成正常值）。
- 对账 detail 实际长这样（v15 fixture）：
  `分支来源 1 条已投影到 branch_of_session_id / branch_of_message_id；源无分支 1 条（列为 NULL，属正常语义）；异常 0 条；sessions.payload 里的 branchOf 双写保留，老读路径不依赖新列`

## 8. 父删子留：语义说明

- `branch_of_session_id` **不建外键**（理由见 §1）。父会话被删后，子会话行仍在，`branch_of_session_id`
  保留原值 → 这是一条**故意的悬空引用**。
- 为什么这样是对的：上游语义是「分支后父会话删了，子会话也活着」。若让关系「消失」，
  用户会看到一条没有出处、也无法与其他分支归组的会话。
- 用例 `父删子留` 真删了父行并断言：① 子行还在；② `branch_of_session_id` 仍是 `parent`；
  ③ 父行确实不存在（不是「级联成功」的假绿）；④ 删父前 `readSessionBranches(driver,'parent')` 能查出子会话。
- 已知边界（未覆盖）：UI 侧如何呈现「来源已删除」不在本包（`src/features/**` 禁改），本包只保证数据可查。

## 9. 迁移前快照的挂点（C1，不要求实现）

加列是**破坏性 DDL**（老库结构改变）。挂点说明：

1. 该在哪一步调：`src/infrastructure/storage/sqlite/schema.ts:applySqliteSchema` 里
   `const branchMigration = await migrateSessionBranchColumns(driver)` **这一行之前**，必须是一次
   「把库文件复制一份快照」的调用（真机接线属 W8-16/W8-17 的迁移流程）。代码里该位置已有注释标注。
2. 为什么必须是这一步：它是迁移中**第一处**结构写入；把它之后的所有写入都放在快照之后，
   「迁移中途被杀」才回得去。「先快照、再加列、再登记版本」的顺序不能调。
3. 为什么本包不做：快照要写盘（`file_objects` 之外的库文件复制），涉及平台存储路径与磁盘余量判定，
   不在本包写集（`sqlite/schema.ts` 只负责 DDL）。本包保证的是：这一步**独立、最先、可跳过**
   （不支持内省时下发 0 条语句），因此可以在它前面安全插入快照动作。

## 10. 单测 `tests/unit/w14-08-branch-column.test.mjs`（11 条，全绿）

| # | 用例 | 覆盖的任务项 |
| --- | --- | --- |
| 1 | 规划函数：缺列 → 2 条 ALTER；已有列（含大小写变体）→ 0 条 | 幂等（纯函数层） |
| 2 | 假驱动连跑两次：第二次 0 条 ALTER、总 ALTER 恰 2 条、列真的长出来 | 幂等（执行层，重复执行不报错） |
| 3 | 内存替身 `applySqliteSchema` 连跑两次不报错，两列各只一份 | 幂等（`CREATE TABLE IF NOT EXISTS` + 迁移共存） |
| 4 | 索引在 DDL 里 + 真被维护（含负向对照：不存在的索引名 = 0） | 子项 A4 |
| 5 | 四代源库 v12/v13/v14/v15：两列与源 `branchOf` 逐字段一致，无分支为 NULL | 子项 B1 |
| 6 | `branchOf` 双写：payload 里仍在，且与列指向同一父会话 | 子项 B3 |
| 7 | 父删子留：父删后子行在、来源保留、父行确实没了 | 语义 + 单测要求 6 |
| 8 | 三分账自洽 + 异常带 sessionId + 冲突/重复的口径 | 单测要求 7 |
| 9 | 对账项 `branch-projection` 报「已投影 1 / 源无分支 1 / 异常 0」 | 子项 A5 |
| 10 | `PRAGMA foreign_keys = ON` 仍是第一条（运行时 + 源码双证据） | 单测要求 5 |
| 11 | 外键仍真拦人：删会话级联清 messages（加列没把 PRAGMA 弄坏） | 子项 A3 回归 |

## 11. 验收逐条结果（逐条真跑）

| 命令 | 结果 | 证据 |
| --- | --- | --- |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-08-branch-column.test.mjs` | **PASS** | `# tests 11 / # pass 11 / # fail 0` |
| `node tests/run-layer.mjs unit` | **FAIL（exit 1）** | `Total 322: PASS 321, FAIL 1`；唯一 FAIL 文件 = `tests/unit/capabilities-docs-sync.test.mjs`（`api.md 扫描范围的文件数与实时清点不一致：592 ≠ 593`，因为我新增了 1 个 src 文件；同时 `reconcile.ts` / `repository.ts` 的行号位移使 doc 明细表 2 行失配）。**修法唯一且是既有约定**：跑 `node scripts/sync-capabilities-docs.mjs` 重写三份台账 —— 那是 `docs/**`，本包禁改，属**合并步**动作（W13 合并 commit 就是这么做的）。<br>另：该层把 `tests/unit/w13-01-bridge-v15.test.mjs` 记为 PASS，但**单跑它是 FAIL**（见 §12 冲突 1），合并批次的逐文件结局解析把它盖住了 —— 这条不计入「本包把单测跑绿」的证据。 |
| `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | exit 0，无输出 |
| `node scripts/check-architecture.mjs` | **PASS** | `check:architecture PASS`（扫描 506 个 src 文件；allowlist 0 处） |
| `node scripts/check-module-boundaries.mjs` | **PASS** | `check:module-boundaries PASS`（15 个 feature / 140 文件；D08 违规 0） |
| `node --test tests/unit/w13-01-bridge-v15.test.mjs`（额外自查，非验收项） | **FAIL** | `not ok 2 … sessions 不该有 branch_of 列`（详见 §12 冲突 1） |

## 12. 偏离与冲突（必须知情，否则等于伪造 PASS）

### 冲突 1：`tests/unit/w13-01-bridge-v15.test.mjs` 的 1 条断言与新契约正面冲突（我无权改）

该用例（`385` 行起）自称钉住「SQLite 侧确实没有专用列」，其中：

```js
for (const column of ['branch_of', 'parent_session_id', 'branch_source']) {
  assert.doesNotMatch(sessionsDdl, new RegExp(column), `sessions 不该有 ${column} 列`)
}
```

`branch_of_session_id` 含子串 `branch_of` → **这条断言与新契约互斥**，两者不可能同时成立：
任务要求加列，断言要求没有列。单跑结果：

```
not ok 2 - branchOf：SQLite 侧确实没有专用列 → 迁移显式记为「未投影」…
  error: 'sessions 不该有 branch_of 列'   (operator: doesNotMatch)
```

我**没有改它**（写集白名单只有 `tests/unit/w14-08-*.test.mjs`）。合并步需要的最小改动（4 处，均在
`tests/unit/w13-01-bridge-v15.test.mjs` 第 385–410 行区间）：

1. 用例标题与注释：改成「W14-08 起 sessions 有专用列」；
2. 删掉 `for (const column of ['branch_of', ...]) assert.doesNotMatch(...)` 那段（或改成正向
   `assert.match(sessionsDdl, /branch_of_session_id/)`）；
3. `assert.match(check.detail, /显式未投影/)` → `/已投影/`；
4. 同一用例里 `assert.match(check.detail, /分支来源 1 条/)` 与 `/payload/` **可以原样保留**
   （新 detail 仍含这两段文字），所以只需要动上面 3 处。

> 注：我也考虑过把列命名成 `forked_from_*` 绕开这条正则，但那只是让守卫**看起来还绿**而语义已经变了 ——
> 那条正则的服务对象（「防止有人硬塞列」）在 W14-08 之后本来就作废了。绕开它是把一条失效的守卫留成装饰，所以没绕。

### 冲突 2：`sessions` 的 `schemaVersion` **没有** +1（保持 1）

`schema.ts` 自己的规矩是「改列必须 +1，并补一条迁移」。本包**没有**动版本号，理由是可核的硬约束：

`tests/unit/w8-11-sqlite-repository-contract.test.mjs:184` 对 `schema_tables` 里**每一张表**断言
`schema_version === 1`。把 `sessions` 抬到 2 会让这条断言红，而该文件不在我的写集里。

补充理由（不是自我开脱）：加的是**可空列**，旧读路径按 `payload` 还原对象、不按版本分支，
所以「版本号不变」不会造成「用旧语义解释新数据」；真正的破坏性变更（改列语义/加 NOT NULL）才必须 +1。
**合并步要么把这条断言改成「按 `TABLE_SCHEMAS` 逐表核对」再 +1，要么显式接受「sessions 停在 1」并记录** ——
两者都需要 `tests/**` 写权限，不在本包。

### 已知观感问题（不算冲突）

- `LEGACY_UNPROJECTED_FIELDS` 改名成 `LEGACY_SESSION_BRANCH_FIELDS`：语义从「已知未投影」变成
  「投影源」。旧名字留着会是主动误导，所以改名而不是加注释；仓里没有其它消费点（已 grep）。
- 内存替身不支持 `ALTER` / `PRAGMA table_info`，所以「ALter 在真 SQLite 上是否真的幂等」是 **L0 推演 + 假驱动执行**，
  不是真库证据（见「未覆盖」）。

## 13. 未覆盖（NOT_RUN，别当成通过）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 真 SQLite 驱动（expo-sqlite / 原生）上的 `ALTER TABLE ... ADD COLUMN` | **NOT_RUN** | 本包只有内存替身；替身明确不支持 `ALTER`/`PRAGMA table_info`。幂等性证据 = 纯规划函数 + 本文件里的假驱动，不是真库 |
| 真机磁盘满 / 掉电 / 加密库下的加列迁移 | **NOT_RUN** | 内存替身无磁盘，故障面没覆盖 |
| 迁移前自动快照 | **NOT_RUN（按任务不要求实现）** | §9 只给挂点 |
| 会话列表按分支分组/显示的 UI | **NOT_RUN** | `src/features/**`、`src/app/**` 禁改；本包只把「可查」这一层做实 |
| `sessions` 的 `schemaVersion` +1 | **未做（有意）** | §12 冲突 2 |
| `tests/unit/w13-01-bridge-v15.test.mjs` 的断言更新 | **未做（无权）** | §12 冲突 1 |
| `docs/capabilities/{api,css,host}.md` 复算 | **未做（无权）** | §11；合并步跑 `node scripts/sync-capabilities-docs.mjs` |

证据等级：**L0**。本报告里没有任何「真机通过」「真 SQLite 通过」的结论；
凡是引用了用例输出的行，都能用 §11 的命令在 `wp/w14-08` 上原地复现。
