# W8-20 报告：交付台账与机器可读报告按实际终态收敛（18 §12.1–12.3）

- **WP**：W8-20
- **分支**：`wp/w8-20`（base `b3711773` = `merge wp/w7-1`）
- **工作树**：`05-工作仓库/wt/w8-20`（`node_modules` 为指向主仓的 junction；全程**没有** `pnpm install` / `npm install` / `git push` / 切分支 / merge）
- **状态**：**DONE_PENDING_REVIEW**（不自签 PASS；台账类交付按台账纪律一律 DONE_PENDING_REVIEW）
- **执行机**：Windows 11 + Node **v22.23.2**

---

## 0. 一个必须先说清楚的事实：台账不在 git 里

`.wp-task.md` 的 write scope 写的是 `02-交付台账/refactor-deliverables/**`，但**仓库里**只有
`02-交付台账/refactor-deliverables/evidence/`（历代 WP 的报告副本）。真正的台账（`traceability.json` /
`module-map.json` / `baseline.json` / `PROGRESS.md` / `test-results.json` / `acceptance-report.md`）
在**工作区根目录**：`C:/Users/gzb/jingluo-rebuild/02-交付台账/refactor-deliverables/`，**不受版本控制**。
这一点由 `scripts/verify-refactor.mjs:63` 自证：

```js
process.env.REFACTOR_DELIVERABLES_DIR ?? path.resolve(ROOT, '../../../02-交付台账/refactor-deliverables')
```
`verify-refactor.mjs:60` 的注释原文还写着「**台账区不进 git**，所以路径只能这样给默认值」。
同理 `docs/refactor/state/CURRENT.md` 在盘上实际是 `01-规范/runbook/state/CURRENT.md`。

**结论**：本轮所有台账改动都直接落在上述工作区路径；**能进 git 的只有本报告**（按历代惯例放
`02-交付台账/refactor-deliverables/evidence/w8-20-report.md` 并提交）。因此本包的 commit 里**没有**台账 JSON，
这是台账区的设计（不是漏提交）。若主控要求台账进 git，需要一次单独的「迁出入库」决策，不在本包权限内。

---

## 1. 做了什么（文件 → 行为）

