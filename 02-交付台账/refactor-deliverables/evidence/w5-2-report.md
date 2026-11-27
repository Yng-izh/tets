# W5-2 报告：存储 / 备份恢复 / 诊断脱敏的**接线**（P3-i）

- **WP**：W5-2（P3-i：存储端口 / 快照保护点 / 加密导出入口 / 诊断脱敏装配）
- **分支**：`wp/w5-2`（基于 `integration/p3` @ `1d28ec0d`）
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS）
- **执行机**：Windows 11 + Node **v22.23.2**，工作树 `05-工作仓库/wt/w52`（`node_modules` 是指向主仓库的
  PowerShell junction；全程**没有** `pnpm install` / `npm install` / `git push`）
- **本单的准确定位**：P3-a~P3-h 已经把端口与算法造好了，但**没有一个生产入口调用它们**（悬空）。
  本单只做**接线**：把已经存在的实现接到真实入口上，并为每条接线补一条「接线前拿不到、接线后拿得到」的用例。
- **两轮提交**：`64473e46`（首轮六项接线）→ 本轮按 lead 批准的 4 条白名单补齐 ③⑤ 并修 `dp6-guard-required`（本文件 §7 逐条记录改动原文）。

---

## 0. 一句话结论

六项里 **6 项全部闭合**（①②③④⑥ 完全闭合；⑤「装配入口就绪、可导出」，**是否开机采集待产品决定**——这不是接线缺陷）。
全层 `run-layer unit`：**PASS 247 / FAIL 1**，唯一的红是 `capabilities-docs-sync`（已知红、与本次改动无关，见 §4）。

---

## 1. 六项交付

### ① `store.ts` 的读写全经 `SessionRepository`（P3-a 端口）—— 全闭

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
- **回归**：`p2-7e-chat-usecases-store`（store 的 15 条特征用例）15/15 绿。

### ② B07 保护点 + 配额淘汰接进真实 `commitWithRetention` —— 全闭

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
- **静态钉子（批 1）**：`dp6-guard-required` 现在钉的是「两个生产入口各自传了带操作名的守卫**且该守卫挂了后端**」，
  见 §7.1。

### ③ `'pre-restore'` 进 `DestructiveOperation`，旧记录不再显示 `unknown` —— 全闭

- **位置**：`src/services/chat/protection/types.ts`（`DestructiveOperation` 加 `'pre-restore'`；
  新增 `SNAPSHOT_OPERATION_UNLABELED` 与纯函数 `snapshotOperationLabel()`）、
  **`src/services/chat/protection/restoreList.ts:14`（消费端，本轮批 2）**
- **接线前**：①恢复前的回滚点**没有合法操作名**，生产代码要接恢复入口只能写 `'clear-history'` 或强转；
  ②列表页对**旧代记录**（DP-2 时期没有 `operation` 字段）一律显示 `'unknown'` —— 用户看到的
  「未知的东西」，而不是「这是一代守卫快照」。
- **接线后**：①`createPreRestoreSnapshotGuard()` 用真 `'pre-restore'` 落盘（`index.ts` 已 `export *`，无需改）；
  ②消费端改 `snapshotOperationLabel(g.operation)`：**缺字段 / 空串 / 非字符串 / 旧版字面量 `'unknown'`
  一律回落成 `'guard-snapshot'`**，四种合法操作名原样返回。
- **证据**：`w5-storage-wiring` [3]：新代 `listGenerations()[0].operation === 'pre-restore'`、列表页同样读到
  `'pre-restore'`（**不是 `unknown`**）；回落 helper 直测四类输入；`protection/index.ts` 统一出口确实导出这两个符号。
  `p3f-restore-roundtrip`（含**旧快照**：DP-2 的 capture 不写操作名）8/8 绿 —— 那条用例现在断言
  `snap.operation === 'guard-snapshot'`（§7.3）。
- **回落语义（按 lead 要求写清）**：`'guard-snapshot'` 的语义是「**这是一代守卫快照，但操作类型当时没有记录**」，
  不是「把它归类成某一种 guard 快照」。它既不伪造具体操作名（编一个就是撒谎），又让用户知道这是什么；
  事后仍可用 `catalog.setOperation()` 补标，补标后立即显示真操作名（`p3f-restore-roundtrip` 同一条用例的后半段证）。
