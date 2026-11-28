# W14-05 交付报告（设置页接线 · 数据保护页 · 存储与迁移可见性 · i18n 片段）

- 工作包：W14-05　分支：`wp/w14-05`　基线：`8d4de7ea`
- 证据等级：**L0**（纯 Node 单测 + 类型检查 + 架构/边界扫描；**无真机渲染、无真实文件系统、无真实恢复演练**）
- 结论：四个子项（A/B/C/D）均已落地并可机器核对；`tests/unit/w14-05-*.test.mjs` 共 **18 条用例全绿**；
  两个 tsc 与两个架构脚本 **PASS**；`tests/run-layer.mjs unit` 退出码 **1**，原因见 §9.3（**既有环境缺口，与本包无关**）。

---

## 1. 交付物

| 子项 | 文件 | 作用 |
| --- | --- | --- |
| A | `apps/mobile/src/presentation/settings/settingsBlocks.ts` | 13 区块终态映射（`wired` / `unsupported(原因)`，无第三态） |
| A | `apps/mobile/src/presentation/settings/credentialMask.ts` | 凭据遮蔽（只露尾号；≤4 位一位不露） |
| A | `apps/mobile/src/presentation/settings/dangerousAction.ts` | 危险动作二次确认门（发起 → 承认不可撤销 → 有真实现） |
| A | `apps/mobile/src/presentation/settings/settingsPanelsViewModel.ts` | 整屏视图（区块 + 偏好 + 存储 + 横幅 + 弹窗） |
| A | `apps/mobile/src/presentation/settings/SettingsScreen.tsx` | 重写：13 区块 + 存储三行 + 只读横幅 + 危险动作弹窗 |
| C | `apps/mobile/src/presentation/settings/storageMigrationStatus.ts` | 库版本 / 上次迁移三态 / 两种阻断 / 只读横幅 |
| B | `apps/mobile/src/presentation/data-protection/protectionStatusCard.ts` | 保护状态卡（加密 / 上次备份 / 快照代数 / 剩余空间） |
| B | `apps/mobile/src/presentation/data-protection/backupSpace.ts` | 立即备份的空间分级（四级，含「无法确认」） |
| B | `apps/mobile/src/presentation/data-protection/recoveryPointsView.ts` | 恢复点列表（时间/操作/会话/对象/有效 + 受保护标记） |
| B | `apps/mobile/src/presentation/data-protection/restoreFlow.ts` | 恢复流程（安全备份闸门 → 四步 → 结果三态 → 目标代保留） |
| B | `apps/mobile/src/presentation/data-protection/archiveImport.ts` | 导入六类诊断（非 ZIP / 空包 / 清单不首位 / 截断 / 路径穿越 / 同名） |
| B | `apps/mobile/src/presentation/data-protection/ProtectionScreen.tsx` | 数据保护页渲染（状态卡 / 备份 / 恢复点 / 恢复 / 归档） |
| D | `src/i18n/fragments/w14-05.ts` | zh/en 片段（`settings.*` / `protection.*`），键集逐字一致 |
| 测试 | `tests/unit/w14-05-settings-vm.test.mjs`（11 条）、`tests/unit/w14-05-protection-vm.test.mjs`（7 条） | 见 §9.1 |

**未改**：`src/i18n/index.ts`（合并点在合并步，本包写集不含它）、`src/features/**`、`src/infrastructure/**`、
`src/services/chat/protection/**`、`apps/mobile/src/shell/**`、`apps/mobile/app/_layout.tsx`、`docs/**`、`scripts/**`、`packages/**`、
`package.json` / lock。

---

## 2. 子项 A：13 个区块的终态（空 ports 下：4 已接 + 9 明确不支持）

判定不是 if 链，而是「能力是否装配 × 区块需求」推出来的（`resolveSettingsBlocks(ports)`）：
把端口塞进来，对应区块**自动**变 `wired`，不需要改 `settingsBlocks.ts`（用例 §2b 钉住：
只给 `wallet` 时 `redeem` 仍是 unsupported 并精确指出缺 `ids`）。

