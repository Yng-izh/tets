# W13-01 报告：v13–v15 旧库搬运、二进制摘要、outbox 增量追加、DB_VERSION 12 → 15

- 工作包：W13-01（分支 `wp/w13-01`，基线 `bd08757e`）
- 前置：W8-12（IDB → SQLite 桥接迁移）、W8-13（outbox journal）、W11-02（WebView IDB 抽取器）、W12-04（长会话性能）
- 结论：A/B/C/D 四项全部落地，7 条验收命令里 6 条真跑通过、1 条脚本不存在（NOT_RUN，已说明）。
  `tests/run-layer.mjs unit` 有 1 条既存失败（`capabilities-docs-sync`，docs 漂移，按派单要求**不修**，列在下面）。
- **子项 C 的性能目标要做口径更正**（详见 §5）：`P50 < 50 ms` 这条在基线**本来就成立**（29.1 ms），
  真正越界的是 P95（108.1 ms）与整条链路总耗时（3.8 s）。本包把 P50 / P95 / 总量同时压掉约 30%，
  并把 1940 次追加里的最坏值从 403.1 ms 降到 108.8 ms；但"再降一个量级"没做到，
  原因是写口的语义（整文件原子替换）而不是校验逻辑，已单列 follow-up（§7）。

---

## 1. 变更文件

| 文件 | 子项 | 说明 |
|---|---|---|
| `src/infrastructure/storage/bridgeMigration/types.ts` | A/D | 可选 store 清单、`LEGACY_STORE_PRIMARY_KEYS`、`LEGACY_STORE_STAGING_TABLES`（命名空间避让）、`LEGACY_STORE_TARGET_TABLES`（store→表映射）、`SnapshotBinary`、`LEGACY_UNPROJECTED_FIELDS`、对账项 `branch-projection` |
| `src/infrastructure/storage/bridgeMigration/exporter.ts` | A/B | `binaryRefOf`、`normalizeBinaryRows`（`appAssets.blob` 走确定性二进制摘要）、可选 store「有则搬」、未知 store 报错区分「不认识」与「本机没有」 |
| `src/infrastructure/storage/bridgeMigration/staging.ts` | A/B | 旧 store 落 `legacy_*` 暂存表（避让桥自己的 `attachments` 附件账）、二进制字节落原件区并在写入前重算摘要 |
| `src/infrastructure/storage/bridgeMigration/reconcile.ts` | A/B | 记录数/主键集合改用统一映射、`attachment-sha256` 扩展为「附件原件 + 二进制列字节」双口径、新增 `branch-projection` |
| `src/infrastructure/storage/bridgeMigration/webviewIdbExtractor.ts` | A | 基线分层：`LEGACY_IDB_REQUIRED_STORES`(6) / `LEGACY_IDB_OPTIONAL_STORES`(3) / `LEGACY_IDB_BASELINE_STORES`(9)，schema 版本 15 |
| `src/infrastructure/storage/bridgeMigration/index.ts` | A | 导出新增常量与 `LEGACY_UNPROJECTED_FIELDS` |
| `src/services/chat/protection/canonical.ts` | B | `withBinaryDescriptors` / `isBinaryValue` / `binaryBytesOf`：`{__blob:true,size,type,sha256}` 确定性描述 |
| `src/services/chat/db.ts` | D | `DB_VERSION = 15`；`upgradeChatDB` 补齐 v13（attachments/attachmentTexts）、v14（sessionMemory）、v15（branchOf 索引），全部 `contains()` 守卫 |
| `src/infrastructure/storage/outboxJournal.ts` | C | 增量追加 + 旁路索引 `stream-outbox/<id>.index.json`（整份摘要 + 每行位置/checksum） |
| `tests/unit/w13-01-bridge-v15.test.mjs` | A/B/C/D | **新增**，13 个用例 |
| `tests/unit/dp2-guard-backend.test.mjs` | D | 静态钉 12 → 15（经 lead 授权，未削弱断言） |
| `scripts/shot-mobile.mjs` | D | 静态钉 12 → 15（经 lead 授权） |

