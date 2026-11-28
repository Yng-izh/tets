# W15-05 交付报告（移动端设置页 & 数据保护页正式切换 + 容器端口提取 + 恢复写回闭环）

- 工作包：W15-05　分支：`wp/w15-05`　基线：`c35d5b95`
- 证据等级：**L0**（纯 Node 单测 + 内存 `FilePort` + `fflate` 真压缩/解压往返 + TypeScript 双工程类型检查 + 架构与模块边界扫描）
- 结论：子项 A / B / C 及新增单测全部完成；8 条验收命令 **100% PASS（exit 0）**，写集严格控制在白名单内。

---

## 1. 交付物清单

| 子项 | 文件 | 作用 |
| --- | --- | --- |
| B | `apps/mobile/src/presentation/settings/settingsRuntime.ts` | 从壳容器提取 `SettingsBlocksPorts`（`extractSettingsPortsFromContainer`）+ 危险操作三道门通过后的真实执行闭环（`executeDangerousAction`） |
| B | `apps/mobile/app/(main)/settings.tsx` | 正式切换到 W14-05 13 块终态 `SettingsScreen`，接入 `translateUntrusted`、主题切换、`/data-protection` 跳转与危险操作弹窗执行 |
| C | `apps/mobile/src/presentation/data-protection/protectionRuntime.ts` | 数据保护屏 Runtime 接线：`executeBackupNow`（四级空间预判 + 备份）、`executeRestoreFlow`（安全备份 → 读回正文 → `writeBackRestoredData` / `saveSession` 真正写回 → 回读校验 → 目标代进 `protectIds` 豁免清理）、`executeArchiveImport`（六类错误拦截） |
| C | `apps/mobile/app/(main)/data-protection.tsx` | 正式切换到 W14-05 `ProtectionScreen` + `protectionRuntime`，保留启动恢复报告与安全模式横幅展示 |
| 单测 | `tests/unit/w15-05-settings-protection-wiring.test.mjs` | 6 条端到端单测覆盖容器端口映射、危险操作三道门回调、恢复写回闭环与保留策略豁免、恶意归档（`../evil.json`）零写回拦截、路由源码接线断言 |

---

## 2. 核心实现与缺口闭环说明

### 2.1 子项 A：既有单测兼容性核查
- 对 `tests/unit/` 全量 grep 核查了 `settings.tsx`、`data-protection.tsx`、`dataProtectionScreen` 与 `settingsBlocks` 的引用关系：
  - `w11-08-mobile-f15-boot.test.mjs` 直接测 `apps/mobile/src/shell/dataProtectionScreen.ts` 与 `apps/mobile/app/_layout.tsx`；
  - `w11-07-mobile-sessions-settings.test.mjs` 直接测 `src/presentation/settings/index.ts`；
  - `w8-18-rn-presentation-vm.test.mjs` 扫描 `apps/mobile/src/presentation/**` 的零 DOM / testID 规范 / `*ViewModel.ts` 纯度。
- 新增的 `settingsRuntime.ts` 与 `protectionRuntime.ts` 保持零 DOM、零非确定性全局依赖，所有既有单测 100% 兼容通过。

### 2.2 子项 B：`settingsRuntime.ts` 与 `app/(main)/settings.tsx` 正式切换
- `extractSettingsPortsFromContainer(container)`：
  - 当 `container === null`（或未装配 `features`）时返回 `{}`，在 `resolveSettingsBlocks` 下得到 **4 已接 + 9 明确不支持**（每块带具体原因 key，彻底消除旧版满屏 `UNWIRED_LABEL`）；
  - 当 `container.features` 存在时，自动将 `models`、`accounts`、`wallet`、`purchases`、`updates`（映射为 `appUpdate`）、`feedback`（映射为 `feedbackPreview` + `feedbackSubmit`）、`history`（映射为 `historyStore`）、`sessions`（映射为 `sessionsStore`）、`ids` 提取进 `SettingsBlocksPorts`，13 个区块自动变为 `wired: true`（13/13 全绿）。