- **命名歧义提示（不自行改名）**：`'guard-snapshot'` 读起来像「分类名」，确实有被误读成「某种快照类型」的风险。
  更准确的候选：**`'snapshot-operation-unrecorded'`**（说的是「操作类型未记录」这件事实，而非分类）。
  改名要同步 `SNAPSHOT_OPERATION_UNLABELED` 的值与 `p3f-restore-roundtrip` 的期望值两处，**等 lead 定**。

### ④ 加密导出 / 导入是真实入口（P3-g + P3-h）—— 全闭

- **位置**：`src/services/chat/backup.ts:88-102`（`.enc` 后缀 / 文件头长度 / `ArchiveCryptoOptions` /
  `requireCrypto`）、`170-200`（`exportHistory` 尾部封装）、`208-250`（`openArchiveInput`）、`300-345`（`importHistory`）
- **接线前**：`exportHistory` 只会产出明文 ZIP；`importHistory` 只有明文路径。P3-g 的 `encryptArchive` /
  `decryptArchive` 与 P3-h 的 `importArchive` 已经存在但**没有生产调用者**。
- **接线后**：
  - 导出：`passphrase` 给了就把**打好包的 ZIP 字节**封装成信封（加密在打包之后），名字加 `.enc`，
    返回 `encrypted:true`；没给口令则逐字节等于旧行为（`encrypted:false`）。
  - 导入：只读**文件头 8 字节**（`JLENCARC`）判定，加密包先解封装再交给 `checkArchiveFormat` / `countSessions` /
    `importArchive`；解封装失败发生在**写暂存之前**。文件对象没有 Blob 切片能力时不当加密包（不是 Blob 就不可能是信封）。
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

### ⑤ 诊断 `MemorySink` 装配入口就绪（G7）—— 装配入口闭合，**开机采集待产品决定**

- **位置**：`src/services/diagnostics/memorySink.ts:60-88`（`defaultDiagnosticsRedactor` / 金丝雀探针 /
  `createDiagnosticsMemorySink` / 低层工厂只校验形状）、**`src/services/diagnostics/index.ts`（门面导出，本轮批 4）**
- **接线前**：`createMemorySink` 接受调用方给的任何 `RedactorPort`（含恒等），装配处不会默认注入脱敏器 ——
  忘传就漏原文（P3-e2 的泄漏正是这一类）；且 `src/` 里**没有任何构造点**，等于生产永远不会采集。
- **接线后**：
  1) 装配入口 `createDiagnosticsMemorySink(options)`：不传 `redactor` 时**默认** `createRedactorPort(redact)`；
     用金丝雀（`sk-` + 40 位）实测「投进去的密钥必须被改掉」，恒等 / 抛错 / 形状不对的端口一律 `TypeError`。
  2) `diagnostics/index.ts` **加了一行导出**，让生产有入口可构造（`export { createDiagnosticsMemorySink } from './memorySink.js'`）。
     低层 `createMemorySink` 仍只校验形状 —— 既有两条**负控**（`p3e-sink-ring-buffer`、`w4d-diagnostics-export-json`
     故意传恒等 redactor）必须保持绿，强度判定放在装配层。
- **明确不在本单范围**：`main.tsx` / `initDiagnostics` **没有**构造它、没有改默认行为、没有开始写日志。
  `w5-storage-wiring` [5] 第三条用静态断言钉住这一点（`main.tsx` 连名字都不出现）。
  **是否开机采集是产品决策**（涉及隐私与存储开销），由 lead 另行定，不写成「生产已开始采集」。
- **证据**：`w5-storage-wiring` [5]（三条）：默认装配后导出包里既没有原始密钥，也能看到 `sk-***` 与 `[REDACTED]`
  （文本规则 + 键名规则都生效）；恒等 `redactor`、抛错 `redactor`、缺 `redactor` 都抛 `TypeError`；
  低层工厂用恒等 redactor 建得起来**而且确实会漏**（这正是「必须由装配处兜住」的证据）；门面导出存在、主入口不构造。