---

## 2. 子项 A：v13–v15 三张新表的搬运

- **旧库基线分层**：`LEGACY_IDB_REQUIRED_STORES` = v12 的 6 个（缺任一 = 旧库坏了，拒绝）；
  `LEGACY_IDB_OPTIONAL_STORES` = `attachments` / `attachmentTexts` / `sessionMemory`（缺 = 老库，照常迁）。
  分层是为了不把 v12 设备判死，同时保证「有就必搬」。
- **`exporter.ts`**：核心循环对 v12 四个 store 保持「缺则 0 条登记」的既有形状；三个 v13+ store
  **只在源里真有的时候**才进快照（v12 的快照形状因此与 W8-12 时代逐字一致，`w8-12` 的 deepEqual 一字未改）。
  `sessionSummaries` 的 `branchOf` 原样进快照。
- **未知 store 的报错**：现在会列出 `knownButMissing`，并写明
  「『本机没有』与『不认识』不是一回事」——这是本次事故形态的直接对策。
- **不新增 SQLite 表**：只做 store → 表映射（`LEGACY_STORE_TARGET_TABLES`：
  `attachments→attachment_meta`、`attachmentTexts→attachment_texts`、`sessionMemory→session_memory`），
  用例断言该映射的每个值都在 `TABLE_SCHEMAS` 里。
- **暂存表命名避让**：桥自己也有一张 `attachments`（附件账），所以旧 store 的 `attachments` 落
  `legacy_attachments`，`staged` 的键用暂存表名（v12 四个 store 名字不变 ⇒ 旧断言不受影响）。
- **证据**：`tests/unit/w13-01-bridge-v15.test.mjs`
  用 `fake-indexeddb` 建**真的** v12/v13/v14/v15 库（含数据与索引）：
  - v15：快照必须出现 7 个 store 且条数 = 1/1/1/1/2/2/2；`attachmentTexts` 主键是 `sha256:parserVersion`；
    `sessionMemory` 保留 `sessionId`；`branchOf` 原样；7 项对账全过；`legacy_*` 三张暂存表各 2 行。
  - 目标侧用 `memoryDriver + applySqliteSchema`（**真 DDL、真主键、真外键、真 CHECK**）把搬过来的行插进
    `attachment_meta` / `attachment_texts` / `session_memory`，再读回来**逐字段**比对（name/size/mime_type/
    payload.sha256、parser_version/char_count/content/status、session_id/memory_key/content/updated_at）。
  - v12：没有三张表也不报错，快照仍是 4 个 store，三张目标表 0 行；v13/v14 各自已有的表照搬、没有的不伪造。
  - v16：`unsupported-version`，不猜着读。
  - 未知 store：`unknown-object-store`，报错同时点名「本机没有的已知 store」。

### 2.1 `branchOf` 在 SQLite 侧**没有目标列**（lead 更正后核对结论）

核对结果：`sessions` 的建表语句（`sqlite/schema.ts`）**确实没有** `branch_of` / `parent_session_id` /
`branch_source` 之类列，只有 `root_message_id`。所以：

- **不加列**（`schema.ts` 不在本包白名单，硬加就是永远 NULL 的死列，schema.ts 里那句注释也是这个结论）；
- **不静默丢**：`branchOf` 进快照 → 落 staging 的行里原样保留（用例逐字段比对）→ 落到 SQLite 时进
  `sessions.payload`（整份会话对象的保真往返），不进列；
- **显式记账**：新增对账项 `branch-projection`，逐条数出「有但没列可投影」的字段，返回
  「分支来源 N 条：SQLite 侧无专用列，按「显式未投影」记账 —— 原文随 `sessions.payload` 保真往返；
  要变成可查询列需单独开工作包加列 + 迁移」。v15 夹具上 N = 1，用例断言了这句 detail。