| 文件 | 位置 | 改了什么 / 为什么 |
|---|---|---|
| `traceability.json` | 台账区 | ① `commit` 基线 `9a0e470d` → 实测 HEAD **`b3711773`**（旧值早已脱节）。② `method` 追加 W8-20 收敛说明（258 实测、6 条基线红及责任包、B13 原因更换、E 类状态依据）。③ `inventory.layers.unit` 的 `files`/`testFiles` **185 → 258**（口径改为「现 HEAD 实测」，历史值 185/232/251 全保留在 `note`）。④ **B13**：status 仍 `PARTIAL`，但 `notes` 把原因由「未接线」订正为**「真机密钥存储 NOT_RUN」**，并给出接线已完成的证据行号（`backup.ts:24`、`protection/guard.ts:11`、`protection/restoreIdb.ts:20`）。⑤ **E01–E12**：由静态 `DEFERRED_SCOPE` 改为 `tests/unit/w7-evolution-e01-e12.test.mjs` 的实测状态——`E01`/`E06`/`E08` 三条 `DEFERRED_SCOPE → DONE_PENDING_REVIEW`，其余维持 `DONE_PENDING_REVIEW` 并补实测依据；**12 条无一记 PASS**；每条都写明残余 `DEFERRED_SCOPE` 子项、归属阶段与到期条件；`newTests` 统一追加该用例文件。⑥ `revision` 改记 W8-20，W6-F 折进 `previousRevisions`；`statusVocabulary` 补「E 类 DONE_PENDING_REVIEW = 有现 HEAD 可执行断言（L0），不等于 PASS」 |
| `module-map.json` | 台账区 | `stats.scannedFilesAtCurrentHead` 由 `c6f0f885`/287 更新为 **`b3711773` / 294**（`git ls-tree -r --name-only b3711773 \| grep -cE '^src/.*\.(ts\|tsx\|js)$'` → 294 = .ts/.tsx 288 + .js 6），命令与口径随值一起写进该字段；`modules/imports` 结论仍绑 `9a0e470d`，未动 |
| `baseline.json` | 台账区 | `storageKeys.localStorage.keyDetails` 补 3 条快照密钥：`chat-demo:secure:snapshot.keyVersion`、`chat-demo:secure:snapshot.keyMaterial.<version>`、`chat-demo:secure:snapshot.sealedFrom`（各带 `content`/`sensitive`/`file:line`）；`keys` 数组同步补 3 条；`evidence` 串追加 `snapshotKeyManager.ts:261-275,315`、`secureStoreSelection.ts:33`、`snapshotCrypto.ts:125/126/136`。keyDetails 29→32，keys 28→31 |
| `test-results.json` | 台账区 | 整份按现 HEAD 重写读数：`commit`→`b3711773`、`generator`→W8-20、`environment.worktree`→`wt/w8-20`；`layers.unit` 由 **PASS 251/251** 改为 **FAIL**（`total 258 / pass 252 / fail 6 / exitCode 1 / elapsed 68722ms`，附 `rawSummaryLine` 原文），新增 `layers.unit.knownFailures` 逐条带责任包；新增 `static-gates` 用例（5 项静态门禁 PASS）；`counts` 重算为 `PASS 1 / FAIL 1 / NOT_RUN 4`；`notPassed` 明写「unit 层记 FAIL，不得宣称全绿」 |
| `PROGRESS.md` | 台账区 | 阶段表标题校订到 22:30 与现 HEAD；P3 行 HEAD `c6f0f885`→`b3711773`，补「W7-1 加密已默认开启」与「5 条保护链红归 W8-00、B13 原因更换」；新增整节 **「台账按实际终态收敛（W8-20）」**：HEAD/脱节订正、5 条门禁实测表、**6 条基线红 + 首条 not ok 原文 + 责任包**表、E01–E12 改状态依据、真机证据 = 0 |
| `CURRENT.md` | `01-规范/runbook/state/` | 顶部校订行改 W8-20/22:30，并新增硬口径 **「真机证据 = 0」**（Android 0 台 / iOS 0 台 / 签名包 0 / CI 0 次，B 类与 E 类 PASS 计数都是 0）；§2 阶段行补「W5/W6/W7 已并入、W8 二十一路未合」；§3 `integration/p3` HEAD → `b3711773` 并列出 W7-3…W7-1 的合入时间序与 W7-1 `eeaeb02f` 的作用；§3 尾补 **W8 二十一路并发说明 + 合并后必须做的两件事**；§4 新增 W7、W8 两行 + **6 条基线红与责任包**的加粗提示；§5 台账/状态文件单写者 → W8-20；§7 第 3 行（B13）与第 8 行（capabilities-docs-sync：**现 HEAD 为红**）按实改写；§8 换成以「先并 W8 → 再重算文档 → 再重跑门禁核红」开头的 6 步 |
| `acceptance-report.md` | 台账区 | ① 顶部加**时效边界补记**：本报告主体写于 `ac718688`，现 HEAD `b3711773`，并列出三件改变结论的事（加密已默认开启 / ADR-011 正文已起草但**未批准** / E 类已有实测）+ 「以 §17 为准，不代签 PASS、不改变原判 BLOCKED」。② §12、§14 各加一行时点标注（第 2 条「生产明文落盘」已不成立于现 HEAD；B13 只剩真机 NOT_RUN）。③ 新增 **§17**：5 项门禁实测表 + **6 处基线红逐条（首条 not ok 原文 / 责任包 / 性质 / 未修）** + 由此回填的台账结论 + 重申「真机证据 = 0、6 红未清不得写 unit 全绿、本补记不构成放行许可」 |
| `evidence/w8-20-report.md` | **仓库内**（本文件） | 交付证据，随 commit 入库 |