### ⑥ `reply.ts` 的模块级副作用收成端口（P2-6 残留）—— 全闭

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

## 2. 改动清单

| 文件 | 性质 | 轮次 |
| --- | --- | --- |
| `src/services/chat/store.ts` | 端口装配点 + 7 处改走 `repository.*` | 首轮 |
| `src/services/chat/backup.ts` | 三个生产守卫（B07 后端）、加密导出/导入入口 | 首轮 |
| `src/services/chat/reply.ts` | `ReplyEffectPorts` + 三处 `effects.*` | 首轮 |
| `src/services/chat/protection/types.ts` | `'pre-restore'` + `SNAPSHOT_OPERATION_UNLABELED` + `snapshotOperationLabel` | 首轮 |
| `src/services/diagnostics/memorySink.ts` | 装配工厂强制真脱敏 + 低层工厂只校验形状 | 首轮 |
| `tests/unit/w5-storage-wiring.test.mjs` | 新增：13 条（六项 + 负控 + 「门面只导出、不在启动路径构造」） | 首轮 + 本轮 |
| `src/services/chat/protection/restoreList.ts` | **消费端**：`g.operation ?? 'unknown'` → `snapshotOperationLabel(g.operation)` | 本轮 · 批 2 |
| `tests/unit/dp6-guard-required.test.mjs` | **断言**：两条静态正则改为钉「操作名 + `open:`」 | 本轮 · 批 1 |
| `tests/unit/p3f-restore-roundtrip.test.mjs` | **断言**：旧快照期望值 `'unknown'` → `'guard-snapshot'`（用例保留） | 本轮 · 批 3 |
| `src/services/diagnostics/index.ts` | **只加导出** `createDiagnosticsMemorySink`（不构造、不采集） | 本轮 · 批 4 |
| `02-交付台账/refactor-deliverables/evidence/w5-2-report.md` | 本报告 | 两轮 |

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

四次变异后均已回退（回退后 13/13 绿）。另：批 2 的消费端改动由 `p3f-restore-roundtrip` 的**旧快照**用例
（不用变异、原本就是断言 `'unknown'` 的那条）反向证明 —— 若把 `restoreList.ts` 改回 `?? 'unknown'`，
该文件 8 条里第 8 条立刻红。

---