| # | 区块 | 终态 | 依据 / 原因 |
| --- | --- | --- | --- |
| 1 | 模型与 API Key | 明确不支持 | 缺 `models`（密钥槽 + 探活传输未装配）→ `settings.reason.modelsNotWired`；Key 只显示尾号 |
| 2 | 账号认领 | 明确不支持 | 缺 `accounts`（账号网关未装配）→ `accountsNotWired` |
| 3 | 卡密兑换 | 明确不支持 | 缺 `wallet` + `ids`（无幂等键 = 重试与二次兑换混为一谈）→ `multipleNotWired` + 缺项清单 |
| 4 | 钱包额度与流水 | 明确不支持 | 缺 `wallet`（读不到服务端权威值，缓存投影不能当余额）→ `walletNotWired` |
| 5 | 订单流水 | 明确不支持 | 缺 `purchases`（空列表会被读成「没有订单」）→ `purchasesNotWired` |
| 6 | 检查更新 | 明确不支持 | 缺 `appUpdate`（无验签无法区分「可更新」与「被篡改」）→ `appUpdateNotWired` |
| 7 | 意见反馈与诊断 | 明确不支持 | 缺 `feedbackPreview` + `feedbackSubmit`（无脱敏预览不许提交）→ `multipleNotWired` |
| 8 | 外观主题 | **已接** | 本地偏好，`settingsViewModel` reducer 已有真实现（`nextTheme` 三态循环） |
| 9 | 流式刷新节奏 | **已接** | 30–60ms 夹取；发生夹取时显示 `settings.streamFlush.clamped` |
| 10 | 数据保护与备份 | **已接** | 导航意图（`actionKind: openDataProtection`）→ 数据保护页 |
| 11 | 存储与迁移状态 | **已接** | 三行事实 + 两种阻断提示 + 只读横幅（读不到 = 未知，不是成功/失败） |
| 12 | 清空聊天历史 | 明确不支持（危险） | 缺 `historyStore`；动作挂 `historyClear` 门，`enabled:false` + 原因 |
| 13 | 删除全部会话 | 明确不支持（危险） | 缺 `sessionsStore`；动作挂 `sessionsDelete` 门，`enabled:false` + 原因 |

「明确不支持」的硬约束（用例 §2）：`reasonKey` 在**类型层面**不可为 null（`UnsupportedSettingsBlock`），
文案含「本版不提供」+ 具体缺什么；`FORBIDDEN_PLACEHOLDER_KEYS`（`settings.reason.unwired` 等）出现在任何区块
即 `hasOnlyFinalStates === false`。**当前 13/13 终态，0 占位。**

### 2.1 凭据只显示尾号

`maskCredential(secret) → { masked, tail, hasValue, labelKey }`，四条机械不变量（用例 §3）：
长度 > 4 只露最后 4 位（`••••cdef`）；长度 ≤ 4 **一位都不露**（露尾号 = 露全文）；`masked !== 原文` 且 `masked` 不含原文；
空值走 `hasValue:false` 的独立形态。屏幕只能拿到 `masked`/`tail`，**拿不到原文**（`SettingsScreen` 无任何凭据入参）。

### 2.2 危险动作的二次确认（清空历史 / 删除全部会话 / 重置 Key / 恢复默认设置）

三道门（用例 §4）：G1 先发起（`armed === id`，否则 `not-armed`，且此时**没有弹窗**）→
G2 显式勾选「我已了解此操作不可撤销」（否则 `ack-required`）→ G3 本版有真实现（否则 `unsupported`，
弹窗内**写明原因**而不只是把按钮变灰）。换动作后必须重新握手（上一次的勾选不作证）。
文案层面（用例 §4b）：四个动作的正文都含「不可撤销」/「cannot be undone」，且每次弹窗都额外显示
`settings.danger.irreversible`。四个动作里唯一 `wired` 的是**恢复默认设置**（本机偏好，走既有 `reset` 事件）；
其余三个明确不支持且不可执行。

---

## 3. 子项 B：数据保护页结构（移动端独立页）

```
数据保护
├─ 保护状态卡（B1）          加密是否开启 / 上次备份 / 快照代数 / 剩余可用空间
│   · encryption: on | off | unknown —— unknown ≠ off（读不到密钥槽就不敢说「未开启」）
│   · freeSpace: unknown 时只说「系统没有返回剩余空间」，不推断「不足」
├─ 立即备份（B2）            Button + 空间分级（下）
│   · 落点：应用私有目录（主归档 + 附件归档 + 状态 + 清单最后原子写）
├─ 恢复点列表（B3）          每项：时间 / 操作名 / 会话数 / 对象数(缺 N) / 校验是否通过
│   · protectIds 命中 → 「受保护，不会被自动清理」（未命中如实说「会被保留策略淘汰」）
│   · unreadable（读不到目录）与 empty（真空）是两个状态，不许合并
├─ 恢复流程（B4）            确认 → 安全备份 → 执行 → 回读校验
│   · requiresSafetyBackupBeforeRestore 决定是否先备份；空库/丢库不挡死恢复，但写明跳过理由
│   · 结果三态：成功 / 部分成功（带缺失明细）/ 失败（带阶段+原因）
│   · 恢复后目标代进 protectIds，planRetention 的 keep 必含它、remove 必不含它
└─ 归档（B5）                导出加密归档（PBKDF2 600k + AES-GCM，口令不落盘）/ 导入逐条校验
```

