# W5-2 报告：存储 / 备份恢复 / 诊断脱敏的**接线**（P3-i）

- **WP**：W5-2（P3-i：存储端口 / 快照保护点 / 加密导出入口 / 诊断脱敏装配）
- **分支**：`wp/w5-2`（基于 `integration/p3` @ `1d28ec0d`）
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **执行机**：Windows 11 + Node **v22.23.2**，工作树 `05-工作仓库/wt/w52`（`node_modules` 是指向主仓库的
  PowerShell junction；全程**没有** `pnpm install` / `npm install` / `git push`）
- **本单的准确定位**：P3-a~P3-h 已经把端口与算法造好了，但**没有一个生产入口调用它们**（悬空）。
  本单只做**接线**：把已经存在的实现接到真实入口上，并为每条接线补一条「接线前拿不到、接线后拿得到」的用例。
  唯一的算法级改动是 `'pre-restore'` 进 `DestructiveOperation` 与 `snapshotOperationLabel` 回落口径。

---

## 0. 一句话结论

六项里 **4 项完全闭合**（①存储端口 ②B07 保护点 ④加密导出/导入 ⑥reply 端口）；
**③ 部分闭合**（类型 + 写入 + 回落 helper 全绿，但列表页消费端 `restoreList.ts:20` 不在白名单，见 §6）；
**⑤ 装配工厂已就位并强制真脱敏**，但 `src/` 里**没有任何地方 new 这个 sink**（`diagnostics/index.ts` 不在白名单），
所以「生产真的开始用的是脱敏 sink」这一步仍是**悬空**，如实报 BLOCKED（见 §6）。
门禁 8 条里 7 条 exit 0，`dp6-guard-required` 有 1 条**静态正则**红（因 ② 改了调用形态，白名单外的文件，见 §6）。

---

## 1. 六项交付

### ① `store.ts` 的读写全经 `SessionRepository`（P3-a 端口）

- **位置**：`src/services/chat/store.ts:95-107`（端口装配点）、`420`（`initChat`）、`484`（`ensureSessionLoaded`）、
  `758/775/803`（pin / rename / remove）
- **接线前**：`store.ts` 直接 `db.loadSessionSummaries()` / `db.loadSession()` / `db.saveSession()` /
  `db.pinSession()` / `db.renameSession()` / `db.deleteSession()` / `db.loadFile()` —— P3-a 的端口没有任何调用者，
  换实现（换 IndexedDB 版本、换内存库、测试替身）只能改 `db.ts` 本身。
- **接线后**：模块级 `let repository: SessionRepositoryWithFiles = db` + `configureSessionRepository()` /
  `getSessionRepository()`；上面 7 处全部改走 `repository.*`。**保留** `db.clearStaging/commitStaging/mergeStaging/
  reportStorageError` 四处（暂存事务与诊断上报不在 P3-a 的 repository 合同里，`store.ts` 内已注明）。
- **证据**：`tests/unit/w5-storage-wiring.test.mjs` [1]（三条）
  - 运行时：`configureSessionRepository(记录型假库)` 后 `initChat` 拿到的是**假库给的列表**（默认实现给的是空列表）；
    `selectSession` / `pinSession` / `renameSession` / `removeSession` 全部落到假库，而记录型 `db.ts` 替身的
    调用表**始终为空**（`assert.deepEqual(dbCalls(), [])`）。
  - 静态：`store.ts` 里不再有 `db.loadSession*|saveSession|pinSession|renameSession|deleteSession|loadFile(`。
- **回归**：`p2-7e-chat-usecases-store`（store 的 15 条特征用例）15/15 绿，见 §4。

### ② B07 保护点 + 配额淘汰接进真实 `commitWithRetention`

- **位置**：`src/services/chat/backup.ts:48-84`（三个生产守卫 + 共用后端开法）、`336`（覆盖导入）、`381`（清空历史）
- **接线前**：`backup.ts` 走 `createHistoryCommitGuard('import-overwrite')` 的**默认后端**，
  即 DP-2 的 `openIdbSnapshotStore`：提交时只按「最近 N 代」剪枝，**完全不认受保护点**，
  配额淘汰会把用户标好的保护点一起删掉（B07 的失效点）。
- **接线后**：`createImportOverwriteSnapshotGuard` / `createClearHistorySnapshotGuard` /
  `createPreRestoreSnapshotGuard` 都把 `open` 换成 `restoreIdb.openRetentionGuardBackends({ quotaBytes })`
  → 提交走 `commitWithRetention` → `planRetention`（最近 N 代 ∪ 最近一代非空 ∪ **受保护点**；
  配额只从「可淘汰点」里挑）。配额默认 `DEFAULT_SNAPSHOT_LIMITS.maxTotalBytes`（不另写魔法数字）。