**没做的事（按派单主动回避）**：`docs/capabilities/{api,css,host}.md` **一个字都没改**——它们必须在**全部工作包合并后的 HEAD** 上重算（属主控合并步），所以 `capabilities-docs-sync` 保持红是**预期结果**；也没有为了让那条用例变绿去动测试。

---

## 2. 命令 + 退出码 + 关键输出原文

全部在本工作树 `05-工作仓库/wt/w8-20` @ `b3711773` 真跑。

```
$ npx tsc --noEmit
（无输出）
TSC_EXIT=0
```
```
$ ./node_modules/.bin/oxlint src
Found 0 warnings and 0 errors.
Finished in 64ms on 288 files with 100 rules using 16 threads.
OXLINT_EXIT=0
```
```
$ node scripts/check-architecture.mjs --no-stats
（无输出）
ARCH_EXIT=0
```
```
$ node scripts/check-test-layout.mjs --strict
runner 枚举：tests/run-layer.mjs LAYERS = [unit, integration, regression, server, e2e, device]
  unit 258 / integration 46 / regression 11 / server 5 / e2e 2 / device 1 / golden 10（合计 333 个文件）
文件系统：tests/**/*.test.mjs 共 333 个
合计：孤儿 0（新 0）/ 命名违规 0（新 0） / 落位违规 0 / fixture 散放 0 / 基线豁免 0 / 失真条目 0
check:test-layout OK —— 没有基线外的布局违规 ✅
LAYOUT_EXIT=0
```
```
$ node scripts/check-limits.mjs
阈值收敛检查通过：扫了 9 个文件，豁免 26 处非阈值数字，未收敛阈值 0 处。
LIMITS_EXIT=0
```
```
$ node tests/run-layer.mjs unit > /tmp/w8-20-unit.log 2>&1
EXIT=1

$ grep -E '^Total|^not ok' /tmp/w8-20-unit.log
Total 258: PASS 252, FAIL 6, SKIP(env) 0, NODE-SKIP 4; elapsed 68722ms
```

**单文件重跑后确认真正红的 5 个文件**（批内崩溃的其余文件都是被连坐的，重跑即 PASS）：

```
<< FAIL tests/unit/dp2-guard-backend.test.mjs（单文件重跑）
<< FAIL tests/unit/dp6-fake-indexeddb-dep.test.mjs（单文件重跑）
<< FAIL tests/unit/dp6-idb-retention.test.mjs（单文件重跑）
<< FAIL tests/unit/p3f-restore-roundtrip.test.mjs（单文件重跑）
<< FAIL tests/unit/w5-storage-wiring.test.mjs（单文件重跑）
```
第 6 个是 `tests/unit/capabilities-docs-sync.test.mjs`（8 条 not ok，含 `api.md 的扫描范围与统计表与实时复算一致`）。
`PASS 252 + FAIL 6 = 258`，与 `git ls-tree -r --name-only b3711773 tests/unit | grep -c '\.test\.mjs$'` → **258** 对得上。

**数数的复算**
```
$ git ls-tree -r --name-only b3711773 | grep -cE '^src/.*\.(ts|tsx|js)$'      → 294
$ git ls-tree -r --name-only b3711773 | grep -cE '^tests/unit/.*\.test\.mjs$' → 258
$ find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' \) | wc -l → 294（与 git 口径一致）
```

**B13「加密已默认开启」的复核命令**
```
$ grep -rn "openSnapshotCryptoOptions\|snapshotEncryptionDeclaration" src --include=*.ts
src/services/chat/backup.ts:24
src/services/chat/protection/guard.ts:11
src/services/chat/protection/restoreIdb.ts:20
（另有 idbAdapter.ts:56 的注释指向 snapshotKeyManager.snapshotEncryptionDeclaration）
$ git log --oneline b3711773 | grep -iE 'w7-1'
b3711773 merge wp/w7-1
eeaeb02f W7-1: 生产默认开启快照认证加密（注入 SnapshotKeyManager + SecureStorePort/CryptoPort）
```
→ W6-F 记的「`idbBackends.ts`/`idbAdapter.ts` 零引用、尚未接线」**在现 HEAD 已过期**，B13 的 PARTIAL 原因必须换。

