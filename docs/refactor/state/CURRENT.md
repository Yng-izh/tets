# CURRENT STATE（接续入口）

> 本文件是**接续入口**：新接手的人先读这里，再按「下一步」进具体文件。
> 最后校订：**2026-11-27 23:50（W9-08，分支 `wp/w9-08`）**。表内 HEAD 与门禁数字都是**本机实测**，不是引用别人的结论。
> 纪律：只写可复算的值；写不出证据的一律 `NOT_RUN` / `BLOCKED` / `DEFERRED_SCOPE`；**任何层级都不自签 PASS**。
> **真机证据 = 0**：实体 Android 0 台、iOS 0 台、签名 release 包 0 个、CI 执行 0 次（全程未 push）。本仓任何「绿」都只是本机 Node / EMU 级 **L0**。
> 台账 `02-交付台账/` 按设计**不入 git**（`.gitignore` 末尾明文排除），所以本文件引用台账路径时给的是磁盘相对路径（相对 `jingluo-rebuild/`）。

## 1. 当前 HEAD 与分支

| 项 | 值 | 复核命令 |
|---|---|---|
| 集成分支 | `integration/p3` @ **`8c7bbf52`**（`W8 合并步：日界实现归位装配层…`） | `git log --oneline -1 integration/p3` |
| 本 WP 分支 | `wp/w9-08`，基线同 `8c7bbf52` | `git log --oneline -1 wp/w9-08` |
| 产品基线 commit（行为对照） | `9a0e470d` | `git log -1 9a0e470d` |
| 应用版本 / 构建号 | `1.4.0-beta.10` / `androidVersionCode = 17` | `node -e "const p=require('./package.json');console.log(p.version,p.androidVersionCode)"` |
| `DB_VERSION` | **12**（`src/services/chat/db.ts:27`） | `grep -n "DB_VERSION = " src/services/chat/db.ts` |
| 归档格式 | `export_format_version = 3`，导入只接受 3 | `grep -n EXPORT_FORMAT_VERSION src/services/chat/history/format.ts` |
| 台账机器可读 JSON 的绑定 commit | 多为 **`c6f0f885`**，**落后当前 HEAD**（不是同一 commit，不能直接当本 HEAD 的验收证据，见 `18 §12.2`） | `node -e "for(const f of ['traceability','evolution-report','performance','compatibility-matrix'])try{console.log(f,require('./02-交付台账/refactor-deliverables/'+f+'.json').commit)}catch(e){}"` |

## 2. 已完成波次（都在 `integration/p3` 历史里）

| 波次 | 内容 | 证据 |
|---|---|---|
| P0 | 基线冻结（`baseline.json` / `module-map.json` / `capability-matrix.json` / `traceability.json` / `audit/*`） | 台账 `audit/review-p0-7.md`、`review-p0-8.md` |
| P2 | 内核抽取（pure 层、contracts、ports + 15 个 feature 分层） | `audit/review-p2-unified-rereview.md`；`node scripts/check-architecture.mjs` |
| P3 | 持久化 / 归档 / 恢复 / 快照加密 / 格式兼容（P3-a…P3-h） | 台账 `evidence/p3-*.md`；`disaster-recovery-report.json` |
| W4 / W5 | 基线红修复、启动五态接线、存储装配 | 台账 `evidence/w4-*.md`、`w5-*.md` |
| W6 | 台账收敛 / 交付物齐备 / 证据分层 | 台账 `PROGRESS.md`（W6 段） |
| W7 | 快照认证加密默认开启（W7-1）、`ADR-011` 起草、E01–E12 夹具 | `adr/ADR-011.md`（**起草未批准**）、`tests/unit/w7-evolution-e01-e12.test.mjs` |
| W8 | 二十一包并发 + 合并步（`8c7bbf52`） | `git log --oneline -3` |

## 3. 本 WP（W9-08）补的东西

`18-deliverables-review.md §12.1` 要求的文书里，此前缺 4 类，本 WP 在磁盘上补齐（**不进 git**）：

| 文件（相对 `02-交付台账/refactor-deliverables/`） | 内容 | 说明 |
|---|---|---|
| `product-evolution-matrix.md` | 顶层演进矩阵：7 个方向 × 当前代码支撑点 / 缺口 / 前置依赖 + E01–E12 映射 | 此前只有 `audit/product-evolution-matrix.md`（用例级明细），两份互补 |
| `adr/ADR-001.md` … `adr/ADR-010.md`（9 份新建，`ADR-008` 原样保留） | 001 框架 / 002 Web / 003 数据与身份 / 004 系统支持 / 005 支付安全 / 006 功能契约 / 007 性能 / 009 兼容 / 010 资源 | 每份都是「真实代码支撑点 + 缺口 + 复审触发」，不编造完成度 |
| `recovery-runbook.md` / `rollback-runbook.md` | 重写为**逐步可执行**（每步：命令 + 期望输出 + 失败时怎么办 + 停止条件） | 原来偏概念+散落命令，不满足「可执行」口径 |

