# W15-07 报告：三项全局基础设施与功能闭环缺口收口

- 工作包：W15-07（分支 `wp/w15-07`，基线 `c35d5b95`）
- 证据等级：**L0**（纯 Node 单测 + 合批子进程复现与验证，无真机 / 真 WebView / 真分发机网络）
- 结论一句话：修复了 `tests/helpers/merged-entry.mjs` 误删 `fake-indexeddb/auto` 全局构造器并在文件切换时重置全新 `IDBFactory` 实例以实现批内库隔离；补齐了 `src/services/updateManifest.ts` 对 `updateTier`（兼容 `updateTier` / `update_tier` / `tier`）的解析，打通 `decideStartupGate` 启动强更闸门；升级了 `src/services/diagnostics/fields.ts` 的 `endpointKeyFromUrl` 支持同域名下按 `origin + pathname` 前缀最长匹配。

---

## 1. 修复明细

### 子项 A：`tests/helpers/merged-entry.mjs` IDB 全局保留与批内库隔离 + `tests/run-layer.mjs` 批内红重跑日志与判定
1. **根因与修复（`tests/helpers/merged-entry.mjs`）**：
   - 同批次第一个测试文件执行 `await import('fake-indexeddb/auto')` 时，Node ESM 缓存记住了该模块已执行；旧版 `restoreGlobals(snapshot)` 在第一个文件结束后将该文件挂载到 `globalThis` 上的 `indexedDB` 及 `IDB*` 构造器全部 `delete` 掉，导致同批次后续文件再 `await import('fake-indexeddb/auto')` 时命中 ESM 缓存不再挂载，直接报 `ReferenceError: indexedDB is not defined` 或 `IDBDatabase is not defined`。
   - 新增 `IDB_CONSTRUCTOR_KEYS` 集合（含 `IDBCursor`、`IDBCursorWithValue`、`IDBDatabase`、`IDBFactory`、`IDBIndex`、`IDBKeyRange`、`IDBObjectStore`、`IDBOpenDBRequest`、`IDBRecord`、`IDBRequest`、`IDBTransaction`、`IDBVersionChangeEvent`）：一旦批内挂载了 `IDBFactory`，`restoreGlobals` 不再从 `globalThis` 上删除这些构造器与 `indexedDB`。
   - 在每次 `restoreGlobals` 末尾，当 `typeof globalThis.IDBFactory === 'function'` 时，执行 `globalThis.indexedDB = new globalThis.IDBFactory()` 重置为全新的干净 `IDBFactory` 实例 —— 既保证后续文件拿到完整的 `indexedDB` 全局，又使前一个测试文件创建的 `chat-demo` 库不会泄漏到后一个测试文件。
2. **批内红单跑复核（`tests/run-layer.mjs`）**：
   - 检查并加固 `tests/run-layer.mjs:942-975` 的批内红单文件重跑逻辑：明确区分并打印 `单跑绿 → 批次串扰` 与 `批内红 + 单跑仍红 → 真红 FAIL`，并将 `ok: Boolean(single.ok)` 写回 `unitResults[index]`，由 `failed: unitResults.some((entry) => !entry.ok && !entry.skipped)` 铁面无私判 `FAIL`。

### 子项 B：`src/services/updateManifest.ts` 补齐 `updateTier` 解析
1. **类型与解析（`src/services/updateManifest.ts`）**：
   - 导出 `UpdateTier = 'normal' | 'soft' | 'forced'` 与守卫 `isUpdateTier(value)`，在 `UpdateRelease` 接口新增可选字段 `updateTier?: UpdateTier`。
   - `parseManifest` 解析版本条目时通过 `parseUpdateTier` 读取 `updateTier`（兼容字段名 `updateTier` / `update_tier` / `tier`）：
     - 若值为合法的 `'normal' | 'soft' | 'forced'`，原样保留在解析后的 `UpdateRelease` 条目上（并随 `saveManifestSnapshot` / `readManifestSnapshot` 往返保留）；
     - 若未提供该字段或提供了非法值（如未知字符串 `'urgent'`、数字、null），与 `artifactVariant` / `sha256` 的既有校验口径保持一致，置为 `undefined`（不附加该属性），100% 兼容既有 `contract-c1-releases-schema.test.mjs`，并交由 `startupGate.ts` 的 `tierOf` 按 `'normal'` fail-open 处理。