**空间四级**（`backupSpace.planBackupSpace` → `judgeWriteSpace`）：`sufficient` / `low-headroom` / `insufficient` /
`unknown-large`。硬口径（用例 §2）：`unknown-large` 只说「**无法确认**空间是否足够」，与「空间不足」**不共用任何 key**；
空间未知但负载 ≤ 8 MB 时放行并说明「系统没给余量，但这次很小」；负载大小本身未知也算 `unknown-large`（不许猜够）。

**恢复点不被清掉**（用例 §5）：6 份只留 3 份的场景里，被用来恢复的最旧一代仍在 `keep`、不在 `remove`；
连续恢复两次时，上一次的目标也继续被保住。

**导入六类**（用例 §7，六条文案互不相同）：`not-zip` / `empty` / `manifest-not-first` / `truncated` /
`path-traversal` / `duplicate-entry`。T1：任一条目越界 → 整包拒绝且 `accepted` **必为空**（`../evil.json`、
`../../evil.json` 永不进入可写路径）；T2：与 `FilePort.normalizeLogicalPath` 同口径**不做百分号解码**
（`%2e%2e/evil.json` 只是「名字里有百分号」，用例显式钉住这条边界）。

---

## 4. 子项 C：存储与迁移可见性

- 三行事实：数据库版本 / 目标版本 / 上次迁移。迁移只有三种结论：**成功 / 失败（带原因代码）/ 未执行**；
  读不到 journal 时三行都显示「读不到（升级 App 后重试）」——**既不算成功也不算失败**（用例 §5）。
- `blocked`（存储被占）→「另一个标签页/窗口占着同一份存储。请关闭其他标签页后重启 App…」；
  `version-too-new`（数据来自更新版本）→「请把 App 升级到最新版本后再打开」；两者都额外显示
  `settings.storage.dataNotLost`：「**数据没有丢失**：以上两种情况都只是拒绝写入」。
  注：仓库里不存在名为 `StorageBlockedError` / `StorageVersionTooNewError` 的类（全仓 grep 0 命中），
  本包据 `INSTALL_STATES` / `LaunchDecision` / `readOnlyMode` 的既有事实建模，不臆造错误类型。
- `readOnlyMode` 生效 → 顶部横幅（所有区块之前）：「**需更新后才能继续发送**：当前处于只读模式，
  读会话 / 导出 / 打开设置仍可用」+ 所需版本号。

---

## 5. 子项 D：i18n 片段

`src/i18n/fragments/w14-05.ts` 导出 `w14_05_zh` / `w14_05_en` / `W14_05_KEYS`，键名只用 `settings.` / `protection.` 前缀。
用例 §8 逐字核对：**zh 与 en 键集完全一致**、无空串、无越界前缀；用例 §7 / §3 / §4 / §6 另把两份 VM 产出的
**每一个** key 与两份 locale 对表核对（缺一个即红）。片段是纯数据、零副作用，可在 node 直接加载。
合并步需要在 `src/i18n/index.ts` 里把这份片段并入（**本包未改该文件**，属写集之外）。

---

## 6. 验收结果（逐条真跑，2026-11-28，Node 22.23，worktree `wt/w14-05`）

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-05-settings-vm.test.mjs` | **PASS** `# tests 11 / pass 11 / fail 0`，exit 0 |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-05-protection-vm.test.mjs` | **PASS** `# tests 7 / pass 7 / fail 0`，exit 0 |
| 3 | `node tests/run-layer.mjs unit` | **exit 1**：`not ok` 共 155 条，**全部为既有环境缺口**（见 §6.1）；本包 18 条用例在层内全绿（`ok 211 / 214 / 216 / 217 / 220 / 226` 等） |
| 4 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（无输出，exit 0） |
| 5 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS**（无输出，exit 0）——首轮曾报 9 处真实错误（`AppText` 不支持 `accessibilityRole="alert"`、`StorageStatusView` 无 `title` 字段、`armDangerousAction` 未用参数），已改代码修掉，非放宽检查 |
| 6 | `node scripts/check-architecture.mjs` | **PASS**：规则 10 条 / 扫描 506 个 src 文件 / allowlist 0 处放行 |
| 7 | `node scripts/check-module-boundaries.mjs` | **PASS**：规则 6 条 / 15 个 feature / 140 个文件 / 跨 feature 3 处 / 违规 0 |