- **需另开工作包**：`sessions` 加分支来源列（+ `schemaVersion+1` 迁移 + 仓储读写 + 查询侧接线）。
  本包只保证「数据不丢、缺口被计数、有机器可查的对账项」。

---

## 3. 子项 B：`appAssets.blob` 不再 `record-corrupt`

- 根因：`canonicalJson` 对非 plain object（`Blob` / `Uint8Array`）抛错，`appAssets.blob`（聊天背景图）
  直接踩线 ⇒ 整次迁移 `record-corrupt`。
- 修法：`withBinaryDescriptors(value, sha256, options)` 在导出器里把二进制叶子换成
  `{ "__blob": true, "size": n, "type": "image/png", "sha256": "…" }` —— **确定性**：同一字节两次编码结果
  deepEqual（用例断言），不同字节摘要必不同；循环引用/非 plain 对象仍抛错（口径没放宽）。
- **真实字节没有变成一句摘要**：`SnapshotBinary { ref, store, key, field, sha256, bytes, type }` 随快照走，
  staging 在**同一个事务**里把字节写进原件区（`putOriginal('asset:appAssets:<key>:<field>')`），
  写前重算摘要、与快照不一致即 `source-changed`（用例造了这个失败）。
- 对账：`attachment-sha256` 扩展为「附件原件 + 二进制列」双口径，逐条重算 staging 里的字节，不信任任何存下来的 digest；
  detail 会写「二进制列 N 项字节哈希逐一相等」。
- 用例断言：迁移成功（改之前这里必炸）、`staging.readOriginal(binary.ref)` 的字节与旧库一致（背景图没丢）。

---

## 4. 子项 D：`DB_VERSION` 12 → 15

- `src/services/chat/db.ts`：`DB_VERSION = 15`；`upgradeChatDB` 补齐
  v13（`attachments` + 两个索引、`attachmentTexts` + `sha256` 索引）、v14（`sessionMemory` + `sessionId` 索引）、
  v15（`sessionSummaries.branchOf` 索引），每一步都先 `objectStoreNames.contains()` / `indexNames.contains()`；
  类型面同步（`ChatDB.sessionSummaries.indexes.branchOf`、三个新 store）。
- 用例：真 v12 库（fake-indexeddb）用 `openDB(…, 15, { upgrade: upgradeChatDB })` 升级，
  断言三个新 store 出现、`sessionSummaries` 索引变成 `branchOf + fileIds`、老数据一条不动、重复打开不抛错。

### 4.1 `DB_VERSION` 静态钉逐条核对

| 位置 | 原值 | 处理 | 理由 |
|---|---|---|---|
| `src/services/chat/db.ts:34` | 12 | **改 15** | 生产真值 |
| `tests/unit/dp2-guard-backend.test.mjs` | 正则钉 12 | **改正则为 15**（lead 授权） | 钉的就是 db.ts 真值，未削弱断言 |
| `scripts/shot-mobile.mjs` | 12 | **改 15**（lead 授权） | 截图脚本要按真版本建库 |
| `tests/integration/copy-limit.test.mjs:37` | 12 | **不动** | 该文件自己造 v12 夹具（"历史 v12 库长什么样"），语义上就该是 12 |
| `tests/helpers/p3b-idb.mjs:87` | 注释里的 12 | **不动** | 描述 p3b 当时的库版本，属历史记录 |
| `tests/unit/w11-02-webview-idb-extractor.test.mjs:49` | 注释里的 12 | **不动** | 同上（该用例从 `db.ts` 源码推导期望值，不写死版本号） |
| `src/services/chat/protection/types.ts:92` | 注释「（IDB DB_VERSION，当前 12）」 | **不动**（不在白名单） | **真正的漂移**，见 §7 第 3 条 |

---

## 5. 子项 C：outbox journal 增量追加

### 5.1 原来的 O(C²·L̄) 在哪