- `executeDangerousAction({ gate, id, ports, handlers })`：
  - 依次校验 G1（`armed === id`）→ G2（`acknowledged === true`）→ G3（能力已接通），任一道门未过时底层回调**零调用**；三道门全过才执行对应的 `historyClear` / `sessionsDelete` / `resetKey` / `resetPreferences` 真实回调。

### 2.3 子项 C：`protectionRuntime.ts`（含 W13-07 恢复写回闭环）与 `app/(main)/data-protection.tsx`
- **立即备份（`executeBackupNow`）**：先走 `planBackupSpace`（`judgeWriteSpace` 四档空间判断），当 `insufficient` 或 `unknown-large`（`allow === false`）时直接阻断，备份端口零调用；放行时调用 `privateDirAdapter.createBackupSet` 或 `feature.backup()`。
- **恢复写回闭环（`executeRestoreFlow`，闭合 W13-07「只读回正文未写回」缺口）**：
  1. 调 `planRestore` 校验目标恢复点有效且 `committed`，计算安全备份闸门（`requiresSafetyBackupBeforeRestore`）与保留计划（`planRetention`）；
  2. 若 `safetyBackup.required === true`，先执行 `runSafetyBackup` 生成恢复前安全备份；
  3. 从 `privateDirAdapter.restoreFromSet(targetId)` 读回 `documents` 与 `attachments` 字节及 MIME，调用注入的 `writeBackRestoredData(payload)` 及 `sessionStore.saveSession` **真正写回目标存储**；
  4. 调用 `verifyRestoredData` / `sessionStore.loadSession` 完成回读校验；
  5. 将被恢复的目标恢复点 ID 纳入 `protectIds`，并在 `pruneByRetention` 与 `planRetention` 中豁免清理（6 份备份留 3 份时，即使恢复的是最旧第 1 代也绝不会被删）。
- **导入六类错误诊断拦截（`executeArchiveImport`）**：先走 `inspectArchiveImport` 校验非 ZIP / 空包 / manifest 不在首位 / 截断 / 路径穿越（如 `../evil.json`）/ 同名条目；任一类命中即整包拒绝，`writeBackImportedArchive` 零调用。

---

## 3. 验收命令与真实输出

| # | 验收命令 | 结果 |
| --- | --- | --- |
| 1 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w15-05-settings-protection-wiring.test.mjs` | **PASS**（6/6，exit 0） |
| 2 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-05-settings-vm.test.mjs` | **PASS**（11/11，exit 0） |
| 3 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w14-05-protection-vm.test.mjs` | **PASS**（7/7，exit 0） |
| 4 | `node --import ./tests/helpers/injected.mjs --test tests/unit/w11-08-mobile-f15-boot.test.mjs` | **PASS**（28/28，exit 0） |
| 5 | `node node_modules/typescript/bin/tsc --noEmit` | **PASS**（0 error，exit 0） |
| 6 | `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` | **PASS**（0 error，exit 0） |
| 7 | `node scripts/check-architecture.mjs` | **PASS**（扫描 510 个 src 文件，0 违规，exit 0） |
| 8 | `node scripts/check-module-boundaries.mjs` | **PASS**（扫描 15 个 feature / 140 个文件，0 违规，exit 0） |

---

## 4. 铁律与写集自查

- 未执行 `pnpm/npm install`，未修改 `package.json` / lock 文件。
- 未执行 `git push`，未触碰 `main` / `integration/p3` 分支。
- 改动文件全部在写集白名单内：
  - `apps/mobile/src/presentation/settings/settingsRuntime.ts`
  - `apps/mobile/src/presentation/data-protection/protectionRuntime.ts`
  - `apps/mobile/app/(main)/settings.tsx`
  - `apps/mobile/app/(main)/data-protection.tsx`
  - `tests/unit/w15-05-settings-protection-wiring.test.mjs`
  - `W15-05-REPORT.md`