2. **打通启动强更闸门**：
   - `parseManifest` 产出的 `UpdateRelease[]` 直接传给 `decideStartupGate` 时，`updateTier: 'forced'` 在 Android 平台下正常触发 `tier: 'forced'` 与 `enterReadOnlyMode` 只读模式，不再因丢字段而空转成 `normal`。

### 子项 C：`src/services/diagnostics/fields.ts` 的 `endpointKeyFromUrl` 支持同域名多路径前缀匹配
1. **最长前缀匹配（`src/services/diagnostics/fields.ts`）**：
   - 新增 `parseEndpointUrl`（同时提取 `origin` 与去尾斜杠的 `pathname`，拒绝相对路径与非 HTTP(S) 协议）与按路径段边界匹配的 `matchesPathPrefix(requestPath, basePath)`（要求 `requestPath === basePath || requestPath.startsWith(basePath + '/')`，避免 `/v1/chat-extra` 误命中 `/v1/chat`）。
   - `endpointKeyFromUrl` 在匹配 `__ENDPOINTS__`（`chatBaseUrl` / `inviteBaseUrl` / `feedbackUrl`）时：
     1. 优先在同 `origin` 下按**非空 `pathname` 前缀最长匹配**（`base.pathname.length` 最大者胜出）；
     2. 若无非空 `pathname` 前缀命中，再回退到同 `origin` 下根路径（`pathname === ''`）的端点，或首个同 `origin` 端点；
     3. 均不匹配或输入为相对路径 / 空串 / 第三方地址时返回 `'other'`。

---

## 2. 变更文件清单（严格在写集白名单内）

| 文件 | 变更说明 |
| --- | --- |
| `tests/helpers/merged-entry.mjs` | `restoreGlobals` 保留 `IDB*` 构造器与 `indexedDB`，并在文件切换时用 `new globalThis.IDBFactory()` 重置干净实例 |
| `tests/run-layer.mjs` | 批内红单文件重跑日志明确区分「单跑绿 → 批次串扰」与「批内红 + 单跑仍红 → 真红 FAIL」，显式收紧 `ok: Boolean(single.ok)` |
| `src/services/updateManifest.ts` | 新增 `UpdateTier`、`isUpdateTier` 与 `parseManifest` 中的 `updateTier`（兼容 `update_tier` / `tier`）解析 |
| `src/services/diagnostics/fields.ts` | `endpointKeyFromUrl` 升级为同 `origin` 下优先按 `pathname` 前缀最长匹配、再回退 `origin` 匹配 |
| `tests/unit/w15-07-infra-closings.test.mjs` | 新增 6 条单测覆盖子项 A / B / C 全部正向与负向场景 |
| `W15-07-REPORT.md` | 本工作包验收报告 |

---

## 3. 验收命令与实测结果

| 命令 | 结果 | 输出摘要 |
| --- | --- | --- |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w15-07-infra-closings.test.mjs` | **PASS** | `# tests 6 / # pass 6 / # fail 0` |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/diagnostics-log-fields.test.mjs` | **PASS** | `# tests 6 / # pass 6 / # fail 0` |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/contract-c1-releases-schema.test.mjs` | **PASS** | `# tests 3 / # pass 3 / # fail 0`（C1 8 行 + C1-client 3 行全绿） |
| `node --import ./tests/helpers/injected.mjs --test tests/unit/w13-06-startup-gate.test.mjs` | **PASS** | `# tests 16 / # pass 16 / # fail 0` |
| `node node_modules/typescript/bin/tsc --noEmit` | **PASS** | exit 0，零报错 |
| `node scripts/check-architecture.mjs` | **PASS** | `check:architecture PASS`（扫描 510 个 src 文件，0 违规） |
| `node scripts/check-module-boundaries.mjs` | **PASS** | `check:module-boundaries PASS`（扫描 15 个 feature / 140 个文件，0 违规） |

---

## 4. 未测边界声明

- **证据等级为 L0**：
  - `fake-indexeddb/auto` 批内重置验证的是 Node 测试运行器进程内的 `IDBFactory` 实例隔离，不涉及真机 WebView IndexedDB 或磁盘持久化。
  - `parseManifest` → `decideStartupGate` 验证的是清单解析与纯函数策略编排闭环，未连接真实发布机网络或真机 APK 安装器。
  - `endpointKeyFromUrl` 验证的是诊断字段纯函数映射，未连接真实网关 `https://apia.ecsafe.cn`。