- **证据**：`w5-storage-wiring` [2]：两代 → 标保护第一代 → 用「2 代 + 半代」的配额再提两代 →
  **受保护点存活且 `protected===true`**，最旧的可淘汰点被删；列表页 `listSnapshots` 同时给出
  `valid:true` / `operation:'import-overwrite'`（证明真的走了 `commitWithRetention` 而不是 DP-2 的剪枝）。
- **量出来的数字**（同一用例，`console.log` 临时输出后已回退）：

  ```
  MEASURE perGeneration= 70924 quotaBytes= 177310
  MEASURE before= 1:bk-12746(p=undefined) , 2:bk-6a294(p=undefined)
  MEASURE after = 1:bk-12746(p=true) , 4:bk-77181(p=undefined)
  ```

  即：每代 70924 B，配额 177310 B（= 2 代 + 半代）→ 第 3、4 次提交后一共只留得下 2 代：
  **受保护的 1 代 + 最新 1 代**，可淘汰的 2 代被压掉。变异 M1（去掉 `open` 覆盖）后同一用例直接红 —— 见 §3。

### ③ `'pre-restore'` 进 `DestructiveOperation`，代记录不再写假类型

- **位置**：`src/services/chat/protection/types.ts`（`DestructiveOperation` 加 `'pre-restore'`；
  新增 `SNAPSHOT_OPERATION_UNLABELED = 'guard-snapshot'` 与纯函数 `snapshotOperationLabel()`）
- **接线前**：恢复前的回滚点**没有合法操作名**，生产代码要接恢复入口只能写 `'clear-history'` 或强转。
- **接线后**：`createPreRestoreSnapshotGuard()` 用真 `'pre-restore'` 落盘（`index.ts` 已经 `export *`，无需改）。
- **证据**：`w5-storage-wiring` [3]：真实 guard 提交一代 → `listGenerations()[0].operation === 'pre-restore'`，
  列表页同样读到 `'pre-restore'`（**不是 `unknown`**）；回落 helper 直测：`undefined` / `''` / `'unknown'` / 非字符串
  一律回落 `'guard-snapshot'`，四种合法操作名原样返回；`protection/index.ts` 的统一出口确实导出这两个符号。
- **未闭合的一半**：**旧记录**（DP-2 时期没有 `operation` 字段的既有代）在列表页仍显示 `'unknown'`，
  因为显示口径那一行 `src/services/chat/protection/restoreList.ts:20` **不在本单白名单**（见 §6）。

### ④ 加密导出 / 导入是真实入口（P3-g + P3-h）

- **位置**：`src/services/chat/backup.ts:88-102`（`.enc` 后缀 / 文件头长度 / `ArchiveCryptoOptions` /
  `requireCrypto`）、`170-200`（`exportHistory` 尾部封装）、`208-250`（`openArchiveInput`）、`300-345`（`importHistory`）
- **接线前**：`exportHistory` 只会产出明文 ZIP；`importHistory` 只有明文路径。P3-g 的 `encryptArchive` /
  `decryptArchive` 与 P3-h 的 `importArchive` 已经存在但**没有生产调用者**。
- **接线后**：
  - 导出：`passphrase` 给了就把**打好包的 ZIP 字节**封装成信封（加密在打包之后），名字加 `.enc`，
    返回 `encrypted:true`；没给口令则逐字节等于旧行为（`encrypted:false`）。
  - 导入：只读**文件头 8 字节**（`JLENCARC`）判定，加密包先解封装再交给 `checkArchiveFormat` / `countSessions` /
    `importArchive`；解封装失败发生在**写暂存之前**。
  - 口令**永远由调用方传入**（`ArchiveCryptoOptions.passphrase`），源码里没有任何硬编码口令；
    密码学能力必须注入 `CryptoPort`，缺了直接 `TypeError`（不在 `backup.ts` 里挑实现）。