---

## 3. 未做 / 越界没动的东西

- **没改** `docs/capabilities/{api,css,host}.md`（派单明确划给主控合并步；改了就是伪绿）。
- **没改** 任何 `tests/**`、`src/**`、`scripts/**`、`package.json`、`android/**`、`docs/**`（仓库内除本报告外零改动，`git status` 只有本报告）。
- **没修** 6 条基线红里的任何一条（含 `capabilities-docs-sync`）：台账里一律写「未修」，并写上责任包，不写「已修」。
- **没做** merge / push / 切分支 / 安装依赖。
- **没改** `audit/`、`adr/`、`evidence/` 下的历史文件（W6-F 的 `revision` 原文折进 `previousRevisions` 而不是删掉）。
- **没有**把 `1 file / 258` 之类读数往好里写：unit 层在 `test-results.json` 里就是 **FAIL**。

## 4. 已知风险与下一包该接什么

**风险**
1. **台账不在 git，天然会再次脱节**。本包把 `commit` 从基线 `9a0e470d` 直接改到当时 HEAD，只要再有工作包合入，`commit` 又会落后。建议主控在**每次合并后**跑一次「重算 `commit` / `scannedFilesAtCurrentHead` / unit 计数 + 重跑 unit」的最小收口，或者把台账迁进 git（需单独决策）。
2. **`inventory.layers.unit.files/testFiles` 的口径本包改成了「现 HEAD 实测」**（原口径是「基线 9a0e470d」）。这是按派单要求改的，但与 `baseline.json` 里「基线冻结值」的语义不同；历史值都留在 note 里，若复审者更希望这两个字段恒为基线值，需要一次性把口径写死到规范里。
3. **6 条基线红未清**，`verify-refactor` 的 G-FUNC / 单元层结论仍然不能判 PASS。5 条压在 W8-00 身上（它的 `.wp-task.md` 已逐条点名），第 6 条压在**合并步**上，谁都不是「顺手能绿」的。
4. **E 类的 `DONE_PENDING_REVIEW` 是 L0 证据**（Node + fake-indexeddb + 合成 fixture）。`E01/E06/E08` 从 `DEFERRED_SCOPE` 提上来以后，如果独立审查按「产品级作品实体 / 授权后端 / 记忆接线都没有」驳回，改回 `DEFERRED_SCOPE` 的成本是每条一段 notes——但**不能**因为怕驳回就把状态留在 `DEFERRED_SCOPE`，那才是真的脱节。
5. **`ADR-011` 只是「起草，待负责人确认」**。B13/E 类的最终签字、以及 G-EVOLUTION 是否按 `PASS_WITH_APPROVED_EXCEPTION` 收口，仍必须人类签字；本包不代签。

**下一包（主控合并步）该接的**
1. 合完 W8 全部 21 路之后：在**合并后的 HEAD** 上重算 `docs/capabilities/{api,css,host}.md`（`host.md` 要据实补 `snapshotKeyManager.ts` 新增的宿主 `localStorage` 调用点），让 `capabilities-docs-sync` 归零。
2. 重跑 `node tests/run-layer.mjs unit`，确认 6 红 → 0，并把新的 `Total` 行原文回填 `test-results.json` / `PROGRESS.md` / `acceptance-report.md §17`。
3. 合并后重算并回填 `traceability.json.commit`、`module-map.json.stats.scannedFilesAtCurrentHead`、`inventory.layers.unit`（三个数都是「对 HEAD 敏感」的）。
4. W8-00 修完 5 条保护链红之后，B13 的 notes 里「Node 无 localStorage 时失败关闭」那段的用例名要跟着更新（`w8-00-crypto-default-regression.test.mjs`）。