### 6.1 关于 `run-layer.mjs unit` 的 155 条 `not ok`（不是本包造成的）

失败集中在 `p3f-*` / IDB / 浏览器环境类用例，首要原因逐条为 `ReferenceError: indexedDB is not defined`
（35 条，栈顶 `tests/helpers/p3f-env.mjs`），其余为同一环境的连带失败（`浏览器里必须照旧接管 fetch`、
`启动闸门没有走到 fresh-install`、会话加载类断言等）。本包改动不涉及这些路径：新增文件全部是新文件，
唯一被修改的既有文件是 `SettingsScreen.tsx`（无任何模块 import 它），
且这些失败用例的文件均未 import 本包的任何一个模块。**不写成 PASS，也不把既有失败算到自己账上。**

---

## 7. 写集与判断取舍（需要知道的偏差）

1. **没有新增 `app/` 路由文件**（虽然白名单给了 `app/(main)/settings/**` 与 `app/(main)/data-protection/**`）。
   原因：`app/(main)/settings.tsx` 与 `app/(main)/data-protection.tsx` 已存在（W11-07 / W11-08 旧路由，不在写集），
   在 Expo Router 下新增 `settings/panels.tsx` 与既有 `settings.tsx` 有路由冲突风险，而本环境**无法启动 App 验证**。
   所以本包交付的是两个**已完成、已导出的屏幕组件**（`SettingsScreen` / `ProtectionScreen`）+ 各自的纯 VM；
   挂载到路由由合并步一次性完成（换成新屏只是替换路由文件里的一个组件引用）。**这是未完成的一步，不是已完成的。**
2. **旧设置页里的 `UNWIRED_LABEL` 仍然存在**，位置是 `apps/mobile/app/(main)/settings.tsx` 与
   `src/presentation/settings/*`（两个都不在写集）。本包没有"消除"它，只是在**新屏**内不存在任何占位口径
   （13/13 终态，用例 §2 机械核对）。合并步把主路由切到新屏后，旧屏随旧路由一并下线。
3. 任务书说 13 个区块"在 `apps/mobile/src/presentation/settings/*`"，实际仓库里旧实现（7 区块）
   在根 `src/presentation/settings/*`。本包按任务书要求的 13 区块在 `apps/mobile/src/presentation/settings/` 新建，
   不改旧实现。
4. `tests/flaky-registry.json` 被 `run-layer` 改动过，已在提交前 `git checkout` 还原，不进本包提交。

---

## 8. 未覆盖 / 未验证（如实列出）

- **无真机 / 模拟器渲染**：两个 `.tsx` 只通过了 `tsc`，没有截图、没有 390/360 版式核对（本环境无 RN 运行时）。
- **无真实文件系统**：`立即备份 / 恢复 / 导入导出` 只到 VM 层（决策与文案），没有真正调用 `FilePort` /
  `privateDirBackupAdapter` / `fflate` 解包；`judgeWriteSpace` 是既有实现，本包只消费它。
- **无真实恢复演练**：`restoreFlow` 的闸门与保护集豁免是纯逻辑事实（用例覆盖），但没有跑一次端到端
  「备份 → 破坏 → 恢复 → 回读」的 IDB 流程（该环境 `indexedDB is not defined`，见 §6.1）。
- **i18n 未接线**：片段未并入 `src/i18n/index.ts`（写集外），合并步需加一行。
- 未覆盖的多语言排版（长 en 文案换行）、暗色主题下的对比度、无障碍朗读顺序。

---

## 9. 铁律遵循

- 未执行 `pnpm/npm install`，未改 `package.json` / lock（为跑 tsc/fflate 而建的 `node_modules` 是指向
  `wt/lead` 的 junction 软链，未进仓库、未提交）。
- 未 `git push`，未碰 `main` / `integration/p3`；提交只在 `wp/w14-05`。
- 未伪造任何 PASS：`run-layer unit` 的失败如实记录在 §6.1；§8 的未测项如实标注 L0。