- **证据**：`w5-storage-wiring` [4]（两条）
  - 导出：`encrypted:true`、名字 `…zip.enc`、`isEncryptedArchive` 为真、**明文包里有会话标题而密文里没有**（真加密，
    不是改后缀）；解封回来后 `listArchivePaths` 的会话条目集合与明文包**逐项相同**。
  - 导入：加密包 → `importArchive` 被调用**恰好一次**且收到的是 `PK…`（明文 ZIP）与同名文件；
    覆盖导入同时触发 B07 守卫并留下 `operation:'import-overwrite'` 的代记录。
  - 负控：口令错 → `EncryptedArchiveError(kind='wrong-passphrase-or-corrupt')`；加密包不传口令 →
    `kind='invalid-input'`（不是「坏 ZIP」的模糊报错）；有口令但没注入 `CryptoPort` → `TypeError`；
    **三种失败下 `importArchive` 一次都没被调用**。未加密包即使带了 `passphrase` 也照旧当明文处理。

### ⑤ 诊断 `MemorySink` 装配处强制真脱敏（G7）

- **位置**：`src/services/diagnostics/memorySink.ts:60-81`（`defaultDiagnosticsRedactor` / 金丝雀探针 /
  `createDiagnosticsMemorySink`）、`83-88`（低层工厂只校验形状）
- **接线前**：`createMemorySink` 接受调用方给的任何 `RedactorPort`（含恒等），装配处也不会默认注入脱敏器 ——
  忘传就漏原文（P3-e2 的泄漏正是这一类）。
- **接线后**：装配入口 `createDiagnosticsMemorySink(options)`：
  1) 不传 `redactor` 时**默认** `createRedactorPort(redact)`；
  2) 用金丝雀（`sk-` + 40 位）实测「投进去的密钥必须被改掉」，恒等 / 抛错 / 形状不对的端口一律 `TypeError`。
  低层 `createMemorySink` 仍只校验形状 —— 既有两条**负控**（`p3e-sink-ring-buffer`、`w4d-diagnostics-export-json`
  故意传恒等 redactor）必须保持绿，强度判定放在装配层。
- **证据**：`w5-storage-wiring` [5]（两条）：默认装配后导出包里既没有原始密钥，也能看到 `sk-***` 与 `[REDACTED]`
  （文本规则 + 键名规则都生效）；恒等 `redactor`、抛错 `redactor`、缺 `redactor` 都抛 `TypeError`；
  低层工厂用恒等 redactor 建得起来**而且确实会漏**——这正是「必须由装配处兜住」的证据。
- **未闭合的一半**：`src/` 里没有任何地方构造这个 sink（`diagnostics/index.ts` 不在白名单），见 §6。

### ⑥ `reply.ts` 的模块级副作用收成端口（P2-6 残留）

- **位置**：`src/services/chat/reply.ts:198-215`（`ReplyEffectPorts` + `defaultReplyEffectPorts`）、
  `416 / 428 / 447`（三处调用改为 `effects.*`）
- **接线前**：`toRequestMessages` 直接调用 `contextBudget` 的模块级函数（读/写锚点表、上报裁剪统计），
  三条副作用和模块状态绑死，无法替换、无法隔离。
- **接线后**：`RequestBudgetOptions.ports` 可注入；`defaultReplyEffectPorts` 逐项等价旧行为
  （`readRoundAnchor` / `rememberRoundAnchor` / `reportTrim` 原样委派）；`reply.ts` 没有直接读时钟
  （`now` 一直是参数）。
- **证据**：`w5-storage-wiring` [6]（两条）：注入 spy 后三次调用全部落到注入口，且模块级锚点表里**没有**
  这个 key（隔离证明）；不传 `ports` 时锚点照旧落到模块级表、`onTrim` 照旧回调（默认等价）。

---

## 2. 改动清单（全部在白名单内）

| 文件 | 性质 |
| --- | --- |
| `src/services/chat/store.ts` | 端口装配点 + 7 处改走 `repository.*` |
| `src/services/chat/backup.ts` | 三个生产守卫（B07 后端）、加密导出/导入入口、去掉 `db` 直连 |
| `src/services/chat/reply.ts` | `ReplyEffectPorts` + 三处 `effects.*` |
| `src/services/chat/protection/types.ts` | `'pre-restore'` + `SNAPSHOT_OPERATION_UNLABELED` + `snapshotOperationLabel` |
| `src/services/diagnostics/memorySink.ts` | 装配工厂强制真脱敏 + 低层工厂只校验形状 |
| `tests/unit/w5-storage-wiring.test.mjs` | 新增：12 条，六项各 1~3 条 + 负控 |
| `02-交付台账/refactor-deliverables/evidence/w5-2-report.md` | 本报告 |

`src/services/chat/protection/index.ts` **未改**：它已经 `export * from './types.js'`，`'pre-restore'` 与回落 helper
自动从统一出口可见（用例 [3] 直接从这个出口断言，避免「改了个没人走的口」）。

---