## 4. 门禁表（原始退出码；测试改完先 `DIST_OUT=dist-standard node scripts/build.mjs`）

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs tests/unit/w5-storage-wiring.test.mjs` | **0** | 13/13 pass |
| 2 | `npx tsc --noEmit` | **0** | 0 error |
| 3 | `npx oxlint src` | **0** | 0 warning / 0 error（278 文件 / 100 规则） |
| 4 | `node scripts/check-architecture.mjs` | **0** | `check:architecture PASS`（扫描 260 文件，allowlist 10 处＝上限） |
| 5 | `node scripts/check-test-layout.mjs --strict` | **0** | 孤儿 0 / 命名 0 / 落位 0 / fixture 散放 0 / 失真 0 |
| 6 | `node scripts/check-test-duplication.mjs` | **0** | 逐字重复 0 组（基线豁免 3 条为存量） |
| 7 | `node scripts/check-limits.mjs` | **0** | 扫 9 文件、26 处豁免、未收敛阈值 0 |
| 8 | `DIST_OUT=dist-standard node scripts/build.mjs` | **0** | `[build] OK dist-standard/` |
| ★ | `node tests/run-layer.mjs unit`（全层） | 248 项 | **PASS 247 / FAIL 1** —— 唯一红是 `capabilities-docs-sync`（已知红，见下） |

`capabilities-docs-sync` 的 6 条红全部落在 `api.md` / `css.md` / `host.md` 的「文档统计 vs 实时复算」，
与本次改动的任何文件（`memorySink` / `diagnostics/index.ts` / `restoreList.ts`）无关；它在本单开工前就是红的。

`dp6-guard-required`：**3/3 全绿**（批 1 修完）。
接线直接影响的既有用例单点复核全绿：`p2-7e-chat-usecases-store` 15/15、`dp2-wiring` 6/6、`dp4-merge-wiring` 10/10、
`chat-store-edit-branch` 11/11、`p3e-sink-ring-buffer` 22/22、`w4d-diagnostics-export-json` 6/6、
`p3f-restore-roundtrip` 8/8、`domain05-export-contract` / `domain05-import-limit-table` / `domain05-storage-lifecycle` /
`import-size-limit` / `export-ux-336`、`guard-check-architecture` 20/20、`p3f-*` / `p3g-*` 全绿。

---

## 5. 没有覆盖的边界（**不许写成 PASS**）

| 边界 | 状态 | 为什么 |
| --- | --- | --- |
| 真机 / WebView 83 上的 IndexedDB 配额淘汰与恢复 | **NOT_RUN** | 本单只在 `fake-indexeddb` + 真 `commitWithRetention` 上量了策略；真机配额、WebView 的 IDB 差异未跑 |
| 导入过程中强杀进程（force-kill） | **NOT_RUN** | 需要真设备 + adb；单测只能证明「解封失败发生在写暂存之前」 |
| 断电 / 掉电导致快照写一半 | **NOT_RUN** | 同上，且需要真落盘时序 |
| 磁盘满（浏览器层 `QuotaExceededError`） | **NOT_RUN** | `domain05-storage-lifecycle` 覆盖的是 `commitStaging` 抛 `QuotaExceededError` 的分支（替身注入），不是真磁盘满 |
| 真 `CryptoPort`（WebCrypto）在 WebView 83 上的 KDF 耗时 | **NOT_RUN** | 用例用 Node 版端口；强参数与耗时属 P3-g 范围 |
| 真实用户口令强度 / 弱口令拒绝 | **NOT_RUN** | `encryptArchive` 的 `weak-params` 只防参数弱，不校验口令熵 |

---

## 6. 残余事项

1. **是否开机采集诊断 sink**：`createDiagnosticsMemorySink` 已从门面可导出（批 4），但**没有任何启动路径构造它**。
   这是产品决策（隐私 + 存储开销），由 lead 定；本单不写「生产已开始采集」。
2. **`backup.ts` 仍直连 `db.loadSession`**（导出时读未打开的会话）：`backup.ts` 的 store 替身
   （`tests/fixtures/*` 里多处 `./store.js` 假模块）**没有 `getSessionRepository`**，改成走端口会让
   `domain05-export-contract` 等 5 个用例直接 `SyntaxError`。属 follow-up（换 `StorePort` 注入面时要连 fixture 一起换）。
3. **回落值命名**：`'guard-snapshot'` 有被误读成「分类名」的风险，候选更名 `'snapshot-operation-unrecorded'`（§1③），
   **等 lead 定，本单不改**。
4. **残余风险一句话**：B07 的「保护点不被配额淘汰」已在真 `commitWithRetention` 上量化证明（70924 B/代、
   配额 2.5 代时受保护代存活），但**真机 IDB 配额、强杀、断电、磁盘满四类边界一次都没跑**，
   数据安全链路「策略正确」有了，「端到端在其实现场成立」还没有。

---

## 7. 本轮白名单改动：原文 / 改后 / 强度论证

四批改动**只动消费者与断言，不动被测语义**：①③④ 改的是「谁来用已造好的实现」与「怎么钉住它」，
没有任何一处放宽断言或加豁免。

### 7.1 批 1 `tests/unit/dp6-guard-required.test.mjs`（断言变强）

改前（`tests/unit/dp6-guard-required.test.mjs:71-72`）：

```js
  assert.match(backup, /createHistoryCommitGuard\('clear-history'\)/)
  assert.match(backup, /createHistoryCommitGuard\('import-overwrite'\)/)
```

改后：

```js
  assert.match(backup, /createHistoryCommitGuard\('clear-history',\s*\{\s*open:/)
  assert.match(backup, /createHistoryCommitGuard\('import-overwrite',\s*\{\s*open:/)
```

`assert.equal((backup.match(/importHistoryInto\(/g) ?? []).length, 2)` 按 lead 要求**未动**。

**强度论证（原文钉什么 / 改后钉什么）**

| | 原文 | 改后 |
| --- | --- | --- |
| 钉住的事实 | 源码里有子串 `createHistoryCommitGuard('clear-history')` —— 即「操作名对，且**调用不带任何 overrides**」 | 「操作名对」+「同一调用里传了 `open:`（后端被显式指定）」 |
| 对 `createHistoryCommitGuard('clear-history')`（DP-2 默认后端、B07 失效的写法） | **绿** ← 这就是被漏掉的失效点 | **红** |
| 对 `createHistoryCommitGuard('clear-history', { open: openRetentionBackends(…) })`（B07 接线后） | **红**（`\)` 紧跟引号，带 overrides 就不匹配） | **绿** |
| 能不能吃出 `'clear-history-x'` | 不能（原文有 `\)`）；但**它也不管后端** | 不能：`'clear-history'` 后有 `,\s*\{\s*open:`，`'clear-history-x'` 无法匹配这个后缀 |

也就是说：原文只钉「操作名」，改后**同时钉住「操作名」与「后端真的挂了」两个事实**；
被原文判绿的那个失效写法（默认后端）现在判红，被原文判红的正确写法现在判绿。方向是收紧，不是放宽。

我实际写法是对象字面量（`createHistoryCommitGuard('import-overwrite', { open: openRetentionBackends(options) })`），
与 lead 给的形态一致，未走 `,\s*open\s*[,}]` 的备选。

### 7.2 批 2 `src/services/chat/protection/restoreList.ts`（第 3 项的真正落点）

改前（`:5` 与 `:14`）：

```ts
import type { HashFn } from './types.js'
...
  operation: g.operation ?? 'unknown',
```

改后：

```ts
import { snapshotOperationLabel, type HashFn } from './types.js'
...
  // 旧代记录（DP-2 时期）没有 operation 字段：回落成可读值，不再显示成 unknown（P3-i / 白名单批 2）。
  operation: snapshotOperationLabel(g.operation),
```

影响面：`invalidInfo()` 是 `listSnapshots()` 里**唯一**产出 `operation` 的地方（`describe()` 只在它返回的对象上展开
`valid`），所以一行改动覆盖列表页全部展示路径（有效代与无效代都走它）。

### 7.3 批 3 `tests/unit/p3f-restore-roundtrip.test.mjs:92`（用例保留，只改期望值）

改前：

```js
test('旧 guard 产生的快照没有操作名：显示 unknown，可事后标注，不伪造', async () => {
  ...
  assert.equal(snap.operation, 'unknown')
```

改后：

```js
test('旧 guard 产生的快照没有操作名：显示回落值 guard-snapshot，可事后标注，不伪造', async () => {
  ...
  assert.equal(snap.operation, 'guard-snapshot')
```

断言条数、后续「`setOperation` 之后必须显示真操作名」的那条断言**逐字未动**——用例仍然钉住
「不伪造 + 可事后标注」两件事，只把期望值换成新的回落口径。用例标题一并改了一处措辞
（`显示 unknown` → `显示回落值 guard-snapshot`），因为标题若留着 `unknown` 会与断言自相矛盾；
这属于同一处改动的文字同步，不涉及断言强度。

### 7.4 批 4 `src/services/diagnostics/index.ts`（只加导出）

改前：该文件导出区没有 memory sink 相关符号。

改后（只在门面导出区加一段，无任何构造 / 调用）：

```ts
/**
 * 脱敏内存 sink 的**装配入口**（P3-i / 白名单批 4）：不传 `redactor` 会默认注入真脱敏器，
 * 并用金丝雀实测「密钥必须被改掉」，恒等 / 缺失的端口一律拒收（见 `memorySink.ts`）。
 *
 * 这里**只导出**，不在任何启动路径上构造：是否开机采集是产品决策（涉及隐私与存储开销），
 * 不属接线范围。需要采集的调用方自己 `createDiagnosticsMemorySink({ capacity, writer })`。
 */
export { createDiagnosticsMemorySink } from './memorySink.js'
```

`main.tsx` / `initDiagnostics` / `initCollector` **一处未改**，默认行为不变，不开始写日志。
`w5-storage-wiring` [5] 第三条静态断言钉住：`memorySink.ts` 里确有定义、门面里确有这行导出、`main.tsx` 里连名字都不出现。