`append` 每次都：读整份 journal → 解析全部行 → **对每一行重算 sha256** → 把「全部旧行 + 新行」重新序列化 → 整份写回。
10 万字会话约 1900 次追加、文件涨到数百万字符时，单次追加要重算上千行的摘要。

### 5.2 现在的做法

- 新增旁路索引 `stream-outbox/<messageId>.index.json`（`kind/schemaVersion/messageId/fileSha256/fileBytes/count/lastSeq/frames[]`），
  `frames[]` 逐行记 `{seq, checksum, start, end}`（字符偏移）。
- `append`：读文件 → 读索引 → **整份摘要 + 长度都对上** ⇒ 直接复用帧表（不解析、不逐行重算、不重新序列化历史行），
  只算新行摘要 + 新整份摘要 → 写文件 → 写索引。
- 对不上（索引缺失 / 崩在两次写之间 / 文件被改过）⇒ 回落「解析全文件 + 逐行重算」并重建索引（失败关闭）。
- 写顺序：**先正文行、后索引**。反过来的话崩溃会留下「索引指着一份不存在的文件」；这个方向崩只是下次回落全量核验。
- 读路径（`replay` / `truncateCommitted`）**仍然逐行重算**，与 W8-13 的口径逐字一致：
  一条对不上就抛 `checksum-mismatch:<seq>`。文件格式（v1 JSONL）与每行 checksum 口径**一字未改**。
- 幂等命中改为只切出那一行（`entryAtFrame`），不再重算全表。

### 5.3 实测（`node scripts/perf/w12-long-session.mjs`，seed `0x5eed1e55`，n=20，L0-node）

| 口径（10 万字会话，`checkpoint-write` 路径） | 改前 | 改后 | 变化 |
|---|---|---|---|
| 每条会话的检查点链路总耗时 P50 | 3799.6 ms | **2643.7 ms** | −30.4% |
| 同上 P95 | 4435.6 ms | **2946.6 ms** | −33.6% |
| **单次落盘** P50（1940 个 perCheckpoint 样本） | 29.1 ms | **20.7 ms** | −28.9% |
| 单次落盘 P95 | 108.1 ms | **71.5 ms** | −33.8% |
| 单次落盘 max | 403.1 ms | **108.8 ms** | −73.0% |
| 规模曲线 100k 点 P50 / P95（人读表格） | 3625.6 / 4179.3 | 2551.2 / 2905.3 | −29.6% / −30.5% |

**口径更正（重要，别当成达成）**：派单里的「10 万字单次落盘 P50 < 50 ms」在基线**本来就成立**（29.1 ms），
所以这条不能当成本包的通过条件来用；真正越界的是 P95（108.1 ms）和整条链路（3.8 s）。
本包把三项同时压了约 30%，最坏值压掉 73%，但**没有做到"再降一个量级"**，原因见下。

### 5.4 为什么还没到线性

`OutboxStore.write` 的合同是**整文件原子替换**：每次追加都要把整份 journal 写一遍（字节量 O(C·L̄)），
所以整体仍是 O(C²)。要把单次追加做到真正的 O(L̄)，必须同时做两件事：

1. 给 `OutboxStore` 加「尾部追加」能力（`append(key, tail)`，原子 append，不再整份替换）；
2. 把「整份文件摘要校验」换成「末行绑定」（长度 + 末行偏移 + 末行摘要），把历史完整性的结论交给读路径。

这两条都是接口/语义变更（还要真机存储适配），超出本 WP 白名单与验证条件（性能脚本构造的 store 只有
`read/write`，改不了）。已列入 §7 follow-up。**本包没有偷偷把校验降级换速度** —— 宁可不达标，也不弱化完整性。

---

## 6. 验收命令与结果