## 3. 变异自证（每条都是「把接线拆掉 → 对应用例必须红」）

**M1：B07 后端退回 DP-2 默认**（`createHistoryCommitGuard('import-overwrite', { open: openRetentionBackends(options) })`
→ `createHistoryCommitGuard('import-overwrite')`）

```
=== 变异 M1：B07 后端改回 DP-2 默认（去掉 open: openRetentionGuardBackends） ===
# Subtest: [2] 真实 guard 装配走 commitWithRetention：配额淘汰只删可淘汰点，受保护点与最后有效非空点留下
not ok 4 - [2] 真实 guard 装配走 commitWithRetention：配额淘汰只删可淘汰点，受保护点与最后有效非空点留下
  error: '受保护点必须活过配额淘汰（接线前这条是红的）'
not ok 8 - [4] 加密导入：解封装发生在解析之前，P3-h 收到的是明文 ZIP；口令错 / 缺失都失败关闭
# tests 12
# pass 10
# fail 2
```

**M2：装配处不再默认注入真脱敏器**（恒等直通）

```
=== 变异 M2：装配处不再默认注入真脱敏器（恒等直通） ===
not ok 9 - [5] 装配处不传 redactor 也拿到默认脱敏器：sk- / 密钥键名都不会原样进导出包
not ok 10 - [5] 装配处拒收恒等 / 缺失的 RedactorPort；纯实现层只校验形状（既有负控仍可用）
  error: 'Missing expected exception (TypeError).'
# tests 12
# pass 10
# fail 2
```

**M3：`reply.ts` 绕开注入端口、直连默认实现**（= 接线前）

```
=== 变异 M3：reply.ts 绕开注入端口、直连默认实现（= 接线前） ===
not ok 11 - [6] 注入 ports 后不再碰 contextBudget 的模块级锚点表，裁剪统计走注入的上报口
# tests 12
# pass 11
# fail 1
```

**M4：加密导出入口失效**（`if (options.passphrase === undefined)` → `if (true)`）

```
=== 变异 M4：加密导出入口失效（给了口令也回明文包） ===
not ok 7 - [4] 加密导出：口令由调用方传入，密文里读不出会话标题，解封回来仍是同一个 ZIP
not ok 8 - [4] 加密导入：解封装发生在解析之前，P3-h 收到的是明文 ZIP；口令错 / 缺失都失败关闭
  error: 'Missing expected rejection.'
# tests 12
# pass 10
# fail 2
```

四次变异后均已回退（`git status` 只剩上表 5 个 src 文件 + 1 个新用例），回退后 12/12 绿。

---