git 内新增/修改：`docs/refactor/state/CURRENT.md`（本文件）、`tests/unit/w9-08-deliverables.test.mjs`（守 §12.1 齐备 + ADR-001 未批准 + runbook 可执行 + 负向对照）。

## 4. 当前门禁实测（本 worktree `wt/w9-08` @ `8c7bbf52`）

| 命令 | 退出码 | 关键输出 |
|---|---|---|
| `npx tsc --noEmit` | **0** | 无输出（strict） |
| `./node_modules/.bin/oxlint src` | **0** | `Found 0 warnings and 0 errors`（465 文件 / 100 规则） |
| `node scripts/check-architecture.mjs --no-stats` | **0** | 10 条规则全绿，allowlist 上限 0 |
| `node scripts/check-module-boundaries.mjs` | **0** | 15 feature / 119 文件；跨 feature 3 处；allowlist 0；D08 WARN 11 条（不影响退出码） |
| `node scripts/check-limits.mjs` | **0** | 9 文件、豁免 26 处、未收敛 0 处 |
| `node scripts/check-test-layout.mjs --strict` | 见 `W9-08-REPORT.md` | 本 WP 新增 1 个 `w9-08-*` 用例 |

**已知红（不是本 WP 的，别顺手改）**：`capabilities-docs-sync`（归 W9-07）、`ours-inapp-buy` + `w5-storage-wiring` + `w8-19-hygiene`（归 W9-01）。

## 5. 剩余缺口（按「谁在挡」分类）

**A. 结构性缺证据（本机无法补）**
1. 真机 0 台 → `G-UX = BLOCKED`、`ADR-001` 的双端真机前置条件无法满足、B 类 24 项与 E01–E12 的 PASS 计数都是 0。
2. 签名 0 个（`android/keystore/keystore.properties` 不入库）→ `G-BUILD = PARTIAL`、证书指纹一致性无实测。
3. CI 0 次 → `17 §11.2` 的命令都在 `package.json` 里，但从未在流水线跑过。

**B. 文书状态未决（需负责人签字）**
4. `adr/ADR-001.md` = **起草未批准**（前置：双端真机 + 历史数据迁移验证）。
5. `adr/ADR-011.md` = **起草未批准** → `G-EVOLUTION` 过闸条件（E01–E12 全 PASS）不成立，`acceptance-report.md` 的 `BLOCKED` 仍然有效。

**C. 阶段未开始**
6. P4–P7 = `NOT_STARTED`（无任何证据）；`G-PERF = NOT_RUN`、`G-SEC = NOT_RUN`。
7. `B09`/`B10`（原地升级 / 降级打开新数据）= `GAP`；`B13` 真机 `BLOCKED`。

**D. 台账与 HEAD 脱节**
8. 9 份机器可读 JSON 绑 `c6f0f885`，当前 HEAD 是 `8c7bbf52` → 按 `18 §12.2` 不得拼接验收，需在最终 HEAD 上重生成。
9. `docs/capabilities/{api,css,host}.md` 尚未在合并后的 HEAD 上重算（`capabilities-docs-sync` 因此一直红，归 W9-07）。

## 6. 下一步（按顺序，不要把顺序打乱）

1. **W9 收口**：等 W9-01（4 条已知红）/ W9-07（capabilities 文档重算）落地后，在合并后的 HEAD 上重跑 `node tests/run-layer.mjs unit` 并核对红数归零。
2. **台账重生成**：在该 HEAD 上重生成 `traceability.json` / `evolution-report.json` / `performance.json` / `compatibility-*.json` / `migration-reconciliation.json` 等，并把 `commit` 字段改成当时的 HEAD（不改历史值，另起 revision 记录）。
3. **独立复核**：按 `18 §12.1` 末尾的独立验收指令抽取用例复跑（A02/A04/A12/A15/A20、B01/B05/B09/B10/B12/B13/B16/B24、C01/C03/C05/C07/C12/C16、E01/E03/E05/E06/E07/E10/E12），**由审查者签，不由实施者签**。
4. **负责人裁决**：`ADR-001`、`ADR-011` 两份起草稿要么批准要么否决；`allowInsecureUpdateTransport`（当前 `true`，因分发机只有 http）是否收口为 `false`。
5. **只有** 1–4 全完成且拿到真机/签名证据，才谈 `G-UX` / `G-EVOLUTION` / `G-RELEASE` 的状态变化。

## 7. 常用复核命令（复制即用）

```bash
# 门禁全家桶（WP-BRIEF 收工口径）
npx tsc --noEmit && ./node_modules/.bin/oxlint src && \
node scripts/check-architecture.mjs --no-stats && node scripts/check-module-boundaries.mjs && \
node scripts/check-test-layout.mjs --strict && node scripts/check-limits.mjs

# 18 §12.1 交付物齐备（含三件套表头）
node scripts/verify-refactor.mjs --only deliverables

# 本 WP 的守门用例
node --import ./tests/helpers/injected.mjs --test tests/unit/w9-08-deliverables.test.mjs

# 全层单测（约 70s 量级）
node tests/run-layer.mjs unit
```