| # | 命令 | 结果 | 证据 |
|---|---|---|---|
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-01-bridge-v15.test.mjs` | **PASS**（exit 0） | `# pass 13 / # fail 0` |
| 2 | `node tests/run-layer.mjs unit` | **FAIL 1 / 303**（脚本 exit 0；失败项是既存 docs 漂移） | `PASS 302, FAIL 1, NODE-SKIP 4`；`Rerun: … tests/unit/capabilities-docs-sync.test.mjs` → 按派单要求**不修**，列 §7 |
| 3 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（exit 0） | 无输出 |
| 4 | `node scripts/check-architecture.mjs` | **PASS**（exit 0） | `规则 10 条；扫描 465 个 src 文件…check:architecture PASS` |
| 5 | `node scripts/check-module-boundaries.mjs` | **PASS**（exit 0） | `规则 6 条；扫描 15 个 feature / 119 个文件… PASS` |
| 6 | `node scripts/check-db-version.mjs` | **NOT_RUN** | 该脚本**不存在**（`ls` → exit 2）。仓库里对版本号的守卫是 `tests/unit/dp2-guard-backend.test.mjs`（已按 §4.1 更新）与 `w11-02` 源码推导，不存在独立的 `check-db-version` 入口 |
| 7 | `node scripts/perf/w12-long-session.mjs` | **PASS**（exit 0） | 数字见 §5.3；`总耗时 154885 ms`，四条路径自检全过 |

补充说明：第 2 条失败项 `capabilities-docs-sync` 是 `docs/` 能力表与代码不同步（本包不碰 docs，派单明确不修）。
`legacy-bundle-target` / `domain10-release-gate-matrix` / `test-runtime` 的 4 条 `NODE-SKIP` 是既存的
「`dist/` 没产物」「POSIX 进程组」两条环境跳过，与本包无关。

---

## 7. 未覆盖 / 风险 / 需另开工作包

1. **真机 WebView 抽取页面没跑**：本包没有 `react-native-webview`，也禁止装包。IDB 侧是真库（fake-indexeddb），
   但「壳里渲染页面 → `postMessage` 回传」这一段仍是 NOT_RUN（同 W11-02 结论）。
2. **真 SQLite 驱动没跑**：目标侧用的是 `sqlite/memoryDriver`（真 DDL / 真约束，但不是真文件）。
   磁盘满、掉电、加密、WAL 行为一律 NOT_RUN（归 W8-16/W8-17）。
3. **`src/services/chat/protection/types.ts:92` 注释写「（IDB DB_VERSION，当前 12）」** —— 真实漂移，但该文件不在本包
   白名单，未改。建议下一个碰 `protection/` 的工作包顺手改成 15（或改成不写死版本号的措辞）。
4. **`docs/` 能力表/契约表漂移**（`capabilities-docs-sync` 失败项）：派单明确不在本包修，交 lead 排序。
5. **`sessions` 缺分支来源列**（§2.1）：`branchOf` 目前只在 `sessions.payload` 里。要能按分支查询，
   需另开工作包：加列 + `schemaVersion+1` 迁移 + 仓储读写 + 查询接线。
6. **outbox 写口仍是整文件替换**（§5.4）：真正的线性追加需要 `OutboxStore.append(key, tail)` + 末行绑定校验，
   并同步改真机存储适配与性能脚本的 store 实现。本包只在**不弱化完整性**的前提下做了增量索引。
7. **`scripts/check-db-version.mjs` 不存在**：如果 CI 期望有这条守卫，需要单独建（本包不改 `scripts/`）。

---

## 8. 没有做的事（明确记录）

- 没有 `pnpm/npm/yarn install`；没有改 `package.json` / `pnpm-lock.yaml`（worktree 里的 `node_modules` 是指向
  `wt/lead/node_modules` 的目录联接，未落任何包）。
- 没有 `git push`、没有切 `main`、没有碰 `integration/p3`。
- 没有删除/跳过任何测试来让门变绿；`w8-12` / `w11-02` / `contract-c10` 的既有断言一字未改（新增行为都是**加**，不是改）。
- 没有为通过 `dp2` 的静态钉而在 `db.ts` 里留一句含 `DB_VERSION = 12` 的注释（那是伪造 PASS），改的是真值。