## 4. 门禁表（原始退出码；测试改完先 `DIST_OUT=dist-standard node scripts/build.mjs`）

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs tests/unit/w5-storage-wiring.test.mjs` | **0** | 12/12 pass |
| 2 | `npx tsc --noEmit` | **0** | 0 error |
| 3 | `npx oxlint src` | **0** | 0 warning / 0 error（278 文件 / 100 规则） |
| 4 | `node scripts/check-architecture.mjs` | **0** | `check:architecture PASS`（扫描 260 文件，10 条规则，allowlist 10 处＝上限） |
| 5 | `node scripts/check-test-layout.mjs --strict` | **0** | 孤儿 0 / 命名 0 / 落位 0 / fixture 散放 0 / 失真 0 |
| 6 | `node scripts/check-test-duplication.mjs` | **0** | 逐字重复 0 组（基线豁免 3 条为存量） |
| 7 | `node scripts/check-limits.mjs` | **0** | 扫 9 文件、28 处豁免、未收敛阈值 0 |
| 8 | `DIST_OUT=dist-standard node scripts/build.mjs` | **0** | `[build] OK dist-standard/` |
| ★ | `node tests/run-layer.mjs unit`（全层） | 248 项 | **PASS 246 / FAIL 2**（`capabilities-docs-sync`＝已知红；`dp6-guard-required` 见 §6） |

补充单点复核（接线直接影响的既有用例，全部绿）：
`p2-7e-chat-usecases-store` 15/15、`dp2-wiring` 6/6、`dp4-merge-wiring` 10/10、`chat-store-edit-branch` 11/11、
`p3e-sink-ring-buffer` 22/22、`w4d-diagnostics-export-json` 6/6、`domain05-export-contract` /
`domain05-import-limit-table` / `domain05-storage-lifecycle` / `import-size-limit` / `export-ux-336` 全绿、
`guard-check-architecture` 20/20、`p3f-*` / `p3g-*` 全绿。

---

## 5. 没有覆盖的边界（**不许写成 PASS**）

| 边界 | 状态 | 为什么 |
| --- | --- | --- |
| 真机 / WebView 83 上的 IndexedDB 配额淘汰与恢复 | **NOT_RUN** | 本单只在 `fake-indexeddb` + 真 `commitWithRetention` 上量了策略；真机配额、Safari/WebView 的 IDB 差异未跑 |
| 导入过程中强杀进程（force-kill） | **NOT_RUN** | 需要真设备 + adb；单测只能证明「解封失败发生在写暂存之前」 |
| 断电 / 掉电导致快照写一半 | **NOT_RUN** | 同上，且需要 `documents`/`localStorage` 的真落盘时序 |
| 磁盘满（`QuotaExceededError` 来自浏览器层而非策略层） | **NOT_RUN** | `domain05-storage-lifecycle` 覆盖的是 `commitStaging` 抛 `QuotaExceededError` 的分支（替身注入），不是真磁盘满 |
| 真 `CryptoPort`（WebCrypto）在 WebView 83 上的 KDF 耗时 | **NOT_RUN** | 用例用的是 Node 版端口；`strong params` 与耗时属 P3-g 的范围 |
| 真实用户口令强度 / 弱口令拒绝 | **NOT_RUN** | `encryptArchive` 的 `weak-params` 只防参数弱，不校验口令熵 |

---

## 6. 未闭合项与残余风险（**都需要白名单或后续单**）

1. **`dp6-guard-required` 静态用例 1 条红**（`tests/unit/dp6-guard-required.test.mjs:71-72`，白名单外）。
   它用正则钉死 `createHistoryCommitGuard('clear-history')` / `('import-overwrite')` 的**单参形态**；
   而 B07 必须在同一个调用里带 `open`（`createHistoryCommitGuard('import-overwrite', { open: … })`），
   正则的 `\)` 紧跟引号因此不再匹配。**用例意图（两个破坏性入口都传了正确操作名的守卫）仍然成立**，
   只是字面形态变了。最小修法（1 行 ×2，等强度、不放宽）：
   ```js
   assert.match(backup, /createHistoryCommitGuard\('clear-history'/)
   assert.match(backup, /createHistoryCommitGuard\('import-overwrite'/)
   ```
   我**没有**改它：`tests/unit/` 下本单只允许新增 `w5-storage-wiring.test.mjs`。
   （已向 lead 报过 3 文件白名单申请，未获批前不动手。）
2. **旧快照在列表页仍显示 `unknown`**：消费端 `src/services/chat/protection/restoreList.ts:20`
   （`operation: g.operation ?? 'unknown'`）在白名单外，应改成 `snapshotOperationLabel(g.operation)`；
   本单只把**新**代记录写成真操作名 + 提供了回落 helper（§1③ 已证）。对应单测
   `tests/unit/p3f-restore-roundtrip.test.mjs:92`（断言旧记录为 `'unknown'`）需要同步改成 `'guard-snapshot'`
   —— 三处一起改才闭合。
3. **装配好的脱敏 sink 还没人 new**：`createDiagnosticsMemorySink` 是装配入口，但 `src/` 里目前没有任何
   构造点（`grep -rn "createMemorySink\|createDiagnosticsMemorySink" src/` 除定义处为空）。
   真正的落点应是 `src/services/diagnostics/index.ts` 的初始化处（白名单外）。**G7 的「忘传就漏」已被堵住，
   但「生产根本不采集」这一缺口本单关不上**，如实上报。
4. **`backup.ts` 仍然直连 `db.loadSession`**（导出时读未打开的会话）：`backup.ts` 的 store 替身
   （`tests/fixtures/*` 里多处 `./store.js` 假模块）**没有 `getSessionRepository`**，改成走端口会让
   `domain05-export-contract` 等 5 个用例直接 `SyntaxError`。本单因此把这处留在 `db`，
   P3-a 端口在 `backup.ts` 只覆盖到「导入提交 + 会话列表」以外的部分 —— 属于 follow-up（换 `StorePort`
   注入面时要连 fixture 一起换）。
5. **残余风险一句话**：B07 的「保护点不被配额淘汰」已在真 `commitWithRetention` 上量化证明（70924 B/代、
   配额 2.5 代时受保护代存活），但**真机 IDB 配额、强杀、断电、磁盘满四类边界一次都没跑**，
   且 `restoreList` 的旧记录显示口径与诊断 sink 的生产构造点仍在白名单外 —— 数据安全链路的
   「策略正确」有了，「端到端在其实现场成立」还没有。
